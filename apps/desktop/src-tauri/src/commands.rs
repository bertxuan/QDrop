//! Tauri v2 IPC Commands（严格对齐 `docs/PROTOCOL.md` §4.1 与 `packages/shared-types/src/index.ts`）。

use std::path::PathBuf;
use std::process::Command;

use qdrop_core::types::{
    AddTextRequest, AppSettings, AppStateSnapshot, CollabSyncResult, CollabUpdateRequest,
    ExportZipResult, HistoryQuery, HistoryRecord, PeerDevice, PulseWavePayload, RoomItem,
    RoomSecurityConfig, TransferProgressEvent,
};
use qdrop_core::QDropEngine;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::{clipboard, hotkeys, window_mgr};

/// 将对话框返回的 `FilePath` 统一转为本地路径字符串；`Url` 变体优先按 `file://` 解码为真实路径。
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

/// 2. 批量添加本地文件/目录到当前房间（投递到 `spawn_blocking` 避免阻塞 Tauri 异步运行时）。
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

// 7b. refresh_network（放进 spawn_blocking 主动重新枚举网卡，仅 bind_ip 变更或显式要求时才重启 mDNS）
#[tauri::command]
pub async fn refresh_network(
    engine: State<'_, QDropEngine>,
    force_discovery: Option<bool>,
) -> Result<AppStateSnapshot, String> {
    let eng = engine.inner().clone();
    let force = force_discovery.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || eng.refresh_network(force))
        .await
        .map_err(|e| format!("刷新网络任务失败: {}", e))
}

/// 8. 更新应用偏好设置；若热键变更则先原子切换并在持久化失败时回滚旧热键，随后同步悬浮窗停靠边与原生窗口主题。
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

    if prev.shelf_y_permille != updated.shelf_y_permille {
        window_mgr::init_shelf_y_permille(updated.shelf_y_permille);
    }

    if prev.shelf_edge != updated.shelf_edge || prev.shelf_y_permille != updated.shelf_y_permille {
        let dock_left = updated.shelf_edge == "left";
        if let Err(err) = window_mgr::reposition_shelf_for_edge(&app, dock_left) {
            tracing::warn!("重定位悬浮胶囊失败: {}", err);
        }
    }

    if prev.theme != updated.theme {
        window_mgr::apply_window_theme(&app, updated.theme);
    }

    Ok(updated)
}

/// 8b. 桌面宿主机直连内核更新协同文档（绕过面向远端 H5 的 HTTP PIN / 只读限制）。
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

/// 14. 在系统文件管理器中定位并选中目标文件（Windows 优先 STA COM `SHOpenFolderAndSelectItems` 复用已有窗口，失败回退 `explorer.exe`；macOS 使用 `open -R`）。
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
            Command::new("open")
                .arg("-R")
                .arg(&path)
                .spawn()
                .map_err(|e| format!("调用访达失败: {}", e))?;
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
    .map_err(|e| format!("定位文件任务失败: {}", e))?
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

// 18c. begin_shelf_y_drag（记录悬浮胶囊贴边垂直拖拽起点）
#[tauri::command]
pub fn begin_shelf_y_drag(app: AppHandle) -> Result<(), String> {
    window_mgr::begin_shelf_y_drag(&app)
}

// 18d. drag_shelf_y（锁定左右停靠边，仅沿屏幕左/右缘上下拖动悬浮胶囊）
#[tauri::command]
pub fn drag_shelf_y(
    app: AppHandle,
    engine: State<'_, QDropEngine>,
    delta_y: f64,
) -> Result<(), String> {
    window_mgr::drag_shelf_y(&app, engine.inner(), delta_y)
}

