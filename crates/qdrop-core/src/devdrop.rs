//! DevDrop：安装包元数据解析、adb/hdc 设备探测、一键推装与 Build Watcher。
//!
//! 严格纯 Rust 实现（解析 `.hap`/`.hsp`/`.app`/`.ipa`/`.apk` 失败均优雅降级，永不 panic）。

use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::Value;
use tokio::process::Command;
use tokio::sync::mpsc;

use crate::sanitize::{extension_of, now_millis};
use crate::types::{
    AdbHdcDevice, DevInstallRequest, DevToolKind, DevicePlatform, InstallResult, PackageKind,
    PackageMeta, WatchedFolder,
};
use crate::QDropError;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 根据文件扩展名识别安装包元数据（失败优雅降级为平台 + 扩展名）。
pub fn inspect_package(path: &Path) -> Option<PackageMeta> {
    let file_name = path.file_name()?.to_string_lossy().to_string();
    inspect_package_with_name(path, &file_name)
}

/// 基于指定的逻辑文件名识别安装包元数据（兼容内部 UUID 存储键，失败优雅降级）。
pub fn inspect_package_with_name(path: &Path, display_name: &str) -> Option<PackageMeta> {
    let ext = extension_of(display_name)?;

    let (kind, default_platform) = match ext.as_str() {
        "apk" => (PackageKind::Apk, DevicePlatform::Android),
        "ipa" => (PackageKind::Ipa, DevicePlatform::Ios),
        "hap" => (PackageKind::Hap, DevicePlatform::HarmonyOs),
        "hsp" => (PackageKind::Hsp, DevicePlatform::HarmonyOs),
        "app" => (PackageKind::App, DevicePlatform::HarmonyOs),
        _ => return None,
    };

    let fallback = PackageMeta {
        kind,
        package_name: None,
        app_name: Path::new(display_name)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string()),
        version_name: None,
        version_code: None,
        target_platform: default_platform,
    };

    let parsed = match kind {
        PackageKind::Hap | PackageKind::Hsp => parse_harmony_package(path, kind),
        PackageKind::App => parse_app_bundle(path, display_name),
        PackageKind::Ipa => parse_ipa_package(path),
        PackageKind::Apk => parse_apk_package(path, display_name),
        PackageKind::Other => None,
    };

    Some(parsed.unwrap_or(fallback))
}

