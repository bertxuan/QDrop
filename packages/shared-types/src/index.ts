/**
 * QDrop 2.0 共享协议类型定义（黄金契约单一事实来源）。
 *
 * 与 `crates/qdrop-core/src/types.rs` 及 `docs/PROTOCOL.md` 100% 严格对齐。
 * 所有 JSON 字段均采用 camelCase；禁止随手修改字段名而不更新 Rust 侧与契约文档。
 */

/* -------------------------------------------------------------------------- */
/* 基础响应与通用枚举契约                                                     */
/* -------------------------------------------------------------------------- */

/** HTTP 非 2xx 或 WebSocket `error` 事件的统一错误响应体。 */
export interface ApiErrorBody {
  code: string;
  message: string;
}

/** `GET /api/health` 存活探针返回体。 */
export interface HealthResponse {
  ok: boolean;
  name: string;
  version: string;
  uptimeSecs: number;
}

/** 房间条目语义类型，决定桌面/手机端的卡片样式、筛选分类与预览策略。 */
export type ItemKind =
  | 'file'
  | 'image'
  | 'video'
  | 'audio'
  | 'package'
  | 'text'
  | 'link';

/** 房间访问权限模式：`readOnly` 下移动端禁止上传、发文字、删除与编辑协作文档。 */
export type AccessMode = 'readWrite' | 'readOnly';

/** 传输方向枚举（与 Rust 侧历史记录和实时进度共用）。 */
export type TransferDirection =
  | 'upload'
  | 'download'
  | 'install'
  | 'peerSend'
  | 'peerReceive';

/** 传输任务状态机：`pending`/`active` 为活跃态，其余均为终态。 */
export type TransferStatus =
  | 'pending'
  | 'active'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** 客户端设备平台标识（用于图标展示与在线设备列表归类）。 */
export type DevicePlatform =
  | 'windows'
  | 'macos'
  | 'linux'
  | 'android'
  | 'harmonyOs'
  | 'ios'
  | 'web'
  | 'unknown';

export type ThemePreference = 'system' | 'dark' | 'light';

export type ToastLevel = 'info' | 'success' | 'warning' | 'error';

/* -------------------------------------------------------------------------- */
/* 核心房间条目与文件元数据                                                   */
/* -------------------------------------------------------------------------- */

/** 文件类条目的完整元数据；所有 URL 字段为相对路径，调用方需按需附加鉴权查询参数。 */
export interface FileMeta {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  extension: string | null;
  sha256: string | null;
  hasThumbnail: boolean;
  downloadUrl: string;
  previewUrl: string | null;
  thumbnailUrl: string | null;
  /** 仅桌面宿主机 IPC 可见的磁盘绝对路径；外部 HTTP/WS 会话不得依赖此字段。 */
  localPath: string | null;
  width: number | null;
  height: number | null;
  durationSecs: number | null;
}

/** 房间内单条共享内容（文件/图片/音视频/安装包/文本/链接统一载体）。 */
export interface RoomItem {
  id: string;
  kind: ItemKind;
  title: string;
  textContent: string | null;
  textMimeType: string | null;
  fileMeta: FileMeta | null;
  senderClientId: string;
  senderDevice: string;
  fromHost: boolean;
  /** Unix 毫秒时间戳。 */
  createdAt: number;
  /** 过期销毁时间戳（Unix 毫秒）；为 `null` 表示不过期。 */
  expiresAt: number | null;
  /** 阅后即焚标记：为 `true` 时首次成功下载后由服务端自动销毁。 */
  singleUse: boolean;
  downloadCount: number;
}

/* -------------------------------------------------------------------------- */
/* 实时协同文档（乐观并发控制契约）                                           */
/* -------------------------------------------------------------------------- */

/** 协同文档权威状态；`version` 随每次成功写入严格单调递增。 */
export interface CollabDocState {
  content: string;
  version: number;
  updatedAt: number;
  updatedByClientId: string;
  updatedByDevice: string;
}

/** 协同文档更新请求；服务端校验 `baseVersion === current.version`，不匹配则返回 HTTP 409 冲突。 */
export interface CollabUpdateRequest {
  content: string;
  baseVersion: number;
  clientId: string;
  deviceName: string;
}

/** 协同文档同步结果（供桌面 IPC 与冲突回包复用）。 */
export interface CollabSyncResult {
  ok: boolean;
  conflict: boolean;
  doc: CollabDocState;
}

/* -------------------------------------------------------------------------- */
/* 实时传输进度、网络拓扑与安全锁配置                                         */
/* -------------------------------------------------------------------------- */

/** 单次上传/下载/直发任务的高频进度事件（`progressPercent` 范围 0~100）。 */
export interface TransferProgressEvent {
  transferId: string;
  itemId: string | null;
  fileName: string;
  direction: TransferDirection;
  status: TransferStatus;
  bytesTransferred: number;
  totalBytes: number;
  speedBytesPerSec: number;
  progressPercent: number;
  etaSecs: number | null;
  clientId: string | null;
  deviceName: string | null;
  error: string | null;
  updatedAt: number;
}

