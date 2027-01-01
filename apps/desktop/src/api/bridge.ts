import {
  TAURI_COMMANDS,
  TAURI_EVENTS,
  type AppSettings,
  type AppStateSnapshot,
  type CollabDocState,
  type CollabSyncResult,
  type CollabUpdateRequest,
  type ExportCollabResult,
  type ExportZipResult,
  type HistoryRecord,
  type HotkeyTriggeredPayload,
  type PeerDevice,
  type PulseWavePayload,
  type RoomItem,
  type RoomSecurityConfig,
  type ShelfState,
  type ToastEvent,
  type TransferProgressEvent,
  type WsServerEvent,
} from '@qdrop/shared-types';
import {
  createMockHistory,
  createMockState,
} from './mockData';
import { isUrlText } from '../utils/format';

type UnlistenFn = () => void;

type TauriGlobalWindow = Window & {
  __TAURI_INTERNALS__?: object;
};

/** 检测当前是否运行在真实 Tauri v2 WebView 中 */
export function isTauriEnv(): boolean {
  if (typeof window === 'undefined') return false;
  return '__TAURI_INTERNALS__' in (window as TauriGlobalWindow);
}

/* ==================== 浏览器预览内存 Mock 状态机 ==================== */

type MockListener<T> = (payload: T) => void;

class MockStore {
  state: AppStateSnapshot = createMockState();
  history: HistoryRecord[] = createMockHistory();
  alwaysOnTop = false;
  private stateListeners = new Set<MockListener<AppStateSnapshot>>();
  private wsListeners = new Set<MockListener<WsServerEvent>>();
  private shelfListeners = new Set<MockListener<ShelfState>>();
  private toastListeners = new Set<MockListener<ToastEvent>>();
  private hotkeyListeners = new Set<MockListener<HotkeyTriggeredPayload>>();

