//! QDrop 2.0 Tauri v2 桌面端宿主。

mod clipboard;
mod commands;
mod hotkeys;
mod tray;
mod window_mgr;

use qdrop_core::{CoreEvent, QDropEngine};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};
use tokio::sync::broadcast::error::RecvError;

const EVENT_STATE_CHANGED: &str = "qdrop://state-changed";
const EVENT_WS_EVENT: &str = "qdrop://ws-event";
const EVENT_SHELF_STATE: &str = "qdrop://shelf-state";
const EVENT_TOAST: &str = "qdrop://toast";

fn spawn_event_bridge(app: AppHandle, engine: QDropEngine) {
    let mut rx = engine.subscribe_events();
    tauri::async_runtime::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(CoreEvent::StateChanged(snapshot)) => {
                    let _ = app.emit(EVENT_STATE_CHANGED, snapshot);
                }
                Ok(CoreEvent::WsEvent(ws_ev)) => {
                    let _ = app.emit(EVENT_WS_EVENT, ws_ev);
                }
                Ok(CoreEvent::ShelfChanged(shelf)) => {
                    let _ = app.emit(EVENT_SHELF_STATE, shelf);
                }
                Ok(CoreEvent::Toast(toast)) => {
                    let _ = app.emit(EVENT_TOAST, toast);
                }
                Err(RecvError::Lagged(skipped)) => {
                    tracing::warn!("核心事件桥接跳过 {} 条滞后事件，发送最新快照补偿", skipped);
                    let _ = app.emit(EVENT_STATE_CHANGED, engine.snapshot());
                }
                Err(RecvError::Closed) => {
                    tracing::info!("核心事件通道已关闭，停止事件桥接");
                    break;
                }
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let _ = window_mgr::show_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_fs::init())
        .on_window_event(|window, event| {
            if window.label() == window_mgr::MAIN_WINDOW_LABEL {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if !window_mgr::is_exiting() {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();

            // QDropEngine::new 需要在 Tokio 运行时上下文中调用以初始化 BuildWatcherManager
            let engine = tauri::async_runtime::block_on(async { QDropEngine::new(None) })
                .map_err(|e| std::io::Error::other(format!("初始化 QDrop 核心引擎失败: {}", e)))?;

            let start_minimized = engine.settings().start_minimized_to_tray;
            app.manage(engine.clone());

            // 订阅 CoreEvent 转发至全部窗口（main + shelf）
            spawn_event_bridge(handle.clone(), engine.clone());

            // 在 Windows 11 上为主窗口应用 DWM 原生圆角（Win10/其他平台静默忽略）
            window_mgr::apply_main_window_corners(&handle);

            // 异步启动真实 HTTP/WS + mDNS 服务，不阻塞首帧窗口呈现
            let engine_for_server = engine.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(err) = engine_for_server.start_server().await {
                    tracing::error!("启动 QDrop HTTP/WS 服务失败: {}", err);
                }
            });

            // 预定位悬浮胶囊窗口到配置边缘垂直居中（保持隐藏，等待快捷键/托盘/按钮唤起）
            let dock_left = engine.settings().shelf_edge == "left";
            if let Err(err) = window_mgr::position_shelf_window(&handle, false, dock_left) {
                tracing::warn!("预定位悬浮胶囊窗口失败: {}", err);
            }

            // 初始化系统托盘与全局快捷键
            if let Err(err) = tray::setup_tray(&handle, engine.clone()) {
                tracing::warn!("初始化系统托盘失败: {}", err);
            }
            hotkeys::register_hotkeys(&handle, engine);

            // 按主显示器逻辑工作区适配主窗口安全边界并居中（2K/4K 保持默认 680×800，小屏不溢出）
            window_mgr::fit_main_window_to_work_area(&handle);

            // 主窗口在 tauri.conf.json 初始 visible=false，避免勾选静默启动时先闪窗再隐藏
            if !start_minimized {
                if let Some(main_win) = app.get_webview_window(window_mgr::MAIN_WINDOW_LABEL) {
                    let _ = main_win.show();
                    let _ = main_win.set_focus();
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_state,
            commands::add_local_files,
            commands::add_text_item,
            commands::remove_item,
            commands::clear_room,
            commands::update_collab,
            commands::update_security,
            commands::switch_network,
            commands::update_settings,
            commands::push_clipboard_to_room,
            commands::copy_text_to_clipboard,
            commands::get_history,
            commands::clear_history,
            commands::open_file,
            commands::reveal_in_explorer,
            commands::pick_files,
            commands::pick_folder,
            commands::toggle_shelf,
            commands::set_shelf_expanded,
            commands::set_shelf_mode,
            commands::show_main_window,
            commands::list_peers,
            commands::send_to_peer,
            commands::dev_list_devices,
            commands::dev_install_package,
            commands::dev_list_watchers,
            commands::dev_add_watcher,
            commands::dev_remove_watcher,
            commands::dev_toggle_watcher,
            commands::send_pulse_wave,
            commands::export_room_zip,
        ])
        .build(tauri::generate_context!())
        .expect("error while building QDrop desktop application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(engine) = app_handle.try_state::<QDropEngine>() {
                engine.shutdown();
            }
        }
    });
}
