//! 持久化存储：SQLite WAL 传输历史、`settings.json`/`security.json` 原子落盘与跨平台默认目录。
//!
//! 关键不变量：
//! - 仅清理 `.qdrop-*.part` 专属前缀临时文件，绝不误删用户下载目录中第三方软件的 `.part` 文件；
//! - `security.json` 落盘前强制剥离明文 PIN，避免重启死锁与敏感口令持久化泄漏。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection};

use crate::types::{
    AppSettings, HistoryQuery, HistoryRecord, ItemKind, RoomSecurityConfig, TransferDirection,
    TransferStatus,
};
use crate::QDropError;

/// 默认应用数据目录（跨平台标准位置）。
pub fn default_data_dir() -> PathBuf {
    if let Some(dir) = dirs::data_local_dir().or_else(dirs::data_dir) {
        return dir.join("QDrop");
    }
    std::env::temp_dir().join("QDrop")
}

/// 默认下载目录（跨平台 `<Downloads>/QDrop`，绝不硬编码盘符）。
pub fn default_download_dir() -> PathBuf {
    if let Some(dl) = dirs::download_dir() {
        return dl.join("QDrop");
    }
    if let Some(home) = dirs::home_dir() {
        return home.join("Downloads").join("QDrop");
    }
    std::env::temp_dir().join("QDropDownloads")
}

/// 默认本机设备名称。
pub fn default_device_name() -> String {
    hostname::get()
        .ok()
        .and_then(|h| h.into_string().ok())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "QDrop Desktop".to_string())
}

/// 构建带跨平台默认目录的 `AppSettings`。
pub fn build_default_settings() -> AppSettings {
    AppSettings {
        device_name: default_device_name(),
        download_dir: default_download_dir().to_string_lossy().to_string(),
        ..AppSettings::default()
    }
}

/// 持久化存储管理器（线程安全、可克隆）。
#[derive(Clone)]
pub struct AppStorage {
    data_dir: PathBuf,
    files_dir: PathBuf,
    thumbs_dir: PathBuf,
    settings_path: PathBuf,
    security_path: PathBuf,
    conn: Arc<Mutex<Connection>>,
}