/** 宿主机候选网卡信息，供桌面端按 `score` 智能选网与手动切换。 */
export interface NetworkInterfaceInfo {
  name: string;
  displayName: string;
  ip: string;
  isVirtual: boolean;
  isVpn: boolean;
  isHotspot: boolean;
  isLoopback: boolean;
  score: number;
  isActive: boolean;
}

/** 局域网 mDNS / 探测发现的对端 QDrop 设备。 */
export interface PeerDevice {
  id: string;
  name: string;
  platform: DevicePlatform;
  ip: string;
  port: number;
  baseUrl: string;
  version: string;
  lastSeenAt: number;
  acceptsDirectDrop: boolean;
}

/** 当前已连接至房间的客户端会话摘要。 */
export interface ConnectedClient {
  clientId: string;
  deviceName: string;
  platform: DevicePlatform;
  ip: string;
  userAgent: string;
  pinVerified: boolean;
  connectedAt: number;
  lastActiveAt: number;
}

/**
 * 房间安全锁与默认生命周期策略配置。
 * `token` 校验访问口令（防同网段盲扫），`pin` 为二次会话解锁码；
 * 下发给未授权外部端时由服务端做脱敏处理。
 */
export interface RoomSecurityConfig {
  tokenEnabled: boolean;
  token: string;
  persistToken?: boolean;
  requirePin: boolean;
  pin: string | null;
  accessMode: AccessMode;
  defaultTtlSecs: number | null;
  defaultSingleUse: boolean;
}

export interface AppSettings {
  deviceName: string;
  downloadDir: string;
  preferredPort: number;
  preferredInterface: string | null;
  theme: ThemePreference;
  autoOpenReceived: boolean;
  soundEnabled: boolean;
  globalHotkeyShelf: string;
  globalHotkeyClipboard: string;
  launchOnStartup: boolean;
  startMinimizedToTray: boolean;
  shelfEdge: 'left' | 'right';
  /** 悬浮胶囊垂直停靠锚点千分比（0=顶部，500=居中，1000=底部）。 */
  shelfYPermille?: number;
}

export interface HistoryRecord {
  id: string;
  itemId: string | null;
  kind: ItemKind;
  direction: TransferDirection;
  title: string;
  fileName: string | null;
  localPath: string | null;
  textPreview: string | null;
  sizeBytes: number;
  durationMs: number;
  avgSpeedBytesPerSec: number;
  peerDevice: string;
  sha256: string | null;
  status: TransferStatus;
  error: string | null;
  createdAt: number;
}

export interface ShelfState {
  visible: boolean;
  expanded: boolean;
  itemCount: number;
  activeTransfers: number;
}

export interface ToastEvent {
  level: ToastLevel;
  title: string;
  description: string | null;
}

/* -------------------------------------------------------------------------- */
/* WebSocket 双向事件契约（tagged union: `{ type, payload }`）                */
/* -------------------------------------------------------------------------- */

/** 建连首包或显式 `requestSnapshot` 返回的房间全量对齐快照。 */
export interface RoomSnapshotPayload {
  items: RoomItem[];
  collab: CollabDocState;
  clients: ConnectedClient[];
  security: RoomSecurityConfig;
  peers: PeerDevice[];
  serverTime: number;
}

export interface ItemRemovedPayload {
  id: string;
  reason: string;
}

export interface RoomClearedPayload {
  keepCollab: boolean;
}

export interface PingPongPayload {
  ts: number;
}

export interface UpdateDeviceNamePayload {
  deviceName: string;
}

export interface HotkeyTriggeredPayload {
  action: string;
  itemId?: string;
  title?: string;
}

/** 桌面端发起的「隔空招手/脉冲定位」提示事件，可定向指定 `targetClientId` 或广播。 */
export interface PulseWavePayload {
  targetClientId: string | null;
  senderName: string;
  itemId: string | null;
  itemTitle: string | null;
  sentAt: number;
}

export interface EmptyPayload {}

/** 服务端 -> 客户端（桌面与 H5 共用）下行事件联合类型。 */
export type WsServerEvent =
  | { type: 'roomSnapshot'; payload: RoomSnapshotPayload }
  | { type: 'itemAdded'; payload: RoomItem }
  | { type: 'itemRemoved'; payload: ItemRemovedPayload }
  | { type: 'roomCleared'; payload: RoomClearedPayload }
  | { type: 'transferProgress'; payload: TransferProgressEvent }
  | { type: 'collabUpdated'; payload: CollabDocState }
  | { type: 'clientsUpdated'; payload: ConnectedClient[] }
  | { type: 'peerDiscovered'; payload: PeerDevice }
  | { type: 'securityUpdated'; payload: RoomSecurityConfig }
  | { type: 'pulseWave'; payload: PulseWavePayload }
  | { type: 'ping'; payload: PingPongPayload }
  | { type: 'pong'; payload: PingPongPayload }
  | { type: 'error'; payload: ApiErrorBody };