// 18e. end_shelf_y_drag（结束贴边垂直拖拽并持久化悬浮胶囊垂直锚点千分比）
#[tauri::command]
pub fn end_shelf_y_drag(engine: State<'_, QDropEngine>) -> Result<u16, String> {
    window_mgr::end_shelf_y_drag(engine.inner())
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

// 20b. refresh_peers（重启 mDNS 主动探测并返回最新在线电脑节点）
#[tauri::command]
pub async fn refresh_peers(engine: State<'_, QDropEngine>) -> Result<Vec<PeerDevice>, String> {
    let eng = engine.inner().clone();
    tauri::async_runtime::spawn_blocking(move || eng.refresh_peers())
        .await
        .map_err(|e| format!("刷新局域网节点任务失败: {}", e))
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

// 21b. send_text_to_peer（直发文本给同局域网桌面端，不污染本端房间）
#[tauri::command]
pub async fn send_text_to_peer(
    engine: State<'_, QDropEngine>,
    peer_id: String,
    content: String,
    title: Option<String>,
) -> Result<TransferProgressEvent, String> {
    engine
        .send_text_to_peer(&peer_id, content, title)
        .await
        .map_err(|e| e.to_string())
}

// 21c. send_files_to_peer（直传本地文件给同局域网桌面端，不污染本端房间）
#[tauri::command]
pub async fn send_files_to_peer(
    engine: State<'_, QDropEngine>,
    peer_id: String,
    paths: Vec<String>,
) -> Result<Vec<TransferProgressEvent>, String> {
    let path_bufs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    engine
        .send_files_to_peer(&peer_id, path_bufs)
        .await
        .map_err(|e| e.to_string())
}

// 21d. send_pulse_to_peer（向同局域网桌面端发送跨电脑星轨光波）
#[tauri::command]
pub async fn send_pulse_to_peer(
    engine: State<'_, QDropEngine>,
    peer_id: String,
    item_id: Option<String>,
) -> Result<PulseWavePayload, String> {
    engine
        .send_pulse_to_peer(&peer_id, item_id)
        .await
        .map_err(|e| e.to_string())
}

// 22. send_pulse_wave（向指定或全部在线手机发送「星轨光波」提醒）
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

// 23. export_room_zip（将当前房间文件原生流式打包为 ZIP 保存至接收目录）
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

/// 导出协作文档结果。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCollabResult {
    pub file_name: String,
    pub local_path: String,
    pub size_bytes: u64,
}

/// 原子导出临时文件递增序号（结合 PID 与纳秒时间戳避免并发导出碰撞）。
static EXPORT_TEMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 临时导出文件 RAII 清理守卫：离开作用域时自动删除 `.part` 临时文件。
struct ExportTempGuard {
    path: PathBuf,
}

impl ExportTempGuard {
    fn new(path: PathBuf) -> Self {
        Self { path }
    }
}

impl Drop for ExportTempGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Windows 保留设备名（主干大小写不敏感匹配：即便带扩展名如 `CON.md` 也会被系统视为设备节点）。
const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// 校验协作文档导出文件名：禁止路径分隔符、`..`、Windows 非法字符与保留设备名、控制字符及尾随句点/空格，
/// 限制长度 <= 80，且仅放行 `.md` / `.txt` 双后缀。
fn validate_collab_export_name(raw: &str) -> Result<(String, String, String), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("文件名不能为空".to_string());
    }
    if trimmed.chars().count() > 80 {
        return Err("文件名长度不能超过 80 个字符".to_string());
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed
            .chars()
            .any(|c| c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return Err("文件名包含非法路径、保留字符或控制字符".to_string());
    }
    if raw.ends_with('.') || raw.ends_with(' ') || trimmed.ends_with('.') || trimmed.ends_with(' ') {
        return Err("文件名不能以句点或空格结尾".to_string());
    }
    let (stem, ext) = trimmed
        .rsplit_once('.')
        .ok_or_else(|| "仅支持导出 .md 或 .txt 文件".to_string())?;
    if stem.trim().is_empty() {
        return Err("文件名主体不能为空".to_string());
    }
    if stem.ends_with('.') || stem.ends_with(' ') {
        return Err("文件名主体不能以句点或空格结尾".to_string());
    }
    let ext_lower = ext.to_ascii_lowercase();
    if ext_lower != "md" && ext_lower != "txt" {
        return Err("仅支持导出 .md 或 .txt 文件".to_string());
    }
    let stem_upper = stem.to_ascii_uppercase();
    let first_segment_upper = stem_upper.split('.').next().unwrap_or("").trim_end();
    if WINDOWS_RESERVED_NAMES.contains(&stem_upper.as_str())
        || WINDOWS_RESERVED_NAMES.contains(&first_segment_upper)
    {
        return Err("文件名不能使用系统保留设备名".to_string());
    }
    Ok((trimmed.to_string(), stem.to_string(), ext.to_string()))
}