impl AppStorage {
    /// 打开或初始化数据目录与 SQLite WAL 数据库。
    pub fn open(data_dir: PathBuf) -> Result<Self, QDropError> {
        let files_dir = data_dir.join("files");
        let thumbs_dir = data_dir.join("thumbs");
        std::fs::create_dir_all(&data_dir)?;
        std::fs::create_dir_all(&files_dir)?;
        std::fs::create_dir_all(&thumbs_dir)?;

        // 启动时清理异常退出遗留的 .part 临时上传文件
        cleanup_stale_part_files(&files_dir);

        let db_path = data_dir.join("history.db");
        let conn = Connection::open(&db_path)
            .map_err(|e| QDropError::Internal(format!("打开 SQLite 历史库失败: {}", e)))?;

        // 开启 WAL + NORMAL + 5s busy_timeout：支持历史查询与写入并发不互相阻塞，兼顾桌面端吞吐与掉电安全，
        // 避免多线程/多操作瞬时争用触发 SQLITE_BUSY。
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             CREATE TABLE IF NOT EXISTS history (
                 id TEXT PRIMARY KEY,
                 item_id TEXT,
                 kind TEXT NOT NULL,
                 direction TEXT NOT NULL,
                 title TEXT NOT NULL,
                 file_name TEXT,
                 local_path TEXT,
                 text_preview TEXT,
                 size_bytes INTEGER NOT NULL DEFAULT 0,
                 duration_ms INTEGER NOT NULL DEFAULT 0,
                 avg_speed_bytes_per_sec INTEGER NOT NULL DEFAULT 0,
                 peer_device TEXT NOT NULL,
                 sha256 TEXT,
                 status TEXT NOT NULL,
                 error TEXT,
                 created_at INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_history_created_at ON history(created_at DESC);",
        )
        .map_err(|e| QDropError::Internal(format!("初始化 SQLite 表结构失败: {}", e)))?;

        let settings_path = data_dir.join("settings.json");
        let security_path = data_dir.join("security.json");

        Ok(Self {
            data_dir,
            files_dir,
            thumbs_dir,
            settings_path,
            security_path,
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn files_dir(&self) -> &Path {
        &self.files_dir
    }

    pub fn thumbs_dir(&self) -> &Path {
        &self.thumbs_dir
    }

    /// 读取当前 SQLite `journal_mode`（用于测试与自检）。
    pub fn journal_mode(&self) -> Result<String, QDropError> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| QDropError::Internal("SQLite 锁已损坏".to_string()))?;
        let mode: String = conn
            .query_row("PRAGMA journal_mode;", [], |row| row.get(0))
            .map_err(|e| QDropError::Internal(format!("读取 journal_mode 失败: {}", e)))?;
        Ok(mode)
    }

    /// 读取 `settings.json`，不存在或损坏时优雅回落默认值。
    pub fn load_settings(&self) -> AppSettings {
        let mut settings = match std::fs::read_to_string(&self.settings_path) {
            Ok(raw) => serde_json::from_str::<AppSettings>(&raw).unwrap_or_else(|err| {
                tracing::warn!("settings.json 解析失败，使用默认配置: {}", err);
                build_default_settings()
            }),
            Err(_) => build_default_settings(),
        };

        if settings.download_dir.trim().is_empty() {
            settings.download_dir = default_download_dir().to_string_lossy().to_string();
        }
        if settings.device_name.trim().is_empty() {
            settings.device_name = default_device_name();
        }
        if settings.preferred_port == 0 {
            settings.preferred_port = 8080;
        }
        if settings.shelf_edge != "left" && settings.shelf_edge != "right" {
            settings.shelf_edge = "right".to_string();
        }
        settings.shelf_y_permille = settings.shelf_y_permille.min(1000);
        settings
    }

    /// 原子保存 `settings.json`。
    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), QDropError> {
        atomic_write_json(&self.settings_path, settings)
    }

    /// 读取 `security.json`，不存在或损坏时返回 `None`。
    pub fn load_security(&self) -> Option<RoomSecurityConfig> {
        match std::fs::read_to_string(&self.security_path) {
            Ok(raw) => match serde_json::from_str::<RoomSecurityConfig>(&raw) {
                Ok(cfg) => Some(cfg),
                Err(err) => {
                    tracing::warn!("security.json 解析失败，将重新生成默认安全配置: {}", err);
                    None
                }
            },
            Err(_) => None,
        }
    }

    /// 原子保存 `security.json`（强制剥离明文 PIN 且关闭落盘 PIN 锁，避免重启死锁与口令落盘泄漏；Unix 侧设为 `0600`）。
    pub fn save_security(&self, config: &RoomSecurityConfig) -> Result<(), QDropError> {
        let sanitized = RoomSecurityConfig {
            token_enabled: config.token_enabled,
            token: config.token.clone(),
            persist_token: true,
            require_pin: false,
            pin: None,
            access_mode: config.access_mode,
            default_ttl_secs: config.default_ttl_secs,
            default_single_use: config.default_single_use,
        };
        atomic_write_json_restricted(&self.security_path, &sanitized)
    }

    /// 删除 `security.json`（及残留 `.tmp` 文件），确保关闭持久化时零残留落盘密钥。
    pub fn delete_security(&self) -> Result<(), QDropError> {
        let tmp_path = self.security_path.with_extension("json.tmp");
        for path in [&self.security_path, &tmp_path] {
            if path.exists() {
                if let Err(err) = std::fs::remove_file(path) {
                    if err.kind() != std::io::ErrorKind::NotFound {
                        return Err(QDropError::Io(err));
                    }
                }
            }
        }
        Ok(())
    }

