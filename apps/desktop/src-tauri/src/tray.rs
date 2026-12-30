//! 系统托盘菜单与左键唤起主窗口。

use std::path::PathBuf;

use qdrop_core::storage;
use qdrop_core::types::{HotkeyTriggeredPayload, ToastLevel};
use qdrop_core::QDropEngine;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter};

use crate::{clipboard, commands, hotkeys, window_mgr};

const MENU_SHOW_MAIN: &str = "show_main";
const MENU_TOGGLE_SHELF: &str = "toggle_shelf";
const MENU_PUSH_CLIPBOARD: &str = "push_clipboard";
const MENU_OPEN_DOWNLOADS: &str = "open_downloads";
const MENU_QUIT: &str = "quit";

/// 初始化系统托盘 / macOS 顶部菜单栏图标与上下文菜单。
/// - 禁用左键弹菜单（`show_menu_on_left_click(false)`），左键单击直接唤起主窗口；
/// - macOS 使用单色模板图标（`icon_templated`）以自动适配浅色/深色菜单栏，解码失败时回退应用默认图标；
/// - 剪贴板推送菜单项通过异步任务执行并广播 `EVENT_HOTKEY_TRIGGERED`，与热键链路保持一致反馈。
pub fn setup_tray(app: &AppHandle, engine: QDropEngine) -> Result<(), String> {
    let show_main = MenuItem::with_id(app, MENU_SHOW_MAIN, "打开主窗口", true, None::<&str>)
        .map_err(|e| format!("创建托盘菜单失败: {}", e))?;
    let toggle_shelf = MenuItem::with_id(
        app,
        MENU_TOGGLE_SHELF,
        "显示 / 隐藏悬浮胶囊",
        true,
        None::<&str>,
    )
    .map_err(|e| format!("创建托盘菜单失败: {}", e))?;
    let push_clip = MenuItem::with_id(
        app,
        MENU_PUSH_CLIPBOARD,
        "一键发送剪贴板",
        true,
        None::<&str>,
    )
    .map_err(|e| format!("创建托盘菜单失败: {}", e))?;
    let open_dl = MenuItem::with_id(
        app,
        MENU_OPEN_DOWNLOADS,
        "打开保存目录",
        true,
        None::<&str>,
    )
    .map_err(|e| format!("创建托盘菜单失败: {}", e))?;
    let sep =
        PredefinedMenuItem::separator(app).map_err(|e| format!("创建托盘分隔线失败: {}", e))?;
    let quit = MenuItem::with_id(app, MENU_QUIT, "退出 QDrop", true, None::<&str>)
        .map_err(|e| format!("创建托盘菜单失败: {}", e))?;

    let menu = Menu::with_items(
        app,
        &[&show_main, &toggle_shelf, &push_clip, &open_dl, &sep, &quit],
    )
    .map_err(|e| format!("组装托盘菜单失败: {}", e))?;

    let mut builder = TrayIconBuilder::with_id("qdrop-tray")
        .menu(&menu)
        .tooltip("QDrop · 局域网极速快传")
        .show_menu_on_left_click(false);

    #[cfg(target_os = "macos")]
    {
        const TRAY_TEMPLATE_PNG: &[u8] = include_bytes!("../icons/tray-template.png");
        match image::load_from_memory_with_format(TRAY_TEMPLATE_PNG, image::ImageFormat::Png) {
            Ok(decoded) => {
                let rgba = decoded.to_rgba8();
                let (w, h) = rgba.dimensions();
                let tray_icon = tauri::image::Image::new_owned(rgba.into_raw(), w, h);
                builder = builder.icon_templated(tray_icon);
            }
            Err(err) => {
                tracing::warn!("解码 macOS 菜单栏模板图标失败，回退默认图标: {}", err);
                if let Some(icon) = app.default_window_icon() {
                    builder = builder.icon(icon.clone());
                }
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(icon) = app.default_window_icon() {
            builder = builder.icon(icon.clone());
        }
    }

    let engine_for_menu = engine.clone();
    builder
        .on_menu_event(move |app, event| match event.id().as_ref() {
            MENU_SHOW_MAIN => {
                if let Err(err) = window_mgr::show_main_window(app) {
                    tracing::warn!("托盘打开主窗口失败: {}", err);
                }
            }
            MENU_TOGGLE_SHELF => {
                if let Err(err) = window_mgr::toggle_shelf(app, &engine_for_menu) {
                    tracing::warn!("托盘切换悬浮胶囊失败: {}", err);
                }
            }
            MENU_PUSH_CLIPBOARD => {
                let handle = app.clone();
                let eng = engine_for_menu.clone();
                tauri::async_runtime::spawn(async move {
                    match clipboard::read_clipboard_and_push(&eng).await {
                        Ok(item) => {
                            let _ = handle.emit(
                                hotkeys::EVENT_HOTKEY_TRIGGERED,
                                HotkeyTriggeredPayload {
                                    action: "push_clipboard".to_string(),
                                    item_id: Some(item.id.clone()),
                                    title: Some(item.title.clone()),
                                },
                            );
                            eng.emit_toast(
                                ToastLevel::Success,
                                "剪贴板已推送到房间",
                                Some(item.title),
                            );
                        }
                        Err(err) => {
                            eng.emit_toast(ToastLevel::Warning, "推送剪贴板失败", Some(err));
                        }
                    }
                });
            }
            MENU_OPEN_DOWNLOADS => {
                let dir_str = engine_for_menu.settings().download_dir;
                let dir = if dir_str.trim().is_empty() {
                    storage::default_download_dir()
                } else {
                    PathBuf::from(dir_str)
                };
                let _ = std::fs::create_dir_all(&dir);
                if let Err(err) = commands::open_path_with_shell(&dir) {
                    tracing::warn!("打开保存目录失败: {}", err);
                    engine_for_menu.emit_toast(
                        ToastLevel::Error,
                        "打开保存目录失败",
                        Some(err),
                    );
                }
            }
            MENU_QUIT => {
                window_mgr::quit_app(app, &engine_for_menu);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let _ = window_mgr::show_main_window(tray.app_handle());
            }
        })
        .build(app)
        .map_err(|e| format!("初始化系统托盘失败: {}", e))?;

    Ok(())
}