/// 将已刷盘的导出临时文件原子提交至目标目录：
/// 优先使用 `hard_link` 防并发同名覆盖（命中 `AlreadyExists` 则依次递增 `1..=999`）；
/// 仅在文件系统不支持硬链接（如 FAT32/exFAT 返回 `Unsupported` 或跨设备/权限降级）时，
/// 改用 `OpenOptions::new().write(true).create_new(true)`（`O_CREAT | O_EXCL` / `CREATE_NEW`）原子创建并拷贝内容，
/// 刷盘后返回，原临时文件统一由 `ExportTempGuard` 删除。
/// 返回 `(final_name, final_path)`。
fn commit_export_file_no_overwrite(
    temp_path: &std::path::Path,
    target_dir: &std::path::Path,
    clean_name: &str,
    stem: &str,
    ext: &str,
) -> Result<(String, PathBuf), String> {
    use std::io::Write;

    let candidates = std::iter::once(clean_name.to_string())
        .chain((1..=999).map(|idx| format!("{} ({}).{}", stem, idx, ext)));
    let mut hard_link_unavailable = false;

    for candidate_name in candidates {
        let candidate_path = target_dir.join(&candidate_name);
        if !hard_link_unavailable {
            match std::fs::hard_link(temp_path, &candidate_path) {
                Ok(()) => return Ok((candidate_name, candidate_path)),
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(err) => {
                    tracing::debug!(
                        "导出目标目录不支持 hard_link，降级为 create_new 原子创建并拷贝 ({}): {}",
                        candidate_path.display(),
                        err
                    );
                    hard_link_unavailable = true;
                }
            }
        }

        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate_path)
        {
            Ok(mut dst) => {
                let copy_res = (|| -> Result<(), String> {
                    let mut src = std::fs::File::open(temp_path)
                        .map_err(|e| format!("读取导出临时文件失败: {}", e))?;
                    std::io::copy(&mut src, &mut dst)
                        .map_err(|e| format!("写入导出文件失败: {}", e))?;
                    dst.flush()
                        .map_err(|e| format!("刷新导出文件失败: {}", e))?;
                    dst.sync_all()
                        .map_err(|e| format!("同步导出文件到磁盘失败: {}", e))?;
                    Ok(())
                })();
                drop(dst);
                if let Err(err) = copy_res {
                    let _ = std::fs::remove_file(&candidate_path);
                    return Err(err);
                }
                return Ok((candidate_name, candidate_path));
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("保存导出文件失败: {}", err)),
        }
    }

    Err("同名导出文件过多，请更换文件名后重试".to_string())
}

