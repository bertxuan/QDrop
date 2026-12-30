//! 全局快捷键注册（先校验再切换，失败时保留/回滚旧热键并返回清晰错误）。

use qdrop_core::types::{HotkeyTriggeredPayload, ToastLevel};
use qdrop_core::QDropEngine;
use tauri::{AppHandle, Emitter};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::{clipboard, window_mgr};

const DEFAULT_HOTKEY_SHELF: &str = "Alt+Shift+Q";
const DEFAULT_HOTKEY_CLIPBOARD: &str = "Alt+Shift+V";
pub const EVENT_HOTKEY_TRIGGERED: &str = "qdrop://hotkey-triggered";

/// 标准化热键配置字符串；用户留空时回退至默认快捷键。
fn normalize_hotkey(raw: &str, default_val: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        default_val.to_string()
    } else {
        trimmed.to_string()
    }
}

/// 应用启动时注册全局热键（失败仅记录警告，绝不崩溃）。
pub fn register_hotkeys(app: &AppHandle, engine: QDropEngine) {
    let settings = engine.settings();
    if let Err(err) = apply_hotkeys(
        app,
        engine,
        &settings.global_hotkey_shelf,
        &settings.global_hotkey_clipboard,
        None,
    ) {
        tracing::warn!("启动注册全局快捷键失败: {}", err);
    }
}

/// 原子切换全局热键：先解析校验全部新热键，再注销旧热键并注册；失败时回滚至 `fallback`。
pub fn apply_hotkeys(
    app: &AppHandle,
    engine: QDropEngine,
    shelf_raw: &str,
    clip_raw: &str,
    fallback: Option<(&str, &str)>,
) -> Result<(), String> {
    let shelf_key = normalize_hotkey(shelf_raw, DEFAULT_HOTKEY_SHELF);
    let clip_key = normalize_hotkey(clip_raw, DEFAULT_HOTKEY_CLIPBOARD);

    let shelf_shortcut = shelf_key
        .parse::<Shortcut>()
        .map_err(|err| format!("悬浮胶囊快捷键 [{}] 格式无效: {}", shelf_key, err))?;
    let clip_shortcut = clip_key
        .parse::<Shortcut>()
        .map_err(|err| format!("剪贴板快捷键 [{}] 格式无效: {}", clip_key, err))?;

    if shelf_shortcut == clip_shortcut {
        return Err("悬浮胶囊与剪贴板全局快捷键不能相同".to_string());
    }

    let gsm = app.global_shortcut();
    if let Err(err) = gsm.unregister_all() {
        tracing::warn!("注销旧全局快捷键时出现警告: {}", err);
    }

    if let Err(err) = register_toggle_shelf(app, shelf_shortcut, &shelf_key, engine.clone()) {
        let _ = gsm.unregister_all();
        if let Some((old_shelf, old_clip)) = fallback {
            rollback_hotkeys(app, engine, old_shelf, old_clip);
        }
        return Err(err);
    }

    if let Err(err) = register_push_clipboard(app, clip_shortcut, &clip_key, engine.clone()) {
        let _ = gsm.unregister_all();
        if let Some((old_shelf, old_clip)) = fallback {
            rollback_hotkeys(app, engine, old_shelf, old_clip);
        }
        return Err(err);
    }

    Ok(())
}

/// 回滚热键至切换前的旧组合（单条失败仅记警告，不阻断另一条恢复）。
fn rollback_hotkeys(app: &AppHandle, engine: QDropEngine, old_shelf_raw: &str, old_clip_raw: &str) {
    let old_shelf = normalize_hotkey(old_shelf_raw, DEFAULT_HOTKEY_SHELF);
    let old_clip = normalize_hotkey(old_clip_raw, DEFAULT_HOTKEY_CLIPBOARD);

    if let Ok(sc) = old_shelf.parse::<Shortcut>() {
        if let Err(err) = register_toggle_shelf(app, sc, &old_shelf, engine.clone()) {
            tracing::warn!("回滚旧悬浮胶囊快捷键失败: {}", err);
        }
    }
    if let Ok(sc) = old_clip.parse::<Shortcut>() {
        if let Err(err) = register_push_clipboard(app, sc, &old_clip, engine) {
            tracing::warn!("回滚旧剪贴板快捷键失败: {}", err);
        }
    }
}

fn register_toggle_shelf(
    app: &AppHandle,
    shortcut: Shortcut,
    shortcut_str: &str,
    engine: QDropEngine,
) -> Result<(), String> {
    let res = app
        .global_shortcut()
        .on_shortcut(shortcut, move |app_handle, _shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            if let Err(err) = window_mgr::toggle_shelf(app_handle, &engine) {
                tracing::warn!("热键切换悬浮胶囊失败: {}", err);
            }
            let _ = app_handle.emit(
                EVENT_HOTKEY_TRIGGERED,
                HotkeyTriggeredPayload {
                    action: "toggle_shelf".to_string(),
                    item_id: None,
                    title: None,
                },
            );
        });

    match res {
        Ok(()) => {
            tracing::info!("已注册全局热键 [{}] -> 切换悬浮胶囊", shortcut_str);
            Ok(())
        }
        Err(err) => Err(format!(
            "全局热键 [{}] 注册失败（可能已被其他程序占用）: {}",
            shortcut_str, err
        )),
    }
}

/// 注册「一键推送剪贴板」全局热键。
/// 仅响应 `ShortcutState::Pressed`，并在派发异步任务前/后双重检查防重入标记以避免长按连发重复落盘。
fn register_push_clipboard(
    app: &AppHandle,
    shortcut: Shortcut,
    shortcut_str: &str,
    engine: QDropEngine,
) -> Result<(), String> {
    let res = app
        .global_shortcut()
        .on_shortcut(shortcut, move |app_handle, _shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            if clipboard::is_push_in_flight() {
                tracing::debug!("剪贴板推送正在进行中，跳过重复热键触发");
                return;
            }
            let handle = app_handle.clone();
            let eng = engine.clone();
            tauri::async_runtime::spawn(async move {
                match clipboard::read_clipboard_and_push(&eng).await {
                    Ok(item) => {
                        let _ = handle.emit(
                            EVENT_HOTKEY_TRIGGERED,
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
                        if clipboard::is_busy_error(&err) {
                            tracing::debug!("剪贴板推送正在进行中，跳过重复热键触发");
                            return;
                        }
                        eng.emit_toast(
                            ToastLevel::Warning,
                            "剪贴板为空或不可投送",
                            Some(err),
                        );
                    }
                }
            });
        });

    match res {
        Ok(()) => {
            tracing::info!("已注册全局热键 [{}] -> 推送剪贴板", shortcut_str);
            Ok(())
        }
        Err(err) => Err(format!(
            "全局热键 [{}] 注册失败（可能已被其他程序占用）: {}",
            shortcut_str, err
        )),
    }
}