    /// 写入一条传输历史记录（UPSERT）。
    pub fn insert_history(&self, record: &HistoryRecord) -> Result<(), QDropError> {
        let kind = enum_to_json_str(&record.kind);
        let direction = enum_to_json_str(&record.direction);
        let status = enum_to_json_str(&record.status);

        let conn = self
            .conn
            .lock()
            .map_err(|_| QDropError::Internal("SQLite 锁已损坏".to_string()))?;

        conn.execute(
            "INSERT OR REPLACE INTO history (
                id, item_id, kind, direction, title, file_name, local_path, text_preview,
                size_bytes, duration_ms, avg_speed_bytes_per_sec, peer_device, sha256,
                status, error, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                record.id,
                record.item_id,
                kind,
                direction,
                record.title,
                record.file_name,
                record.local_path,
                record.text_preview,
                record.size_bytes as i64,
                record.duration_ms as i64,
                record.avg_speed_bytes_per_sec as i64,
                record.peer_device,
                record.sha256,
                status,
                record.error,
                record.created_at,
            ],
        )
        .map_err(|e| QDropError::Internal(format!("写入历史记录失败: {}", e)))?;

        Ok(())
    }

    /// 批量写入传输历史记录（单事务 + 预编译语句）。
    pub fn insert_history_batch(&self, records: &[HistoryRecord]) -> Result<(), QDropError> {
        if records.is_empty() {
            return Ok(());
        }
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| QDropError::Internal("SQLite 锁已损坏".to_string()))?;
        let tx = conn
            .transaction()
            .map_err(|e| QDropError::Internal(format!("开启历史批量写入事务失败: {}", e)))?;
        {
            let mut stmt = tx
                .prepare_cached(
                    "INSERT OR REPLACE INTO history (
                        id, item_id, kind, direction, title, file_name, local_path, text_preview,
                        size_bytes, duration_ms, avg_speed_bytes_per_sec, peer_device, sha256,
                        status, error, created_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
                )
                .map_err(|e| QDropError::Internal(format!("预编译历史写入语句失败: {}", e)))?;
            for record in records {
                let kind = enum_to_json_str(&record.kind);
                let direction = enum_to_json_str(&record.direction);
                let status = enum_to_json_str(&record.status);
                stmt.execute(params![
                    record.id,
                    record.item_id,
                    kind,
                    direction,
                    record.title,
                    record.file_name,
                    record.local_path,
                    record.text_preview,
                    record.size_bytes as i64,
                    record.duration_ms as i64,
                    record.avg_speed_bytes_per_sec as i64,
                    record.peer_device,
                    record.sha256,
                    status,
                    record.error,
                    record.created_at,
                ])
                .map_err(|e| QDropError::Internal(format!("批量写入历史记录失败: {}", e)))?;
            }
        }
        tx.commit()
            .map_err(|e| QDropError::Internal(format!("提交历史批量写入事务失败: {}", e)))?;
        Ok(())
    }

    /// 分页与关键词查询传输历史记录（最新在前）。
    pub fn query_history(&self, query: &HistoryQuery) -> Result<Vec<HistoryRecord>, QDropError> {
        let limit = query.limit.unwrap_or(50).clamp(1, 500) as i64;
        let offset = query.offset.unwrap_or(0) as i64;
        let keyword = query
            .q
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let conn = self
            .conn
            .lock()
            .map_err(|_| QDropError::Internal("SQLite 锁已损坏".to_string()))?;

        let sql = if keyword.is_some() {
            "SELECT id, item_id, kind, direction, title, file_name, local_path, text_preview,
                    size_bytes, duration_ms, avg_speed_bytes_per_sec, peer_device, sha256,
                    status, error, created_at
             FROM history
             WHERE title LIKE ?1 OR COALESCE(file_name, '') LIKE ?1 OR COALESCE(text_preview, '') LIKE ?1 OR peer_device LIKE ?1
             ORDER BY created_at DESC
             LIMIT ?2 OFFSET ?3"
        } else {
            "SELECT id, item_id, kind, direction, title, file_name, local_path, text_preview,
                    size_bytes, duration_ms, avg_speed_bytes_per_sec, peer_device, sha256,
                    status, error, created_at
             FROM history
             ORDER BY created_at DESC
             LIMIT ?1 OFFSET ?2"
        };

        let mut stmt = conn
            .prepare(sql)
            .map_err(|e| QDropError::Internal(format!("预编译历史查询失败: {}", e)))?;

        let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<HistoryRecord> {
            let kind_s: String = row.get(2)?;
            let dir_s: String = row.get(3)?;
            let status_s: String = row.get(13)?;
            Ok(HistoryRecord {
                id: row.get(0)?,
                item_id: row.get(1)?,
                kind: enum_from_json_str(&kind_s, ItemKind::File),
                direction: enum_from_json_str(&dir_s, TransferDirection::Upload),
                title: row.get(4)?,
                file_name: row.get(5)?,
                local_path: row.get(6)?,
                text_preview: row.get(7)?,
                size_bytes: row.get::<_, i64>(8)?.max(0) as u64,
                duration_ms: row.get::<_, i64>(9)?.max(0) as u64,
                avg_speed_bytes_per_sec: row.get::<_, i64>(10)?.max(0) as u64,
                peer_device: row.get(11)?,
                sha256: row.get(12)?,
                status: enum_from_json_str(&status_s, TransferStatus::Completed),
                error: row.get(14)?,
                created_at: row.get(15)?,
            })
        };

        let rows = if let Some(kw) = keyword {
            let like = format!("%{}%", kw);
            let iter = stmt
                .query_map(params![like, limit, offset], map_row)
                .map_err(|e| QDropError::Internal(format!("执行历史查询失败: {}", e)))?;
            iter.collect::<Result<Vec<_>, _>>()
        } else {
            let iter = stmt
                .query_map(params![limit, offset], map_row)
                .map_err(|e| QDropError::Internal(format!("执行历史查询失败: {}", e)))?;
            iter.collect::<Result<Vec<_>, _>>()
        };

        rows.map_err(|e| QDropError::Internal(format!("读取历史记录失败: {}", e)))
    }

    /// 删除单条历史记录，返回是否实际删除。
    pub fn delete_history_item(&self, id: &str) -> Result<bool, QDropError> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| QDropError::Internal("SQLite 锁已损坏".to_string()))?;
        let affected = conn
            .execute("DELETE FROM history WHERE id = ?1", params![id])
            .map_err(|e| QDropError::Internal(format!("删除历史记录失败: {}", e)))?;
        Ok(affected > 0)
    }

    /// 清空全部历史记录。
    pub fn clear_history(&self) -> Result<(), QDropError> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| QDropError::Internal("SQLite 锁已损坏".to_string()))?;
        conn.execute("DELETE FROM history", [])
            .map_err(|e| QDropError::Internal(format!("清空历史记录失败: {}", e)))?;
        Ok(())
    }
}

