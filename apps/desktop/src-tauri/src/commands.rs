//! 全部 28 个 Tauri v2 IPC Commands（严格对齐 `docs/PROTOCOL.md` §4.1 与 `packages/shared-types/src/index.ts`）。

use std::path::PathBuf;
use std::process::Command;

use qdrop_core::types::{
    AddTextRequest, AddWatcherRequest, AdbHdcDevice, AppSettings, AppStateSnapshot,
    CollabSyncResult, CollabUpdateRequest, DevInstallRequest, DevToolKind, ExportZipResult,
    HistoryQuery, HistoryRecord, InstallResult, PeerDevice, PulseWavePayload, RoomItem,
    RoomSecurityConfig, TransferProgressEvent, WatchedFolder,
};
use qdrop_core::QDropEngine;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::{clipboard, hotkeys, window_mgr};

fn file_path_to_string(fp: FilePath) -> String {
    match fp {
        FilePath::Path(p) => p.to_string_lossy().to_string(),
        FilePath::Url(u) => u
            .to_file_path()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| u.to_string()),
    }
}

// 1. get_app_state
#[tauri::command]
pub fn get_app_state(engine: State<'_, QDropEngine>) -> Result<AppStateSnapshot, String> {
    Ok(engine.snapshot())
}

// 2. add_local_files
#[tauri::command]
pub async fn add_local_files(
    engine: State<'_, QDropEngine>,
    paths: Vec<String>,
    single_use: Option<bool>,
    ttl_secs: Option<u64>,
) -> Result<Vec<RoomItem>, String> {
    let eng = engine.inner().clone();
    let path_bufs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    tauri::async_runtime::spawn_blocking(move || {
        eng.add_local_files(path_bufs, single_use, ttl_secs)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("添加本地文件任务失败: {}", e))?
}

// 3. add_text_item
#[tauri::command]
pub fn add_text_item(
    engine: State<'_, QDropEngine>,
    content: String,
    mime_type: Option<String>,
    title: Option<String>,
    ttl_secs: Option<u64>,
) -> Result<RoomItem, String> {
    let req = AddTextRequest {
        content,
        mime_type,
        device_name: None,
        title,
        ttl_secs,
    };
    engine
        .add_text_item(req, true, "host".to_string())
        .map_err(|e| e.to_string())
}

// 4. remove_item
#[tauri::command]
pub fn remove_item(engine: State<'_, QDropEngine>, id: String) -> Result<(), String> {
    engine
        .remove_item(&id, "deleted")
        .map(|_| ())
        .map_err(|e| e.to_string())
}

// 5. clear_room
#[tauri::command]
pub fn clear_room(engine: State<'_, QDropEngine>, keep_collab: Option<bool>) -> Result<(), String> {
    engine.clear_room(keep_collab.unwrap_or(true));
    Ok(())
}

// 6. update_security
#[tauri::command]
pub fn update_security(
    engine: State<'_, QDropEngine>,
    config: RoomSecurityConfig,
) -> Result<RoomSecurityConfig, String> {
    Ok(engine.update_security(config))
}

// 7. switch_network
#[tauri::command]
pub fn switch_network(
    engine: State<'_, QDropEngine>,
    interface_name: String,
) -> Result<AppStateSnapshot, String> {
    engine
        .switch_network(&interface_name)
        .map_err(|e| e.to_string())
}

// 8. update_settings
#[tauri::command]
pub fn update_settings(
    app: AppHandle,
    engine: State<'_, QDropEngine>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    let prev = engine.settings();
    let hotkeys_changed = prev.global_hotkey_shelf != settings.global_hotkey_shelf
        || prev.global_hotkey_clipboard != settings.global_hotkey_clipboard;

    if hotkeys_changed {
        hotkeys::apply_hotkeys(
            &app,
            engine.inner().clone(),
            &settings.global_hotkey_shelf,
            &settings.global_hotkey_clipboard,
            Some((&prev.global_hotkey_shelf, &prev.global_hotkey_clipboard)),
        )?;
    }

    let updated = match engine.update_settings(settings) {
        Ok(u) => u,
        Err(e) => {
            if hotkeys_changed {
                let _ = hotkeys::apply_hotkeys(
                    &app,
                    engine.inner().clone(),
                    &prev.global_hotkey_shelf,
                    &prev.global_hotkey_clipboard,
                    None,
                );
            }
            return Err(e.to_string());
        }
    };

    if prev.shelf_edge != updated.shelf_edge {
        let dock_left = updated.shelf_edge == "left";
        if let Err(err) = window_mgr::reposition_shelf_for_edge(&app, dock_left) {
            tracing::warn!("切换悬浮胶囊停靠边失败: {}", err);
        }
    }

    Ok(updated)
}

// 8b. update_collab（桌面宿主机直连内核，绕过 HTTP PIN / 只读限制）
#[tauri::command]
pub fn update_collab(
    engine: State<'_, QDropEngine>,
    req: CollabUpdateRequest,
) -> Result<CollabSyncResult, String> {
    Ok(engine.update_collab_sync(req))
}

// 9. push_clipboard_to_room
#[tauri::command]
pub async fn push_clipboard_to_room(engine: State<'_, QDropEngine>) -> Result<RoomItem, String> {
    clipboard::read_clipboard_and_push(engine.inner()).await
}

// 10. copy_text_to_clipboard
#[tauri::command]
pub async fn copy_text_to_clipboard(text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || clipboard::write_text(&text))
        .await
        .map_err(|e| format!("剪贴板写入任务失败: {}", e))?
}

