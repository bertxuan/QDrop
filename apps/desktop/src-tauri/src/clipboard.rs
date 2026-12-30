//! 跨平台系统剪贴板桥接（基于纯 Rust `arboard`，支持文本与截图 PNG 落盘投送）。

use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use arboard::Clipboard;
use image::RgbaImage;
use qdrop_core::types::{AddTextRequest, RoomItem};
use qdrop_core::QDropEngine;

/// 剪贴板推送正在执行时的可识别错误文案（用于防重入静默跳过）。
pub const CLIPBOARD_BUSY_ERR: &str = "剪贴板读取正在进行中，请稍候";

/// 全局防重入标记：避免按住热键或连点按钮/托盘导致并发重复落盘与推图。
static CLIPBOARD_PUSH_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

/// 临时截图文件递增序号（配合 PID 与纳秒时间戳确保同目录绝不冲突）。
static CLIP_TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 当前是否有剪贴板读取/投送任务正在执行。
pub fn is_push_in_flight() -> bool {
    CLIPBOARD_PUSH_IN_FLIGHT.load(Ordering::SeqCst)
}

/// 判断错误是否来自防重入保护。
pub fn is_busy_error(err: &str) -> bool {
    err == CLIPBOARD_BUSY_ERR
}

/// 剪贴板推送任务防重入 RAII 守卫，确保任意提前返回或 panic 都会复位 `CLIPBOARD_PUSH_IN_FLIGHT`。
struct ClipboardPushGuard;

impl Drop for ClipboardPushGuard {
    fn drop(&mut self) {
        CLIPBOARD_PUSH_IN_FLIGHT.store(false, Ordering::SeqCst);
    }
}

/// 剪贴板临时 PNG 文件 RAII 守卫：在原子 `rename` 成功前出错退出时自动清理 `.part` 文件。
struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// 写入纯文本到系统剪贴板。
pub fn write_text(text: &str) -> Result<(), String> {
    let mut clipboard =
        Clipboard::new().map_err(|e| format!("初始化系统剪贴板失败: {}", e))?;
    clipboard
        .set_text(text.to_string())
        .map_err(|e| format!("写入系统剪贴板失败: {}", e))?;
    Ok(())
}

/// 读取系统剪贴板（优先文本，其次截图图片保存为 PNG）并推送到 QDrop 房间。
/// 内置全局 `AtomicBool` + RAII Guard 防重入保护：上一次读取落盘未完成时立即跳过。
pub async fn read_clipboard_and_push(engine: &QDropEngine) -> Result<RoomItem, String> {
    if CLIPBOARD_PUSH_IN_FLIGHT
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(CLIPBOARD_BUSY_ERR.to_string());
    }
    let guard = ClipboardPushGuard;
    let engine_cloned = engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        read_clipboard_and_push_sync(&engine_cloned)
    })
    .await
    .map_err(|e| format!("剪贴板任务执行失败: {}", e))?
}

/// 同步读取系统剪贴板并按优先级投送：`CF_HDROP` 本地文件（仅 Windows）→ 非空文本 → RGBA 截图原子落盘 PNG。
fn read_clipboard_and_push_sync(engine: &QDropEngine) -> Result<RoomItem, String> {
    // 0. Windows 资源管理器 Ctrl+C 复制的本地文件（CF_HDROP）优先直接推送
    #[cfg(target_os = "windows")]
    if let Some(paths) = read_clipboard_files_win() {
        let added = engine
            .add_local_files(paths, None, None)
            .map_err(|e| format!("推送剪贴板文件失败: {}", e))?;
        let total = added.len();
        if let Some(mut first) = added.into_iter().next() {
            if total > 1 {
                first.title = format!("{} 等 {} 个文件", first.title, total);
            }
            return Ok(first);
        }
    }

    let mut clipboard =
        Clipboard::new().map_err(|e| format!("初始化系统剪贴板失败: {}", e))?;

    // 1. 优先读取非空文本
    if let Ok(text) = clipboard.get_text() {
        if !text.trim().is_empty() {
            let req = AddTextRequest {
                content: text,
                mime_type: Some("text/plain; charset=utf-8".to_string()),
                device_name: None,
                title: Some("剪贴板投送".to_string()),
                ttl_secs: None,
            };
            return engine
                .add_text_item(req, true, "host".to_string())
                .map_err(|e| format!("发布剪贴板文本失败: {}", e));
        }
    }

    // 2. 尝试读取剪贴板图片（例如 Win+Shift+S 截图），编码为 PNG 落盘并加入房间
    if let Ok(img_data) = clipboard.get_image() {
        let width = u32::try_from(img_data.width)
            .map_err(|_| "剪贴板图片宽度超出范围".to_string())?;
        let height = u32::try_from(img_data.height)
            .map_err(|_| "剪贴板图片高度超出范围".to_string())?;
        if width == 0 || height == 0 {
            return Err("剪贴板图片尺寸无效".to_string());
        }

        let rgba = RgbaImage::from_raw(width, height, img_data.bytes.into_owned())
            .ok_or_else(|| "剪贴板图片像素缓冲区无效".to_string())?;

        let target_dir = resolve_clip_dir(engine);
        std::fs::create_dir_all(&target_dir)
            .map_err(|e| format!("创建剪贴板图片保存目录失败: {}", e))?;

        let file_path = save_rgba_png_atomic(&target_dir, &rgba)?;

        let added = engine
            .add_local_files(vec![file_path], None, None)
            .map_err(|e| format!("推送剪贴板截图失败: {}", e))?;
        return added
            .into_iter()
            .next()
            .ok_or_else(|| "剪贴板截图未生成房间条目".to_string());
    }

    Err("剪贴板中没有可用的文件、文本或图片内容".to_string())
}

