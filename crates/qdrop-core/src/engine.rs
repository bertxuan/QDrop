//! `QDropEngine`：QDrop 2.0 统一核心引擎门面（`Clone + Send + Sync`）。
//!
//! 桌面端 `apps/desktop/src-tauri` 与命令行 `crates/qdrop-cli` 只需持有
//! 一个 `QDropEngine` 实例并订阅 `CoreEvent` 即可驱动全部能力。

use std::collections::{HashMap, HashSet, VecDeque};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use tokio::io::{AsyncWriteExt, BufWriter};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, watch};
use tokio::task::JoinHandle;

use crate::discovery::{self, DiscoveryService};
use crate::network;
use crate::sanitize::{
    allocate_unique_timestamped_path, classify_item_kind, constant_time_eq, dedupe_name,
    detect_mime, extension_of, generate_short_id, generate_token, is_inline_previewable,
    is_thumbnailable_image, looks_like_url, now_millis, sanitize_file_name, text_preview_title,
};
use crate::server;
use crate::storage::{self, AppStorage};
use crate::streaming_zip::{stream_zip_to_writer, ZipSourceEntry};
use crate::types::{
    AddTextRequest, AppSettings, AppStateSnapshot, CollabDocState, CollabSyncResult,
    CollabUpdateRequest, ConnectedClient, ExportZipResult, FileMeta, HistoryQuery, HistoryRecord,
    ItemKind, ItemRemovedPayload, NetworkInterfaceInfo, PeerDevice, PulseWavePayload,
    RoomClearedPayload, RoomItem, RoomSecurityConfig, RoomSnapshotPayload, ShelfState, ToastEvent,
    ToastLevel, TransferDirection, TransferProgressEvent, TransferStatus, WsServerEvent,
};
use crate::{QDropError, CORE_VERSION};

const MAX_FOLDER_FILES: usize = 500;
const MAX_VISITED_DIRS: usize = 5000;
const PIN_SESSION_TTL: Duration = Duration::from_secs(12 * 60 * 60);
const MAX_PIN_SESSIONS: usize = 128;
const PIN_MAX_FAILS: u32 = 5;
const PIN_LOCK_DURATION: Duration = Duration::from_secs(60);
const PEER_PULSE_WINDOW: Duration = Duration::from_secs(10);
const PEER_PULSE_MAX_PER_WINDOW: usize = 12;
const MAX_TRACKED_IPS: usize = 1024;
const PEER_PULSE_GC_INTERVAL: Duration = Duration::from_secs(1);
const IGNORED_DIR_NAMES: &[&str] = &[".git", "node_modules", "target"];
const STREAM_BUF_SIZE: usize = 256 * 1024;
pub(crate) const THUMB_WIDTH_BUCKETS: &[u32] = &[320, 480, 720, 1024, 1440];
const THUMB_CACHE_MAX_BYTES: u64 = 200 * 1024 * 1024;
const THUMB_CACHE_MAX_AGE_SECS: u64 = 7 * 86400;

/// 缩略图单飞缓存键：`(item_id, width, src_len, src_mtime_ms)`。
pub(crate) type ThumbCacheKey = (String, u32, u64, u128);

/// 缩略图响应载荷（支持原图无损透传以保留原始格式与文字锐利度）。
#[derive(Debug, Clone)]
pub(crate) struct ThumbPayload {
    pub(crate) bytes: Vec<u8>,
    pub(crate) content_type: &'static str,
}

/// 缩略图单飞共享结果类型。
pub(crate) type ThumbResult = Result<ThumbPayload, (axum::http::StatusCode, &'static str, String)>;

/// 缩略图单飞共享结果槽：Leader 与所有 Follower 共同等待同一结果，
/// 解耦单个 HTTP 请求取消与后台解码任务，杜绝 400/422 放大为 500 与双倍解码。
///
/// 并发不变量：
/// - `complete()` 幂等写入首个结果后释放锁再唤醒等待者，避免持锁通知引起虚假竞争；
/// - `wait_result()` 先 `enable()` 注册通知再读锁检查结果，消除「检查为空 -> 写入唤醒 -> 开始等待」的丢唤醒竞态。
pub(crate) struct ThumbFlightSlot {
    notify: tokio::sync::Notify,
    result: Mutex<Option<ThumbResult>>,
}

impl ThumbFlightSlot {
    fn new() -> Self {
        Self {
            notify: tokio::sync::Notify::new(),
            result: Mutex::new(None),
        }
    }

    pub(crate) fn complete(&self, res: ThumbResult) {
        let mut guard = self.result.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            *guard = Some(res);
        }
        drop(guard);
        self.notify.notify_waiters();
    }

    pub(crate) async fn wait_result(&self) -> ThumbResult {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(res) = self
                .result
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
            {
                return res;
            }
            notified.await;
        }
    }
}

/// 缩略图单飞去重状态：Leader 获得 RAII 守卫（移入后台任务）与共享结果槽，
/// Follower 直接等待同一共享结果槽。
pub(crate) enum ThumbFlight {
    Leader(ThumbFlightGuard, Arc<ThumbFlightSlot>),
    Follower(Arc<ThumbFlightSlot>),
}

/// 缩略图单飞 RAII 守卫。
pub(crate) struct ThumbFlightGuard {
    engine: QDropEngine,
    key: ThumbCacheKey,
    slot: Arc<ThumbFlightSlot>,
}

impl Drop for ThumbFlightGuard {
    fn drop(&mut self) {
        // 严格锁顺序：先在独立作用域内移出 thumb_inflight 并释放 Map 锁，再调用 slot.complete() 唤醒等待者，
        // 同时用 Arc::ptr_eq 校验，防止误删同 key 下后续新建的 Flight 槽。
        {
            let mut map = self
                .engine
                .inner
                .thumb_inflight
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if map
                .get(&self.key)
                .map(|existing| Arc::ptr_eq(existing, &self.slot))
                .unwrap_or(false)
            {
                map.remove(&self.key);
            }
        }
        // 若后台任务在显式 complete 前异常中断（如 panic），兜底填入错误并唤醒等待者
        self.slot.complete(Err((
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL_ERROR",
            "缩略图生成任务异常中断".to_string(),
        )));
    }
}

/// 对外部 WebSocket / HTTP 脱敏房间安全配置，绝不泄漏明文 `token` 或 `pin`。
pub fn sanitize_security_for_external(sec: &RoomSecurityConfig) -> RoomSecurityConfig {
    RoomSecurityConfig {
        token_enabled: sec.token_enabled,
        token: String::new(),
        persist_token: sec.persist_token,
        require_pin: sec.require_pin,
        pin: None,
        access_mode: sec.access_mode,
        default_ttl_secs: sec.default_ttl_secs,
        default_single_use: sec.default_single_use,
    }
}

/// WebSocket 连接握手时携带的凭据快照（用于 `auth_epoch` 变更与实时消息复检）。
#[derive(Debug, Clone)]
pub(crate) struct WsConnectionAuth {
    pub presented_token: Option<String>,
    pub presented_pin_session: Option<String>,
    pub is_host_session: bool,
}

#[derive(Debug, Clone)]
struct PinFailState {
    fails: u32,
    locked_until: Option<Instant>,
}

/// 基于客户端 IP 的内存 PIN 暴力破解限流器。
/// 连续错误达到 `PIN_MAX_FAILS`（5 次）后锁定 `PIN_LOCK_DURATION`（60 秒）；到期后自动重置计数而非永久封禁。
#[derive(Default)]
struct PinRateLimiter {
    entries: HashMap<String, PinFailState>,
}

impl PinRateLimiter {
    /// 检查指定 IP 当前是否处于 PIN 错误锁定窗口，若锁定返回剩余秒数。
    fn check_locked(&mut self, ip: &str) -> Option<u64> {
        let now = Instant::now();
        if let Some(st) = self.entries.get_mut(ip) {
            if let Some(until) = st.locked_until {
                if until > now {
                    return Some((until - now).as_secs().max(1));
                }
                // 锁定期已结束，重置计数
                st.fails = 0;
                st.locked_until = None;
            }
        }
        None
    }

    /// 记录一次 PIN 错误；达到阈值返回锁定秒数。
    fn record_failure(&mut self, ip: &str) -> Option<u64> {
        // 清理已过期的旧锁记录防止内存增长
        let now = Instant::now();
        if self.entries.len() > 1024 {
            self.entries
                .retain(|_, v| v.locked_until.map(|u| u > now).unwrap_or(true));
        }
        let st = self.entries.entry(ip.to_string()).or_insert(PinFailState {
            fails: 0,
            locked_until: None,
        });
        st.fails = st.fails.saturating_add(1);
        if st.fails >= PIN_MAX_FAILS {
            let until = now + PIN_LOCK_DURATION;
            st.locked_until = Some(until);
            st.fails = 0;
            return Some(PIN_LOCK_DURATION.as_secs());
        }
        None
    }

    fn clear(&mut self, ip: &str) {
        self.entries.remove(ip);
    }
}

/// 局域网对端「星轨光波」轻量滑动窗口限流器（按 IP，10 秒最多 12 次，硬容量上限 1024 且 GC 节流）。
struct PeerPulseRateLimiter {
    hits: HashMap<String, VecDeque<Instant>>,
    last_gc: Instant,
}

impl Default for PeerPulseRateLimiter {
    fn default() -> Self {
        Self {
            hits: HashMap::new(),
            last_gc: Instant::now(),
        }
    }
}

impl PeerPulseRateLimiter {
    fn check_and_record(&mut self, ip: &str) -> Result<(), u64> {
        let now = Instant::now();
        if now.duration_since(self.last_gc) >= PEER_PULSE_GC_INTERVAL
            || self.hits.len() >= MAX_TRACKED_IPS
        {
            self.hits.retain(|_, q| {
                q.back()
                    .map(|ts| now.duration_since(*ts) < PEER_PULSE_WINDOW)
                    .unwrap_or(false)
            });
            self.last_gc = now;
        }
        if !self.hits.contains_key(ip) && self.hits.len() >= MAX_TRACKED_IPS {
            // 清理后仍满时淘汰最旧最近命中时间对应的 IP，严格保证表容量 <= MAX_TRACKED_IPS
            let oldest_ip = self
                .hits
                .iter()
                .min_by_key(|(_, q)| q.back().copied())
                .map(|(k, _)| k.clone());
            if let Some(evict_key) = oldest_ip {
                self.hits.remove(&evict_key);
            }
        }
        let queue = self.hits.entry(ip.to_string()).or_default();
        while let Some(&front) = queue.front() {
            if now.duration_since(front) >= PEER_PULSE_WINDOW {
                queue.pop_front();
            } else {
                break;
            }
        }
        if queue.len() >= PEER_PULSE_MAX_PER_WINDOW {
            let retry_after = queue
                .front()
                .map(|oldest| {
                    PEER_PULSE_WINDOW
                        .saturating_sub(now.duration_since(*oldest))
                        .as_secs()
                        .max(1)
                })
                .unwrap_or(1);
            return Err(retry_after);
        }
        queue.push_back(now);
        Ok(())
    }
}