  onState(cb: MockListener<AppStateSnapshot>): UnlistenFn {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  onWs(cb: MockListener<WsServerEvent>): UnlistenFn {
    this.wsListeners.add(cb);
    return () => this.wsListeners.delete(cb);
  }

  onShelf(cb: MockListener<ShelfState>): UnlistenFn {
    this.shelfListeners.add(cb);
    return () => this.shelfListeners.delete(cb);
  }

  onToast(cb: MockListener<ToastEvent>): UnlistenFn {
    this.toastListeners.add(cb);
    return () => this.toastListeners.delete(cb);
  }

  onHotkey(cb: MockListener<HotkeyTriggeredPayload>): UnlistenFn {
    this.hotkeyListeners.add(cb);
    return () => this.hotkeyListeners.delete(cb);
  }

  emitState(): void {
    this.state.updatedAt = Date.now();
    this.state.shelf = {
      ...this.state.shelf,
      itemCount: this.state.items.length,
      activeTransfers: this.state.transfers.filter((t) => t.status === 'active').length,
    };
    const snapshot = structuredClone(this.state);
    this.stateListeners.forEach((fn) => fn(snapshot));
    this.shelfListeners.forEach((fn) => fn(structuredClone(snapshot.shelf)));
  }

  emitWs(event: WsServerEvent): void {
    this.wsListeners.forEach((fn) => fn(event));
  }

  emitToast(event: ToastEvent): void {
    this.toastListeners.forEach((fn) => fn(event));
  }

  snapshot(): AppStateSnapshot {
    return structuredClone(this.state);
  }
}

const mock = new MockStore();

function uid(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}`;
}

function guessItemKind(fileName: string): RoomItem['kind'] {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'heic'].includes(ext)) return 'image';
  if (['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg'].includes(ext)) return 'audio';
  if (['apk', 'hap', 'hsp', 'app', 'ipa', 'msi', 'exe', 'dmg'].includes(ext)) return 'package';
  return 'file';
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const core = await import('@tauri-apps/api/core');
  return core.invoke<T>(cmd, args);
}

/* ==================== TAURI_COMMANDS 严格映射 ==================== */

export async function getAppState(): Promise<AppStateSnapshot> {
  if (isTauriEnv()) {
    return tauriInvoke<AppStateSnapshot>(TAURI_COMMANDS.GET_APP_STATE);
  }
  return mock.snapshot();
}

export async function addLocalFiles(
  paths: string[],
  singleUse?: boolean,
  ttlSecs?: number,
): Promise<RoomItem[]> {
  if (isTauriEnv()) {
    return tauriInvoke<RoomItem[]>(TAURI_COMMANDS.ADD_LOCAL_FILES, {
      paths,
      singleUse,
      ttlSecs,
    });
  }
  const created: RoomItem[] = paths.map((p) => {
    const fileName = p.split(/[/\\]/).pop() || p;
    const ext = fileName.includes('.') ? (fileName.split('.').pop()?.toLowerCase() ?? null) : null;
    const kind = guessItemKind(fileName);
    const id = uid('item');

    return {
      id,
      kind,
      title: fileName,
      textContent: null,
      textMimeType: null,
      fileMeta: {
        fileName,
        mimeType: 'application/octet-stream',
        sizeBytes: 1_240_000 + Math.floor(Math.random() * 8_000_000),
        extension: ext,
        sha256: Math.random().toString(16).slice(2, 18),
        hasThumbnail: false,
        downloadUrl: `/files/${id}?download=1`,
        previewUrl: null,
        thumbnailUrl: null,
        localPath: p,
        width: null,
        height: null,
        durationSecs: null,
      },
      senderClientId: 'host',
      senderDevice: mock.state.settings.deviceName,
      fromHost: true,
      createdAt: Date.now(),
      expiresAt: ttlSecs ? Date.now() + ttlSecs * 1000 : null,
      singleUse: singleUse ?? mock.state.security.defaultSingleUse,
      downloadCount: 0,
    };
  });

  mock.state.items = [...created, ...mock.state.items];
  for (const item of created) {
    mock.history.unshift({
      id: uid('hist'),
      itemId: item.id,
      kind: item.kind,
      direction: 'download',
      title: item.title,
      fileName: item.fileMeta?.fileName ?? null,
      localPath: item.fileMeta?.localPath ?? null,
      textPreview: null,
      sizeBytes: item.fileMeta?.sizeBytes ?? 0,
      durationMs: 120,
      avgSpeedBytesPerSec: 12_800_000,
      peerDevice: mock.state.settings.deviceName,
      sha256: item.fileMeta?.sha256 ?? null,
      status: 'completed',
      error: null,
      createdAt: Date.now(),
    });
    mock.emitWs({ type: 'itemAdded', payload: item });
  }
  mock.emitState();
  return created;
}

export async function addTextItem(
  content: string,
  mimeType?: string,
  title?: string,
  ttlSecs?: number,
): Promise<RoomItem> {
  if (isTauriEnv()) {
    return tauriInvoke<RoomItem>(TAURI_COMMANDS.ADD_TEXT_ITEM, {
      content,
      mimeType,
      title,
      ttlSecs,
    });
  }
  const trimmed = content.trim();
  const isLink = isUrlText(trimmed);
  const item: RoomItem = {
    id: uid('txt'),
    kind: isLink ? 'link' : 'text',
    title: title ?? (isLink ? '链接' : '文本消息'),
    textContent: content,
    textMimeType: mimeType ?? 'text/plain',
    fileMeta: null,
    senderClientId: 'host',
    senderDevice: mock.state.settings.deviceName,
    fromHost: true,
    createdAt: Date.now(),
    expiresAt: ttlSecs ? Date.now() + ttlSecs * 1000 : null,
    singleUse: mock.state.security.defaultSingleUse,
    downloadCount: 0,
  };
  mock.state.items = [item, ...mock.state.items];
  mock.history.unshift({
    id: uid('hist'),
    itemId: item.id,
    kind: item.kind,
    direction: 'download',
    title: item.title,
    fileName: null,
    localPath: null,
    textPreview: content.slice(0, 80),
    sizeBytes: new TextEncoder().encode(content).length,
    durationMs: 8,
    avgSpeedBytesPerSec: 64_000,
    peerDevice: mock.state.settings.deviceName,
    sha256: null,
    status: 'completed',
    error: null,
    createdAt: Date.now(),
  });
  mock.emitWs({ type: 'itemAdded', payload: item });
  mock.emitState();
  return item;
}

export async function removeItem(id: string): Promise<void> {
  if (isTauriEnv()) {
    return tauriInvoke<void>(TAURI_COMMANDS.REMOVE_ITEM, { id });
  }
  mock.state.items = mock.state.items.filter((item) => item.id !== id);
  mock.emitWs({ type: 'itemRemoved', payload: { id, reason: 'deleted' } });
  mock.emitState();
}

export async function clearRoom(keepCollab = true): Promise<void> {
  if (isTauriEnv()) {
    return tauriInvoke<void>(TAURI_COMMANDS.CLEAR_ROOM, { keepCollab });
  }
  mock.state.items = [];
  if (!keepCollab) {
    mock.state.collab = {
      ...mock.state.collab,
      content: '',
      version: mock.state.collab.version + 1,
      updatedAt: Date.now(),
      updatedByClientId: 'host',
      updatedByDevice: mock.state.settings.deviceName,
    };
  }
  mock.emitWs({ type: 'roomCleared', payload: { keepCollab } });
  mock.emitState();
}

export async function updateSecurity(
  config: RoomSecurityConfig,
): Promise<RoomSecurityConfig> {
  if (isTauriEnv()) {
    return tauriInvoke<RoomSecurityConfig>(TAURI_COMMANDS.UPDATE_SECURITY, { config });
  }
  mock.state.security = { ...config };
  mock.state.qrUrl = config.tokenEnabled
    ? `${mock.state.serverUrl}/?t=${encodeURIComponent(config.token)}`
    : `${mock.state.serverUrl}/`;
  mock.emitWs({ type: 'securityUpdated', payload: structuredClone(mock.state.security) });
  mock.emitState();
  return structuredClone(mock.state.security);
}

export async function switchNetwork(interfaceName: string): Promise<AppStateSnapshot> {
  if (isTauriEnv()) {
    return tauriInvoke<AppStateSnapshot>(TAURI_COMMANDS.SWITCH_NETWORK, {
      interfaceName,
    });
  }
  const target = mock.state.interfaces.find((item) => item.name === interfaceName);
  if (target) {
    mock.state.interfaces = mock.state.interfaces.map((iface) => ({
      ...iface,
      isActive: iface.name === interfaceName,
    }));
    mock.state.bindIp = target.ip;
    mock.state.serverUrl = `http://${target.ip}:${mock.state.port}`;
    mock.state.qrUrl = mock.state.security.tokenEnabled
      ? `${mock.state.serverUrl}/?t=${encodeURIComponent(mock.state.security.token)}`
      : `${mock.state.serverUrl}/`;
    mock.state.settings.preferredInterface = interfaceName;
  }
  mock.emitState();
  return mock.snapshot();
}