// 11. get_history
#[tauri::command]
pub fn get_history(
    engine: State<'_, QDropEngine>,
    limit: Option<usize>,
    offset: Option<usize>,
    query: Option<String>,
) -> Result<Vec<HistoryRecord>, String> {
    engine
        .get_history(HistoryQuery {
            limit,
            offset,
            q: query,
        })
        .map_err(|e| e.to_string())
}

// 12. clear_history
#[tauri::command]
pub fn clear_history(engine: State<'_, QDropEngine>) -> Result<(), String> {
    engine.clear_history().map_err(|e| e.to_string())
}

/// 使用系统默认程序打开指定文件或目录（Windows 下直调 `ShellExecuteW`，避免 opener scope 拦截用户目录）。
pub(crate) fn open_path_with_shell(path: &std::path::Path) -> Result<(), String> {
    if !path.exists() {
        return Err(format!("文件或目录不存在: {}", path.display()));
    }

    #[cfg(target_os = "windows")]
    {
        #[link(name = "shell32")]
        extern "system" {
            fn ShellExecuteW(
                hwnd: *mut std::ffi::c_void,
                lp_operation: *const u16,
                lp_file: *const u16,
                lp_parameters: *const u16,
                lp_directory: *const u16,
                n_show_cmd: i32,
            ) -> isize;
        }

        const SW_SHOWNORMAL: i32 = 1;
        let op = to_wide_null("open");
        let normalized = normalize_win_shell_path(path);
        let file = to_wide_null(&normalized);
        let code = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if code <= 32 {
            return Err(format!(
                "系统默认程序打开失败 (错误码 {}): {}",
                code,
                path.display()
            ));
        }
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(path)
            .spawn()
            .map_err(|e| format!("打开文件失败: {}", e))?;
        return Ok(());
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(path)
            .spawn()
            .map_err(|e| format!("打开文件失败: {}", e))?;
        return Ok(());
    }
}

// 13. open_file
#[tauri::command]
pub fn open_file(path: String) -> Result<(), String> {
    open_path_with_shell(std::path::Path::new(&path))
}