/// 核心引擎对外广播事件（供 Tauri `desktop-shell` 映射到 `qdrop://*`）。
#[derive(Debug, Clone)]
pub enum CoreEvent {
    /// 桌面端完整状态快照变化（对应 `qdrop://state-changed`）。
    StateChanged(AppStateSnapshot),
    /// 房间实时增量事件（对应 `qdrop://ws-event`）。
    WsEvent(WsServerEvent),
    /// 悬浮胶囊状态变化（对应 `qdrop://shelf-state`）。
    ShelfChanged(ShelfState),
    /// 跨窗口轻提示（对应 `qdrop://toast`）。
    Toast(ToastEvent),
}

/// 引擎可变内存状态（受 `EngineInner::state` 读写锁保护）。
///
/// 关键不变量：
/// - `stored_paths` 与对外序列化的 `items` 分离，防止真实本地路径通过 HTTP/WS 意外暴露给外部客户端；
/// - `claimed_single_use` 记录当前正在完整下载中的阅后即焚条目，保证并发双下最多成功一个；
/// - `client_conn_ids` 记录每个 `client_id` 最新的单调递增 `conn_id`，防止旧连接断线误踢新重连会话。
struct MutableState {
    server_running: bool,
    bind_ip: String,
    port: u16,
    interfaces: Vec<NetworkInterfaceInfo>,
    items: Vec<RoomItem>,
    stored_paths: HashMap<String, PathBuf>,
    claimed_single_use: HashSet<String>,
    collab: CollabDocState,
    clients: HashMap<String, ConnectedClient>,
    client_conn_ids: HashMap<String, u64>,
    transfers: HashMap<String, TransferProgressEvent>,
    security: RoomSecurityConfig,
    settings: AppSettings,
    shelf: ShelfState,
    last_emitted_shelf: Option<ShelfState>,
    verified_pin_sessions: HashMap<String, Instant>,
}

impl MutableState {
    fn compute_shelf_state(&self) -> ShelfState {
        let active_transfers = self
            .transfers
            .values()
            .filter(|t| matches!(t.status, TransferStatus::Active | TransferStatus::Pending))
            .count();
        ShelfState {
            visible: self.shelf.visible,
            expanded: self.shelf.expanded,
            item_count: self.items.len(),
            active_transfers,
        }
    }
}

/// 引擎共享内部状态。
///
/// 锁边界约束：`state` 读写锁仅用于极短内存更新，严禁跨越 `.await`、磁盘 I/O 或网络调用持有；
/// `network_control_lock` 严格串行化网卡切换、网络刷新、节点重探与 mDNS 重启（锁序：`network_control_lock` -> `state` -> `discovery`）；
/// `auth_epoch_tx` 通过 `watch` 通道将安全策略变更即时推送至所有存活 WebSocket 任务，避免轮询开销。
struct EngineInner {
    started_at: Instant,
    room_id: String,
    host_pin_session: String,
    ephemeral: bool,
    storage: AppStorage,
    network_control_lock: Mutex<()>,
    discovery: RwLock<DiscoveryService>,
    server_task: RwLock<Option<JoinHandle<()>>>,
    ttl_started: AtomicBool,
    next_ws_conn_id: AtomicU64,
    auth_epoch: AtomicU64,
    auth_epoch_tx: watch::Sender<u64>,
    pin_limiter: Mutex<PinRateLimiter>,
    peer_pulse_limiter: Mutex<PeerPulseRateLimiter>,
    thumb_semaphore: Arc<tokio::sync::Semaphore>,
    thumb_inflight: Mutex<HashMap<ThumbCacheKey, Arc<ThumbFlightSlot>>>,
    ws_tx: broadcast::Sender<WsServerEvent>,
    core_tx: broadcast::Sender<CoreEvent>,
    state: RwLock<MutableState>,
}

/// QDrop 2.0 核心引擎（线程安全、轻量克隆）。
#[derive(Clone)]
pub struct QDropEngine {
    inner: Arc<EngineInner>,
}

impl QDropEngine {
    /// 创建并初始化核心引擎。
    ///
    /// - `data_dir` 为 `None` 时自动使用跨平台标准用户数据目录。
    pub fn new(data_dir: Option<PathBuf>) -> Result<Self, QDropError> {
        Self::new_with_mode(data_dir, false)
    }

    /// 创建临时/CLI 模式核心引擎：不覆写桌面端 `settings.json`。
    pub fn new_ephemeral(data_dir: Option<PathBuf>) -> Result<Self, QDropError> {
        Self::new_with_mode(data_dir, true)
    }

    fn new_with_mode(data_dir: Option<PathBuf>, ephemeral: bool) -> Result<Self, QDropError> {
        let has_custom_dir = data_dir.is_some();
        let dir = data_dir.unwrap_or_else(storage::default_data_dir);
        let settings_exists = dir.join("settings.json").is_file();
        let store = AppStorage::open(dir)?;
        let mut settings = store.load_settings();
        // 沙箱隔离：单元测试 / 独立临时目录尚未配置 settings.json（或 ephemeral）时默认落盘至 custom_dir/files，
        // 避免污染用户真实下载目录（如 D:\Downloads\QDrop）。
        if has_custom_dir && (!settings_exists || ephemeral) {
            settings.download_dir = store.files_dir().to_string_lossy().to_string();
        }

        let mut interfaces = network::list_interfaces(None);
        let preferred_ip = settings
            .preferred_interface
            .as_deref()
            .and_then(|pref| {
                interfaces
                    .iter()
                    .find(|i| i.name == pref || i.ip == pref)
                    .map(|i| i.ip.clone())
            });
        let bind_ip = preferred_ip.unwrap_or_else(|| network::recommended_ip(&interfaces));
        network::mark_active(&mut interfaces, &bind_ip);

        let room_id = format!("room_{}", generate_short_id());
        let host_pin_session = format!("host_{}", generate_token(24));
        let security = if ephemeral {
            RoomSecurityConfig {
                token_enabled: true,
                token: generate_token(12),
                persist_token: false,
                ..RoomSecurityConfig::default()
            }
        } else {
            match store.load_security() {
                Some(mut existing)
                    if existing.persist_token && !existing.token.trim().is_empty() =>
                {
                    // 兜底清除历史或异常文件中的明文 PIN 与重启锁死风险
                    existing.pin = None;
                    existing.require_pin = false;
                    existing
                }
                _ => {
                    // 默认不持久化令牌：每次启动生成全新 96-bit CSPRNG 令牌，且不写入磁盘
                    if let Err(err) = store.delete_security() {
                        tracing::warn!("清理无效或未启用的 security.json 失败: {}", err);
                    }
                    RoomSecurityConfig {
                        token_enabled: true,
                        token: generate_token(12),
                        persist_token: false,
                        ..RoomSecurityConfig::default()
                    }
                }
            }
        };

        let (ws_tx, _) = broadcast::channel::<WsServerEvent>(256);
        let (core_tx, _) = broadcast::channel::<CoreEvent>(256);
        let (auth_epoch_tx, _) = watch::channel::<u64>(0);

        let thumb_concurrency = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 4);

        let inner = Arc::new(EngineInner {
            started_at: Instant::now(),
            room_id: room_id.clone(),
            host_pin_session,
            ephemeral,
            storage: store,
            network_control_lock: Mutex::new(()),
            discovery: RwLock::new(DiscoveryService::disabled(room_id)),
            server_task: RwLock::new(None),
            ttl_started: AtomicBool::new(false),
            next_ws_conn_id: AtomicU64::new(0),
            auth_epoch: AtomicU64::new(0),
            auth_epoch_tx,
            pin_limiter: Mutex::new(PinRateLimiter::default()),
            peer_pulse_limiter: Mutex::new(PeerPulseRateLimiter::default()),
            thumb_semaphore: Arc::new(tokio::sync::Semaphore::new(thumb_concurrency)),
            thumb_inflight: Mutex::new(HashMap::new()),
            ws_tx,
            core_tx,
            state: RwLock::new(MutableState {
                server_running: false,
                bind_ip,
                port: settings.preferred_port,
                interfaces,
                items: Vec::new(),
                stored_paths: HashMap::new(),
                claimed_single_use: HashSet::new(),
                collab: CollabDocState::default(),
                clients: HashMap::new(),
                client_conn_ids: HashMap::new(),
                transfers: HashMap::new(),
                security,
                settings,
                shelf: ShelfState {
                    visible: false,
                    expanded: false,
                    item_count: 0,
                    active_transfers: 0,
                },
                last_emitted_shelf: None,
                verified_pin_sessions: HashMap::new(),
            }),
        });

        let engine = Self { inner };

        // 启动时清理目标下载目录残留的 .qdrop-*.part 临时上传文件（绝不触碰第三方 .part 或普通用户文件）
        let download_dir = engine.resolve_download_dir();
        if download_dir != engine.inner.storage.files_dir() {
            storage::cleanup_stale_part_files(&download_dir);
        }