export async function refreshNetwork(forceDiscovery = false): Promise<AppStateSnapshot> {
  if (isTauriEnv()) {
    return tauriInvoke<AppStateSnapshot>(TAURI_COMMANDS.REFRESH_NETWORK, {
      forceDiscovery,
    });
  }
  const now = Date.now();
  mock.state.peers = mock.state.peers.map((p) => ({
    ...p,
    lastSeenAt: now - Math.floor(Math.random() * 6_000),
  }));
  mock.emitState();
  return mock.snapshot();
}

export async function updateSettings(settings: AppSettings): Promise<AppSettings> {
  if (isTauriEnv()) {
    return tauriInvoke<AppSettings>(TAURI_COMMANDS.UPDATE_SETTINGS, { settings });
  }
  mock.state.settings = { ...settings };
  mock.emitState();
  return structuredClone(mock.state.settings);
}

export async function pushClipboardToRoom(): Promise<RoomItem> {
  if (isTauriEnv()) {
    return tauriInvoke<RoomItem>(TAURI_COMMANDS.PUSH_CLIPBOARD_TO_ROOM);
  }
  let text = 'https://qdrop.local/demo-clipboard';
  try {
    const clip = await navigator.clipboard.readText();
    if (clip && clip.trim()) {
      text = clip;
    }
  } catch {
    // 浏览器未授予剪贴板读权限时使用演示内容
  }
  return addTextItem(text, 'text/plain', '剪贴板投送');
}

export async function copyTextToClipboard(text: string): Promise<void> {
  if (isTauriEnv()) {
    return tauriInvoke<void>(TAURI_COMMANDS.COPY_TEXT_TO_CLIPBOARD, { text });
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const input = document.createElement('textarea');
    input.value = text;
    input.style.position = 'fixed';
    input.style.opacity = '0';
    document.body.appendChild(input);
    input.select();
    document.execCommand('copy');
    document.body.removeChild(input);
  }
}