// 14. reveal_in_explorer
#[tauri::command]
pub async fn reveal_in_explorer(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let target = PathBuf::from(&path);
        if !target.exists() {
            return Err(format!("文件或目录不存在: {}", path));
        }

        #[cfg(target_os = "windows")]
        {
            if let Err(err) = reveal_in_explorer_shell_win(&target) {
                tracing::warn!(
                    "SHOpenFolderAndSelectItems 调用失败，回落 explorer.exe ({}): {}",
                    target.display(),
                    err
                );
                reveal_in_explorer_fallback_win(&target)?;
            }
            return Ok(());
        }

        #[cfg(target_os = "macos")]
        {
            let mut cmd = Command::new("open");
            if target.is_file() {
                cmd.arg("-R");
            }
            cmd.arg(&path)
                .spawn()
                .map_err(|e| format!("调用 Finder 失败: {}", e))?;
            return Ok(());
        }

        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let open_target = if target.is_dir() {
                target
            } else {
                target.parent().map(PathBuf::from).unwrap_or(target)
            };
            Command::new("xdg-open")
                .arg(open_target)
                .spawn()
                .map_err(|e| format!("调用文件管理器失败: {}", e))?;
            return Ok(());
        }
    })
    .await
    .map_err(|e| format!("打开所在文件夹任务失败: {}", e))?
}

#[cfg(target_os = "windows")]
fn normalize_win_shell_path(path: &std::path::Path) -> String {
    let s = path.to_string_lossy().replace('/', "\\");
    if let Some(rest) = s.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{}", rest)
    } else if let Some(rest) = s.strip_prefix("\\\\?\\") {
        rest.to_string()
    } else {
        s
    }
}

#[cfg(target_os = "windows")]
fn to_wide_null(s: &str) -> Vec<u16> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

/// 在 Windows 上通过 `SHOpenFolderAndSelectItems` 原生复用已打开的资源管理器窗口。
/// 在独立线程中以 STA 模式初始化 COM，避免与 Tokio 工作线程潜在的 MTA 冲突。
#[cfg(target_os = "windows")]
fn reveal_in_explorer_shell_win(target: &std::path::Path) -> Result<(), String> {
    use std::ffi::c_void;

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const COINIT_DISABLE_OLE1DDE: u32 = 0x4;
    const S_OK: i32 = 0;
    const S_FALSE: i32 = 1;

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pv_reserved: *mut c_void, dw_co_init: u32) -> i32;
        fn CoUninitialize();
    }

    #[link(name = "shell32")]
    extern "system" {
        fn ILCreateFromPathW(psz_path: *const u16) -> *mut c_void;
        fn ILFindLastID(pidl: *const c_void) -> *const c_void;
        fn ILFree(pidl: *mut c_void);
        fn SHOpenFolderAndSelectItems(
            pidl_folder: *const c_void,
            cidl: u32,
            apidl: *const *const c_void,
            dw_flags: u32,
        ) -> i32;
    }

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    struct PidlGuard(*mut c_void);
    impl Drop for PidlGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    ILFree(self.0);
                }
            }
        }
    }

    let target_canon = std::fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    let is_dir = target_canon.is_dir();

    let handle = std::thread::spawn(move || -> Result<(), String> {
        let hr_init = unsafe {
            CoInitializeEx(
                std::ptr::null_mut(),
                COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE,
            )
        };
        let need_uninit = hr_init == S_OK || hr_init == S_FALSE;
        if !need_uninit && hr_init < 0 {
            return Err(format!("CoInitializeEx 失败 (HRESULT=0x{:08X})", hr_init as u32));
        }
        // 必须在所有 PIDL 释放之后再执行 CoUninitialize（利用 Rust 逆序 Drop）
        let _com_guard = ComGuard(need_uninit);

        let full_str = normalize_win_shell_path(&target_canon);

        if is_dir {
            let dir_wide = to_wide_null(&full_str);
            let dir_pidl = PidlGuard(unsafe { ILCreateFromPathW(dir_wide.as_ptr()) });
            if dir_pidl.0.is_null() {
                return Err(format!("ILCreateFromPathW(dir) 失败: {}", full_str));
            }
            let hr = unsafe { SHOpenFolderAndSelectItems(dir_pidl.0, 0, std::ptr::null(), 0) };
            if hr < 0 {
                return Err(format!(
                    "SHOpenFolderAndSelectItems(dir) 失败 (HRESULT=0x{:08X})",
                    hr as u32
                ));
            }
            return Ok(());
        }

        let Some(parent) = target_canon.parent() else {
            return Err(format!("无法确定文件父目录: {}", full_str));
        };
        let parent_str = normalize_win_shell_path(parent);
        let parent_wide = to_wide_null(&parent_str);
        let item_wide = to_wide_null(&full_str);

        let parent_pidl = PidlGuard(unsafe { ILCreateFromPathW(parent_wide.as_ptr()) });
        if parent_pidl.0.is_null() {
            return Err(format!("ILCreateFromPathW(parent) 失败: {}", parent_str));
        }
        let item_pidl = PidlGuard(unsafe { ILCreateFromPathW(item_wide.as_ptr()) });
        if item_pidl.0.is_null() {
            return Err(format!("ILCreateFromPathW(item) 失败: {}", full_str));
        }

        // child_pidl 指向 item_pidl 内部内存，切勿单独释放
        let child_pidl = unsafe { ILFindLastID(item_pidl.0) };
        if child_pidl.is_null() {
            return Err(format!("ILFindLastID 失败: {}", full_str));
        }

        let items = [child_pidl];
        let hr = unsafe { SHOpenFolderAndSelectItems(parent_pidl.0, 1, items.as_ptr(), 0) };
        if hr < 0 {
            return Err(format!(
                "SHOpenFolderAndSelectItems(file) 失败 (HRESULT=0x{:08X})",
                hr as u32
            ));
        }
        Ok(())
    });

    handle
        .join()
        .map_err(|_| "打开所在文件夹线程异常退出".to_string())?
}