/** 客户端 -> 服务端上行事件联合类型。 */
export type WsClientEvent =
  | { type: 'ping'; payload: PingPongPayload }
  | { type: 'pong'; payload: PingPongPayload }
  | { type: 'requestSnapshot'; payload: EmptyPayload }
  | { type: 'updateCollab'; payload: CollabUpdateRequest }
  | { type: 'sendText'; payload: AddTextRequest }
  | { type: 'updateDeviceName'; payload: UpdateDeviceNamePayload };

/* -------------------------------------------------------------------------- */
/* HTTP 业务请求/响应 DTO 与桌面端状态快照                                    */
/* -------------------------------------------------------------------------- */

/** `GET /api/session` 返回的初始房间会话摘要，驱动 H5 PIN 锁判定与首屏渲染。 */
export interface SessionInfo {
  roomId: string;
  hostName: string;
  version: string;
  accessMode: AccessMode;
  tokenEnabled: boolean;
  requirePin: boolean;
  pinVerified: boolean;
  clientCount: number;
  itemCount: number;
  serverTime: number;
  roomItems: RoomItem[];
}

export interface PinAuthRequest {
  pin: string;
  deviceName: string | null;
}

export interface PinAuthResponse {
  verified: boolean;
  sessionToken: string;
  accessMode: AccessMode;
}

export interface AddTextRequest {
  content: string;
  mimeType: string | null;
  deviceName: string | null;
  title: string | null;
  ttlSecs: number | null;
}

export interface HistoryQuery {
  limit?: number;
  offset?: number;
  q?: string;
}

export interface SendToPeerRequest {
  peerId: string;
  itemIds: string[];
}

export interface ExportZipResult {
  fileName: string;
  localPath: string;
  fileCount: number;
  sizeBytes: number;
}

export interface ExportCollabResult {
  fileName: string;
  localPath: string;
  sizeBytes: number;
}

export interface AppStateSnapshot {
  serverRunning: boolean;
  serverUrl: string;
  qrUrl: string;
  bindIp: string;
  port: number;
  version: string;
  interfaces: NetworkInterfaceInfo[];
  items: RoomItem[];
  collab: CollabDocState;
  clients: ConnectedClient[];
  peers: PeerDevice[];
  transfers: TransferProgressEvent[];
  security: RoomSecurityConfig;
  settings: AppSettings;
  shelf: ShelfState;
  /** 桌面宿主机专属免 PIN 会话令牌（仅桌面 IPC 可见，绝不下发外部 WS/HTTP）。 */
  hostPinSession: string;
  updatedAt: number;
}

/** Tauri v2 IPC 命令名称常量（与 docs/PROTOCOL.md 严格对应） */
export const TAURI_COMMANDS = {
  GET_APP_STATE: 'get_app_state',
  ADD_LOCAL_FILES: 'add_local_files',
  ADD_TEXT_ITEM: 'add_text_item',
  REMOVE_ITEM: 'remove_item',
  CLEAR_ROOM: 'clear_room',
  UPDATE_COLLAB: 'update_collab',
  UPDATE_SECURITY: 'update_security',
  SWITCH_NETWORK: 'switch_network',
  REFRESH_NETWORK: 'refresh_network',
  UPDATE_SETTINGS: 'update_settings',
  PUSH_CLIPBOARD_TO_ROOM: 'push_clipboard_to_room',
  COPY_TEXT_TO_CLIPBOARD: 'copy_text_to_clipboard',
  GET_HISTORY: 'get_history',
  CLEAR_HISTORY: 'clear_history',
  OPEN_FILE: 'open_file',
  REVEAL_IN_EXPLORER: 'reveal_in_explorer',
  PICK_FILES: 'pick_files',
  PICK_FOLDER: 'pick_folder',
  TOGGLE_SHELF: 'toggle_shelf',
  SET_SHELF_EXPANDED: 'set_shelf_expanded',
  SET_SHELF_MODE: 'set_shelf_mode',
  BEGIN_SHELF_Y_DRAG: 'begin_shelf_y_drag',
  DRAG_SHELF_Y: 'drag_shelf_y',
  END_SHELF_Y_DRAG: 'end_shelf_y_drag',
  SHOW_MAIN_WINDOW: 'show_main_window',
  LIST_PEERS: 'list_peers',
  REFRESH_PEERS: 'refresh_peers',
  SEND_TO_PEER: 'send_to_peer',
  SEND_TEXT_TO_PEER: 'send_text_to_peer',
  SEND_FILES_TO_PEER: 'send_files_to_peer',
  SEND_PULSE_WAVE: 'send_pulse_wave',
  SEND_PULSE_TO_PEER: 'send_pulse_to_peer',
  EXPORT_COLLAB_FILE: 'export_collab_file',
  EXPORT_ROOM_ZIP: 'export_room_zip',
} as const;

/** Tauri v2 跨窗口事件名称常量 */
export const TAURI_EVENTS = {
  STATE_CHANGED: 'qdrop://state-changed',
  WS_EVENT: 'qdrop://ws-event',
  SHELF_STATE: 'qdrop://shelf-state',
  TOAST: 'qdrop://toast',
  HOTKEY_TRIGGERED: 'qdrop://hotkey-triggered',
} as const;
