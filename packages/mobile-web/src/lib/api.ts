import type {
  AddTextRequest,
  ApiErrorBody,
  CollabDocState,
  CollabUpdateRequest,
  PinAuthRequest,
  PinAuthResponse,
  RoomItem,
  SessionInfo,
} from '@qdrop/shared-types';
import { getStoredPinSession, getStoredToken } from './storage';

/** HTTP 请求标准异常，保留状态码、服务端业务错误码与原始响应体。 */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body?: unknown) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/** 协同文档 409 乐观锁冲突异常，携带服务端最新文档快照供 UI 提示合并或覆盖。 */
export class CollabConflictError extends ApiRequestError {
  readonly latest: CollabDocState;

  constructor(latest: CollabDocState, message: string = '协作文档已被其他设备更新') {
    super(409, 'CONFLICT', message, latest);
    this.name = 'CollabConflictError';
    this.latest = latest;
  }
}

/**
 * 为 fetch / XHR 请求注入双层鉴权请求头：
 * - `X-QDrop-Token`：房间访问口令（防局域网盲扫）
 * - `X-QDrop-Pin-Session`：PIN 解锁后签发的会话令牌
 */
function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  if (extra) {
    Object.assign(headers, extra);
  }
  const token = getStoredToken();
  if (token) {
    headers['X-QDrop-Token'] = token;
  }
  const pinSession = getStoredPinSession();
  if (pinSession) {
    headers['X-QDrop-Pin-Session'] = pinSession;
  }
  return headers;
}

/**
 * 为无法附带自定义请求头的原生标签/握手资源（`<img>`、`<a download>`、ZIP 下载）
 * 补齐 `t` 与 `pin_session` 查询参数，并保留原有参数。
 */
export function appendAuthQuery(rawUrl: string, extraParams?: Record<string, string>): string {
  const token = getStoredToken();
  const pinSession = getStoredPinSession();
  const url = new URL(rawUrl, window.location.origin);
  if (token && !url.searchParams.has('t')) {
    url.searchParams.set('t', token);
  }
  if (pinSession && !url.searchParams.has('pin_session')) {
    url.searchParams.set('pin_session', pinSession);
  }
  if (extraParams) {
    for (const [k, v] of Object.entries(extraParams)) {
      url.searchParams.set(k, v);
    }
  }
  return `${url.pathname}${url.search}`;
}

let downloadSeq = 0;

/**
 * 构造附件下载 URL（带 `download=1` 触发 `Content-Disposition: attachment`）。
 * 当 `options.fresh` 为 `true` 时追加全局单调递增的 `_dl=<timestamp>_<seq>` 防缓存参数，
 * 避免移动浏览器（尤其 Android Chrome / Safari）命中旧缓存、静默忽略重复下载或误复用旧响应。
 */
export function getDownloadUrl(item: RoomItem, options?: { fresh?: boolean }): string {
  const base = item.fileMeta?.downloadUrl || `/files/${encodeURIComponent(item.id)}`;
  const params: Record<string, string> = { download: '1' };
  if (options?.fresh) {
    downloadSeq += 1;
    params._dl = `${Date.now()}_${downloadSeq}`;
  }
  return appendAuthQuery(base, params);
}

/** 构造内联原图预览 URL（`view=1`）。 */
export function getPreviewUrl(item: RoomItem): string {
  const base = item.fileMeta?.previewUrl || item.fileMeta?.downloadUrl || `/files/${encodeURIComponent(item.id)}`;
  return appendAuthQuery(base, { view: '1' });
}

/** 构造按目标宽度缩放的缩略图 URL（`w=<width>`）。 */
export function getThumbnailUrl(item: RoomItem, width: number = 360): string {
  const base = item.fileMeta?.thumbnailUrl || `/thumbs/${encodeURIComponent(item.id)}`;
  return appendAuthQuery(base, { w: String(width) });
}