#[cfg(target_os = "windows")]
fn reveal_in_explorer_fallback_win(target: &std::path::Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let normalized = normalize_win_shell_path(target);
    let raw_arg = if target.is_dir() {
        format!("\"{}\"", normalized)
    } else {
        format!("/select,\"{}\"", normalized)
    };
    Command::new("explorer.exe")
        .raw_arg(raw_arg)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("调用资源管理器失败: {}", e))?;
    Ok(())
}

// 15. pick_files
#[tauri::command]
pub async fn pick_files(app: AppHandle, multiple: Option<bool>) -> Result<Vec<String>, String> {
    let allow_multiple = multiple.unwrap_or(true);
    let (tx, rx) = tokio::sync::oneshot::channel::<Vec<String>>();

    if allow_multiple {
        app.dialog().file().pick_files(move |files| {
            let list = files
                .unwrap_or_default()
                .into_iter()
                .map(file_path_to_string)
                .collect();
            let _ = tx.send(list);
        });
    } else {
        app.dialog().file().pick_file(move |file| {
            let list = file.into_iter().map(file_path_to_string).collect();
            let _ = tx.send(list);
        });
    }

    rx.await
        .map_err(|_| "文件选择框已取消或关闭".to_string())
}

// 16. pick_folder
#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();

    app.dialog().file().pick_folder(move |folder| {
        let _ = tx.send(folder.map(file_path_to_string));
    });

    rx.await
        .map_err(|_| "文件夹选择框已取消或关闭".to_string())
}

// 17. toggle_shelf
#[tauri::command]
pub fn toggle_shelf(app: AppHandle, engine: State<'_, QDropEngine>) -> Result<bool, String> {
    window_mgr::toggle_shelf(&app, engine.inner())
}