export async function getHistory(
  limit?: number,
  offset?: number,
  query?: string,
): Promise<HistoryRecord[]> {
  if (isTauriEnv()) {
    return tauriInvoke<HistoryRecord[]>(TAURI_COMMANDS.GET_HISTORY, {
      limit,
      offset,
      query,
    });
  }
  const kw = query?.trim().toLowerCase() ?? '';
  let list = mock.history;
  if (kw) {
    list = list.filter(
      (r) =>
        r.title.toLowerCase().includes(kw) ||
        (r.fileName?.toLowerCase().includes(kw) ?? false) ||
        r.peerDevice.toLowerCase().includes(kw) ||
        (r.textPreview?.toLowerCase().includes(kw) ?? false),
    );
  }
  const start = offset ?? 0;
  const end = limit ? start + limit : undefined;
  return structuredClone(list.slice(start, end));
}

export async function clearHistory(): Promise<void> {
  if (isTauriEnv()) {
    return tauriInvoke<void>(TAURI_COMMANDS.CLEAR_HISTORY);
  }
  mock.history = [];
}

export async function openFile(path: string): Promise<void> {
  if (isTauriEnv()) {
    return tauriInvoke<void>(TAURI_COMMANDS.OPEN_FILE, { path });
  }
  mock.emitToast({
    level: 'info',
    title: '预览模式：模拟打开文件',
    description: path,
  });
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriEnv()) {
    const opener = await import('@tauri-apps/plugin-opener');
    await opener.openUrl(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function revealInExplorer(path: string): Promise<void> {
  if (isTauriEnv()) {
    return tauriInvoke<void>(TAURI_COMMANDS.REVEAL_IN_EXPLORER, { path });
  }
  mock.emitToast({
    level: 'info',
    title: '预览模式：定位文件目录',
    description: path,
  });
}

export type { ExportCollabResult };

export async function exportCollabFile(
  fileName: string,
  content: string,
): Promise<ExportCollabResult> {
  if (isTauriEnv()) {
    return tauriInvoke<ExportCollabResult>(TAURI_COMMANDS.EXPORT_COLLAB_FILE, {
      fileName,
      content,
    });
  }
  throw new Error('PREVIEW_FALLBACK');
}

export async function exportRoomZip(
  itemIds?: string[],
): Promise<ExportZipResult> {
  if (isTauriEnv()) {
    return tauriInvoke<ExportZipResult>(TAURI_COMMANDS.EXPORT_ROOM_ZIP, {
      itemIds: itemIds ?? null,
    });
  }
  const idFilter =
    itemIds && itemIds.length > 0 ? new Set(itemIds) : null;
  const exportable = mock.state.items.filter(
    (item) =>
      Boolean(item.fileMeta) &&
      !item.singleUse &&
      (!idFilter || idFilter.has(item.id)),
  );
  if (exportable.length === 0) {
    throw new Error('当前房间没有可打包的文件');
  }
  const now = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}${pad(now.getMilliseconds(), 3)}`;
  const fileName = `${stamp}_QDrop_bundle.zip`;
  const totalBytes = exportable.reduce(
    (sum, item) => sum + (item.fileMeta?.sizeBytes ?? 0),
    0,
  );
  const baseDir = (mock.state.settings.downloadDir || 'C:\\Users\\demo\\Downloads\\QDrop').replace(/[\\/]+$/, '');
  return {
    fileName,
    localPath: `${baseDir}\\${fileName}`,
    fileCount: exportable.length,
    sizeBytes: Math.max(22, totalBytes),
  };
}

export async function pickFiles(multiple = true): Promise<string[]> {
  if (isTauriEnv()) {
    return tauriInvoke<string[]>(TAURI_COMMANDS.PICK_FILES, { multiple });
  }
  return new Promise<string[]>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple;
    input.onchange = () => {
      const files = Array.from(input.files ?? []);
      resolve(files.map((f) => `C:\\Users\\demo\\Desktop\\${f.name}`));
    };
    input.oncancel = () => resolve([]);
    input.click();
  });
}

export async function pickFolder(): Promise<string | null> {
  if (isTauriEnv()) {
    return tauriInvoke<string | null>(TAURI_COMMANDS.PICK_FOLDER);
  }
  return `C:\\Workspace\\demo-builds\\MockOutput_${Math.floor(Math.random() * 90 + 10)}`;
}

export async function toggleShelf(): Promise<boolean> {
  if (isTauriEnv()) {
    return tauriInvoke<boolean>(TAURI_COMMANDS.TOGGLE_SHELF);
  }
  mock.state.shelf.visible = !mock.state.shelf.visible;
  mock.emitState();
  return mock.state.shelf.visible;
}

export async function setShelfExpanded(expanded: boolean): Promise<void> {
  if (isTauriEnv()) {
    return tauriInvoke<void>(TAURI_COMMANDS.SET_SHELF_EXPANDED, { expanded });
  }
  mock.state.shelf.expanded = expanded;
  mock.emitState();
}

export type ShelfMode = 'collapsed' | 'island' | 'expanded';

export async function setShelfMode(
  mode: ShelfMode,
  temporaryPeek = false,
): Promise<void> {
  if (isTauriEnv()) {
    return tauriInvoke<void>(TAURI_COMMANDS.SET_SHELF_MODE, {
      mode,
      temporaryPeek: !!temporaryPeek,
    });
  }
  if (mode === 'expanded') {
    mock.state.shelf.expanded = true;
    mock.state.shelf.visible = true;
    mock.emitState();
  } else if (mode === 'collapsed') {
    mock.state.shelf.expanded = false;
    if (temporaryPeek && !mock.state.shelf.visible) {
      mock.state.shelf.visible = false;
    }
    mock.emitState();
  }
}

/** 记录悬浮胶囊贴边垂直拖拽起点（仅桌面原生窗口生效）。 */
export async function beginShelfYDrag(): Promise<void> {
  if (isTauriEnv()) {
    return tauriInvoke<void>(TAURI_COMMANDS.BEGIN_SHELF_Y_DRAG);
  }
}

/** 按停靠边锁定 X 轴，仅沿屏幕左/右缘垂直拖动悬浮胶囊（`deltaY` 为逻辑像素兜底增量）。 */
export async function dragShelfY(deltaY: number): Promise<void> {
  if (isTauriEnv()) {
    return tauriInvoke<void>(TAURI_COMMANDS.DRAG_SHELF_Y, { deltaY });
  }
}

/** 结束贴边垂直拖拽并持久化悬浮胶囊垂直锚点千分比（0..=1000）。 */
export async function endShelfYDrag(): Promise<number> {
  if (isTauriEnv()) {
    return tauriInvoke<number>(TAURI_COMMANDS.END_SHELF_Y_DRAG);
  }
  return mock.state.settings.shelfYPermille ?? 500;
}

export async function showMainWindow(): Promise<void> {
  if (isTauriEnv()) {
    return tauriInvoke<void>(TAURI_COMMANDS.SHOW_MAIN_WINDOW);
  }
  mock.emitToast({
    level: 'info',
    title: '已切换回主窗口视图',
    description: '在桌面端将立即唤起并聚焦主窗',
  });
}

export async function listPeers(): Promise<PeerDevice[]> {
  if (isTauriEnv()) {
    return tauriInvoke<PeerDevice[]>(TAURI_COMMANDS.LIST_PEERS);
  }
  mock.state.peers = mock.state.peers.map((p) => ({
    ...p,
    lastSeenAt: Date.now() - Math.floor(Math.random() * 8_000),
  }));
  return structuredClone(mock.state.peers);
}

export async function refreshPeers(): Promise<PeerDevice[]> {
  if (isTauriEnv()) {
    return tauriInvoke<PeerDevice[]>(TAURI_COMMANDS.REFRESH_PEERS);
  }
  mock.state.peers = mock.state.peers.map((p) => ({
    ...p,
    lastSeenAt: Date.now() - Math.floor(Math.random() * 4_000),
  }));
  mock.emitState();
  return structuredClone(mock.state.peers);
}

export async function sendToPeer(
  peerId: string,
  itemIds: string[],
): Promise<TransferProgressEvent[]> {
  if (isTauriEnv()) {
    return tauriInvoke<TransferProgressEvent[]>(TAURI_COMMANDS.SEND_TO_PEER, {
      peerId,
      itemIds,
    });
  }
  const peer = mock.state.peers.find((p) => p.id === peerId);
  const events: TransferProgressEvent[] = itemIds.map((itemId) => {
    const item = mock.state.items.find((i) => i.id === itemId);
    const total = item?.fileMeta?.sizeBytes ?? 128_000;
    return {
      transferId: uid('tr'),
      itemId,
      fileName: item?.title ?? itemId,
      direction: 'peerSend',
      status: 'completed',
      bytesTransferred: total,
      totalBytes: total,
      speedBytesPerSec: 32_500_000,
      progressPercent: 100,
      etaSecs: 0,
      clientId: peerId,
      deviceName: peer?.name ?? '局域网节点',
      error: null,
      updatedAt: Date.now(),
    };
  });
  for (const ev of events) {
    mock.emitWs({ type: 'transferProgress', payload: ev });
  }
  return events;
}

export async function sendTextToPeer(
  peerId: string,
  content: string,
  title?: string | null,
): Promise<TransferProgressEvent> {
  if (isTauriEnv()) {
    return tauriInvoke<TransferProgressEvent>(TAURI_COMMANDS.SEND_TEXT_TO_PEER, {
      peerId,
      content,
      title: title ?? null,
    });
  }
  const peer = mock.state.peers.find((p) => p.id === peerId);
  const byteSize = Math.max(1, new TextEncoder().encode(content).length);
  const displayTitle =
    title?.trim() ||
    content.replace(/\s+/g, ' ').trim().slice(0, 28) ||
    '文本消息';
  const ev: TransferProgressEvent = {
    transferId: uid('tr'),
    itemId: null,
    fileName: displayTitle,
    direction: 'peerSend',
    status: 'completed',
    bytesTransferred: byteSize,
    totalBytes: byteSize,
    speedBytesPerSec: Math.max(64_000, byteSize * 20),
    progressPercent: 100,
    etaSecs: 0,
    clientId: peerId,
    deviceName: peer?.name ?? '局域网节点',
    error: null,
    updatedAt: Date.now(),
  };
  mock.history.unshift({
    id: uid('hist'),
    itemId: null,
    kind: isUrlText(content.trim()) ? 'link' : 'text',
    direction: 'peerSend',
    title: displayTitle,
    fileName: null,
    localPath: null,
    textPreview: content.slice(0, 80),
    sizeBytes: byteSize,
    durationMs: 12,
    avgSpeedBytesPerSec: ev.speedBytesPerSec,
    peerDevice: peer?.name ?? '局域网节点',
    sha256: null,
    status: 'completed',
    error: null,
    createdAt: Date.now(),
  });
  mock.emitWs({ type: 'transferProgress', payload: ev });
  return ev;
}

export async function sendFilesToPeer(
  peerId: string,
  paths: string[],
): Promise<TransferProgressEvent[]> {
  if (isTauriEnv()) {
    return tauriInvoke<TransferProgressEvent[]>(TAURI_COMMANDS.SEND_FILES_TO_PEER, {
      peerId,
      paths,
    });
  }
  const peer = mock.state.peers.find((p) => p.id === peerId);
  const events: TransferProgressEvent[] = paths.map((p) => {
    const fileName = p.split(/[/\\]/).pop() || p;
    const total = 1_024_000 + Math.floor(Math.random() * 6_000_000);
    const ev: TransferProgressEvent = {
      transferId: uid('tr'),
      itemId: null,
      fileName,
      direction: 'peerSend',
      status: 'completed',
      bytesTransferred: total,
      totalBytes: total,
      speedBytesPerSec: 36_800_000,
      progressPercent: 100,
      etaSecs: 0,
      clientId: peerId,
      deviceName: peer?.name ?? '局域网节点',
      error: null,
      updatedAt: Date.now(),
    };
    mock.history.unshift({
      id: uid('hist'),
      itemId: null,
      kind: guessItemKind(fileName),
      direction: 'peerSend',
      title: fileName,
      fileName,
      localPath: p,
      textPreview: null,
      sizeBytes: total,
      durationMs: 95,
      avgSpeedBytesPerSec: ev.speedBytesPerSec,
      peerDevice: peer?.name ?? '局域网节点',
      sha256: null,
      status: 'completed',
      error: null,
      createdAt: Date.now(),
    });
    return ev;
  });
  for (const ev of events) {
    mock.emitWs({ type: 'transferProgress', payload: ev });
  }
  return events;
}

export async function sendPulseWave(
  clientId: string | null,
  itemId?: string | null,
): Promise<PulseWavePayload> {
  if (isTauriEnv()) {
    return tauriInvoke<PulseWavePayload>(TAURI_COMMANDS.SEND_PULSE_WAVE, {
      clientId,
      itemId: itemId ?? null,
    });
  }
  const resolvedItemId = itemId ?? null;
  const matched = resolvedItemId
    ? mock.state.items.find((it) => it.id === resolvedItemId)
    : undefined;
  const payload: PulseWavePayload = {
    targetClientId: clientId,
    senderName: mock.state.settings.deviceName,
    itemId: resolvedItemId,
    itemTitle: matched ? (matched.fileMeta?.fileName ?? matched.title) : null,
    sentAt: Date.now(),
  };
  mock.emitWs({ type: 'pulseWave', payload });
  return payload;
}

export async function sendPulseToPeer(
  peerId: string,
  itemId?: string | null,
): Promise<PulseWavePayload> {
  if (isTauriEnv()) {
    return tauriInvoke<PulseWavePayload>(TAURI_COMMANDS.SEND_PULSE_TO_PEER, {
      peerId,
      itemId: itemId ?? null,
    });
  }
  const resolvedItemId = itemId ?? null;
  const matched = resolvedItemId
    ? mock.state.items.find((it) => it.id === resolvedItemId)
    : undefined;
  const peer = mock.state.peers.find((p) => p.id === peerId);
  const payload: PulseWavePayload = {
    targetClientId: peerId,
    senderName: mock.state.settings.deviceName,
    itemId: resolvedItemId,
    itemTitle: matched ? (matched.fileMeta?.fileName ?? matched.title) : null,
    sentAt: Date.now(),
  };
  // 浏览器预览模式模拟对端回传一记跨电脑星轨光波，便于闭环验证主窗/灵动岛动效
  window.setTimeout(() => {
    mock.emitWs({
      type: 'pulseWave',
      payload: {
        targetClientId: 'host',
        senderName: peer?.name ?? '局域网电脑',
        itemId: resolvedItemId,
        itemTitle: payload.itemTitle,
        sentAt: Date.now(),
      },
    });
  }, 650);
  return payload;
}

/* ==================== 协作文档 REST 同步（对齐 PROTOCOL.md §2） ==================== */

export interface CollabSyncOutcome {
  ok: boolean;
  conflict: boolean;
  doc: CollabDocState;
  error?: string;
}

export async function updateCollabDoc(
  state: AppStateSnapshot,
  req: CollabUpdateRequest,
): Promise<CollabSyncOutcome> {
  if (isTauriEnv()) {
    try {
      const res = await tauriInvoke<CollabSyncResult>(
        TAURI_COMMANDS.UPDATE_COLLAB,
        { req },
      );
      if (res.conflict) {
        return {
          ok: false,
          conflict: true,
          doc: res.doc,
          error: '协作文档已被其他设备更新',
        };
      }
      return { ok: res.ok, conflict: false, doc: res.doc };
    } catch (err) {
      return {
        ok: false,
        conflict: false,
        doc: state.collab,
        error: String(err),
      };
    }
  }

  // Mock 分支：乐观并发模拟
  if (req.baseVersion < mock.state.collab.version) {
    return {
      ok: false,
      conflict: true,
      doc: structuredClone(mock.state.collab),
      error: '检测到版本冲突，已拉取最新版本',
    };
  }
  const nextDoc: CollabDocState = {
    content: req.content,
    version: mock.state.collab.version + 1,
    updatedAt: Date.now(),
    updatedByClientId: req.clientId,
    updatedByDevice: req.deviceName,
  };
  mock.state.collab = nextDoc;
  mock.emitWs({ type: 'collabUpdated', payload: nextDoc });
  mock.emitState();
  return { ok: true, conflict: false, doc: structuredClone(nextDoc) };
}

/* ==================== 5 个 TAURI_EVENTS 订阅 ==================== */

export async function listenStateChanged(
  handler: (payload: AppStateSnapshot) => void,
): Promise<UnlistenFn> {
  if (isTauriEnv()) {
    const eventMod = await import('@tauri-apps/api/event');
    return eventMod.listen<AppStateSnapshot>(TAURI_EVENTS.STATE_CHANGED, (ev) =>
      handler(ev.payload),
    );
  }
  return mock.onState(handler);
}

export async function listenWsEvent(
  handler: (payload: WsServerEvent) => void,
): Promise<UnlistenFn> {
  if (isTauriEnv()) {
    const eventMod = await import('@tauri-apps/api/event');
    return eventMod.listen<WsServerEvent>(TAURI_EVENTS.WS_EVENT, (ev) =>
      handler(ev.payload),
    );
  }
  return mock.onWs(handler);
}

export async function listenShelfState(
  handler: (payload: ShelfState) => void,
): Promise<UnlistenFn> {
  if (isTauriEnv()) {
    const eventMod = await import('@tauri-apps/api/event');
    return eventMod.listen<ShelfState>(TAURI_EVENTS.SHELF_STATE, (ev) =>
      handler(ev.payload),
    );
  }
  return mock.onShelf(handler);
}

export async function listenToast(
  handler: (payload: ToastEvent) => void,
): Promise<UnlistenFn> {
  if (isTauriEnv()) {
    const eventMod = await import('@tauri-apps/api/event');
    return eventMod.listen<ToastEvent>(TAURI_EVENTS.TOAST, (ev) =>
      handler(ev.payload),
    );
  }
  return mock.onToast(handler);
}

export async function listenHotkeyTriggered(
  handler: (payload: HotkeyTriggeredPayload) => void,
): Promise<UnlistenFn> {
  if (isTauriEnv()) {
    const eventMod = await import('@tauri-apps/api/event');
    return eventMod.listen<HotkeyTriggeredPayload>(
      TAURI_EVENTS.HOTKEY_TRIGGERED,
      (ev) => handler(ev.payload),
    );
  }
  return mock.onHotkey(handler);
}

/* ==================== 窗口控制 & 拖拽文件事件 ==================== */

export async function minimizeWindow(): Promise<void> {
  if (!isTauriEnv()) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().minimize();
}

export async function hideWindow(): Promise<void> {
  if (!isTauriEnv()) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().hide();
}

export async function setWindowAlwaysOnTop(pinned: boolean): Promise<void> {
  if (!isTauriEnv()) {
    mock.alwaysOnTop = pinned;
    return;
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().setAlwaysOnTop(pinned);
}

export async function isWindowAlwaysOnTop(): Promise<boolean> {
  if (!isTauriEnv()) {
    return mock.alwaysOnTop;
  }
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow().isAlwaysOnTop();
}

export interface DragHandlers {
  onDragState: (active: boolean) => void;
  onDropPaths: (paths: string[]) => void;
}

export async function subscribeFileDragDrop(
  handlers: DragHandlers,
): Promise<UnlistenFn> {
  if (isTauriEnv()) {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    return getCurrentWindow().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === 'enter' || payload.type === 'over') {
        handlers.onDragState(true);
      } else if (payload.type === 'drop') {
        handlers.onDragState(false);
        if (payload.paths.length > 0) {
          handlers.onDropPaths(payload.paths);
        }
      } else {
        handlers.onDragState(false);
      }
    });
  }

  // 浏览器预览 HTML5 拖拽回退
  let depth = 0;
  const onEnter = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    depth += 1;
    handlers.onDragState(true);
  };
  const onOver = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
  };
  const onLeave = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    depth = Math.max(0, depth - 1);
    if (depth === 0) handlers.onDragState(false);
  };
  const onDrop = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    depth = 0;
    handlers.onDragState(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length > 0) {
      handlers.onDropPaths(
        files.map((f) => `C:\\Users\\demo\\Desktop\\${f.name}`),
      );
    }
  };

  window.addEventListener('dragenter', onEnter);
  window.addEventListener('dragover', onOver);
  window.addEventListener('dragleave', onLeave);
  window.addEventListener('drop', onDrop);
  return () => {
    window.removeEventListener('dragenter', onEnter);
    window.removeEventListener('dragover', onOver);
    window.removeEventListener('dragleave', onLeave);
    window.removeEventListener('drop', onDrop);
  };
}