/// 24. 将协作文档原子写入接收目录（先写同目录 `.qdrop-export-*.part`、`sync_all` 刷盘，再优先 `hard_link` 防覆盖提交）。
/// 用于规避 macOS WKWebView `<a download>` 对 blob URL 失效问题，并支持导出后一键在文件管理器中定位。
#[tauri::command]
pub async fn export_collab_file(
    engine: State<'_, QDropEngine>,
    file_name: String,
    content: String,
) -> Result<ExportCollabResult, String> {
    let (clean_name, stem, ext) = validate_collab_export_name(&file_name)?;
    let dir_str = engine.settings().download_dir;
    let target_dir = if dir_str.trim().is_empty() {
        qdrop_core::storage::default_download_dir()
    } else {
        PathBuf::from(dir_str)
    };

    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Write;
        use std::sync::atomic::Ordering;
        use std::time::{SystemTime, UNIX_EPOCH};

        std::fs::create_dir_all(&target_dir)
            .map_err(|e| format!("创建导出目录失败: {}", e))?;

        let seq = EXPORT_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let temp_path = target_dir.join(format!(
            ".qdrop-export-{}-{}-{}.part",
            std::process::id(),
            nanos,
            seq
        ));

        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
            .map_err(|e| format!("创建导出临时文件失败: {}", e))?;
        let _temp_guard = ExportTempGuard::new(temp_path.clone());

        let bytes = content.as_bytes();
        file.write_all(bytes)
            .map_err(|e| format!("写入导出内容失败: {}", e))?;
        file.flush()
            .map_err(|e| format!("刷新导出文件失败: {}", e))?;
        file.sync_all()
            .map_err(|e| format!("同步导出文件到磁盘失败: {}", e))?;
        drop(file);

        let (final_name, final_path) =
            commit_export_file_no_overwrite(&temp_path, &target_dir, &clean_name, &stem, &ext)?;

        Ok(ExportCollabResult {
            file_name: final_name,
            local_path: final_path.to_string_lossy().to_string(),
            size_bytes: bytes.len() as u64,
        })
    })
    .await
    .map_err(|e| format!("导出协作文档任务失败: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::{commit_export_file_no_overwrite, validate_collab_export_name};

    #[test]
    fn test_validate_collab_export_name_security_and_valid() {
        assert!(validate_collab_export_name("C:evil.md").is_err());
        assert!(validate_collab_export_name("CON.md").is_err());
        assert!(validate_collab_export_name("nul.txt").is_err());
        assert!(validate_collab_export_name("a:b.md").is_err());
        assert!(validate_collab_export_name("CON.extra.md").is_err());
        assert!(validate_collab_export_name("lpt1.txt").is_err());
        assert!(validate_collab_export_name("note .md").is_err());
        assert!(validate_collab_export_name("note.md ").is_err());
        assert!(validate_collab_export_name("note.md.").is_err());
        assert!(validate_collab_export_name("a<b.md").is_err());
        assert!(validate_collab_export_name("a>b.md").is_err());
        assert!(validate_collab_export_name("a\"b.md").is_err());
        assert!(validate_collab_export_name("a|b.md").is_err());
        assert!(validate_collab_export_name("a?b.md").is_err());
        assert!(validate_collab_export_name("a*b.md").is_err());

        let (clean_md, stem_md, ext_md) =
            validate_collab_export_name("协作文档.md").expect("正常 .md 应放行");
        assert_eq!(clean_md, "协作文档.md");
        assert_eq!(stem_md, "协作文档");
        assert_eq!(ext_md, "md");

        let (clean_txt, stem_txt, ext_txt) =
            validate_collab_export_name("notes-2026.txt").expect("正常 .txt 应放行");
        assert_eq!(clean_txt, "notes-2026.txt");
        assert_eq!(stem_txt, "notes-2026");
        assert_eq!(ext_txt, "txt");
    }

    #[test]
    fn test_commit_export_file_no_overwrite_increments_suffix() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "qdrop-export-test-{}-{}",
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).expect("创建测试目录失败");

        let original_path = dir.join("note.md");
        std::fs::write(&original_path, "original").expect("写入原始文件失败");

        let temp_path = dir.join(".qdrop-export-test.part");
        std::fs::write(&temp_path, "new-content").expect("写入临时文件失败");

        let (final_name, final_path) =
            commit_export_file_no_overwrite(&temp_path, &dir, "note.md", "note", "md")
                .expect("同名导出应递增序号成功");

        assert_eq!(final_name, "note (1).md");
        assert_eq!(final_path, dir.join("note (1).md"));
        assert_eq!(
            std::fs::read_to_string(&original_path).expect("读取原文件失败"),
            "original"
        );
        assert_eq!(
            std::fs::read_to_string(&final_path).expect("读取新文件失败"),
            "new-content"
        );
        assert!(temp_path.exists(), "临时文件应保留给 ExportTempGuard 清理");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
