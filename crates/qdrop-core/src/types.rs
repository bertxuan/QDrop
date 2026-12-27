//! QDrop 2.0 共享协议与跨层数据结构（黄金契约单一事实来源）。
//!
//! 所有结构体与枚举严格对应 `docs/PROTOCOL.md` 以及
//! `packages/shared-types/src/index.ts`，JSON 字段统一使用 `camelCase`。

use serde::{Deserialize, Serialize};

/// 通用错误响应体。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApiErrorBody {
    pub code: String,
    pub message: String,
}

/// 健康检查响应。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    pub name: String,
    pub version: String,
    pub uptime_secs: u64,
}

/// 房间条目类型。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ItemKind {
    File,
    Image,
    Video,
    Audio,
    Package,
    Text,
    Link,
}

/// 移动端/鸿蒙安装包类型。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PackageKind {
    Apk,
    Hap,
    Hsp,
    App,
    Ipa,
    Other,
}

/// 房间读写权限模式。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum AccessMode {
    #[default]
    ReadWrite,
    ReadOnly,
}

/// 传输方向。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TransferDirection {
    Upload,
    Download,
    Install,
    PeerSend,
    PeerReceive,
}

/// 传输状态。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TransferStatus {
    Pending,
    Active,
    Completed,
    Failed,
    Cancelled,
}

/// 设备平台类型。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum DevicePlatform {
    Windows,
    Macos,
    Linux,
    Android,
    HarmonyOs,
    Ios,
    Web,
    #[default]
    Unknown,
}

/// DevDrop 推装工具类型。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DevToolKind {
    Adb,
    Hdc,
}

/// 外观主题偏好。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum ThemePreference {
    #[default]
    System,
    Dark,
    Light,
}

/// 轻提示等级。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ToastLevel {
    Info,
    Success,
    Warning,
    Error,
}

/// 安装包扩展元数据（`.apk` / `.hap` / `.hsp` / `.app` / `.ipa`）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PackageMeta {
    pub kind: PackageKind,
    pub package_name: Option<String>,
    pub app_name: Option<String>,
    pub version_name: Option<String>,
    pub version_code: Option<String>,
    pub target_platform: DevicePlatform,
}

/// 文件条目元数据。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub extension: Option<String>,
    pub sha256: Option<String>,
    pub has_thumbnail: bool,
    pub download_url: String,
    pub preview_url: Option<String>,
    pub thumbnail_url: Option<String>,
    pub local_path: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub duration_secs: Option<u64>,
    pub package_meta: Option<PackageMeta>,
}

/// 统一房间条目。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomItem {
    pub id: String,
    pub kind: ItemKind,
    pub title: String,
    pub text_content: Option<String>,
    pub text_mime_type: Option<String>,
    pub file_meta: Option<FileMeta>,
    pub sender_client_id: String,
    pub sender_device: String,
    pub from_host: bool,
    pub created_at: i64,
    pub expires_at: Option<i64>,
    pub single_use: bool,
    pub download_count: u32,
}

/// 协作文档状态。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CollabDocState {
    pub content: String,
    pub version: u64,
    pub updated_at: i64,
    pub updated_by_client_id: String,
    pub updated_by_device: String,
}

impl Default for CollabDocState {
    fn default() -> Self {
        Self {
            content: String::new(),
            version: 0,
            updated_at: 0,
            updated_by_client_id: String::new(),
            updated_by_device: String::new(),
        }
    }
}

/// 协作文档更新请求。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CollabUpdateRequest {
    pub content: String,
    pub base_version: u64,
    pub client_id: String,
    pub device_name: String,
}

/// 协作文档同步结果（供桌面端 Tauri IPC `update_collab` 返回）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CollabSyncResult {
    pub ok: bool,
    pub conflict: bool,
    pub doc: CollabDocState,
}

/// 实时传输进度事件。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgressEvent {
    pub transfer_id: String,
    pub item_id: Option<String>,
    pub file_name: String,
    pub direction: TransferDirection,
    pub status: TransferStatus,
    pub bytes_transferred: u64,
    pub total_bytes: u64,
    pub speed_bytes_per_sec: u64,
    pub progress_percent: f64,
    pub eta_secs: Option<u64>,
    pub client_id: Option<String>,
    pub device_name: Option<String>,
    pub error: Option<String>,
    pub updated_at: i64,
}

/// 网卡信息。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInterfaceInfo {
    pub name: String,
    pub display_name: String,
    pub ip: String,
    pub is_virtual: bool,
    pub is_vpn: bool,
    pub is_hotspot: bool,
    pub is_loopback: bool,
    pub score: i32,
    pub is_active: bool,
}