fn atomic_write_json<T: serde::Serialize + ?Sized>(path: &Path, value: &T) -> Result<(), QDropError> {
    atomic_write_json_inner(path, value, false)
}

fn atomic_write_json_restricted<T: serde::Serialize + ?Sized>(
    path: &Path,
    value: &T,
) -> Result<(), QDropError> {
    atomic_write_json_inner(path, value, true)
}

fn atomic_write_json_inner<T: serde::Serialize + ?Sized>(
    path: &Path,
    value: &T,
    owner_only: bool,
) -> Result<(), QDropError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp_path = path.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(value)
        .map_err(|e| QDropError::Internal(format!("序列化配置失败: {}", e)))?;
    std::fs::write(&tmp_path, json)?;
    // Unix 下先收紧临时文件权限再 rename，消除文件在目标路径上短暂全局可读的竞态窗口
    #[cfg(unix)]
    if owner_only {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = owner_only;
    if let Err(err) = std::fs::rename(&tmp_path, path) {
        // Windows 目标文件已存在或被索引器/杀软短暂触碰时 rename 可能失败，回退为先删后移
        let _ = std::fs::remove_file(path);
        std::fs::rename(&tmp_path, path).map_err(|_| QDropError::Io(err))?;
    }
    #[cfg(unix)]
    if owner_only {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn enum_to_json_str<T: serde::Serialize>(val: &T) -> String {
    serde_json::to_string(val)
        .unwrap_or_default()
        .trim_matches('"')
        .to_string()
}

fn enum_from_json_str<T: serde::de::DeserializeOwned>(s: &str, fallback: T) -> T {
    let quoted = format!("\"{}\"", s);
    serde_json::from_str(&quoted).unwrap_or(fallback)
}

/// QDrop 专属临时上传文件名前缀（短名防 Windows MAX_PATH，且避免误删其他软件的 .part 文件）。
pub const QDROP_PART_PREFIX: &str = ".qdrop-";

/// 清理指定目录下异常退出残留的 `.qdrop-*.part` 临时上传文件（绝不触碰第三方 `.part` 或普通用户文件）。
pub fn cleanup_stale_part_files(dir: &Path) {
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let is_qdrop_part = p
                .file_name()
                .and_then(|n| n.to_str())
                .map(|name| {
                    let lower = name.to_ascii_lowercase();
                    lower.starts_with(QDROP_PART_PREFIX) && lower.ends_with(".part")
                })
                .unwrap_or(false);
            if is_qdrop_part {
                if let Err(err) = std::fs::remove_file(&p) {
                    tracing::warn!("清理遗留临时上传文件 {:?} 失败: {}", p, err);
                } else {
                    tracing::debug!("已清理遗留临时上传文件 {:?}", p);
                }
            }
        }
    }
}

