//! 文件名清洗、MIME 判定、XSS 主动内容拦截与通用安全工具。
//!
//! 安全契约：
//! - 所有进入磁盘路径或 `Content-Disposition` 的文件名必须先经 [`sanitize_file_name`] 清洗；
//! - 内联预览严格采用白名单，并前置 [`is_active_dangerous_type`] 阻断 HTML/SVG/XML/JS 同源执行；
//! - 令牌生成与比较分别使用 OS CSPRNG 与固定长度常量时间 XOR 累积。

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
use rand::rngs::OsRng;
use rand::RngCore;

use crate::types::ItemKind;

/// RFC 5987 `filename*` 编码字符集（保留 RFC 5987 attr-char）。
const RFC5987_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'%')
    .add(b'\'')
    .add(b'(')
    .add(b')')
    .add(b'*')
    .add(b',')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

/// Windows 保留设备名（主干大小写不敏感匹配：即便带扩展名如 `CON.txt` 也会被系统视为设备节点）。
const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

const MAX_FILE_NAME_CHARS: usize = 200;
const MAX_TIMESTAMPED_STEM_CHARS: usize = 80;

/// 生成指定字节数的 CSPRNG 十六进制随机令牌。
pub fn generate_token(bytes_len: usize) -> String {
    let mut buf = vec![0u8; bytes_len];
    OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

/// 生成短随机 ID（Base16，便于 URL 与日志阅读）。
pub fn generate_short_id() -> String {
    generate_token(8)
}

/// 常量时间字符串比较，避免针对令牌/PIN 内容逐字节短路的时序侧信道。
/// 注意：长度不等时提前返回，因此仅用于固定长度 CSPRNG 令牌或非保密长度的凭据校验。
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 从 `Cookie` 请求头中提取指定名称的值。
pub fn parse_cookie_value(cookie_header: &str, target: &str) -> Option<String> {
    for part in cookie_header.split(';') {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim() == target {
                let val = v.trim();
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

/// 清洗用户上传或 ZIP 打包使用的文件名：
/// - 剔除目录路径与 `..` 路径穿越段
/// - 去除控制字符及 Windows 非法字符 `< > : " / \ | ? *`
/// - 处理 Windows 保留设备名（`CON`、`PRN`、`NUL`、`COM1`...）
/// - 限制最大长度（保留扩展名）
pub fn sanitize_file_name(raw: &str) -> String {
    // 先将 Windows 反斜杠统一为 '/' 再逆序取末段，防御跨平台路径穿越（如 multipart 中的 `..\\..\\evil`）
    let normalized = raw.replace('\\', "/");
    let last_segment = normalized
        .split('/')
        .rev()
        .find(|seg| !seg.trim().is_empty() && seg.trim() != "." && seg.trim() != "..")
        .unwrap_or("file");

    let mut cleaned: String = last_segment
        .chars()
        .map(|ch| {
            if ch.is_control()
                || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            {
                '_'
            } else {
                ch
            }
        })
        .collect();

    // 去除首尾空白及 Windows 禁止的末尾句点
    cleaned = cleaned.trim().trim_end_matches('.').to_string();

    // 防止残余的 ".."
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        cleaned = "file".to_string();
    }

    // 拆分主干与扩展名，处理保留名与超长截断
    let (stem, ext) = split_stem_ext(&cleaned);
    let upper_stem = stem.to_ascii_uppercase();
    // 保留名前加下划线而非整体替换，既规避 Windows 设备节点陷阱又保留可读性
    let safe_stem = if WINDOWS_RESERVED_NAMES.contains(&upper_stem.as_str()) {
        format!("_{}", stem)
    } else {
        stem.to_string()
    };

    let result = if let Some(e) = ext {
        format!("{}.{}", safe_stem, e)
    } else {
        safe_stem
    };

    truncate_preserving_ext(&result, MAX_FILE_NAME_CHARS)
}

/// 将文件名拆分为主干与扩展名（忽略前导句点）。
pub fn split_stem_ext(name: &str) -> (&str, Option<&str>) {
    if let Some(pos) = name.rfind('.') {
        if pos > 0 && pos < name.len() - 1 {
            let ext = &name[pos + 1..];
            if ext.len() <= 16 && !ext.contains(' ') {
                return (&name[..pos], Some(ext));
            }
        }
    }
    (name, None)
}

/// 获取小写无点扩展名。
pub fn extension_of(file_name: &str) -> Option<String> {
    let (_, ext) = split_stem_ext(file_name);
    ext.map(|e| e.to_ascii_lowercase())
}

fn truncate_preserving_ext(name: &str, max_chars: usize) -> String {
    if name.chars().count() <= max_chars {
        return name.to_string();
    }
    let (stem, ext) = split_stem_ext(name);
    if let Some(e) = ext {
        let ext_len = e.chars().count() + 1;
        let allow_stem = max_chars.saturating_sub(ext_len).max(1);
        let truncated_stem: String = stem.chars().take(allow_stem).collect();
        format!("{}.{}", truncated_stem, e)
    } else {
        name.chars().take(max_chars).collect()
    }
}

/// 在不区分大小写的情况下对文件名去重：`a.png` → `a (1).png` → `a (2).png`。
pub fn dedupe_name(desired: &str, existing_lower: &mut HashSet<String>) -> String {
    let sanitized = sanitize_file_name(desired);
    let lower = sanitized.to_ascii_lowercase();
    if existing_lower.insert(lower) {
        return sanitized;
    }

    let (stem, ext) = split_stem_ext(&sanitized);
    for idx in 1..=100_000usize {
        let candidate = match ext {
            Some(e) => format!("{} ({}).{}", stem, idx, e),
            None => format!("{} ({})", stem, idx),
        };
        let key = candidate.to_ascii_lowercase();
        if existing_lower.insert(key) {
            return candidate;
        }
    }
    let fallback = format!("{}_{}", generate_short_id(), sanitized);
    existing_lower.insert(fallback.to_ascii_lowercase());
    fallback
}

/// 根据文件名与可选提示推断准确 MIME（覆盖 `.apk/.ipa/.hap/.hsp/.app`）。
pub fn detect_mime(file_name: &str, hint: Option<&str>) -> String {
    if let Some(ext) = extension_of(file_name) {
        match ext.as_str() {
            "apk" => return "application/vnd.android.package-archive".to_string(),
            "ipa" => return "application/octet-stream".to_string(),
            "hap" => return "application/vnd.harmonyos.hap".to_string(),
            "hsp" => return "application/vnd.harmonyos.hsp".to_string(),
            "app" => return "application/octet-stream".to_string(),
            "md" | "markdown" => return "text/markdown; charset=utf-8".to_string(),
            "txt" | "log" => return "text/plain; charset=utf-8".to_string(),
            "json" => return "application/json; charset=utf-8".to_string(),
            "csv" => return "text/csv; charset=utf-8".to_string(),
            "jpg" | "jpeg" | "jfif" | "pjpeg" | "pjp" => return "image/jpeg".to_string(),
            "png" => return "image/png".to_string(),
            "gif" => return "image/gif".to_string(),
            "bmp" => return "image/bmp".to_string(),
            "webp" => return "image/webp".to_string(),
            "heic" => return "image/heic".to_string(),
            "heif" => return "image/heif".to_string(),
            "avif" => return "image/avif".to_string(),
            "ico" => return "image/x-icon".to_string(),
            "tif" | "tiff" => return "image/tiff".to_string(),
            "svg" | "svgz" => return "image/svg+xml".to_string(),
            "mp4" | "m4v" => return "video/mp4".to_string(),
            "mov" => return "video/quicktime".to_string(),
            "mkv" => return "video/x-matroska".to_string(),
            "webm" => return "video/webm".to_string(),
            "mp3" => return "audio/mpeg".to_string(),
            "m4a" => return "audio/mp4".to_string(),
            "flac" => return "audio/flac".to_string(),
            "wav" => return "audio/wav".to_string(),
            "ogg" => return "audio/ogg".to_string(),
            "pdf" => return "application/pdf".to_string(),
            "html" | "htm" => return "text/html; charset=utf-8".to_string(),
            _ => {}
        }
    }

    if let Some(h) = hint {
        let trimmed = h.trim();
        if !trimmed.is_empty() && trimmed != "application/octet-stream" {
            return trimmed.to_string();
        }
    }

    mime_guess::from_path(file_name)
        .first_or_octet_stream()
        .essence_str()
        .to_string()
}

/// 判断文件对应的房间条目类别。
pub fn classify_item_kind(file_name: &str, mime: &str) -> ItemKind {
    if let Some(ext) = extension_of(file_name) {
        if matches!(ext.as_str(), "apk" | "ipa" | "hap" | "hsp" | "app" | "msi" | "dmg" | "exe") {
            return ItemKind::Package;
        }
        if matches!(
            ext.as_str(),
            "jpg" | "jpeg" | "jfif" | "pjpeg" | "pjp" | "png" | "gif" | "webp" | "bmp" | "svg"
                | "svgz" | "heic" | "heif" | "avif" | "ico" | "tif" | "tiff"
        ) {
            return ItemKind::Image;
        }
        if matches!(
            ext.as_str(),
            "mp4" | "mov" | "mkv" | "webm" | "avi" | "m4v" | "flv"
        ) {
            return ItemKind::Video;
        }
        if matches!(
            ext.as_str(),
            "mp3" | "wav" | "flac" | "m4a" | "aac" | "ogg" | "opus"
        ) {
            return ItemKind::Audio;
        }
    }

    let m = mime.to_ascii_lowercase();
    if m.starts_with("image/") {
        ItemKind::Image
    } else if m.starts_with("video/") {
        ItemKind::Video
    } else if m.starts_with("audio/") {
        ItemKind::Audio
    } else {
        ItemKind::File
    }
}

/// 判断是否为纯 Rust `image` 库可生成缩略图的位图格式。
pub fn is_thumbnailable_image(file_name: &str, mime: &str) -> bool {
    if let Some(ext) = extension_of(file_name) {
        if matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp") {
            return true;
        }
    }
    matches!(
        mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase().as_str(),
        "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/bmp"
    )
}

/// 判断 MIME/扩展名是否可能在浏览器同源上下文执行脚本（XSS 风险）。
/// 按扩展名与 MIME 双重拦截：即使上传方伪造 `application/octet-stream`，`.svg`/`.html` 等仍会被阻断。
pub fn is_active_dangerous_type(file_name: &str, mime: &str) -> bool {
    if let Some(ext) = extension_of(file_name) {
        if matches!(
            ext.as_str(),
            "html" | "htm" | "xhtml" | "svg" | "svgz" | "xml" | "xsl" | "xslt" | "mathml"
                | "js" | "mjs" | "cjs" | "swf" | "mht" | "mhtml"
        ) {
            return true;
        }
    }
    let essence = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    essence.ends_with("+xml")
        || essence.contains("html")
        || essence.contains("xml")
        || essence.contains("xsl")
        || essence.contains("script")
        || essence == "multipart/x-mixed-replace"
}

/// 判断文件是否支持浏览器安全内联预览。
/// 采用「危险类型前置黑名单 + 安全格式显式白名单」策略，未知扩展名/MIME 一律退回下载。
pub fn is_inline_previewable(file_name: &str, mime: &str) -> bool {
    if is_active_dangerous_type(file_name, mime) {
        return false;
    }
    let essence = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if essence.starts_with("image/")
        || essence.starts_with("video/")
        || essence.starts_with("audio/")
        || essence == "application/pdf"
        || essence == "text/plain"
        || essence == "text/markdown"
        || essence == "text/csv"
        || essence == "application/json"
    {
        return true;
    }
    if let Some(ext) = extension_of(file_name) {
        return matches!(
            ext.as_str(),
            "jpg" | "jpeg" | "jfif" | "pjpeg" | "pjp" | "png" | "gif" | "webp" | "bmp" | "heic"
                | "heif" | "avif" | "ico" | "tif" | "tiff"
                | "txt" | "md" | "markdown" | "json" | "yaml" | "yml" | "toml" | "ini" | "log"
                | "csv" | "rs" | "ts" | "tsx" | "kt" | "java" | "py" | "ets" | "c" | "cpp" | "h"
                | "go" | "css" | "sh" | "ps1" | "sql"
        );
    }
    false
}

/// 构造兼容 iOS Safari 与 RFC 5987 的双 `filename` `Content-Disposition` 头。
/// - ASCII fallback 剥离引号、反斜杠、分号与控制字符，兼容旧客户端并防响应头注入；
/// - `filename*=UTF-8''...` 完整保留 Unicode 文件名。
pub fn build_content_disposition(disposition: &str, file_name: &str) -> String {
    let safe_name = sanitize_file_name(file_name);
    let ascii_fallback: String = safe_name
        .chars()
        .map(|c| {
            if c.is_ascii() && !c.is_control() && c != '"' && c != '\\' && c != ';' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let fallback = if ascii_fallback.trim().is_empty() {
        "file".to_string()
    } else {
        ascii_fallback
    };
    let encoded = utf8_percent_encode(&safe_name, RFC5987_ENCODE_SET).to_string();
    format!(
        "{}; filename=\"{}\"; filename*=UTF-8''{}",
        disposition, fallback, encoded
    )
}

/// 判断文本是否为独立 HTTP/HTTPS URL。
pub fn looks_like_url(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_whitespace()) {
        return false;
    }
    (trimmed.starts_with("http://") || trimmed.starts_with("https://")) && trimmed.len() > 8
}

/// 生成文本条目默认标题（截取首行前 48 字符）。
pub fn text_preview_title(content: &str, max_chars: usize) -> String {
    let first_line = content
        .lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .unwrap_or("文本片段");
    if first_line.chars().count() > max_chars {
        let mut s: String = first_line.chars().take(max_chars).collect();
        s.push('…');
        s
    } else {
        first_line.to_string()
    }
}

/// 获取当前 Unix 毫秒时间戳。
pub fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 返回本地时间 17 位毫秒时间戳前缀（`YYYYMMDDHHmmssSSS`）。
pub fn local_timestamp_millis_prefix() -> String {
    chrono::Local::now().format("%Y%m%d%H%M%S%3f").to_string()
}

/// 对原文件名做安全清洗并拆分主干与可选扩展名（主干最多 80 个 Unicode 字符）。
fn sanitize_stem_and_ext(original_name: &str) -> (String, Option<String>) {
    let safe = sanitize_file_name(original_name);
    let (raw_stem, raw_ext) = split_stem_ext(&safe);
    let cleaned_stem = raw_stem.trim().trim_matches('.').trim();
    let stem = if cleaned_stem.is_empty() || cleaned_stem == "." || cleaned_stem == ".." {
        "file".to_string()
    } else {
        let truncated: String = cleaned_stem
            .chars()
            .take(MAX_TIMESTAMPED_STEM_CHARS)
            .collect();
        let trimmed = truncated.trim().trim_end_matches('.');
        if trimmed.is_empty() {
            "file".to_string()
        } else {
            trimmed.to_string()
        }
    };
    let ext = raw_ext
        .map(|e| e.trim().trim_matches('.').to_string())
        .filter(|e| !e.is_empty());
    (stem, ext)
}

/// 生成以本地 17 位毫秒时间戳开头的安全文件名：
/// `{YYYYMMDDHHmmssSSS}_{stem}.{ext}`（无扩展名则 `{YYYYMMDDHHmmssSSS}_{stem}`）。
pub fn build_timestamped_filename(original_name: &str) -> String {
    let ts = local_timestamp_millis_prefix();
    build_timestamped_filename_with_ts(&ts, original_name)
}

/// 使用指定时间戳前缀构造安全文件名（供冲突递增及单元测试复用）。
pub fn build_timestamped_filename_with_ts(ts: &str, original_name: &str) -> String {
    let (stem, ext) = sanitize_stem_and_ext(original_name);
    match ext {
        Some(e) => format!("{}_{}.{}", ts, stem, e),
        None => format!("{}_{}", ts, stem),
    }
}

/// 在目标目录中分配不冲突的本地毫秒级时间戳文件名与完整路径。
/// 若同毫秒同名文件已存在，自动递增追加 `_2`、`_3`... 避免覆盖。
pub fn allocate_unique_timestamped_path(dir: &Path, original_name: &str) -> (String, PathBuf) {
    let ts = local_timestamp_millis_prefix();
    allocate_unique_timestamped_path_with_ts(dir, &ts, original_name)
}

/// 使用指定时间戳前缀在目标目录中分配不冲突的文件名与完整路径。
/// 注意：此处的 `exists()` 仅用于预判碰撞减少重试，并发写入防覆盖由 `server::commit_part_file_no_overwrite` 的原子 `hard_link` 兜底。
pub fn allocate_unique_timestamped_path_with_ts(
    dir: &Path,
    ts: &str,
    original_name: &str,
) -> (String, PathBuf) {
    let (stem, ext) = sanitize_stem_and_ext(original_name);
    let first_name = match &ext {
        Some(e) => format!("{}_{}.{}", ts, stem, e),
        None => format!("{}_{}", ts, stem),
    };
    let first_path = dir.join(&first_name);
    if !first_path.exists() {
        return (first_name, first_path);
    }

    for idx in 2..=100_000usize {
        let candidate = match &ext {
            Some(e) => format!("{}_{}_{}.{}", ts, stem, idx, e),
            None => format!("{}_{}_{}", ts, stem, idx),
        };
        let path = dir.join(&candidate);
        if !path.exists() {
            return (candidate, path);
        }
    }

    let fallback_name = match &ext {
        Some(e) => format!("{}_{}_{}.{}", ts, stem, generate_short_id(), e),
        None => format!("{}_{}_{}", ts, stem, generate_short_id()),
    };
    let fallback_path = dir.join(&fallback_name);
    (fallback_name, fallback_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_image_mimes_and_inline_previewable() {
        let cases = [
            ("photo.jpg", "image/jpeg"),
            ("photo.JPEG", "image/jpeg"),
            ("photo.jfif", "image/jpeg"),
            ("pic.png", "image/png"),
            ("anim.webp", "image/webp"),
            ("meme.gif", "image/gif"),
            ("raw.bmp", "image/bmp"),
            ("ios.heic", "image/heic"),
            ("ios.heif", "image/heif"),
            ("next.avif", "image/avif"),
            ("favicon.ico", "image/x-icon"),
            ("scan.tif", "image/tiff"),
            ("scan.tiff", "image/tiff"),
        ];

        for (name, expected_mime) in cases {
            assert_eq!(
                detect_mime(name, None),
                expected_mime,
                "unexpected mime for {}",
                name
            );
            assert_eq!(
                detect_mime(name, Some("application/octet-stream")),
                expected_mime,
                "should override octet-stream hint for {}",
                name
            );
            assert_eq!(
                classify_item_kind(name, "application/octet-stream"),
                ItemKind::Image,
                "should classify {} as image",
                name
            );
            assert!(
                is_inline_previewable(name, expected_mime),
                "{} should be inline previewable",
                name
            );
            assert!(
                is_inline_previewable(name, "application/octet-stream"),
                "{} should remain inline previewable even with fallback mime",
                name
            );
            assert!(
                !is_active_dangerous_type(name, expected_mime),
                "{} must not be marked dangerous",
                name
            );
        }
    }

    #[test]
    fn test_svg_stays_non_inline_for_xss_safety() {
        for name in ["vector.svg", "vector.SVG", "vector.svgz"] {
            assert_eq!(detect_mime(name, None), "image/svg+xml");
            assert!(is_active_dangerous_type(name, "image/svg+xml"));
            assert!(!is_inline_previewable(name, "image/svg+xml"));
            assert!(!is_inline_previewable(name, "application/octet-stream"));
        }
    }
}