/// 局域网发现的 QDrop 节点。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerDevice {
    pub id: String,
    pub name: String,
    pub platform: DevicePlatform,
    pub ip: String,
    pub port: u16,
    pub base_url: String,
    pub version: String,
    pub last_seen_at: i64,
    pub accepts_direct_drop: bool,
}

/// 已连接的 WebSocket 客户端。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedClient {
    pub client_id: String,
    pub device_name: String,
    pub platform: DevicePlatform,
    pub ip: String,
    pub user_agent: String,
    pub pin_verified: bool,
    pub connected_at: i64,
    pub last_active_at: i64,
}

/// 房间安全配置。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomSecurityConfig {
    pub token_enabled: bool,
    pub token: String,
    #[serde(default)]
    pub persist_token: bool,
    pub require_pin: bool,
    pub pin: Option<String>,
    pub access_mode: AccessMode,
    pub default_ttl_secs: Option<u64>,
    pub default_single_use: bool,
}

impl Default for RoomSecurityConfig {
    fn default() -> Self {
        Self {
            token_enabled: true,
            token: String::new(),
            persist_token: false,
            require_pin: false,
            pin: None,
            access_mode: AccessMode::ReadWrite,
            default_ttl_secs: None,
            default_single_use: false,
        }
    }
}

fn default_shelf_edge() -> String {
    "right".to_string()
}

/// 应用全局设置（桌面端持久化）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub device_name: String,
    pub download_dir: String,
    pub preferred_port: u16,
    pub preferred_interface: Option<String>,
    pub theme: ThemePreference,
    pub dev_mode: bool,
    pub auto_open_received: bool,
    pub sound_enabled: bool,
    pub global_hotkey_shelf: String,
    pub global_hotkey_clipboard: String,
    pub launch_on_startup: bool,
    pub start_minimized_to_tray: bool,
    #[serde(default = "default_shelf_edge")]
    pub shelf_edge: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            device_name: "QDrop Desktop".to_string(),
            download_dir: String::new(),
            preferred_port: 8080,
            preferred_interface: None,
            theme: ThemePreference::System,
            dev_mode: false,
            auto_open_received: false,
            sound_enabled: true,
            global_hotkey_shelf: "Alt+Shift+Q".to_string(),
            global_hotkey_clipboard: "Alt+Shift+V".to_string(),
            launch_on_startup: false,
            start_minimized_to_tray: false,
            shelf_edge: default_shelf_edge(),
        }
    }
}

/// 持久化历史记录条目。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRecord {
    pub id: String,
    pub item_id: Option<String>,
    pub kind: ItemKind,
    pub direction: TransferDirection,
    pub title: String,
    pub file_name: Option<String>,
    pub local_path: Option<String>,
    pub text_preview: Option<String>,
    pub size_bytes: u64,
    pub duration_ms: u64,
    pub avg_speed_bytes_per_sec: u64,
    pub peer_device: String,
    pub sha256: Option<String>,
    pub status: TransferStatus,
    pub error: Option<String>,
    pub created_at: i64,
}

/// Android (`adb`) / HarmonyOS (`hdc`) 设备信息。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AdbHdcDevice {
    pub id: String,
    pub kind: DevToolKind,
    pub name: String,
    pub model: Option<String>,
    pub os_version: Option<String>,
    pub state: String,
    pub is_emulator: bool,
}

/// DevDrop 构建产物监听目录。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WatchedFolder {
    pub id: String,
    pub path: String,
    pub label: String,
    pub patterns: Vec<String>,
    pub auto_push: bool,
    pub enabled: bool,
    pub last_triggered_at: Option<i64>,
    pub pushed_count: u64,
}

/// DevDrop 安装包推装结果。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    pub ok: bool,
    pub device_id: String,
    pub kind: DevToolKind,
    pub file_path: String,
    pub duration_ms: u64,
    pub stdout: String,
    pub stderr: String,
    pub error: Option<String>,
}

/// 悬浮胶囊窗口状态（Tauri Event）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShelfState {
    pub visible: bool,
    pub expanded: bool,
    pub item_count: usize,
    pub active_transfers: usize,
}

/// 跨窗口轻提示事件。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToastEvent {
    pub level: ToastLevel,
    pub title: String,
    pub description: Option<String>,
}

/// 房间快照载荷（WebSocket 首帧）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomSnapshotPayload {
    pub items: Vec<RoomItem>,
    pub collab: CollabDocState,
    pub clients: Vec<ConnectedClient>,
    pub security: RoomSecurityConfig,
    pub peers: Vec<PeerDevice>,
    pub server_time: i64,
}

/// 条目移除载荷。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ItemRemovedPayload {
    pub id: String,
    pub reason: String,
}