        // 后台异步清理过期/超容量缩略图缓存（200 MB / 7 天），不阻塞引擎启动
        let thumbs_dir = engine.inner.storage.thumbs_dir().to_path_buf();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = tokio::task::spawn_blocking(move || {
                    let removed = storage::prune_thumbs_dir(
                        &thumbs_dir,
                        THUMB_CACHE_MAX_BYTES,
                        THUMB_CACHE_MAX_AGE_SECS,
                    );
                    if removed > 0 {
                        tracing::info!("已清理 {} 个过期或超容量缩略图缓存", removed);
                    }
                })
                .await;
            });
        }

        Ok(engine)
    }

    // ------------------------------------------------------------------------
    // 服务生命周期与路由
    // ------------------------------------------------------------------------

    /// 构建完整 Axum HTTP/WS 路由（供真实服务与无端口单元测试共用）。
    pub fn build_router(&self) -> axum::Router {
        server::build_router(self.clone())
    }

    /// 启动 HTTP + WebSocket 服务、TTL 清理任务与 mDNS 局域网广播。
    pub async fn start_server(&self) -> Result<AppStateSnapshot, QDropError> {
        self.start_ttl_task();

        let preferred_port = self.settings().preferred_port;
        let port = network::find_available_port(preferred_port);
        let listener = TcpListener::bind(("0.0.0.0", port))
            .await
            .map_err(|e| QDropError::Internal(format!("绑定端口 {} 失败: {}", port, e)))?;
        let actual_port = listener.local_addr()?.port();

        let (bind_ip, snap) = {
            let net_guard = self.lock_network_control();
            // 在网络控制锁内统一停止旧服务任务、更新状态、重启 mDNS 并写入新句柄，杜绝启停交错竞态
            self.stop_server_task();

            let bind_ip = {
                let mut st = self.write_state();
                let mut ifaces = network::list_interfaces(Some(&st.bind_ip));
                if !ifaces.iter().any(|i| i.ip == st.bind_ip) {
                    st.bind_ip = network::recommended_ip(&ifaces);
                }
                network::mark_active(&mut ifaces, &st.bind_ip);
                st.interfaces = ifaces;
                st.port = actual_port;
                st.server_running = true;
                st.bind_ip.clone()
            };

            let router = self.build_router();
            let handle = tokio::spawn(async move {
                let svc = router.into_make_service_with_connect_info::<SocketAddr>();
                if let Err(err) = axum::serve(listener, svc).await {
                    tracing::error!("QDrop HTTP 服务异常退出: {}", err);
                }
            });

            if let Ok(mut task_slot) = self.inner.server_task.write() {
                *task_slot = Some(handle);
            }

            // 重启 mDNS 广播与发现（容错降级，且保留已发现节点缓存）
            self.restart_discovery_locked(bind_ip.clone(), actual_port, &net_guard);
            let snap = self.snapshot();
            (bind_ip, snap)
        };

        tracing::info!("QDrop 核心服务已启动: http://{}:{}", bind_ip, actual_port);
        self.emit_core(CoreEvent::StateChanged(snap.clone()));
        Ok(snap)
    }

    /// 停止 HTTP 服务（保留内存房间与监听器，可随时重启）。
    pub fn stop_server(&self) {
        {
            let _net_guard = self.lock_network_control();
            self.stop_server_task();
            {
                let mut st = self.write_state();
                st.server_running = false;
            }
            if let Ok(d) = self.inner.discovery.read() {
                d.shutdown();
            }
        }
        self.emit_state_changed();
    }

    /// 关闭整个引擎（HTTP 服务与 mDNS）。
    pub fn shutdown(&self) {
        self.stop_server();
    }

    fn stop_server_task(&self) {
        if let Ok(mut slot) = self.inner.server_task.write() {
            if let Some(h) = slot.take() {
                h.abort();
            }
        }
    }

    /// 获取网络控制串行化互斥锁（绝不可在持有 `state` 锁时调用）。
    fn lock_network_control(&self) -> std::sync::MutexGuard<'_, ()> {
        self.inner
            .network_control_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    /// 在调用方已持有 `network_control_lock` 且**未**持有 `state` 锁的前提下重启 mDNS 服务，
    /// 并在替换前快照保留既有已发现节点缓存，防止雷达瞬间变空或直传找不到节点。
    fn restart_discovery_locked(
        &self,
        bind_ip: String,
        port: u16,
        _guard: &std::sync::MutexGuard<'_, ()>,
    ) {
        let old_disc = self.inner.discovery.read().ok().map(|d| d.clone());
        let old_peers = if let Some(old) = old_disc {
            let peers = old.list_peers();
            old.shutdown();
            peers
        } else {
            Vec::new()
        };

        let dev_name = self.settings().device_name;
        let eng = self.clone();
        let eng_changed = self.clone();
        let new_disc = DiscoveryService::start_with_peers(
            self.inner.room_id.clone(),
            dev_name,
            bind_ip,
            port,
            old_peers,
            Arc::new(move |peer| {
                eng.broadcast_ws(WsServerEvent::PeerDiscovered(peer));
                eng.emit_state_changed();
            }),
            Arc::new(move || {
                eng_changed.emit_state_changed();
            }),
        );
        if let Ok(mut slot) = self.inner.discovery.write() {
            *slot = new_disc;
        }
    }

    /// 启动后台 TTL 过期清理与被动网络切换检测循环（通过 `AtomicBool::compare_exchange` 单飞保护，服务重启不重复拉起任务）。
    fn start_ttl_task(&self) {
        if self
            .inner
            .ttl_started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let eng = self.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(5));
            interval.tick().await;
            loop {
                interval.tick().await;
                eng.purge_expired_items();
                let eng_bg = eng.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    eng_bg.refresh_network_if_changed();
                })
                .await;
            }
        });
    }

    /// 清理所有已过期条目并广播 `itemRemoved`。
    pub fn purge_expired_items(&self) -> usize {
        let now = now_millis();
        let expired_ids: Vec<String> = {
            let st = self.read_state();
            st.items
                .iter()
                .filter(|item| item.expires_at.map(|exp| exp <= now).unwrap_or(false))
                .map(|item| item.id.clone())
                .collect()
        };
        let mut count = 0usize;
        for id in expired_ids {
            if self.remove_item(&id, "expired").unwrap_or(false) {
                count += 1;
            }
        }
        count
    }

    /// 将当前房间内的可打包文件流式打包为 ZIP 并原子落盘至 `resolve_download_dir()`。
    ///
    /// - 若 `item_ids` 为 `Some(ids)` 且非空则按 ID 过滤，否则打包房间内全部文件；
    /// - 自动跳过纯文本/链接条目、`single_use`（阅后即焚）条目及本地文件不存在的条目；
    /// - 归档内同名文件自动通过 `dedupe_name` 去重；
    /// - 先写入同目录 `.part` 临时文件，完整落盘后原子重命名至最终 `.zip` 路径，异常自动清理。
    pub async fn export_room_zip(
        &self,
        item_ids: Option<Vec<String>>,
    ) -> Result<ExportZipResult, QDropError> {
        let filter_ids: Option<HashSet<String>> = item_ids.and_then(|ids| {
            let set: HashSet<String> = ids
                .into_iter()
                .map(|id| id.trim().to_string())
                .filter(|id| !id.is_empty())
                .collect();
            if set.is_empty() {
                None
            } else {
                Some(set)
            }
        });

        let mut used_names: HashSet<String> = HashSet::new();
        let mut entries: Vec<ZipSourceEntry> = Vec::new();
        for item in self.list_items() {
            if let Some(ref set) = filter_ids {
                if !set.contains(&item.id) {
                    continue;
                }
            }
            if item.single_use {
                continue;
            }
            let Some(meta) = item.file_meta else {
                continue;
            };
            let Some(local_path) = self.get_item_file_path(&item.id) else {
                continue;
            };
            if !local_path.is_file() {
                continue;
            }
            let entry_name = dedupe_name(&meta.file_name, &mut used_names);
            entries.push(ZipSourceEntry {
                entry_name,
                local_path,
            });
        }

        if entries.is_empty() {
            return Err(QDropError::BadRequest(
                "当前房间没有可打包的文件".to_string(),
            ));
        }

        let file_count = entries.len();
        let target_dir = self.resolve_download_dir();
        let (mut file_name, mut final_path) =
            allocate_unique_timestamped_path(&target_dir, "QDrop_bundle.zip");
        let part_path =
            target_dir.join(format!("{}{}.part", storage::QDROP_PART_PREFIX, generate_short_id()));

        let mut part_guard = TempPartGuard::new(part_path.clone());
        let file = tokio::fs::File::create(&part_path).await?;
        let mut writer = BufWriter::with_capacity(STREAM_BUF_SIZE, file);

        stream_zip_to_writer(&mut writer, entries).await?;
        writer.flush().await?;
        writer.shutdown().await?;
        drop(writer);

        if final_path.exists() {
            let (retry_name, retry_path) =
                allocate_unique_timestamped_path(&target_dir, "QDrop_bundle.zip");
            file_name = retry_name;
            final_path = retry_path;
        }
        tokio::fs::rename(&part_path, &final_path).await?;
        part_guard.commit();

        let size_bytes = tokio::fs::metadata(&final_path).await?.len();
        Ok(ExportZipResult {
            file_name,
            local_path: final_path.to_string_lossy().to_string(),
            file_count,
            size_bytes,
        })
    }

    // ------------------------------------------------------------------------
    // 事件订阅与状态快照
    // ------------------------------------------------------------------------

    /// 订阅核心事件广播（`StateChanged` / `WsEvent` / `ShelfChanged` / `Toast`）。
    pub fn subscribe_events(&self) -> broadcast::Receiver<CoreEvent> {
        self.inner.core_tx.subscribe()
    }

    /// 订阅 WebSocket 增量事件广播。
    pub fn subscribe_ws(&self) -> broadcast::Receiver<WsServerEvent> {
        self.inner.ws_tx.subscribe()
    }

    /// 广播轻提示事件。
    pub fn emit_toast(&self, level: ToastLevel, title: impl Into<String>, description: Option<String>) {
        self.emit_core(CoreEvent::Toast(ToastEvent {
            level,
            title: title.into(),
            description,
        }));
    }

    /// 获取桌面端完整状态快照。
    pub fn snapshot(&self) -> AppStateSnapshot {
        let peers = self.list_peers();
        let st = self.read_state();
        let server_url = format!("http://{}:{}", st.bind_ip, st.port);
        let qr_url = if st.security.token_enabled && !st.security.token.is_empty() {
            format!("{}/?t={}", server_url, st.security.token)
        } else {
            server_url.clone()
        };
        let mut clients: Vec<ConnectedClient> = st.clients.values().cloned().collect();
        clients.sort_by(|a, b| b.connected_at.cmp(&a.connected_at));
        let mut transfers: Vec<TransferProgressEvent> = st.transfers.values().cloned().collect();
        transfers.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

        let active_transfers = transfers
            .iter()
            .filter(|t| matches!(t.status, TransferStatus::Active | TransferStatus::Pending))
            .count();

        let mut shelf = st.shelf.clone();
        shelf.item_count = st.items.len();
        shelf.active_transfers = active_transfers;

        AppStateSnapshot {
            server_running: st.server_running,
            server_url,
            qr_url,
            bind_ip: st.bind_ip.clone(),
            port: st.port,
            version: CORE_VERSION.to_string(),
            interfaces: st.interfaces.clone(),
            items: st.items.clone(),
            collab: st.collab.clone(),
            clients,
            peers,
            transfers,
            security: st.security.clone(),
            settings: st.settings.clone(),
            shelf,
            host_pin_session: self.inner.host_pin_session.clone(),
            updated_at: now_millis(),
        }
    }

    /// 构建 WebSocket `RoomSnapshot` 载荷（对外部客户端脱敏 `token` / `pin`）。
    pub fn room_snapshot_payload(&self) -> RoomSnapshotPayload {
        let peers = self.list_peers();
        let st = self.read_state();
        let clients: Vec<ConnectedClient> = st.clients.values().cloned().collect();
        RoomSnapshotPayload {
            items: st.items.clone(),
            collab: st.collab.clone(),
            clients,
            security: sanitize_security_for_external(&st.security),
            peers,
            server_time: now_millis(),
        }
    }

    // ------------------------------------------------------------------------
    // 房间条目操作
    // ------------------------------------------------------------------------

    /// 获取全部未过期房间条目（最新在前）。
    pub fn list_items(&self) -> Vec<RoomItem> {
        let now = now_millis();
        self.read_state()
            .items
            .iter()
            .filter(|item| item.expires_at.map(|exp| exp > now).unwrap_or(true))
            .cloned()
            .collect()
    }

    /// 按 ID 获取单条未过期条目。
    pub fn get_item(&self, id: &str) -> Option<RoomItem> {
        let now = now_millis();
        self.read_state()
            .items
            .iter()
            .find(|item| item.id == id && item.expires_at.map(|exp| exp > now).unwrap_or(true))
            .cloned()
    }

    /// 获取条目在本地磁盘上的真实路径（仅内部服务端使用）。
    pub fn get_item_file_path(&self, id: &str) -> Option<PathBuf> {
        self.read_state().stored_paths.get(id).cloned()
    }

    /// 将本地文件或目录加入当前房间（零拷贝引用原路径，不复制文件体）。
    ///
    /// 目录将安全递归展开普通文件（跳过符号链接与 `.git`/`node_modules`/`target`，
    /// 单次上限 500 个文件）。
    pub fn add_local_files(
        &self,
        paths: Vec<PathBuf>,
        single_use: Option<bool>,
        ttl_secs: Option<u64>,
    ) -> Result<Vec<RoomItem>, QDropError> {
        let sender_device = self.settings().device_name;
        self.add_local_files_with_sender(paths, single_use, ttl_secs, "host", &sender_device, true)
    }

    fn add_local_files_with_sender(
        &self,
        paths: Vec<PathBuf>,
        single_use: Option<bool>,
        ttl_secs: Option<u64>,
        sender_client_id: &str,
        sender_device: &str,
        from_host: bool,
    ) -> Result<Vec<RoomItem>, QDropError> {
        let mut collected: Vec<PathBuf> = Vec::new();
        let mut truncated = false;
        let mut visited_dirs = 0usize;
        for path in paths {
            if collect_files_from_path_inner(
                &path,
                &mut collected,
                MAX_FOLDER_FILES,
                &mut visited_dirs,
                MAX_VISITED_DIRS,
            ) {
                truncated = true;
                break;
            }
        }

        if truncated {
            self.emit_toast(
                ToastLevel::Warning,
                "目录文件过多已截断",
                Some(format!(
                    "单次最多添加 {} 个文件（最多扫描 {} 个目录），其余已跳过",
                    MAX_FOLDER_FILES, MAX_VISITED_DIRS
                )),
            );
        }

        let (mut existing_names, default_single_use, default_ttl_secs) = {
            let st = self.read_state();
            let set: HashSet<String> = st
                .items
                .iter()
                .filter_map(|it| it.file_meta.as_ref().map(|m| m.file_name.to_ascii_lowercase()))
                .collect();
            (set, st.security.default_single_use, st.security.default_ttl_secs)
        };
        let eff_single_use = single_use.unwrap_or(default_single_use);
        let eff_ttl = ttl_secs.or(default_ttl_secs);
        let dir = if from_host {
            TransferDirection::Download
        } else {
            TransferDirection::Upload
        };

        let mut prepared: Vec<(PathBuf, RoomItem, HistoryRecord)> =
            Vec::with_capacity(collected.len());
        for path in collected {
            let Ok(meta) = std::fs::metadata(&path) else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let raw_name = path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "file".to_string());
            let file_name = dedupe_name(&sanitize_file_name(&raw_name), &mut existing_names);
            let (item, history) = self.build_file_item_and_history(
                path.clone(),
                file_name,
                None,
                meta.len(),
                None,
                0,
                sender_client_id.to_string(),
                sender_device.to_string(),
                from_host,
                dir,
                eff_single_use,
                eff_ttl,
                None,
            );
            prepared.push((path, item, history));
        }

        if prepared.is_empty() {
            return Ok(Vec::new());
        }

        let mut added = Vec::with_capacity(prepared.len());
        let mut history_records = Vec::with_capacity(prepared.len());
        let mut front_items = Vec::with_capacity(prepared.len());
        {
            let mut st = self.write_state();
            for (path, item, history) in prepared {
                st.stored_paths.insert(item.id.clone(), path);
                added.push(item.clone());
                front_items.push(item);
                history_records.push(history);
            }
            // 与逐条 insert(0, ...) 保持相同顺序（最后添加的条目在最前），避免 O(N*(N+M)) 搬移
            front_items.reverse();
            st.items.splice(0..0, front_items);
        }

        if let Err(err) = self.inner.storage.insert_history_batch(&history_records) {
            tracing::warn!("批量写入文件历史记录失败: {}", err);
        }

        for item in &added {
            self.broadcast_ws(WsServerEvent::ItemAdded(item.clone()));
        }
        self.emit_shelf_changed();
        self.emit_state_changed();
        Ok(added)
    }

    /// 供异步 HTTP 接口使用：在 `spawn_blocking` 中解析图片尺寸，避免阻塞 Tokio worker。
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn register_uploaded_file_async(
        &self,
        stored_path: PathBuf,
        sanitized_name: String,
        mime_hint: Option<String>,
        size_bytes: u64,
        sha256: String,
        duration_ms: u64,
        sender_client_id: String,
        sender_device: String,
        direction: TransferDirection,
        single_use: Option<bool>,
        ttl_secs: Option<u64>,
        emit_snapshot: bool,
    ) -> RoomItem {
        let mime_type = detect_mime(&sanitized_name, mime_hint.as_deref());
        let has_thumbnail = is_thumbnailable_image(&sanitized_name, &mime_type);
        let path_clone = stored_path.clone();

        let precomputed = if has_thumbnail {
            tokio::task::spawn_blocking(move || {
                image::ImageReader::open(&path_clone)
                    .ok()
                    .and_then(|r| r.with_guessed_format().ok())
                    .and_then(|r| r.into_dimensions().ok())
            })
            .await
            .ok()
        } else {
            Some(None)
        };

        let item = self.create_and_insert_file_item(
            stored_path,
            sanitized_name,
            mime_hint.as_deref(),
            size_bytes,
            Some(sha256),
            duration_ms,
            sender_client_id,
            sender_device,
            false,
            direction,
            single_use,
            ttl_secs,
            precomputed,
        );
        if emit_snapshot {
            self.emit_shelf_changed();
            self.emit_state_changed();
        }
        item
    }

    #[allow(clippy::too_many_arguments)]
    fn build_file_item_and_history(
        &self,
        local_path: PathBuf,
        file_name: String,
        mime_hint: Option<&str>,
        size_bytes: u64,
        sha256: Option<String>,
        duration_ms: u64,
        sender_client_id: String,
        sender_device: String,
        from_host: bool,
        history_direction: TransferDirection,
        effective_single_use: bool,
        effective_ttl: Option<u64>,
        precomputed_dims: Option<Option<(u32, u32)>>,
    ) -> (RoomItem, HistoryRecord) {
        let id = format!("it_{}", generate_short_id());
        let now = now_millis();
        let expires_at = effective_ttl
            .filter(|t| *t > 0)
            .map(|t| now + (t as i64) * 1000);

        let mime_type = detect_mime(&file_name, mime_hint);
        let kind = classify_item_kind(&file_name, &mime_type);
        let extension = extension_of(&file_name);
        let has_thumbnail = is_thumbnailable_image(&file_name, &mime_type);
        let dims = if let Some(pre) = precomputed_dims {
            pre
        } else if has_thumbnail {
            image::ImageReader::open(&local_path)
                .ok()
                .and_then(|r| r.with_guessed_format().ok())
                .and_then(|r| r.into_dimensions().ok())
        } else {
            None
        };

        let download_url = format!("/files/{}", id);
        let preview_url = if is_inline_previewable(&file_name, &mime_type) {
            Some(format!("/files/{}?view=1", id))
        } else {
            None
        };
        let thumbnail_url = if has_thumbnail {
            Some(format!("/thumbs/{}", id))
        } else {
            None
        };

        let item = RoomItem {
            id: id.clone(),
            kind,
            title: file_name.clone(),
            text_content: None,
            text_mime_type: None,
            file_meta: Some(FileMeta {
                file_name: file_name.clone(),
                mime_type,
                size_bytes,
                extension,
                sha256: sha256.clone(),
                has_thumbnail,
                download_url,
                preview_url,
                thumbnail_url,
                local_path: Some(local_path.to_string_lossy().to_string()),
                width: dims.map(|d| d.0),
                height: dims.map(|d| d.1),
                duration_secs: None,
            }),
            sender_client_id,
            sender_device: sender_device.clone(),
            from_host,
            created_at: now,
            expires_at,
            single_use: effective_single_use,
            download_count: 0,
        };

        let avg_speed = if duration_ms > 0 {
            (size_bytes as f64 / (duration_ms as f64 / 1000.0)) as u64
        } else {
            0
        };
        let history = HistoryRecord {
            id: format!("hist_{}", generate_short_id()),
            item_id: Some(id),
            kind,
            direction: history_direction,
            title: file_name.clone(),
            file_name: Some(file_name),
            local_path: Some(local_path.to_string_lossy().to_string()),
            text_preview: None,
            size_bytes,
            duration_ms,
            avg_speed_bytes_per_sec: avg_speed,
            peer_device: sender_device,
            sha256,
            status: TransferStatus::Completed,
            error: None,
            created_at: now,
        };

        (item, history)
    }

    #[allow(clippy::too_many_arguments)]
    fn create_and_insert_file_item(
        &self,
        local_path: PathBuf,
        raw_name: String,
        mime_hint: Option<&str>,
        size_bytes: u64,
        sha256: Option<String>,
        duration_ms: u64,
        sender_client_id: String,
        sender_device: String,
        from_host: bool,
        history_direction: TransferDirection,
        single_use: Option<bool>,
        ttl_secs: Option<u64>,
        precomputed_dims: Option<Option<(u32, u32)>>,
    ) -> RoomItem {
        let (file_name, effective_single_use, eff_ttl) = {
            let st = self.read_state();
            let mut existing: HashSet<String> = st
                .items
                .iter()
                .filter_map(|it| it.file_meta.as_ref().map(|m| m.file_name.to_ascii_lowercase()))
                .collect();
            let deduped = dedupe_name(&sanitize_file_name(&raw_name), &mut existing);
            let su = single_use.unwrap_or(st.security.default_single_use);
            let t = ttl_secs.or(st.security.default_ttl_secs);
            (deduped, su, t)
        };

        let (item, history) = self.build_file_item_and_history(
            local_path.clone(),
            file_name,
            mime_hint,
            size_bytes,
            sha256,
            duration_ms,
            sender_client_id,
            sender_device,
            from_host,
            history_direction,
            effective_single_use,
            eff_ttl,
            precomputed_dims,
        );

        {
            let mut st = self.write_state();
            st.stored_paths.insert(item.id.clone(), local_path);
            st.items.insert(0, item.clone());
        }

        if let Err(err) = self.inner.storage.insert_history(&history) {
            tracing::warn!("写入文件历史记录失败: {}", err);
        }

        self.broadcast_ws(WsServerEvent::ItemAdded(item.clone()));
        item
    }

    /// 发布文本/链接条目到房间。
    pub fn add_text_item(
        &self,
        req: AddTextRequest,
        from_host: bool,
        sender_client_id: String,
    ) -> Result<RoomItem, QDropError> {
        let dir = if from_host {
            TransferDirection::Download
        } else {
            TransferDirection::Upload
        };
        self.add_text_item_with_direction(req, from_host, sender_client_id, dir)
    }

    /// 发布文本/链接条目到房间并指定历史传输方向（如 `PeerReceive`）。
    pub(crate) fn add_text_item_with_direction(
        &self,
        req: AddTextRequest,
        from_host: bool,
        sender_client_id: String,
        history_direction: TransferDirection,
    ) -> Result<RoomItem, QDropError> {
        let content = req.content;
        if content.trim().is_empty() {
            return Err(QDropError::BadRequest("文本内容不能为空".to_string()));
        }

        let now = now_millis();
        let id = format!("it_{}", generate_short_id());
        let kind = if looks_like_url(&content) {
            ItemKind::Link
        } else {
            ItemKind::Text
        };
        let title = req
            .title
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| text_preview_title(&content, 48));

        let (sender_device, expires_at) = {
            let st = self.read_state();
            let dev = req
                .device_name
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| st.settings.device_name.clone());
            let eff_ttl = req.ttl_secs.or(st.security.default_ttl_secs);
            let exp = eff_ttl.filter(|t| *t > 0).map(|t| now + (t as i64) * 1000);
            (dev, exp)
        };

        let item = RoomItem {
            id: id.clone(),
            kind,
            title: title.clone(),
            text_content: Some(content.clone()),
            text_mime_type: Some(
                req.mime_type
                    .unwrap_or_else(|| "text/plain; charset=utf-8".to_string()),
            ),
            file_meta: None,
            sender_client_id,
            sender_device: sender_device.clone(),
            from_host,
            created_at: now,
            expires_at,
            single_use: false,
            download_count: 0,
        };

        {
            let mut st = self.write_state();
            st.items.insert(0, item.clone());
        }

        let preview: String = content.chars().take(160).collect();
        if let Err(err) = self.inner.storage.insert_history(&HistoryRecord {
            id: format!("hist_{}", generate_short_id()),
            item_id: Some(id),
            kind,
            direction: history_direction,
            title,
            file_name: None,
            local_path: None,
            text_preview: Some(preview),
            size_bytes: content.len() as u64,
            duration_ms: 0,
            avg_speed_bytes_per_sec: 0,
            peer_device: sender_device,
            sha256: None,
            status: TransferStatus::Completed,
            error: None,
            created_at: now,
        }) {
            tracing::warn!("写入文本历史记录失败: {}", err);
        }

        self.broadcast_ws(WsServerEvent::ItemAdded(item.clone()));
        self.emit_shelf_changed();
        self.emit_state_changed();
        Ok(item)
    }

    /// 删除指定房间条目（仅清理 `data_dir/files` 内部托管文件，绝不误删用户从桌面拖入的零拷贝原文件）。
    pub fn remove_item(&self, id: &str, reason: &str) -> Result<bool, QDropError> {
        let removed_path = {
            let mut st = self.write_state();
            let before = st.items.len();
            st.items.retain(|it| it.id != id);
            if st.items.len() == before {
                return Ok(false);
            }
            st.claimed_single_use.remove(id);
            st.stored_paths.remove(id)
        };

        if let Some(p) = removed_path {
            self.cleanup_managed_file(&p);
        }
        self.cleanup_thumb_cache(id);

        self.broadcast_ws(WsServerEvent::ItemRemoved(ItemRemovedPayload {
            id: id.to_string(),
            reason: reason.to_string(),
        }));
        self.emit_shelf_changed();
        self.emit_state_changed();
        Ok(true)
    }

    /// 清空当前房间。
    pub fn clear_room(&self, keep_collab: bool) {
        let (removed_ids, removed_paths) = {
            let mut st = self.write_state();
            let ids: Vec<String> = st.items.iter().map(|it| it.id.clone()).collect();
            let paths: Vec<PathBuf> = st.stored_paths.drain().map(|(_, p)| p).collect();
            st.items.clear();
            st.claimed_single_use.clear();
            if !keep_collab {
                st.collab = CollabDocState::default();
            }
            (ids, paths)
        };

        for p in removed_paths {
            self.cleanup_managed_file(&p);
        }
        let removed_id_set: HashSet<String> = removed_ids.into_iter().collect();
        self.cleanup_thumb_cache_batch(&removed_id_set);

        self.broadcast_ws(WsServerEvent::RoomCleared(RoomClearedPayload {
            keep_collab,
        }));
        self.emit_shelf_changed();
        self.emit_state_changed();
    }

    pub(crate) fn increment_download_count(&self, id: &str) {
        let updated = {
            let mut st = self.write_state();
            if let Some(item) = st.items.iter_mut().find(|it| it.id == id) {
                item.download_count = item.download_count.saturating_add(1);
                true
            } else {
                false
            }
        };
        if updated {
            self.emit_state_changed();
        }
    }

    /// 原子认领阅后即焚文件的完整传输资格，杜绝并发双下载同一条目。
    /// 仅当条目仍存在、未过期、`single_use == true` 且未被其他完整传输占用时返回 `true`。
    /// 校验与 `claimed_single_use.insert()` 在同一写锁临界区内完成，消除检查-写入竞态（TOCTOU）。
    pub(crate) fn claim_single_use_delivery(&self, id: &str) -> bool {
        let now = now_millis();
        let mut st = self.write_state();
        let valid = st.items.iter().any(|it| {
            it.id == id
                && it.single_use
                && it.expires_at.map(|exp| exp > now).unwrap_or(true)
        });
        if !valid {
            return false;
        }
        st.claimed_single_use.insert(id.to_string())
    }

    /// 释放未到达 EOF 即中断的阅后即焚传输认领，允许客户端重新下载。
    pub(crate) fn release_single_use_claim(&self, id: &str) {
        self.write_state().claimed_single_use.remove(id);
    }

    fn cleanup_managed_file(&self, path: &Path) {
        let managed_root = self.inner.storage.files_dir();
        if path.starts_with(managed_root) {
            let _ = std::fs::remove_file(path);
        }
    }

    fn cleanup_thumb_cache(&self, id: &str) {
        let prefix = format!("{}_", id);
        if let Ok(entries) = std::fs::read_dir(self.inner.storage.thumbs_dir()) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    let lower = name.to_ascii_lowercase();
                    if name.starts_with(&prefix)
                        && (lower.ends_with(".jpg") || lower.ends_with(".tmp"))
                    {
                        let _ = std::fs::remove_file(&path);
                    }
                }
            }
        }
    }

    fn cleanup_thumb_cache_batch(&self, ids: &HashSet<String>) {
        if ids.is_empty() {
            return;
        }
        if let Ok(entries) = std::fs::read_dir(self.inner.storage.thumbs_dir()) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    let lower = name.to_ascii_lowercase();
                    if !(lower.ends_with(".jpg") || lower.ends_with(".tmp")) {
                        continue;
                    }
                    // 兼容新格式 {id}_{width}_{len}_{mtime}.jpg/.{uuid}.tmp 与旧格式 {id}_{width}.jpg/.tmp
                    let matched = name
                        .char_indices()
                        .any(|(idx, ch)| ch == '_' && ids.contains(&name[..idx]));
                    if matched {
                        let _ = std::fs::remove_file(&path);
                    }
                }
            }
        }
    }

    // ------------------------------------------------------------------------
    // 协作文档（乐观并发）
    // ------------------------------------------------------------------------

    pub fn get_collab(&self) -> CollabDocState {
        self.read_state().collab.clone()
    }

    /// 更新协作文档；若 `base_version != current.version` 则返回 `Err(最新文档)`（供 HTTP 409 使用）。
    pub fn update_collab(&self, req: CollabUpdateRequest) -> Result<CollabDocState, CollabDocState> {
        let updated = {
            let mut st = self.write_state();
            if req.base_version != st.collab.version {
                return Err(st.collab.clone());
            }
            st.collab = CollabDocState {
                content: req.content,
                version: st.collab.version + 1,
                updated_at: now_millis(),
                updated_by_client_id: req.client_id,
                updated_by_device: req.device_name,
            };
            st.collab.clone()
        };

        self.broadcast_ws(WsServerEvent::CollabUpdated(updated.clone()));
        self.emit_state_changed();
        Ok(updated)
    }

    /// 供桌面端 Tauri IPC `update_collab` 使用：返回结构化的同步结果（永不报 403 PIN_REQUIRED）。
    pub fn update_collab_sync(&self, req: CollabUpdateRequest) -> CollabSyncResult {
        match self.update_collab(req) {
            Ok(doc) => CollabSyncResult {
                ok: true,
                conflict: false,
                doc,
            },
            Err(doc) => CollabSyncResult {
                ok: false,
                conflict: true,
                doc,
            },
        }
    }

    // ------------------------------------------------------------------------
    // 安全配置 / 网络 / 应用设置 / 悬浮胶囊
    // ------------------------------------------------------------------------

    pub fn security_config(&self) -> RoomSecurityConfig {
        self.read_state().security.clone()
    }

    pub fn host_pin_session(&self) -> &str {
        &self.inner.host_pin_session
    }

    pub(crate) fn subscribe_auth_epoch(&self) -> watch::Receiver<u64> {
        self.inner.auth_epoch_tx.subscribe()
    }

    /// 更新房间安全配置。
    ///
    /// 安全状态机：仅当访问令牌变更/重新开启或 PIN 锁收紧时才递增 `auth_epoch` 并清空外部 `verified_pin_sessions`，
    /// 通过 `watch` 通道通知所有存活 WebSocket 任务立即复检并踢出失效连接；宿主机 `host_pin_session` 始终豁免。
    pub fn update_security(&self, mut config: RoomSecurityConfig) -> RoomSecurityConfig {
        if config.token_enabled && config.token.trim().is_empty() {
            config.token = generate_token(12);
        }
        let should_revoke = {
            let mut st = self.write_state();
            let old_token_enabled = st.security.token_enabled;
            let old_token = st.security.token.clone();
            let old_pin = st.security.pin.clone();
            let old_req = st.security.require_pin;
            st.security = config.clone();

            let token_changed =
                config.token != old_token || (config.token_enabled && !old_token_enabled);
            let pin_tightened =
                config.pin != old_pin || (config.require_pin && !old_req);
            let revoke = token_changed || pin_tightened;
            if revoke {
                // 仅清空外部验证会话，宿主机 host_pin_session 永不受影响
                st.verified_pin_sessions.clear();
            }
            revoke
        };

        if should_revoke {
            let next_epoch = self.inner.auth_epoch.fetch_add(1, Ordering::SeqCst) + 1;
            let _ = self.inner.auth_epoch_tx.send(next_epoch);
        }

        if !self.inner.ephemeral {
            if config.persist_token {
                if let Err(err) = self.inner.storage.save_security(&config) {
                    tracing::warn!("保存房间安全配置失败: {}", err);
                }
            } else if let Err(err) = self.inner.storage.delete_security() {
                tracing::warn!("清除房间安全配置失败: {}", err);
            }
        }

        // 外部 WS 严格广播脱敏配置；桌面端 StateChanged 继续携带完整配置供房主查看
        self.broadcast_ws(WsServerEvent::SecurityUpdated(
            sanitize_security_for_external(&config),
        ));
        self.emit_state_changed();
        config
    }

    pub(crate) fn register_pin_session(&self, token: &str) {
        let mut st = self.write_state();
        let now = Instant::now();
        st.verified_pin_sessions
            .retain(|_, ts| now.duration_since(*ts) < PIN_SESSION_TTL);
        while st.verified_pin_sessions.len() >= MAX_PIN_SESSIONS {
            let oldest_key = st
                .verified_pin_sessions
                .iter()
                .min_by_key(|(_, ts)| **ts)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest_key {
                st.verified_pin_sessions.remove(&k);
            } else {
                break;
            }
        }
        st.verified_pin_sessions.insert(token.to_string(), now);
    }

    pub(crate) fn is_host_pin_session(&self, token: &str) -> bool {
        constant_time_eq(token, &self.inner.host_pin_session)
    }

    fn is_valid_external_pin_session(&self, token: &str) -> bool {
        let now = Instant::now();
        let (found, expired) = {
            let st = self.read_state();
            match st.verified_pin_sessions.get(token) {
                Some(ts) => {
                    if now.duration_since(*ts) < PIN_SESSION_TTL {
                        (true, false)
                    } else {
                        (false, true)
                    }
                }
                None => (false, false),
            }
        };
        if expired {
            self.write_state().verified_pin_sessions.remove(token);
        }
        found
    }

    pub(crate) fn is_valid_pin_session(&self, token: &str) -> bool {
        self.is_host_pin_session(token) || self.is_valid_external_pin_session(token)
    }

    /// 实时复检已建立 WebSocket 连接是否仍满足当前房间 `token` 与 `require_pin` 策略。
    pub(crate) fn revalidate_ws_auth(
        &self,
        auth: &WsConnectionAuth,
    ) -> Result<(), (&'static str, &'static str)> {
        if auth.is_host_session {
            return Ok(());
        }
        let sec = self.security_config();
        let pin_session_valid = auth
            .presented_pin_session
            .as_deref()
            .map(|t| self.is_valid_external_pin_session(t))
            .unwrap_or(false);

        if sec.token_enabled && !sec.token.is_empty() {
            let token_valid = pin_session_valid
                || auth
                    .presented_token
                    .as_deref()
                    .map(|t| constant_time_eq(t, &sec.token))
                    .unwrap_or(false);
            if !token_valid {
                return Err(("UNAUTHORIZED", "访问令牌已失效，请重新扫码连接"));
            }
        }
        if sec.require_pin && !pin_session_valid {
            return Err(("PIN_REQUIRED", "房间安全锁已变更，请重新输入 PIN 解锁"));
        }
        Ok(())
    }

    pub(crate) fn check_pin_locked(&self, ip: &str) -> Option<u64> {
        self.inner
            .pin_limiter
            .lock()
            .ok()
            .and_then(|mut lim| lim.check_locked(ip))
    }

    pub(crate) fn record_pin_failure(&self, ip: &str) -> Option<u64> {
        self.inner
            .pin_limiter
            .lock()
            .ok()
            .and_then(|mut lim| lim.record_failure(ip))
    }

    pub(crate) fn clear_pin_failures(&self, ip: &str) {
        if let Ok(mut lim) = self.inner.pin_limiter.lock() {
            lim.clear(ip);
        }
    }

    pub(crate) fn check_peer_pulse_rate_limit(&self, ip: &str) -> Result<(), u64> {
        let mut lim = self
            .inner
            .peer_pulse_limiter
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        lim.check_and_record(ip)
    }

    pub fn list_interfaces(&self) -> Vec<NetworkInterfaceInfo> {
        let active_ip = self.read_state().bind_ip.clone();
        network::list_interfaces(Some(&active_ip))
    }

    /// 重新枚举本机可用网卡，按需更新状态并重启 mDNS（无变化且非强制时零写锁、零事件、零 Toast）。
    pub fn refresh_network(&self, force_discovery_restart: bool) -> AppStateSnapshot {
        let (_, snap) = self.refresh_network_inner(force_discovery_restart, false);
        snap.unwrap_or_else(|| self.snapshot())
    }

    /// 被动检测网络变化：仅在网卡列表或当前 `bind_ip` 发生实际变化时更新状态、重启 mDNS 并发送 Toast。
    pub fn refresh_network_if_changed(&self) -> bool {
        let (changed, _) = self.refresh_network_inner(false, true);
        changed
    }

    fn refresh_network_inner(
        &self,
        force_discovery_restart: bool,
        emit_auto_switch_toast: bool,
    ) -> (bool, Option<AppStateSnapshot>) {
        let (list_changed, bind_changed, next_ip, port) = {
            let net_guard = self.lock_network_control();
            let mut ifaces = network::list_interfaces(None);

            let (list_changed, current_bind_ip, preferred_interface) = {
                let st = self.read_state();
                let changed = st.interfaces.len() != ifaces.len()
                    || st
                        .interfaces
                        .iter()
                        .zip(ifaces.iter())
                        .any(|(a, b)| a.name != b.name || a.ip != b.ip);
                (
                    changed,
                    st.bind_ip.clone(),
                    st.settings.preferred_interface.clone(),
                )
            };

            let keep_current = current_bind_ip != "127.0.0.1"
                && ifaces.iter().any(|i| i.ip == current_bind_ip);
            let next_ip = if keep_current {
                current_bind_ip.clone()
            } else {
                preferred_interface
                    .as_deref()
                    .and_then(|pref| {
                        ifaces
                            .iter()
                            .find(|i| i.name == pref || i.ip == pref)
                            .map(|i| i.ip.clone())
                    })
                    .unwrap_or_else(|| network::recommended_ip(&ifaces))
            };

            let bind_changed = next_ip != current_bind_ip;
            if !list_changed && !bind_changed && !force_discovery_restart {
                return (false, None);
            }

            network::mark_active(&mut ifaces, &next_ip);
            let (port, running) = {
                let mut st = self.write_state();
                st.interfaces = ifaces;
                st.bind_ip = next_ip.clone();
                (st.port, st.server_running)
            };

            if running && (bind_changed || force_discovery_restart) {
                self.restart_discovery_locked(next_ip.clone(), port, &net_guard);
            }
            (list_changed, bind_changed, next_ip, port)
        };

        let snap = self.snapshot();
        self.emit_core(CoreEvent::StateChanged(snap.clone()));

        if emit_auto_switch_toast && bind_changed {
            self.emit_toast(
                ToastLevel::Info,
                "检测到网络切换",
                Some(format!("已自动更新访问地址为 http://{}:{}", next_ip, port)),
            );
        }

        (list_changed || bind_changed, Some(snap))
    }

    /// 切换绑定网卡并更新访问地址、二维码与 mDNS 广播。
    pub fn switch_network(&self, interface_name_or_ip: &str) -> Result<AppStateSnapshot, QDropError> {
        let new_settings = {
            let net_guard = self.lock_network_control();
            let mut ifaces = network::list_interfaces(None);
            let target = ifaces
                .iter()
                .find(|i| i.name == interface_name_or_ip || i.ip == interface_name_or_ip)
                .cloned()
                .ok_or_else(|| {
                    QDropError::NotFound(format!("未找到网卡: {}", interface_name_or_ip))
                })?;

            network::mark_active(&mut ifaces, &target.ip);
            let (port, running, new_settings) = {
                let mut st = self.write_state();
                st.bind_ip = target.ip.clone();
                st.interfaces = ifaces;
                st.settings.preferred_interface = Some(target.name.clone());
                (st.port, st.server_running, st.settings.clone())
            };

            if running {
                self.restart_discovery_locked(target.ip, port, &net_guard);
            }
            new_settings
        };

        if !self.inner.ephemeral {
            if let Err(err) = self.inner.storage.save_settings(&new_settings) {
                tracing::warn!("保存网卡偏好设置失败: {}", err);
            }
        }

        let snap = self.snapshot();
        self.emit_core(CoreEvent::StateChanged(snap.clone()));
        Ok(snap)
    }

    pub fn settings(&self) -> AppSettings {
        self.read_state().settings.clone()
    }

    pub fn update_settings(&self, mut settings: AppSettings) -> Result<AppSettings, QDropError> {
        if settings.download_dir.trim().is_empty() {
            settings.download_dir = storage::default_download_dir()
                .to_string_lossy()
                .to_string();
        }
        if settings.preferred_port == 0 {
            settings.preferred_port = 8080;
        }
        if settings.shelf_edge != "left" && settings.shelf_edge != "right" {
            settings.shelf_edge = "right".to_string();
        }
        settings.shelf_y_permille = settings.shelf_y_permille.min(1000);
        if !self.inner.ephemeral {
            self.inner.storage.save_settings(&settings)?;
        }
        {
            let net_guard = self.lock_network_control();
            let (device_name_changed, running, bind_ip, port) = {
                let mut st = self.write_state();
                let changed = st.settings.device_name != settings.device_name;
                st.settings = settings.clone();
                (changed, st.server_running, st.bind_ip.clone(), st.port)
            };
            if device_name_changed && running {
                self.restart_discovery_locked(bind_ip, port, &net_guard);
            }
        }
        self.emit_state_changed();
        Ok(settings)
    }

    pub fn shelf_state(&self) -> ShelfState {
        self.read_state().compute_shelf_state()
    }

    pub fn set_shelf_state(&self, visible: bool, expanded: bool) -> ShelfState {
        let next = {
            let mut st = self.write_state();
            st.shelf.visible = visible;
            st.shelf.expanded = expanded;
            let shelf = st.compute_shelf_state();
            st.shelf = shelf.clone();
            st.last_emitted_shelf = Some(shelf.clone());
            let _ = self.inner.core_tx.send(CoreEvent::ShelfChanged(shelf.clone()));
            shelf
        };
        self.emit_state_changed();
        next
    }

    // ------------------------------------------------------------------------
    // 客户端与进度广播
    // ------------------------------------------------------------------------

    pub fn list_clients(&self) -> Vec<ConnectedClient> {
        let mut list: Vec<ConnectedClient> = self.read_state().clients.values().cloned().collect();
        list.sort_by(|a, b| b.connected_at.cmp(&a.connected_at));
        list
    }

    /// 注册 WebSocket 客户端并分配全局单调递增的 `conn_id`，供断线清理时做 CAS 校验防重连误踢。
    pub(crate) fn register_client(&self, client: ConnectedClient) -> u64 {
        let conn_id = self.inner.next_ws_conn_id.fetch_add(1, Ordering::SeqCst) + 1;
        let clients = {
            let mut st = self.write_state();
            st.client_conn_ids.insert(client.client_id.clone(), conn_id);
            st.clients.insert(client.client_id.clone(), client);
            st.clients.values().cloned().collect::<Vec<_>>()
        };
        self.broadcast_ws(WsServerEvent::ClientsUpdated(clients));
        self.emit_state_changed();
        conn_id
    }

    /// 仅当当前登记的 `conn_id` 与断线连接一致时移除客户端。
    /// 若同一 `client_id` 已快速完成重连并覆盖了 `conn_id`，旧连接的迟到断线回调会安全忽略。
    pub(crate) fn remove_client_if_matches(&self, client_id: &str, conn_id: u64) {
        let clients = {
            let mut st = self.write_state();
            if st.client_conn_ids.get(client_id).copied() != Some(conn_id) {
                return;
            }
            st.client_conn_ids.remove(client_id);
            st.clients.remove(client_id);
            st.clients.values().cloned().collect::<Vec<_>>()
        };
        self.broadcast_ws(WsServerEvent::ClientsUpdated(clients));
        self.emit_state_changed();
    }

    pub(crate) fn touch_client(&self, client_id: &str) {
        if let Some(c) = self.write_state().clients.get_mut(client_id) {
            c.last_active_at = now_millis();
        }
    }

    pub(crate) fn update_client_name(&self, client_id: &str, name: &str) {
        let trimmed: String = name.trim().chars().take(64).collect();
        if trimmed.is_empty() {
            return;
        }
        let clients = {
            let mut st = self.write_state();
            if let Some(c) = st.clients.get_mut(client_id) {
                c.device_name = trimmed;
                c.last_active_at = now_millis();
            }
            st.clients.values().cloned().collect::<Vec<_>>()
        };
        self.broadcast_ws(WsServerEvent::ClientsUpdated(clients));
        self.emit_state_changed();
    }

    pub(crate) fn broadcast_progress(&self, ev: TransferProgressEvent) {
        {
            let mut st = self.write_state();
            st.transfers.insert(ev.transfer_id.clone(), ev.clone());
            // 仅保留最近 50 条传输状态防内存增长
            if st.transfers.len() > 50 {
                let oldest = st
                    .transfers
                    .iter()
                    .min_by_key(|(_, v)| v.updated_at)
                    .map(|(k, _)| k.clone());
                if let Some(k) = oldest {
                    st.transfers.remove(&k);
                }
            }
        }
        self.broadcast_ws(WsServerEvent::TransferProgress(ev));
        self.emit_shelf_changed();
    }

    // ------------------------------------------------------------------------
    // 历史记录
    // ------------------------------------------------------------------------

    pub fn get_history(&self, query: HistoryQuery) -> Result<Vec<HistoryRecord>, QDropError> {
        self.inner.storage.query_history(&query)
    }

    pub fn delete_history_item(&self, id: &str) -> Result<bool, QDropError> {
        self.inner.storage.delete_history_item(id)
    }

    pub fn clear_history(&self) -> Result<(), QDropError> {
        self.inner.storage.clear_history()
    }

    // ------------------------------------------------------------------------
    // 局域网节点与转发
    // ------------------------------------------------------------------------

    pub fn list_peers(&self) -> Vec<PeerDevice> {
        self.inner
            .discovery
            .read()
            .ok()
            .map(|d| d.list_peers())
            .unwrap_or_default()
    }

    /// 手动注册/更新已知局域网节点（供测试或直连 IP 场景使用）。
    pub fn upsert_peer(&self, peer: PeerDevice) {
        if let Ok(d) = self.inner.discovery.read() {
            d.upsert_peer(peer);
        }
    }

    /// 主动刷新局域网在线电脑节点：若服务正在运行则重启 mDNS 发现重新探测，并返回最新节点列表（保留既有缓存）。
    pub fn refresh_peers(&self) -> Vec<PeerDevice> {
        {
            let net_guard = self.lock_network_control();
            let (running, bind_ip, port) = {
                let st = self.read_state();
                (st.server_running, st.bind_ip.clone(), st.port)
            };
            if running {
                self.restart_discovery_locked(bind_ip, port, &net_guard);
            }
        }
        let peers = self.list_peers();
        self.emit_state_changed();
        peers
    }

    /// 广播来自另一台局域网电脑的「星轨光波」（`target_client_id == Some("host")`）。
    pub fn emit_incoming_peer_pulse(&self, payload: PulseWavePayload) {
        self.broadcast_ws(WsServerEvent::PulseWave(payload));
    }

    /// 直接向同局域网对端桌面端发送纯文本/链接（不污染本端房间，记录 `PeerSend` 历史）。
    pub async fn send_text_to_peer(
        &self,
        peer_id: &str,
        content: String,
        title: Option<String>,
    ) -> Result<TransferProgressEvent, QDropError> {
        if content.trim().is_empty() {
            return Err(QDropError::BadRequest("文本内容不能为空".to_string()));
        }
        let peer = self
            .inner
            .discovery
            .read()
            .ok()
            .and_then(|d| d.get_peer(peer_id))
            .ok_or_else(|| QDropError::NotFound(format!("未找到局域网节点: {}", peer_id)))?;

        let dev_name = self.settings().device_name;
        let sender_peer_id = self.inner.room_id.clone();
        let kind = if looks_like_url(&content) {
            ItemKind::Link
        } else {
            ItemKind::Text
        };
        let preview: String = content.chars().take(160).collect();
        let eng = self.clone();

        let ev = discovery::send_text_to_peer(
            &peer,
            content,
            title,
            &sender_peer_id,
            &dev_name,
            Arc::new(move |prog| {
                eng.broadcast_progress(prog);
            }),
        )
        .await?;

        if let Err(err) = self.inner.storage.insert_history(&HistoryRecord {
            id: format!("hist_{}", generate_short_id()),
            item_id: None,
            kind,
            direction: TransferDirection::PeerSend,
            title: ev.file_name.clone(),
            file_name: None,
            local_path: None,
            text_preview: Some(preview),
            size_bytes: ev.total_bytes,
            duration_ms: 0,
            avg_speed_bytes_per_sec: ev.speed_bytes_per_sec,
            peer_device: peer.name.clone(),
            sha256: None,
            status: ev.status,
            error: ev.error.clone(),
            created_at: now_millis(),
        }) {
            tracing::warn!("写入局域网直发文本历史失败: {}", err);
        }

        Ok(ev)
    }

    /// 收集本地文件并直接流式推送给同局域网对端桌面端（不污染本端房间，记录 `PeerSend` 历史）。
    pub async fn send_files_to_peer(
        &self,
        peer_id: &str,
        paths: Vec<PathBuf>,
    ) -> Result<Vec<TransferProgressEvent>, QDropError> {
        let peer = self
            .inner
            .discovery
            .read()
            .ok()
            .and_then(|d| d.get_peer(peer_id))
            .ok_or_else(|| QDropError::NotFound(format!("未找到局域网节点: {}", peer_id)))?;

        let (files, meta_lookup, truncated) = tokio::task::spawn_blocking(move || {
            let mut collected: Vec<PathBuf> = Vec::new();
            let mut truncated = false;
            let mut visited_dirs = 0usize;
            for path in paths {
                if collect_files_from_path_inner(
                    &path,
                    &mut collected,
                    MAX_FOLDER_FILES,
                    &mut visited_dirs,
                    MAX_VISITED_DIRS,
                ) {
                    truncated = true;
                    break;
                }
            }

            let mut used_names: HashSet<String> = HashSet::new();
            let mut files: Vec<(PathBuf, String, String, u64)> =
                Vec::with_capacity(collected.len());
            let mut meta_lookup: HashMap<String, (PathBuf, ItemKind)> = HashMap::new();
            for path in collected {
                let Ok(meta) = std::fs::metadata(&path) else {
                    continue;
                };
                if !meta.is_file() {
                    continue;
                }
                let raw_name = path
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_else(|| "file".to_string());
                let file_name = dedupe_name(&sanitize_file_name(&raw_name), &mut used_names);
                let mime = detect_mime(&file_name, None);
                let kind = classify_item_kind(&file_name, &mime);
                meta_lookup.insert(file_name.clone(), (path.clone(), kind));
                files.push((path, file_name, mime, meta.len()));
            }

            (files, meta_lookup, truncated)
        })
        .await
        .map_err(|e| QDropError::Internal(format!("准备待直传文件失败: {}", e)))?;

        if truncated {
            self.emit_toast(
                ToastLevel::Warning,
                "目录文件过多已截断",
                Some(format!(
                    "单次最多直传 {} 个文件（最多扫描 {} 个目录），其余已跳过",
                    MAX_FOLDER_FILES, MAX_VISITED_DIRS
                )),
            );
        }

        if files.is_empty() {
            return Err(QDropError::BadRequest("没有找到可发送的本地文件".to_string()));
        }

        let dev_name = self.settings().device_name;
        let sender_peer_id = self.inner.room_id.clone();
        let eng = self.clone();
        let events = discovery::send_files_to_peer(
            &peer,
            files,
            &sender_peer_id,
            &dev_name,
            Arc::new(move |ev| {
                eng.broadcast_progress(ev);
            }),
        )
        .await?;

        let now = now_millis();
        for ev in &events {
            let (local_path, kind) = meta_lookup
                .get(&ev.file_name)
                .map(|(p, k)| (Some(p.to_string_lossy().to_string()), *k))
                .unwrap_or((None, ItemKind::File));
            if let Err(err) = self.inner.storage.insert_history(&HistoryRecord {
                id: format!("hist_{}", generate_short_id()),
                item_id: None,
                kind,
                direction: TransferDirection::PeerSend,
                title: ev.file_name.clone(),
                file_name: Some(ev.file_name.clone()),
                local_path,
                text_preview: None,
                size_bytes: ev.total_bytes,
                duration_ms: 0,
                avg_speed_bytes_per_sec: ev.speed_bytes_per_sec,
                peer_device: peer.name.clone(),
                sha256: None,
                status: ev.status,
                error: ev.error.clone(),
                created_at: now,
            }) {
                tracing::warn!("写入局域网直传文件历史失败: {}", err);
            }
        }

        Ok(events)
    }

    /// 向同局域网对端桌面端发送跨电脑「星轨光波」（可选附带本房间条目标题）。
    pub async fn send_pulse_to_peer(
        &self,
        peer_id: &str,
        item_id: Option<String>,
    ) -> Result<PulseWavePayload, QDropError> {
        let peer = self
            .inner
            .discovery
            .read()
            .ok()
            .and_then(|d| d.get_peer(peer_id))
            .ok_or_else(|| QDropError::NotFound(format!("未找到局域网节点: {}", peer_id)))?;

        let normalized_item_id = item_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let (dev_name, item_title) = {
            let st = self.read_state();
            let title = normalized_item_id.as_deref().and_then(|id| {
                st.items
                    .iter()
                    .find(|it| it.id == id)
                    .map(|it| it.title.clone())
            });
            (st.settings.device_name.clone(), title)
        };

        discovery::send_pulse_to_peer(
            &peer,
            &self.inner.room_id,
            &dev_name,
            normalized_item_id,
            item_title,
        )
        .await
    }

    pub async fn send_to_peer(
        &self,
        peer_id: &str,
        item_ids: Vec<String>,
    ) -> Result<Vec<TransferProgressEvent>, QDropError> {
        let peer = self
            .inner
            .discovery
            .read()
            .ok()
            .and_then(|d| d.get_peer(peer_id))
            .ok_or_else(|| QDropError::NotFound(format!("未找到局域网节点: {}", peer_id)))?;

        let mut payload = Vec::new();
        let mut item_lookup: HashMap<String, RoomItem> = HashMap::new();
        {
            let st = self.read_state();
            for id in item_ids {
                if let Some(item) = st.items.iter().find(|it| it.id == id) {
                    let path = st.stored_paths.get(&id).cloned();
                    item_lookup.insert(id, item.clone());
                    payload.push((item.clone(), path));
                }
            }
        }

        if payload.is_empty() {
            return Err(QDropError::NotFound("没有找到待发送的条目".to_string()));
        }

        let dev_name = self.settings().device_name;
        let sender_peer_id = self.inner.room_id.clone();
        let eng = self.clone();
        let events = discovery::send_items_to_peer(
            &peer,
            payload,
            &sender_peer_id,
            &dev_name,
            Arc::new(move |ev| {
                eng.broadcast_progress(ev);
            }),
        )
        .await?;

        // 将雷达直传结果写入 SQLite history 表（方向 peerSend）
        let now = now_millis();
        for ev in &events {
            let meta_item = ev.item_id.as_ref().and_then(|id| item_lookup.get(id));
            let kind = meta_item.map(|i| i.kind).unwrap_or(ItemKind::File);
            let sha256 = meta_item
                .and_then(|i| i.file_meta.as_ref())
                .and_then(|m| m.sha256.clone());
            let local_path = meta_item
                .and_then(|i| i.file_meta.as_ref())
                .and_then(|m| m.local_path.clone());
            let file_name = meta_item
                .and_then(|i| i.file_meta.as_ref())
                .map(|m| m.file_name.clone());
            let text_preview = meta_item
                .and_then(|i| i.text_content.as_ref())
                .map(|t| t.chars().take(160).collect());
            if let Err(err) = self.inner.storage.insert_history(&HistoryRecord {
                id: format!("hist_{}", generate_short_id()),
                item_id: ev.item_id.clone(),
                kind,
                direction: TransferDirection::PeerSend,
                title: ev.file_name.clone(),
                file_name,
                local_path,
                text_preview,
                size_bytes: ev.total_bytes,
                duration_ms: 0,
                avg_speed_bytes_per_sec: ev.speed_bytes_per_sec,
                peer_device: peer.name.clone(),
                sha256,
                status: ev.status,
                error: ev.error.clone(),
                created_at: now,
            }) {
                tracing::warn!("写入局域网直传历史失败: {}", err);
            }
        }

        Ok(events)
    }

    // ------------------------------------------------------------------------
    // 基础元数据与内部辅助
    // ------------------------------------------------------------------------

    pub fn room_id(&self) -> &str {
        &self.inner.room_id
    }

    pub fn uptime_secs(&self) -> u64 {
        self.inner.started_at.elapsed().as_secs()
    }

    pub fn server_url(&self) -> String {
        let st = self.read_state();
        format!("http://{}:{}", st.bind_ip, st.port)
    }

    pub fn qr_url(&self) -> String {
        let st = self.read_state();
        let base = format!("http://{}:{}", st.bind_ip, st.port);
        if st.security.token_enabled && !st.security.token.is_empty() {
            format!("{}/?t={}", base, st.security.token)
        } else {
            base
        }
    }

    pub fn storage(&self) -> &AppStorage {
        &self.inner.storage
    }

    /// 解析当前接收文件与剪贴板截图的目标保存目录。
    /// 优先使用 `settings.download_dir`（为空时回落 `storage::default_download_dir()`）；
    /// 若目标盘不可用/不可写则记警告并优雅回落至 `data_dir/files`。
    pub fn resolve_download_dir(&self) -> PathBuf {
        let configured = self.settings().download_dir;
        let preferred = if configured.trim().is_empty() {
            storage::default_download_dir()
        } else {
            PathBuf::from(configured.trim())
        };
        if std::fs::create_dir_all(&preferred).is_ok() {
            return preferred;
        }
        let fallback = self.inner.storage.files_dir().to_path_buf();
        tracing::warn!(
            "无法创建或访问下载目录 {:?}，优雅回落至应用文件目录 {:?}",
            preferred,
            fallback
        );
        let _ = std::fs::create_dir_all(&fallback);
        fallback
    }

    /// 向指定客户端或全部在线客户端发送「星轨光波」跨端提醒。
    pub fn send_pulse_wave(
        &self,
        target_client_id: Option<String>,
        item_id: Option<String>,
    ) -> Result<PulseWavePayload, QDropError> {
        let target = target_client_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let normalized_item_id = item_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let (sender_name, item_title) = {
            let st = self.read_state();
            let title = normalized_item_id.as_deref().and_then(|id| {
                st.items
                    .iter()
                    .find(|it| it.id == id)
                    .map(|it| it.title.clone())
            });
            (st.settings.device_name.clone(), title)
        };

        let payload = PulseWavePayload {
            target_client_id: target,
            sender_name,
            item_id: normalized_item_id,
            item_title,
            sent_at: now_millis(),
        };
        let _ = self
            .inner
            .ws_tx
            .send(WsServerEvent::PulseWave(payload.clone()));
        Ok(payload)
    }

    pub(crate) fn thumb_semaphore(&self) -> Arc<tokio::sync::Semaphore> {
        Arc::clone(&self.inner.thumb_semaphore)
    }

    pub(crate) fn acquire_thumb_flight(
        &self,
        item_id: &str,
        width: u32,
        src_len: u64,
        src_mtime_ms: u128,
    ) -> ThumbFlight {
        let key: ThumbCacheKey = (item_id.to_string(), width, src_len, src_mtime_ms);
        let mut map = self
            .inner
            .thumb_inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get(&key) {
            return ThumbFlight::Follower(Arc::clone(existing));
        }
        let slot = Arc::new(ThumbFlightSlot::new());
        map.insert(key.clone(), Arc::clone(&slot));
        ThumbFlight::Leader(
            ThumbFlightGuard {
                engine: self.clone(),
                key,
                slot: Arc::clone(&slot),
            },
            slot,
        )
    }

    pub(crate) fn emit_batch_changed(&self) {
        self.emit_shelf_changed();
        self.emit_state_changed();
    }

    pub(crate) fn broadcast_ws(&self, event: WsServerEvent) {
        let _ = self.inner.ws_tx.send(event.clone());
        self.emit_core(CoreEvent::WsEvent(event));
    }

    fn emit_core(&self, event: CoreEvent) {
        let _ = self.inner.core_tx.send(event);
    }

    fn emit_state_changed(&self) {
        let snap = self.snapshot();
        self.emit_core(CoreEvent::StateChanged(snap));
    }

    fn emit_shelf_changed(&self) {
        let mut st = self.write_state();
        let shelf = st.compute_shelf_state();
        // 去重相同胶囊状态，避免高频进度广播引发冗余的桌面端 IPC 刷新
        if st.last_emitted_shelf.as_ref() == Some(&shelf) {
            return;
        }
        st.last_emitted_shelf = Some(shelf.clone());
        let _ = self.inner.core_tx.send(CoreEvent::ShelfChanged(shelf));
    }

    /// 获取读锁并在偶发锁中毒（poison）时恢复内部状态，避免单次异常永久拖垮整个引擎。
    fn read_state(&self) -> std::sync::RwLockReadGuard<'_, MutableState> {
        self.inner
            .state
            .read()
            .unwrap_or_else(|e| e.into_inner())
    }

    fn write_state(&self) -> std::sync::RwLockWriteGuard<'_, MutableState> {
        self.inner
            .state
            .write()
            .unwrap_or_else(|e| e.into_inner())
    }
}