/// 解析鸿蒙 `.hap` / `.hsp` 包内 `module.json`（Stage）或 `config.json`（FA）。
fn parse_harmony_package(path: &Path, kind: PackageKind) -> Option<PackageMeta> {
    let file = std::fs::File::open(path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;

    // 优先 Stage 模型 module.json
    if let Ok(entry) = archive.by_name("module.json") {
        let mut buf = String::new();
        if entry.take(2 * 1024 * 1024).read_to_string(&mut buf).is_ok() {
            if let Some(meta) = parse_harmony_module_json(&buf, kind) {
                return Some(meta);
            }
        }
    }

    // 兼容 FA 模型 config.json
    if let Ok(entry) = archive.by_name("config.json") {
        let mut buf = String::new();
        if entry.take(2 * 1024 * 1024).read_to_string(&mut buf).is_ok() {
            if let Some(meta) = parse_harmony_config_json(&buf, kind) {
                return Some(meta);
            }
        }
    }

    None
}

fn parse_harmony_module_json(json_str: &str, kind: PackageKind) -> Option<PackageMeta> {
    let val: Value = serde_json::from_str(json_str).ok()?;
    let app = val.get("app")?;
    let bundle_name = app
        .get("bundleName")
        .and_then(Value::as_str)
        .map(str::to_string);
    let version_name = app
        .get("versionName")
        .and_then(Value::as_str)
        .map(str::to_string);
    let version_code = app.get("versionCode").and_then(|v| {
        if let Some(n) = v.as_i64() {
            Some(n.to_string())
        } else {
            v.as_str().map(str::to_string)
        }
    });
    let app_name = app
        .get("label")
        .and_then(Value::as_str)
        .filter(|s| !s.starts_with("$string:"))
        .map(str::to_string)
        .or_else(|| {
            val.get("module")
                .and_then(|m| m.get("name"))
                .and_then(Value::as_str)
                .map(str::to_string)
        });

    Some(PackageMeta {
        kind,
        package_name: bundle_name,
        app_name,
        version_name,
        version_code,
        target_platform: DevicePlatform::HarmonyOs,
    })
}

fn parse_harmony_config_json(json_str: &str, kind: PackageKind) -> Option<PackageMeta> {
    let val: Value = serde_json::from_str(json_str).ok()?;
    let app = val.get("app")?;
    let bundle_name = app
        .get("bundleName")
        .and_then(Value::as_str)
        .map(str::to_string);
    let version = app.get("version");
    let version_name = version
        .and_then(|v| v.get("name"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let version_code = version.and_then(|v| v.get("code")).and_then(|c| {
        if let Some(n) = c.as_i64() {
            Some(n.to_string())
        } else {
            c.as_str().map(str::to_string)
        }
    });
    let app_name = val
        .get("module")
        .and_then(|m| m.get("name"))
        .and_then(Value::as_str)
        .map(str::to_string);

    Some(PackageMeta {
        kind,
        package_name: bundle_name,
        app_name,
        version_name,
        version_code,
        target_platform: DevicePlatform::HarmonyOs,
    })
}

/// 解析鸿蒙 `.app` App Pack（`pack.info` 或内嵌 `.hap`）。
fn parse_app_bundle(path: &Path, display_name: &str) -> Option<PackageMeta> {
    let file = std::fs::File::open(path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let fallback_app_name = Path::new(display_name)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string());

    if let Ok(entry) = archive.by_name("pack.info") {
        let mut buf = String::new();
        if entry.take(2 * 1024 * 1024).read_to_string(&mut buf).is_ok() {
            if let Ok(val) = serde_json::from_str::<Value>(&buf) {
                let app = val.get("summary").and_then(|s| s.get("app"));
                if let Some(app_obj) = app {
                    let bundle_name = app_obj
                        .get("bundleName")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let ver = app_obj.get("version");
                    let version_name = ver
                        .and_then(|v| v.get("name"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let version_code = ver.and_then(|v| v.get("code")).and_then(|c| {
                        c.as_i64()
                            .map(|n| n.to_string())
                            .or_else(|| c.as_str().map(str::to_string))
                    });
                    return Some(PackageMeta {
                        kind: PackageKind::App,
                        package_name: bundle_name,
                        app_name: fallback_app_name,
                        version_name,
                        version_code,
                        target_platform: DevicePlatform::HarmonyOs,
                    });
                }
            }
        }
    }

    // 尝试内嵌的第一个 .hap
    let hap_name = (0..archive.len())
        .filter_map(|i| archive.by_index(i).ok().map(|e| e.name().to_string()))
        .find(|n| n.to_ascii_lowercase().ends_with(".hap"));

    if let Some(name) = hap_name {
        let hap_entry = archive.by_name(&name).ok()?;
        let mut hap_bytes = Vec::new();
        hap_entry
            .take(64 * 1024 * 1024)
            .read_to_end(&mut hap_bytes)
            .ok()?;
        let mut inner = zip::ZipArchive::new(Cursor::new(hap_bytes)).ok()?;
        let mut buf = String::new();
        let read_ok = match inner.by_name("module.json") {
            Ok(mod_entry) => mod_entry.take(2 * 1024 * 1024).read_to_string(&mut buf).is_ok(),
            Err(_) => false,
        };
        if read_ok {
            return parse_harmony_module_json(&buf, PackageKind::App).map(|mut m| {
                if m.app_name.is_none() {
                    m.app_name = fallback_app_name;
                }
                m
            });
        }
    }

    None
}

/// 解析 iOS `.ipa` 内 `Payload/*.app/Info.plist`。
fn parse_ipa_package(path: &Path) -> Option<PackageMeta> {
    let file = std::fs::File::open(path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;

    let plist_name = (0..archive.len())
        .filter_map(|i| archive.by_index(i).ok().map(|e| e.name().to_string()))
        .find(|name| {
            let parts: Vec<&str> = name.split('/').collect();
            parts.len() == 3
                && parts[0] == "Payload"
                && parts[1].ends_with(".app")
                && parts[2] == "Info.plist"
        })?;

    let entry = archive.by_name(&plist_name).ok()?;
    let mut bytes = Vec::new();
    entry
        .take(2 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .ok()?;

    let val: plist::Value = plist::from_reader(Cursor::new(bytes)).ok()?;
    let dict = val.as_dictionary()?;

    let package_name = dict
        .get("CFBundleIdentifier")
        .and_then(|v| v.as_string())
        .map(str::to_string);
    let app_name = dict
        .get("CFBundleDisplayName")
        .or_else(|| dict.get("CFBundleName"))
        .and_then(|v| v.as_string())
        .map(str::to_string);
    let version_name = dict
        .get("CFBundleShortVersionString")
        .and_then(|v| v.as_string())
        .map(str::to_string);
    let version_code = dict
        .get("CFBundleVersion")
        .and_then(|v| v.as_string())
        .map(str::to_string);

    Some(PackageMeta {
        kind: PackageKind::Ipa,
        package_name,
        app_name,
        version_name,
        version_code,
        target_platform: DevicePlatform::Ios,
    })
}

/// 尽力解析 Android `.apk` 中 `AndroidManifest.xml`（二进制 AXML，失败即优雅降级）。
fn parse_apk_package(path: &Path, display_name: &str) -> Option<PackageMeta> {
    let file = std::fs::File::open(path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let entry = archive.by_name("AndroidManifest.xml").ok()?;
    let mut bytes = Vec::new();
    entry
        .take(4 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .ok()?;

    let (package_name, version_name, version_code) = parse_axml_manifest_attrs(&bytes)?;
    Some(PackageMeta {
        kind: PackageKind::Apk,
        package_name,
        app_name: Path::new(display_name)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string()),
        version_name,
        version_code,
        target_platform: DevicePlatform::Android,
    })
}

/// 轻量安全解析 Android 二进制 XML 的 `<manifest>` 属性。
fn parse_axml_manifest_attrs(data: &[u8]) -> Option<(Option<String>, Option<String>, Option<String>)> {
    if data.len() < 8 {
        return None;
    }
    let root_type = u16::from_le_bytes([data[0], data[1]]);
    if root_type != 0x0003 {
        return None;
    }

    let mut pos = u16::from_le_bytes([data[2], data[3]]) as usize;
    let mut strings: Vec<String> = Vec::new();

    while pos + 8 <= data.len() {
        let chunk_type = u16::from_le_bytes([data[pos], data[pos + 1]]);
        let header_size = u16::from_le_bytes([data[pos + 2], data[pos + 3]]) as usize;
        let chunk_size = u32::from_le_bytes([
            data[pos + 4],
            data[pos + 5],
            data[pos + 6],
            data[pos + 7],
        ]) as usize;

        if chunk_size < 8 || pos.checked_add(chunk_size)? > data.len() {
            break;
        }

        if chunk_type == 0x0001 {
            // String Pool
            strings = parse_axml_string_pool(&data[pos..pos + chunk_size]).unwrap_or_default();
        } else if chunk_type == 0x0102 && header_size >= 16 && pos + 36 <= data.len() {
            // Start Element
            let name_idx = read_u32_le(data, pos + 20)? as usize;
            let elem_name = strings.get(name_idx).map(String::as_str).unwrap_or("");
            if elem_name == "manifest" {
                let attr_start = read_u16_le(data, pos + 24)? as usize;
                let attr_size = read_u16_le(data, pos + 26)? as usize;
                let attr_count = read_u16_le(data, pos + 28)? as usize;

                let mut pkg: Option<String> = None;
                let mut ver_name: Option<String> = None;
                let mut ver_code: Option<String> = None;

                if attr_size >= 20 {
                    let attrs_base = pos + 16 + attr_start;
                    for i in 0..attr_count {
                        let off = attrs_base + i * attr_size;
                        if off + 20 > pos + chunk_size {
                            break;
                        }
                        let aname_idx = read_u32_le(data, off + 4)? as usize;
                        let raw_val_idx = read_u32_le(data, off + 8)?;
                        let val_type = data[off + 15];
                        let val_data = read_u32_le(data, off + 16)?;

                        let aname = strings.get(aname_idx).map(String::as_str).unwrap_or("");
                        let str_val = if raw_val_idx != u32::MAX {
                            strings.get(raw_val_idx as usize).cloned()
                        } else if val_type == 0x03 {
                            strings.get(val_data as usize).cloned()
                        } else {
                            None
                        };

                        match aname {
                            "package" => pkg = str_val,
                            "versionName" => ver_name = str_val,
                            "versionCode" => {
                                ver_code = str_val.or_else(|| {
                                    if val_type == 0x10 || val_type == 0x11 {
                                        Some(val_data.to_string())
                                    } else {
                                        None
                                    }
                                });
                            }
                            _ => {}
                        }
                    }
                }
                return Some((pkg, ver_name, ver_code));
            }
        }

        pos += chunk_size;
    }

    None
}

fn parse_axml_string_pool(chunk: &[u8]) -> Option<Vec<String>> {
    if chunk.len() < 28 {
        return None;
    }
    let string_count = read_u32_le(chunk, 8)? as usize;
    let flags = read_u32_le(chunk, 16)?;
    let strings_start = read_u32_le(chunk, 20)? as usize;
    let is_utf8 = (flags & (1 << 8)) != 0;

    if string_count > 100_000 {
        return None;
    }

    let mut out = Vec::with_capacity(string_count);
    for i in 0..string_count {
        let off_pos = 28 + i * 4;
        let rel = read_u32_le(chunk, off_pos)? as usize;
        let s_pos = strings_start.checked_add(rel)?;
        if s_pos >= chunk.len() {
            out.push(String::new());
            continue;
        }
        if is_utf8 {
            let (_, next) = read_utf8_len(chunk, s_pos)?;
            let (byte_len, start) = read_utf8_len(chunk, next)?;
            let end = start.checked_add(byte_len)?.min(chunk.len());
            out.push(String::from_utf8_lossy(&chunk[start..end]).to_string());
        } else {
            let (char_len, start) = read_utf16_len(chunk, s_pos)?;
            let byte_len = char_len.checked_mul(2)?;
            let end = start.checked_add(byte_len)?.min(chunk.len());
            let u16s: Vec<u16> = chunk[start..end]
                .chunks_exact(2)
                .map(|b| u16::from_le_bytes([b[0], b[1]]))
                .collect();
            out.push(String::from_utf16_lossy(&u16s));
        }
    }
    Some(out)
}

fn read_u16_le(data: &[u8], off: usize) -> Option<u16> {
    if off + 2 > data.len() {
        return None;
    }
    Some(u16::from_le_bytes([data[off], data[off + 1]]))
}

fn read_u32_le(data: &[u8], off: usize) -> Option<u32> {
    if off + 4 > data.len() {
        return None;
    }
    Some(u32::from_le_bytes([
        data[off],
        data[off + 1],
        data[off + 2],
        data[off + 3],
    ]))
}

fn read_utf8_len(data: &[u8], off: usize) -> Option<(usize, usize)> {
    let first = *data.get(off)? as usize;
    if (first & 0x80) != 0 {
        let second = *data.get(off + 1)? as usize;
        Some((((first & 0x7F) << 8) | second, off + 2))
    } else {
        Some((first, off + 1))
    }
}

fn read_utf16_len(data: &[u8], off: usize) -> Option<(usize, usize)> {
    let first = read_u16_le(data, off)? as usize;
    if (first & 0x8000) != 0 {
        let second = read_u16_le(data, off + 2)? as usize;
        Some((((first & 0x7FFF) << 16) | second, off + 4))
    } else {
        Some((first, off + 2))
    }
}

/// 异步探测主机连接的 Android (`adb`) 与 HarmonyOS (`hdc`) 设备。
pub async fn detect_devices() -> Vec<AdbHdcDevice> {
    let (adb_res, hdc_res) = tokio::join!(detect_adb_devices(), detect_hdc_devices());
    let mut all = adb_res;
    all.extend(hdc_res);
    all
}

/// 兼容 UTF-8 与 Windows 本地代码页（GBK/ANSI）的命令输出解码。
fn decode_command_output(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    #[cfg(target_os = "windows")]
    {
        extern "system" {
            fn MultiByteToWideChar(
                code_page: u32,
                dw_flags: u32,
                lp_multi_byte_str: *const u8,
                cb_multi_byte: i32,
                lp_wide_char_str: *mut u16,
                cch_wide_char: i32,
            ) -> i32;
        }
        const CP_ACP: u32 = 0;
        if bytes.len() <= i32::MAX as usize {
            let len_i32 = bytes.len() as i32;
            let needed =
                unsafe { MultiByteToWideChar(CP_ACP, 0, bytes.as_ptr(), len_i32, std::ptr::null_mut(), 0) };
            if needed > 0 {
                let mut wide = vec![0u16; needed as usize];
                let written = unsafe {
                    MultiByteToWideChar(
                        CP_ACP,
                        0,
                        bytes.as_ptr(),
                        len_i32,
                        wide.as_mut_ptr(),
                        needed,
                    )
                };
                if written > 0 {
                    return String::from_utf16_lossy(&wide[..written as usize]);
                }
            }
        }
    }
    String::from_utf8_lossy(bytes).to_string()
}

async fn run_cmd_with_timeout(
    program: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<(bool, String, String), String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd
        .spawn()
        .map_err(|e| format!("无法执行 `{}`: {}", program, e))?;

    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(out)) => Ok((
            out.status.success(),
            decode_command_output(&out.stdout),
            decode_command_output(&out.stderr),
        )),
        Ok(Err(e)) => Err(format!("等待 `{}` 执行失败: {}", program, e)),
        Err(_) => Err(format!("执行 `{}` 超时（{} 秒）", program, timeout.as_secs())),
    }
}

async fn detect_adb_devices() -> Vec<AdbHdcDevice> {
    let output = run_cmd_with_timeout("adb", &["devices", "-l"], Duration::from_secs(4)).await;
    let Ok((true, stdout, _)) = output else {
        return Vec::new();
    };
    parse_adb_devices(&stdout)
}

pub fn parse_adb_devices(stdout: &str) -> Vec<AdbHdcDevice> {
    let mut devices = Vec::new();
    for line in stdout.lines().skip(1) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('*') {
            continue;
        }
        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        if parts.len() < 2 {
            continue;
        }
        let id = parts[0].to_string();
        let state = parts[1].to_string();
        let mut model: Option<String> = None;
        for token in &parts[2..] {
            if let Some(m) = token.strip_prefix("model:") {
                model = Some(m.replace('_', " "));
            }
        }
        let is_emulator = id.starts_with("emulator-")
            || model
                .as_deref()
                .map(|m| m.to_ascii_lowercase().contains("sdk"))
                .unwrap_or(false);
        let name = model.clone().unwrap_or_else(|| id.clone());
        devices.push(AdbHdcDevice {
            id,
            kind: DevToolKind::Adb,
            name,
            model,
            os_version: None,
            state,
            is_emulator,
        });
    }
    devices
}

async fn detect_hdc_devices() -> Vec<AdbHdcDevice> {
    let output = run_cmd_with_timeout("hdc", &["list", "targets", "-v"], Duration::from_secs(4)).await;
    let Ok((true, stdout, _)) = output else {
        return Vec::new();
    };
    parse_hdc_devices(&stdout)
}

pub fn parse_hdc_devices(stdout: &str) -> Vec<AdbHdcDevice> {
    let mut devices = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        if parts.is_empty()
            || parts[0].eq_ignore_ascii_case("[Empty]")
            || parts[0].eq_ignore_ascii_case("Empty")
            || trimmed.to_ascii_lowercase().starts_with("[empty]")
            || trimmed.to_ascii_lowercase().starts_with("error:")
            || (parts[0].starts_with('[') && parts[0].ends_with(']'))
        {
            continue;
        }
        let id = parts[0].to_string();
        let state = if parts.len() >= 3 {
            match parts[2].to_ascii_lowercase().as_str() {
                "connected" | "device" => "device".to_string(),
                "offline" => "offline".to_string(),
                "unauthorized" => "unauthorized".to_string(),
                other => other.to_string(),
            }
        } else {
            "unknown".to_string()
        };
        let is_emulator = id.contains("127.0.0.1") || id.contains("localhost");
        devices.push(AdbHdcDevice {
            id: id.clone(),
            kind: DevToolKind::Hdc,
            name: format!("HarmonyOS ({})", id),
            model: None,
            os_version: None,
            state,
            is_emulator,
        });
    }
    devices
}

/// 精确判定 `adb` / `hdc` 安装命令输出是否代表成功（跳过 `[Info]` 路径段，避免路径/包名误伤）。
pub fn is_install_output_success(success: bool, stdout: &str, stderr: &str) -> bool {
    if !success {
        return false;
    }

    for line in stdout.lines().chain(stderr.lines()) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();

        // hdc 输出的 `[Info]` 行常携带完整本地路径/包名，跳过路径段，仅校验 `msg:` 之后的消息体
        if lower.starts_with("[info]") {
            if let Some(idx) = lower.rfind(" msg:") {
                let msg = lower[idx + 5..].trim();
                if msg.starts_with("error:")
                    || msg.starts_with("[fail]")
                    || msg.starts_with("failure [")
                    || msg.starts_with("install_failed")
                    || msg.contains("install failed")
                    || msg.starts_with("failed ")
                {
                    return false;
                }
            }
            continue;
        }

        if lower.starts_with("[fail]")
            || lower.contains(": [fail]")
            || lower.starts_with("failure [")
            || lower.contains(": failure [")
            || lower.starts_with("install_failed")
            || lower.starts_with("error:")
            || lower.contains(": error:")
            || lower.contains("msg:error:")
        {
            return false;
        }
    }

    true
}

/// 向指定 `adb` / `hdc` 设备推装安装包（带扩展名校验、超时与完整 stdout/stderr）。
pub async fn install_package(
    req: &DevInstallRequest,
    resolved_path: &Path,
    timeout: Duration,
) -> InstallResult {
    let started = Instant::now();
    let path_str = resolved_path.to_string_lossy().to_string();

    if !resolved_path.exists() {
        return InstallResult {
            ok: false,
            device_id: req.device_id.clone(),
            kind: req.kind,
            file_path: path_str,
            duration_ms: started.elapsed().as_millis() as u64,
            stdout: String::new(),
            stderr: String::new(),
            error: Some("安装包文件不存在".to_string()),
        };
    }

    let ext = resolved_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let type_err = match req.kind {
        DevToolKind::Adb if ext != "apk" => {
            Some("adb 仅支持安装 .apk 文件".to_string())
        }
        DevToolKind::Hdc if ext != "hap" && ext != "hsp" => {
            Some("hdc 仅支持安装 .hap 或 .hsp 文件".to_string())
        }
        _ => None,
    };
    if let Some(err_msg) = type_err {
        return InstallResult {
            ok: false,
            device_id: req.device_id.clone(),
            kind: req.kind,
            file_path: path_str,
            duration_ms: started.elapsed().as_millis() as u64,
            stdout: String::new(),
            stderr: String::new(),
            error: Some(err_msg),
        };
    }

    let (program, args): (&str, Vec<&str>) = match req.kind {
        DevToolKind::Adb => ("adb", vec!["-s", &req.device_id, "install", "-r", &path_str]),
        DevToolKind::Hdc => ("hdc", vec!["-t", &req.device_id, "install", "-r", &path_str]),
    };

    match run_cmd_with_timeout(program, &args, timeout).await {
        Ok((success, stdout, stderr)) => {
            let semantic_ok = is_install_output_success(success, &stdout, &stderr);
            let error = if semantic_ok {
                None
            } else {
                let msg = if !stderr.trim().is_empty() {
                    stderr.trim().to_string()
                } else if !stdout.trim().is_empty() {
                    stdout.trim().to_string()
                } else {
                    "推装失败（未知错误）".to_string()
                };
                Some(msg)
            };
            InstallResult {
                ok: semantic_ok,
                device_id: req.device_id.clone(),
                kind: req.kind,
                file_path: path_str,
                duration_ms: started.elapsed().as_millis() as u64,
                stdout,
                stderr,
                error,
            }
        }
        Err(err) => InstallResult {
            ok: false,
            device_id: req.device_id.clone(),
            kind: req.kind,
            file_path: path_str,
            duration_ms: started.elapsed().as_millis() as u64,
            stdout: String::new(),
            stderr: String::new(),
            error: Some(err),
        },
    }
}

/// 简易通配符匹配（支持 `*` 与 `?`，大小写不敏感）。
pub fn glob_match_ci(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_ascii_lowercase().chars().collect();
    let t: Vec<char> = text.to_ascii_lowercase().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_idx: Option<usize> = None;
    let mut match_idx: usize = 0;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }

    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// 判断文件路径是否匹配任意一条监听器模式。
pub fn path_matches_patterns(path: &Path, patterns: &[String]) -> bool {
    let Some(name) = path.file_name().map(|s| s.to_string_lossy().to_string()) else {
        return false;
    };
    if patterns.is_empty() {
        return true;
    }
    patterns.iter().any(|pat| {
        let trimmed = pat.trim();
        !trimmed.is_empty() && glob_match_ci(trimmed, &name)
    })
}

/// Build Watcher 事件通知回调。
pub type WatcherCallback = Arc<dyn Fn(String, PathBuf) + Send + Sync>;

struct ActiveWatchHandle {
    _watcher: RecommendedWatcher,
}

/// 管理所有 DevDrop 构建产物监听目录（基于 `notify` + 防抖稳定检测）。
#[derive(Clone)]
pub struct BuildWatcherManager {
    handles: Arc<Mutex<HashMap<String, ActiveWatchHandle>>>,
    tx: mpsc::UnboundedSender<(String, PathBuf)>,
    pending: Arc<Mutex<HashMap<PathBuf, i64>>>,
}

impl BuildWatcherManager {
    /// 创建管理器并启动后台防抖任务。
    pub fn new(on_stable_file: WatcherCallback) -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<(String, PathBuf)>();
        let pending: Arc<Mutex<HashMap<PathBuf, i64>>> = Arc::new(Mutex::new(HashMap::new()));
        let pending_bg = pending.clone();

        tokio::spawn(async move {
            while let Some((watcher_id, path)) = rx.recv().await {
                let now = now_millis();
                {
                    let mut map = match pending_bg.lock() {
                        Ok(m) => m,
                        Err(_) => continue,
                    };
                    if let Some(&last_ts) = map.get(&path) {
                        if now - last_ts < 1500 {
                            continue;
                        }
                    }
                    map.insert(path.clone(), now);
                }

                let cb = on_stable_file.clone();
                let pending_inner = pending_bg.clone();
                tokio::spawn(async move {
                    if wait_file_stable(&path, Duration::from_secs(45)).await {
                        cb(watcher_id, path.clone());
                    }
                    if let Ok(mut map) = pending_inner.lock() {
                        map.remove(&path);
                    }
                });
            }
        });

        Self {
            handles: Arc::new(Mutex::new(HashMap::new())),
            tx,
            pending,
        }
    }

    /// 启用并挂载一个目录监听器。
    pub fn start_watch(&self, folder: &WatchedFolder) -> Result<(), QDropError> {
        if !folder.enabled {
            self.stop_watch(&folder.id);
            return Ok(());
        }
        let target = PathBuf::from(&folder.path);
        if !target.exists() {
            return Err(QDropError::BadRequest(format!(
                "监听目录不存在: {}",
                folder.path
            )));
        }

        let watcher_id = folder.id.clone();
        let patterns = folder.patterns.clone();
        let tx = self.tx.clone();

        let mut watcher =
            notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
                let Ok(event) = res else {
                    return;
                };
                if !matches!(
                    event.kind,
                    EventKind::Create(_) | EventKind::Modify(_)
                ) {
                    return;
                }
                for path in event.paths {
                    if path.is_file() && path_matches_patterns(&path, &patterns) {
                        let _ = tx.send((watcher_id.clone(), path));
                    }
                }
            })
            .map_err(|e| QDropError::Internal(format!("创建文件监听器失败: {}", e)))?;

        watcher
            .watch(&target, RecursiveMode::Recursive)
            .map_err(|e| QDropError::Internal(format!("监听目录失败: {}", e)))?;

        if let Ok(mut map) = self.handles.lock() {
            map.insert(folder.id.clone(), ActiveWatchHandle { _watcher: watcher });
        }
        tracing::info!("已启用 Build Watcher [{}]: {}", folder.label, folder.path);
        Ok(())
    }

    /// 停止并卸载指定监听器。
    pub fn stop_watch(&self, watcher_id: &str) {
        if let Ok(mut map) = self.handles.lock() {
            map.remove(watcher_id);
        }
    }

    /// 清除所有监听器（关闭时调用）。
    pub fn stop_all(&self) {
        if let Ok(mut map) = self.handles.lock() {
            map.clear();
        }
        if let Ok(mut p) = self.pending.lock() {
            p.clear();
        }
    }
}

/// 等待构建产物写入稳定（连续 2 次间隔 450ms 大小相同、大于 0 且文件可读）。
async fn wait_file_stable(path: &Path, max_wait: Duration) -> bool {
    let deadline = Instant::now() + max_wait;
    let mut last_size: Option<u64> = None;
    let mut stable_ticks = 0u8;

    while Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(450)).await;
        let Ok(meta) = tokio::fs::metadata(path).await else {
            continue;
        };
        if !meta.is_file() {
            return false;
        }
        let size = meta.len();
        if size > 0 && last_size == Some(size) {
            stable_ticks += 1;
            if stable_ticks >= 2 && tokio::fs::File::open(path).await.is_ok() {
                return true;
            }
        } else {
            stable_ticks = 0;
            last_size = Some(size);
        }
    }
    false
}