export function getBundleZipUrl(ids?: string[]): string {
  const extra: Record<string, string> = {};
  if (ids && ids.length > 0) {
    extra.ids = ids.join(',');
  }
  return appendAuthQuery('/api/bundle.zip', extra);
}

/** 构造 WebSocket 握手 URL，按页面协议自动切换 `ws:`/`wss:` 并通过 query 传递鉴权与设备身份。 */
export function getWsUrl(clientId: string, deviceName: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = new URL(`${protocol}//${window.location.host}/ws`);
  const token = getStoredToken();
  if (token) {
    url.searchParams.set('t', token);
  }
  const pinSession = getStoredPinSession();
  if (pinSession) {
    url.searchParams.set('pin_session', pinSession);
  }
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('device', deviceName);
  return url.toString();
}

async function parseError(res: Response): Promise<{ code: string; message: string; raw: unknown }> {
  const text = await res.text().catch(() => '');
  try {
    const json = JSON.parse(text) as Partial<ApiErrorBody> & Record<string, unknown>;
    return {
      code: typeof json.code === 'string' ? json.code : `HTTP_${res.status}`,
      message: typeof json.message === 'string' ? json.message : `请求失败 (${res.status})`,
      raw: json,
    };
  } catch {
    return {
      code: `HTTP_${res.status}`,
      message: text || `请求失败 (${res.status})`,
      raw: text,
    };
  }
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const isJsonBody = typeof init.body === 'string';
  const res = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers: authHeaders({
      ...(isJsonBody ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers as Record<string, string> | undefined),
    }),
  });

  if (!res.ok) {
    const err = await parseError(res);
    throw new ApiRequestError(res.status, err.code, err.message, err.raw);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

export function fetchSession(): Promise<SessionInfo> {
  return requestJson<SessionInfo>('/api/session');
}

export function submitPinAuth(payload: PinAuthRequest): Promise<PinAuthResponse> {
  return requestJson<PinAuthResponse>('/api/auth/pin', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function fetchItems(): Promise<RoomItem[]> {
  return requestJson<RoomItem[]>('/api/items');
}

export function addTextItem(payload: AddTextRequest): Promise<RoomItem> {
  return requestJson<RoomItem>('/api/items/text', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function deleteRoomItem(id: string): Promise<void> {
  return requestJson<void>(`/api/items/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function fetchCollabDoc(): Promise<CollabDocState> {
  return requestJson<CollabDocState>('/api/collab');
}

function extractCollabDoc(data: unknown): CollabDocState | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  if (typeof record.content === 'string' && typeof record.version === 'number') {
    return record as unknown as CollabDocState;
  }
  if (record.latest && typeof record.latest === 'object') {
    return extractCollabDoc(record.latest);
  }
  if (record.doc && typeof record.doc === 'object') {
    return extractCollabDoc(record.doc);
  }
  return null;
}

/**
 * 乐观并发提交协同文档。
 * 遇到 HTTP 409 时优先从响应体（顶层 / `latest` / `doc`）提取权威文档；
 * 若响应未内嵌文档，则补发一次 `GET /api/collab` 兜底对齐，并抛出 `CollabConflictError`。
 */
export async function updateCollabDoc(payload: CollabUpdateRequest): Promise<CollabDocState> {
  const res = await fetch('/api/collab', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });

  if (res.status === 409) {
    const err = await parseError(res);
    const latest = extractCollabDoc(err.raw);
    if (latest) {
      throw new CollabConflictError(latest, err.message);
    }
    // If conflict response didn't embed the doc directly, fetch latest
    const fallbackLatest = await fetchCollabDoc();
    throw new CollabConflictError(fallbackLatest, err.message);
  }

  if (!res.ok) {
    const err = await parseError(res);
    throw new ApiRequestError(res.status, err.code, err.message, err.raw);
  }

  return (await res.json()) as CollabDocState;
}

export interface XhrUploadCallbacks {
  onProgress: (loaded: number, total: number, speedBytesPerSec: number, etaSecs: number | null) => void;
}

export interface XhrUploadHandle {
  promise: Promise<RoomItem[]>;
  abort: () => void;
}

/**
 * 使用 XMLHttpRequest 执行单文件 multipart 上传（fetch 目前无法稳定获取请求体上行进度）。
 * 速度采用 EMA 指数滑动平均（旧 65% + 瞬时 35%）抑制局域网抖动导致的 ETA 跳变。
 */
export function uploadFileWithXhr(
  file: File,
  clientId: string,
  deviceName: string,
  callbacks: XhrUploadCallbacks,
): XhrUploadHandle {
  const xhr = new XMLHttpRequest();
  let aborted = false;

  const promise = new Promise<RoomItem[]>((resolve, reject) => {
    const formData = new FormData();
    formData.append('file', file, file.name);
    formData.append('clientId', clientId);
    formData.append('deviceName', deviceName);

    let lastTime = performance.now();
    let lastLoaded = 0;
    let smoothedSpeed = 0;
    const startTime = lastTime;

    xhr.open('POST', '/api/upload', true);
    xhr.withCredentials = true;

    const token = getStoredToken();
    if (token) {
      xhr.setRequestHeader('X-QDrop-Token', token);
    }
    const pinSession = getStoredPinSession();
    if (pinSession) {
      xhr.setRequestHeader('X-QDrop-Pin-Session', pinSession);
    }

    xhr.upload.onprogress = (event: ProgressEvent<EventTarget>) => {
      const now = performance.now();
      const total = event.lengthComputable && event.total > 0 ? event.total : file.size;
      const loaded = event.loaded;
      const dtSec = Math.max(0.05, (now - lastTime) / 1000);
      const dBytes = Math.max(0, loaded - lastLoaded);

      if (dtSec >= 0.12 || loaded >= total) {
        const instantSpeed = dBytes / dtSec;
        smoothedSpeed = smoothedSpeed === 0 ? instantSpeed : smoothedSpeed * 0.65 + instantSpeed * 0.35;
        lastTime = now;
        lastLoaded = loaded;
      }

      const elapsedSec = Math.max(0.1, (now - startTime) / 1000);
      const effectiveSpeed = smoothedSpeed > 0 ? smoothedSpeed : loaded / elapsedSec;
      const remaining = Math.max(0, total - loaded);
      const etaSecs = effectiveSpeed > 0 ? remaining / effectiveSpeed : null;

      callbacks.onProgress(loaded, total, effectiveSpeed, etaSecs);
    };

    xhr.onload = () => {
      if (aborted) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const parsed = JSON.parse(xhr.responseText) as RoomItem[] | RoomItem;
          const items = Array.isArray(parsed) ? parsed : [parsed];
          resolve(items);
        } catch {
          reject(new ApiRequestError(xhr.status, 'PARSE_ERROR', '服务返回的数据格式无法解析'));
        }
        return;
      }
      try {
        const err = JSON.parse(xhr.responseText) as Partial<ApiErrorBody>;
        reject(
          new ApiRequestError(
            xhr.status,
            err.code || `HTTP_${xhr.status}`,
            err.message || `上传失败 (${xhr.status})`,
            err,
          ),
        );
      } catch {
        reject(new ApiRequestError(xhr.status, `HTTP_${xhr.status}`, `上传失败 (${xhr.status})`));
      }
    };

    xhr.onerror = () => {
      if (aborted) return;
      reject(new ApiRequestError(0, 'NETWORK_ERROR', '网络连接中断，请检查局域网连接'));
    };

    xhr.onabort = () => {
      aborted = true;
      reject(new ApiRequestError(0, 'ABORTED', '已取消上传'));
    };

    xhr.send(formData);
  });

  return {
    promise,
    abort: () => {
      aborted = true;
      try {
        xhr.abort();
      } catch {
        // ignore
      }
    },
  };
}