/// 临时 `.part` 文件守卫：若未 `commit()`，离开作用域时自动清理避免残留。
struct TempPartGuard {
    path: PathBuf,
    committed: bool,
}

impl TempPartGuard {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            committed: false,
        }
    }

    fn commit(&mut self) {
        self.committed = true;
    }
}

impl Drop for TempPartGuard {
    fn drop(&mut self) {
        if !self.committed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// 安全递归遍历路径收集普通文件（跳过符号链接与噪音目录，限制文件数与扫描目录数，返回是否触发截断）。
fn collect_files_from_path_inner(
    path: &Path,
    out: &mut Vec<PathBuf>,
    limit: usize,
    visited_dirs: &mut usize,
    max_dirs: usize,
) -> bool {
    if out.len() >= limit {
        return true;
    }
    let Ok(sym_meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if sym_meta.file_type().is_symlink() {
        // 跳过符号链接，防止目录环死循环或越界读取目标目录外的敏感文件
        return false;
    }
    if sym_meta.is_file() {
        out.push(path.to_path_buf());
        return out.len() >= limit;
    }
    if !sym_meta.is_dir() {
        return false;
    }
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        if IGNORED_DIR_NAMES
            .iter()
            .any(|ignored| name.eq_ignore_ascii_case(ignored))
        {
            return false;
        }
    }
    if *visited_dirs >= max_dirs {
        return true;
    }
    *visited_dirs += 1;
    let Ok(read_dir) = std::fs::read_dir(path) else {
        return false;
    };
    let mut children: Vec<PathBuf> = read_dir.flatten().map(|e| e.path()).collect();
    children.sort();
    for child in children {
        if collect_files_from_path_inner(&child, out, limit, visited_dirs, max_dirs) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_peer_pulse_rate_limiter_hard_cap_and_eviction() {
        let mut limiter = PeerPulseRateLimiter::default();
        for idx in 0..(MAX_TRACKED_IPS + 256) {
            let ip = format!("10.0.{}.{}", idx / 256, idx % 256);
            assert!(limiter.check_and_record(&ip).is_ok());
            assert!(
                limiter.hits.len() <= MAX_TRACKED_IPS,
                "PeerPulseRateLimiter 容量必须严格 <= {}",
                MAX_TRACKED_IPS
            );
        }
        assert_eq!(limiter.hits.len(), MAX_TRACKED_IPS);
        // 最早的 IP 应已被淘汰，最新的 IP 仍保留
        assert!(!limiter.hits.contains_key("10.0.0.0"));
        let newest = format!(
            "10.0.{}.{}",
            (MAX_TRACKED_IPS + 255) / 256,
            (MAX_TRACKED_IPS + 255) % 256
        );
        assert!(limiter.hits.contains_key(&newest));
    }

    #[test]
    fn test_collect_files_from_path_respects_max_visited_dirs() {
        let tmp = tempfile::tempdir().expect("创建临时目录失败");
        for i in 0..10 {
            let sub = tmp.path().join(format!("d{}", i));
            std::fs::create_dir_all(&sub).expect("创建子目录失败");
            std::fs::write(sub.join("f.txt"), b"ok").expect("写入测试文件失败");
        }
        let mut out = Vec::new();
        let mut visited_dirs = 0usize;
        // 根目录算 1 个 + 最多 2 个子目录 = 最多收集 2 个文件并触发截断
        let truncated = collect_files_from_path_inner(tmp.path(), &mut out, 100, &mut visited_dirs, 3);
        assert!(truncated, "超过目录上限应返回截断标志");
        assert_eq!(visited_dirs, 3);
        assert_eq!(out.len(), 2);
    }
}