/// 生成同目录唯一临时截图文件名（`.qdrop-clip-{pid}-{nanos}-{seq}.part`），与正式下载文件隔离。
fn next_clip_temp_name() -> String {
    let seq = CLIP_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!(".qdrop-clip-{}-{}-{}.part", std::process::id(), nanos, seq)
}

/// 将截图 RGBA 像素先原子写入同目录 `.qdrop-clip-*.part` 临时文件，编码写盘成功后再 rename 为正式 PNG。
fn save_rgba_png_atomic(target_dir: &Path, rgba: &RgbaImage) -> Result<PathBuf, String> {
    let temp_path = target_dir.join(next_clip_temp_name());
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(|e| format!("创建剪贴板截图临时文件失败: {}", e))?;
    let mut temp_guard = TempFileGuard::new(temp_path.clone());

    let mut writer = BufWriter::new(file);
    rgba.write_to(&mut writer, image::ImageFormat::Png)
        .map_err(|e| format!("编码剪贴板截图 PNG 失败: {}", e))?;
    writer
        .flush()
        .map_err(|e| format!("刷新剪贴板截图临时文件失败: {}", e))?;
    let file: File = writer
        .into_inner()
        .map_err(|e| format!("完成剪贴板截图缓冲写入失败: {}", e))?;
    file.sync_all()
        .map_err(|e| format!("同步剪贴板截图临时文件落盘失败: {}", e))?;
    drop(file);

    let (_final_name, mut file_path) =
        qdrop_core::allocate_unique_timestamped_path(target_dir, "clipboard.png");
    if file_path.exists() {
        let (_retry_name, retry_path) =
            qdrop_core::allocate_unique_timestamped_path(target_dir, "clipboard.png");
        file_path = retry_path;
    }

    std::fs::rename(&temp_path, &file_path)
        .map_err(|e| format!("原子重命名剪贴板截图 PNG 失败: {}", e))?;
    temp_guard.disarm();
    Ok(file_path)
}

/// 通过 Win32 `CF_HDROP` 读取资源管理器 Ctrl+C 复制的本地文件路径列表。
/// 剪贴板被其他进程瞬时占锁时最多重试 3 次（间隔 25ms），并用 RAII `ClipboardGuard` 确保必调 `CloseClipboard`。
#[cfg(target_os = "windows")]
fn read_clipboard_files_win() -> Option<Vec<PathBuf>> {
    const CF_HDROP: u32 = 15;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd_new_owner: isize) -> i32;
        fn CloseClipboard() -> i32;
        fn GetClipboardData(format: u32) -> isize;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn DragQueryFileW(hdrop: isize, i_file: u32, lpsz_file: *mut u16, cch: u32) -> u32;
    }

    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    const MAX_OPEN_RETRIES: u32 = 3;
    const OPEN_RETRY_DELAY: Duration = Duration::from_millis(25);

    unsafe {
        let mut opened = false;
        for attempt in 0..=MAX_OPEN_RETRIES {
            if OpenClipboard(0) != 0 {
                opened = true;
                break;
            }
            if attempt < MAX_OPEN_RETRIES {
                std::thread::sleep(OPEN_RETRY_DELAY);
            }
        }
        if !opened {
            tracing::debug!(
                "OpenClipboard 重试 {} 次后仍失败，跳过本次 CF_HDROP 读取",
                MAX_OPEN_RETRIES
            );
            return None;
        }
        let _guard = ClipboardGuard;

        let hdrop = GetClipboardData(CF_HDROP);
        if hdrop == 0 {
            return None;
        }

        let count = DragQueryFileW(hdrop, u32::MAX, std::ptr::null_mut(), 0);
        if count == 0 {
            return None;
        }

        let mut paths = Vec::with_capacity(count as usize);
        for i in 0..count {
            let len = DragQueryFileW(hdrop, i, std::ptr::null_mut(), 0);
            if len == 0 {
                continue;
            }
            let mut buf = vec![0u16; (len + 1) as usize];
            let copied = DragQueryFileW(hdrop, i, buf.as_mut_ptr(), len + 1);
            if copied > 0 {
                let path = PathBuf::from(String::from_utf16_lossy(&buf[..copied as usize]));
                if path.exists() {
                    paths.push(path);
                }
            }
        }

        if paths.is_empty() {
            None
        } else {
            Some(paths)
        }
    }
}

/// 解析剪贴板截图落盘目录；若用户配置的接收目录不可写或创建失败，则安全回退到系统临时目录 `QDropClips`。
fn resolve_clip_dir(engine: &QDropEngine) -> PathBuf {
    let dir = engine.resolve_download_dir();
    if std::fs::create_dir_all(&dir).is_ok() {
        return dir;
    }
    tracing::warn!(
        "无法创建目标下载目录 {:?}，剪贴板截图回退至临时目录",
        dir
    );
    std::env::temp_dir().join("QDropClips")
}
