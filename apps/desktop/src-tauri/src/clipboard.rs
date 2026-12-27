//! 跨平台系统剪贴板桥接（基于纯 Rust `arboard`，支持文本与截图 PNG 落盘投送）。

use std::path::PathBuf;

use arboard::Clipboard;
use image::RgbaImage;
use qdrop_core::types::{AddTextRequest, RoomItem};
use qdrop_core::QDropEngine;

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
pub async fn read_clipboard_and_push(engine: &QDropEngine) -> Result<RoomItem, String> {
    let engine_cloned = engine.clone();
    tauri::async_runtime::spawn_blocking(move || read_clipboard_and_push_sync(&engine_cloned))
        .await
        .map_err(|e| format!("剪贴板任务执行失败: {}", e))?
}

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

        let (_final_name, file_path) =
            qdrop_core::allocate_unique_timestamped_path(&target_dir, "clipboard.png");
        rgba.save_with_format(&file_path, image::ImageFormat::Png)
            .map_err(|e| format!("保存剪贴板截图 PNG 失败: {}", e))?;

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

    unsafe {
        if OpenClipboard(0) == 0 {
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
