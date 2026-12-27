/**
 * QDrop 2.0 共享协议类型定义（黄金契约单一事实来源）。
 *
 * 与 `crates/qdrop-core/src/types.rs` 及 `docs/PROTOCOL.md` 100% 严格对齐。
 * 所有 JSON 字段均采用 camelCase；禁止随手修改字段名而不更新 Rust 侧与契约文档。
 */

export interface ApiErrorBody {
  code: string;
  message: string;
}

export interface HealthResponse {
  ok: boolean;
  name: string;
  version: string;
  uptimeSecs: number;
}

export type ItemKind =
  | 'file'
  | 'image'
  | 'video'
  | 'audio'
  | 'package'
  | 'text'
  | 'link';

export type PackageKind = 'apk' | 'hap' | 'hsp' | 'app' | 'ipa' | 'other';

export type AccessMode = 'readWrite' | 'readOnly';

export type TransferDirection =
  | 'upload'
  | 'download'
  | 'install'
  | 'peerSend'
  | 'peerReceive';

export type TransferStatus =
  | 'pending'
  | 'active'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type DevicePlatform =
  | 'windows'
  | 'macos'
  | 'linux'
  | 'android'
  | 'harmonyOs'
  | 'ios'
  | 'web'
  | 'unknown';

export type DevToolKind = 'adb' | 'hdc';

export type ThemePreference = 'system' | 'dark' | 'light';

export type ToastLevel = 'info' | 'success' | 'warning' | 'error';

export interface PackageMeta {
  kind: PackageKind;
  packageName: string | null;
  appName: string | null;
  versionName: string | null;
  versionCode: string | null;
  targetPlatform: DevicePlatform;
}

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
  localPath: string | null;
  width: number | null;
  height: number | null;
  durationSecs: number | null;
  packageMeta: PackageMeta | null;
}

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
  createdAt: number;
  expiresAt: number | null;
  singleUse: boolean;
  downloadCount: number;
}

export interface CollabDocState {
  content: string;
  version: number;
  updatedAt: number;
  updatedByClientId: string;
  updatedByDevice: string;
}

export interface CollabUpdateRequest {
  content: string;
  baseVersion: number;
  clientId: string;
  deviceName: string;
}

export interface CollabSyncResult {
  ok: boolean;
  conflict: boolean;
  doc: CollabDocState;
}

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
  devMode: boolean;
  autoOpenReceived: boolean;
  soundEnabled: boolean;
  globalHotkeyShelf: string;
  globalHotkeyClipboard: string;
  launchOnStartup: boolean;
  startMinimizedToTray: boolean;
  shelfEdge: 'left' | 'right';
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

export interface AdbHdcDevice {
  id: string;
  kind: DevToolKind;
  name: string;
  model: string | null;
  osVersion: string | null;
  state: string;
  isEmulator: boolean;
}

export interface WatchedFolder {
  id: string;
  path: string;
  label: string;
  patterns: string[];
  autoPush: boolean;
  enabled: boolean;
  lastTriggeredAt: number | null;
  pushedCount: number;
}

export interface InstallResult {
  ok: boolean;
  deviceId: string;
  kind: DevToolKind;
  filePath: string;
  durationMs: number;
  stdout: string;
  stderr: string;
  error: string | null;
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

export interface PulseWavePayload {
  targetClientId: string | null;
  senderName: string;
  itemId: string | null;
  itemTitle: string | null;
  sentAt: number;
}

export interface EmptyPayload {}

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

export type WsClientEvent =
  | { type: 'ping'; payload: PingPongPayload }
  | { type: 'pong'; payload: PingPongPayload }
  | { type: 'requestSnapshot'; payload: EmptyPayload }
  | { type: 'updateCollab'; payload: CollabUpdateRequest }
  | { type: 'sendText'; payload: AddTextRequest }
  | { type: 'updateDeviceName'; payload: UpdateDeviceNamePayload };

export interface SessionInfo {
  roomId: string;
  hostName: string;
  version: string;
  accessMode: AccessMode;
  tokenEnabled: boolean;
  requirePin: boolean;
  pinVerified: boolean;
  devMode: boolean;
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

export interface DevInstallRequest {
  deviceId: string;
  kind: DevToolKind;
  filePath: string;
  itemId: string | null;
}

export interface AddWatcherRequest {
  path: string;
  label: string;
  patterns: string[];
  autoPush: boolean;
}

export interface ToggleWatcherRequest {
  enabled: boolean;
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
  watchers: WatchedFolder[];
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
  SHOW_MAIN_WINDOW: 'show_main_window',
  LIST_PEERS: 'list_peers',
  SEND_TO_PEER: 'send_to_peer',
  DEV_LIST_DEVICES: 'dev_list_devices',
  DEV_INSTALL_PACKAGE: 'dev_install_package',
  DEV_LIST_WATCHERS: 'dev_list_watchers',
  DEV_ADD_WATCHER: 'dev_add_watcher',
  DEV_REMOVE_WATCHER: 'dev_remove_watcher',
  DEV_TOGGLE_WATCHER: 'dev_toggle_watcher',
  SEND_PULSE_WAVE: 'send_pulse_wave',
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