/// 清空房间载荷。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomClearedPayload {
    pub keep_collab: bool,
}

/// 心跳时间戳载荷。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PingPongPayload {
    pub ts: i64,
}

/// 客户端更新设备名载荷。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDeviceNamePayload {
    pub device_name: String,
}

/// 快捷键触发事件载荷。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyTriggeredPayload {
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// 星轨光波提醒载荷（桌面端雷达定向或广播提醒手机）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PulseWavePayload {
    pub target_client_id: Option<String>,
    pub sender_name: String,
    pub item_id: Option<String>,
    pub item_title: Option<String>,
    pub sent_at: i64,
}

/// 空载荷占位。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EmptyPayload {}

/// 服务端 → 客户端 WebSocket 消息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload", rename_all = "camelCase")]
pub enum WsServerEvent {
    RoomSnapshot(RoomSnapshotPayload),
    ItemAdded(RoomItem),
    ItemRemoved(ItemRemovedPayload),
    RoomCleared(RoomClearedPayload),
    TransferProgress(TransferProgressEvent),
    CollabUpdated(CollabDocState),
    ClientsUpdated(Vec<ConnectedClient>),
    PeerDiscovered(PeerDevice),
    SecurityUpdated(RoomSecurityConfig),
    PulseWave(PulseWavePayload),
    Ping(PingPongPayload),
    Pong(PingPongPayload),
    Error(ApiErrorBody),
}

/// 客户端 → 服务端 WebSocket 消息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload", rename_all = "camelCase")]
pub enum WsClientEvent {
    Ping(PingPongPayload),
    Pong(PingPongPayload),
    RequestSnapshot(EmptyPayload),
    UpdateCollab(CollabUpdateRequest),
    SendText(AddTextRequest),
    UpdateDeviceName(UpdateDeviceNamePayload),
}

/// `GET /api/session` 响应。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub room_id: String,
    pub host_name: String,
    pub version: String,
    pub access_mode: AccessMode,
    pub token_enabled: bool,
    pub require_pin: bool,
    pub pin_verified: bool,
    pub dev_mode: bool,
    pub client_count: usize,
    pub item_count: usize,
    pub server_time: i64,
    pub room_items: Vec<RoomItem>,
}

/// `POST /api/auth/pin` 请求。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PinAuthRequest {
    pub pin: String,
    pub device_name: Option<String>,
}

/// `POST /api/auth/pin` 响应。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PinAuthResponse {
    pub verified: bool,
    pub session_token: String,
    pub access_mode: AccessMode,
}

/// 发布文本条目请求。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AddTextRequest {
    pub content: String,
    pub mime_type: Option<String>,
    pub device_name: Option<String>,
    pub title: Option<String>,
    pub ttl_secs: Option<u64>,
}

/// 历史查询参数。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQuery {
    pub limit: Option<usize>,
    pub offset: Option<usize>,
    pub q: Option<String>,
}

/// DevDrop 安装请求。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DevInstallRequest {
    pub device_id: String,
    pub kind: DevToolKind,
    pub file_path: String,
    pub item_id: Option<String>,
}

/// 新增监听目录请求。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AddWatcherRequest {
    pub path: String,
    pub label: String,
    pub patterns: Vec<String>,
    pub auto_push: bool,
}

/// 启停监听目录请求。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToggleWatcherRequest {
    pub enabled: bool,
}

/// 向局域网节点发送请求。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SendToPeerRequest {
    pub peer_id: String,
    pub item_ids: Vec<String>,
}

/// 桌面端打包房间文件为 ZIP 的结果。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportZipResult {
    pub file_name: String,
    pub local_path: String,
    pub file_count: usize,
    pub size_bytes: u64,
}

/// 桌面端完整状态快照（`get_app_state` / `qdrop://state-changed`）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppStateSnapshot {
    pub server_running: bool,
    pub server_url: String,
    pub qr_url: String,
    pub bind_ip: String,
    pub port: u16,
    pub version: String,
    pub interfaces: Vec<NetworkInterfaceInfo>,
    pub items: Vec<RoomItem>,
    pub collab: CollabDocState,
    pub clients: Vec<ConnectedClient>,
    pub peers: Vec<PeerDevice>,
    pub transfers: Vec<TransferProgressEvent>,
    pub security: RoomSecurityConfig,
    pub settings: AppSettings,
    pub watchers: Vec<WatchedFolder>,
    pub shelf: ShelfState,
    /// 桌面宿主机专属免 PIN 会话令牌（仅桌面 IPC 可见，绝不下发外部 WS/HTTP）。
    pub host_pin_session: String,
    pub updated_at: i64,
}