/// 临时缩略图 `.tmp` 文件安全清理年龄阈值（避免误删正在写入中的活跃临时文件）。
const THUMB_TMP_MAX_AGE_SECS: u64 = 120;

/// 按文件 mtime 从旧到新清理超过 `max_age_secs` 或总大小超过 `max_bytes` 的旧缩略图缓存。
/// 仅清除超过 `THUMB_TMP_MAX_AGE_SECS` 秒的孤儿 `*.tmp` 临时文件（防止误删并发生成中的缓存），
/// 随后先按过期时间、再按容量 LRU 顺序淘汰正式缓存，返回实际删除文件数量。
pub fn prune_thumbs_dir(thumbs_dir: &Path, max_bytes: u64, max_age_secs: u64) -> usize {
    let Ok(entries) = std::fs::read_dir(thumbs_dir) else {
        return 0;
    };
    let now = std::time::SystemTime::now();
    let max_age = std::time::Duration::from_secs(max_age_secs);
    let tmp_max_age = std::time::Duration::from_secs(THUMB_TMP_MAX_AGE_SECS);
    let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut removed = 0usize;

    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
        if path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("tmp"))
            .unwrap_or(false)
        {
            let stale_tmp = now
                .duration_since(mtime)
                .map(|age| age >= tmp_max_age)
                .unwrap_or(false);
            if stale_tmp && std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
            continue;
        }
        let expired = max_age_secs > 0
            && now
                .duration_since(mtime)
                .map(|age| age > max_age)
                .unwrap_or(false);
        if expired {
            if std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
            continue;
        }
        files.push((path, meta.len(), mtime));
    }

    let mut total_bytes: u64 = files.iter().map(|(_, len, _)| *len).sum();
    if total_bytes <= max_bytes {
        return removed;
    }

    files.sort_by_key(|(_, _, mtime)| *mtime);
    for (path, len, _) in files {
        if total_bytes <= max_bytes {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total_bytes = total_bytes.saturating_sub(len);
            removed += 1;
        }
    }
    removed
}