// 18. set_shelf_expanded
#[tauri::command]
pub fn set_shelf_expanded(
    app: AppHandle,
    engine: State<'_, QDropEngine>,
    expanded: bool,
) -> Result<(), String> {
    window_mgr::set_shelf_expanded(&app, engine.inner(), expanded)
}

// 18b. set_shelf_mode（贴边灵动岛三态切换：collapsed | island | expanded）
#[tauri::command]
pub fn set_shelf_mode(
    app: AppHandle,
    engine: State<'_, QDropEngine>,
    mode: String,
    temporary_peek: Option<bool>,
) -> Result<(), String> {
    window_mgr::set_shelf_mode(&app, engine.inner(), &mode, temporary_peek.unwrap_or(false))
}

// 19. show_main_window
#[tauri::command]
pub fn show_main_window(app: AppHandle) -> Result<(), String> {
    window_mgr::show_main_window(&app)
}

// 20. list_peers
#[tauri::command]
pub fn list_peers(engine: State<'_, QDropEngine>) -> Result<Vec<PeerDevice>, String> {
    Ok(engine.list_peers())
}

// 21. send_to_peer
#[tauri::command]
pub async fn send_to_peer(
    engine: State<'_, QDropEngine>,
    peer_id: String,
    item_ids: Vec<String>,
) -> Result<Vec<TransferProgressEvent>, String> {
    engine
        .send_to_peer(&peer_id, item_ids)
        .await
        .map_err(|e| e.to_string())
}

// 22. dev_list_devices
#[tauri::command]
pub async fn dev_list_devices(engine: State<'_, QDropEngine>) -> Result<Vec<AdbHdcDevice>, String> {
    Ok(engine.dev_list_devices().await)
}

// 23. dev_install_package
#[tauri::command]
pub async fn dev_install_package(
    engine: State<'_, QDropEngine>,
    device_id: String,
    kind: DevToolKind,
    file_path: String,
    item_id: Option<String>,
) -> Result<InstallResult, String> {
    let req = DevInstallRequest {
        device_id,
        kind,
        file_path,
        item_id,
    };
    Ok(engine.dev_install_package(req).await)
}

// 24. dev_list_watchers
#[tauri::command]
pub fn dev_list_watchers(engine: State<'_, QDropEngine>) -> Result<Vec<WatchedFolder>, String> {
    Ok(engine.dev_list_watchers())
}

// 25. dev_add_watcher
#[tauri::command]
pub fn dev_add_watcher(
    engine: State<'_, QDropEngine>,
    req: AddWatcherRequest,
) -> Result<WatchedFolder, String> {
    engine.dev_add_watcher(req).map_err(|e| e.to_string())
}

// 26. dev_remove_watcher
#[tauri::command]
pub fn dev_remove_watcher(engine: State<'_, QDropEngine>, id: String) -> Result<(), String> {
    engine
        .dev_remove_watcher(&id)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

// 27. dev_toggle_watcher
#[tauri::command]
pub fn dev_toggle_watcher(
    engine: State<'_, QDropEngine>,
    id: String,
    enabled: bool,
) -> Result<WatchedFolder, String> {
    engine
        .dev_toggle_watcher(&id, enabled)
        .map_err(|e| e.to_string())
}

// 28. send_pulse_wave（向指定或全部在线手机发送「星轨光波」提醒）
#[tauri::command]
pub fn send_pulse_wave(
    client_id: Option<String>,
    item_id: Option<String>,
    engine: State<'_, QDropEngine>,
) -> Result<PulseWavePayload, String> {
    engine
        .send_pulse_wave(client_id, item_id)
        .map_err(|e| e.to_string())
}

// 29. export_room_zip（将当前房间文件原生流式打包为 ZIP 保存至接收目录）
#[tauri::command]
pub async fn export_room_zip(
    engine: State<'_, QDropEngine>,
    item_ids: Option<Vec<String>>,
) -> Result<ExportZipResult, String> {
    engine
        .export_room_zip(item_ids)
        .await
        .map_err(|e| e.to_string())
}
