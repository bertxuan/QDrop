import type { RoomItem } from '@qdrop/shared-types';
import { getDownloadUrl, getPreviewUrl, getThumbnailUrl } from './api';

export const IMAGE_CACHE_MAX_ENTRIES = 3;
export const IMAGE_CACHE_MAX_BYTES = 25 * 1024 * 1024;
export const DOWNLOADED_IMAGE_IDS_MAX = 500;
export const BATCH_SHARE_MAX_COUNT = 10;
export const BATCH_SHARE_MAX_BYTES = 50 * 1024 * 1024;
export const BATCH_DOWNLOAD_INTERVAL_MS = 320;
export const LIST_ORIGINAL_SMALL_ROOM_LIMIT = 20;
export const LIST_ORIGINAL_SMALL_ROOM_MAX_BYTES = 12 * 1024 * 1024;
export const LIST_ORIGINAL_SMALL_ROOM_MAX_PIXELS = 25_000_000;
export const LIST_ORIGINAL_LARGE_ROOM_MAX_BYTES = 4 * 1024 * 1024;
export const LIST_ORIGINAL_LARGE_ROOM_MAX_PIXELS = 12_000_000;
export const LIST_ORIGINAL_NO_DIMS_MAX_BYTES = 3 * 1024 * 1024;

const NATIVE_LIST_BITMAP_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
const NATIVE_LIST_BITMAP_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
]);

export type SaveImageResult =
  | { action: 'shared' }
  | { action: 'cancelled' }
  | { action: 'open-lightbox-hint'; reason: 'ios-http' | 'android-http' | 'in-app' | 'share-fallback' }
  | { action: 'downloaded-file' };

export type BatchSaveStrategy =
  | 'native-share'
  | 'open-lightbox-guide'
  | 'desktop-throttle';

export type BatchShareResult =
  | { action: 'shared' }
  | { action: 'cancelled' }
  | { action: 'fallback-guide' };

const EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  pjpeg: 'image/jpeg',
  pjp: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
  svgz: 'image/svg+xml',
};

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/pjpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/avif': 'avif',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/tiff': 'tif',
  'image/svg+xml': 'svg',
};

function getUa(): string {
  return typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
}

function getPlatform(): string {
  return typeof navigator !== 'undefined' ? navigator.platform || '' : '';
}

function getMaxTouchPoints(): number {
  return typeof navigator !== 'undefined' ? navigator.maxTouchPoints || 0 : 0;
}

/**
 * 探测是否为 iOS / iPadOS 设备（兼容 iPadOS 13+ MacIntel + 多点触控）。
 */
export function isIOS(
  ua: string = getUa(),
  platform: string = getPlatform(),
  maxTouchPoints: number = getMaxTouchPoints(),
): boolean {
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  if (platform === 'MacIntel' && maxTouchPoints > 1) return true;
  if (/Macintosh/i.test(ua) && maxTouchPoints > 1) return true;
  return false;
}

/**
 * 探测是否为 Android / HarmonyOS 移动浏览器。
 */
export function isAndroid(ua: string = getUa()): boolean {
  return /Android|HarmonyOS|OpenHarmony|ArkWeb|HMSCore/i.test(ua);
}

/**
 * 探测是否为移动端浏览器（含 iOS/iPadOS/Android/HarmonyOS/常见平板）。
 */
export function isMobileBrowser(
  ua: string = getUa(),
  platform: string = getPlatform(),
  maxTouchPoints: number = getMaxTouchPoints(),
): boolean {
  if (isIOS(ua, platform, maxTouchPoints) || isAndroid(ua)) return true;
  return /Mobile|Tablet|Silk|Kindle|PlayBook/i.test(ua);
}

/**
 * 返回常见内置浏览器名称；非内置浏览器返回空字符串。
 */
export function getInAppBrowserName(ua: string = getUa()): string {
  const lower = ua.toLowerCase();
  if (lower.includes('wxwork')) return '企业微信';
  if (lower.includes('micromessenger')) return '微信';
  if (lower.includes('dingtalk')) return '钉钉';
  if (/\bqq\/|\btim\/|mqqbrowser.*qq/i.test(ua)) return 'QQ';
  if (lower.includes('weibo')) return '微博';
  if (lower.includes('feishu') || lower.includes('lark')) return '飞书';
  if (lower.includes('alipayclient') || lower.includes('aliapp')) return '支付宝';
  if (lower.includes('aweme') || lower.includes('douyin')) return '抖音';
  return '';
}

/**
 * 探测是否为微信/QQ/钉钉/微博等内置浏览器。
 */
export function isInAppBrowser(ua: string = getUa()): boolean {
  return getInAppBrowserName(ua).length > 0;
}

/**
 * 当前环境是否具备 HTTPS / Secure Context 下的文件级原生分享能力。
 */
export function isSecureShareCapable(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  return (
    window.isSecureContext === true &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function'
  );
}

function extractExtension(fileName: string): string {
  const trimmed = fileName.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot >= trimmed.length - 1) return '';
  return trimmed.slice(dot + 1).toLowerCase();
}

export function isSvgItem(item: RoomItem): boolean {
  const fileName = item.fileMeta?.fileName || '';
  const ext = (item.fileMeta?.extension || extractExtension(fileName)).toLowerCase().replace(/^\./, '');
  if (ext === 'svg' || ext === 'svgz') return true;
  const mime = (item.fileMeta?.mimeType || '').split(';')[0].trim().toLowerCase();
  return mime === 'image/svg+xml';
}

function isNativeListBitmap(item: RoomItem): boolean {
  const fileName = item.fileMeta?.fileName || '';
  const ext = (item.fileMeta?.extension || extractExtension(fileName)).toLowerCase().replace(/^\./, '');
  if (ext) {
    return NATIVE_LIST_BITMAP_EXTENSIONS.has(ext);
  }
  const mime = (item.fileMeta?.mimeType || '').split(';')[0].trim().toLowerCase();
  return NATIVE_LIST_BITMAP_MIMES.has(mime);
}

/**
 * 决策列表/画廊图片直出原图或回退高清缩略图：
 * - 仅对原生可直接渲染的位图（jpg/jpeg/png/webp/gif，排除 bmp/heic/heif/tiff/svg）直出原图；
 * - 房间图片 <= 20 张时：<= 12MB 且 <= 25MP 直接使用原图 URL（长按即存原图且灯箱秒开）；
 * - 房间图片 > 20 张时（防 OOM）：<= 4MB 且 <= 12MP 直出原图，更大原片回退高清缩略图。
 */
export function resolveListImageSrc(
  item: RoomItem,
  totalImageCount: number,
  fallbackWidth: number,
): string {
  const meta = item.fileMeta;
  if (!meta) return getPreviewUrl(item);

  if (isNativeListBitmap(item)) {
    const isLargeRoom = totalImageCount > LIST_ORIGINAL_SMALL_ROOM_LIMIT;
    const maxBytes = isLargeRoom
      ? LIST_ORIGINAL_LARGE_ROOM_MAX_BYTES
      : LIST_ORIGINAL_SMALL_ROOM_MAX_BYTES;
    const maxPixels = isLargeRoom
      ? LIST_ORIGINAL_LARGE_ROOM_MAX_PIXELS
      : LIST_ORIGINAL_SMALL_ROOM_MAX_PIXELS;

    const hasDims =
      typeof meta.width === 'number' &&
      meta.width > 0 &&
      typeof meta.height === 'number' &&
      meta.height > 0;
    const sizeOk = hasDims
      ? meta.sizeBytes <= maxBytes
      : meta.sizeBytes <= Math.min(maxBytes, LIST_ORIGINAL_NO_DIMS_MAX_BYTES);
    const pixelsOk = !hasDims || meta.width! * meta.height! <= maxPixels;

    if (sizeOk && pixelsOk) {
      return getPreviewUrl(item);
    }
  }

  return getThumbnailUrl(item, fallbackWidth);
}

export function resolveImageMime(item: RoomItem, blobType?: string): string {
  const fileName = item.fileMeta?.fileName || '';
  const ext = (item.fileMeta?.extension || extractExtension(fileName)).toLowerCase().replace(/^\./, '');
  if (ext && EXT_TO_MIME[ext]) {
    return EXT_TO_MIME[ext];
  }

  const candidateBlob = (blobType || '').split(';')[0].trim().toLowerCase();
  if (candidateBlob.startsWith('image/')) {
    return candidateBlob;
  }

  const candidateMeta = (item.fileMeta?.mimeType || '').split(';')[0].trim().toLowerCase();
  if (candidateMeta.startsWith('image/')) {
    return candidateMeta;
  }

  return 'image/jpeg';
}

export function resolveNormalizedImageFileName(item: RoomItem, mimeType: string): string {
  const raw = (item.fileMeta?.fileName || `qdrop-${item.id}`).trim() || `qdrop-${item.id}`;
  const ext = extractExtension(raw);
  if (ext && EXT_TO_MIME[ext]) {
    return raw;
  }
  const normalizedMime = mimeType.split(';')[0].trim().toLowerCase();
  const inferredExt = MIME_TO_EXT[normalizedMime] || 'jpg';
  return ext ? raw : `${raw}.${inferredExt}`;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name;
  return name === 'AbortError';
}

function canShareFilesSafely(files: File[]): boolean {
  if (!isSecureShareCapable() || files.length === 0) return false;
  try {
    return navigator.canShare({ files });
  } catch {
    return false;
  }
}

// ============================================================================
// 原图 File LRU 缓存（最多 3 张，单张 <= 25MB）
// 供 HTTPS 下点击瞬间同步读取并调用 navigator.share，避免 iOS NotAllowedError
// ============================================================================

const fileCache = new Map<string, File>();
const inflightFetches = new Map<string, Promise<File | null>>();

function touchLru(key: string, file: File): void {
  if (fileCache.has(key)) {
    fileCache.delete(key);
  }
  fileCache.set(key, file);
  while (fileCache.size > IMAGE_CACHE_MAX_ENTRIES) {
    const oldestKey = fileCache.keys().next().value;
    if (oldestKey === undefined) break;
    fileCache.delete(oldestKey);
  }
}

export function getCachedImageFile(itemId: string): File | null {
  const cached = fileCache.get(itemId);
  if (!cached) return null;
  touchLru(itemId, cached);
  return cached;
}

export function clearImageFileCache(): void {
  fileCache.clear();
  inflightFetches.clear();
}

async function fetchImageAsFile(item: RoomItem, cacheResult: boolean): Promise<File | null> {
  if (!item.fileMeta) return null;
  const url = getPreviewUrl(item);
  try {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (blob.size <= 0) return null;
    const mime = resolveImageMime(item, blob.type);
    const fileName = resolveNormalizedImageFileName(item, mime);
    const file = new File([blob], fileName, { type: mime });
    if (cacheResult && file.size <= IMAGE_CACHE_MAX_BYTES) {
      touchLru(item.id, file);
    }
    return file;
  } catch {
    return null;
  }
}

/**
 * 后台静默预取原图 File 到 LRU 缓存（仅在 HTTPS 移动端且 <= 25MB 时触发）。
 */
export function prefetchImageFile(item: RoomItem): void {
  if (!item.fileMeta || isSvgItem(item)) return;
  if (!isSecureShareCapable() || !isMobileBrowser() || isInAppBrowser()) return;
  if (item.fileMeta.sizeBytes > IMAGE_CACHE_MAX_BYTES) return;
  if (fileCache.has(item.id)) {
    getCachedImageFile(item.id);
    return;
  }
  if (inflightFetches.has(item.id)) return;

  const task = fetchImageAsFile(item, true).finally(() => {
    inflightFetches.delete(item.id);
  });
  inflightFetches.set(item.id, task);
}

/**
 * 优先从缓存获取原图 File，未命中则发起请求（并发去重）。
 */
export async function getOrFetchImageFile(
  item: RoomItem,
  options?: { allowCache?: boolean },
): Promise<File | null> {
  const allowCache = options?.allowCache !== false;
  const cached = getCachedImageFile(item.id);
  if (cached) return cached;

  const pending = inflightFetches.get(item.id);
  if (pending) return pending;

  const sizeBytes = item.fileMeta?.sizeBytes ?? 0;
  const shouldCache = allowCache && sizeBytes <= IMAGE_CACHE_MAX_BYTES;
  const task = fetchImageAsFile(item, shouldCache).finally(() => {
    inflightFetches.delete(item.id);
  });
  inflightFetches.set(item.id, task);
  return task;
}

const downloadedImageIds = new Set<string>();

/**
 * 记录当前会话已触发原生下载的图片 ID，返回此前是否已下载过。
 * 超出上限（DOWNLOADED_IMAGE_IDS_MAX）时按 FIFO 淘汰最早记录，防止无限增长。
 */
export function markImageDownloaded(itemId: string): boolean {
  if (!itemId) return false;
  if (downloadedImageIds.has(itemId)) {
    return true;
  }
  downloadedImageIds.add(itemId);
  while (downloadedImageIds.size > DOWNLOADED_IMAGE_IDS_MAX) {
    const oldestId = downloadedImageIds.values().next().value;
    if (oldestId === undefined) break;
    downloadedImageIds.delete(oldestId);
  }
  return false;
}

/**
 * 触发标准附件下载（带规范扩展名与服务端精准 image/* MIME）。
 * - 移动端/桌面端均作为原文件下载保存；移动端如需直存系统相册，请长按图片或走 HTTPS 原生分享。
 */
export function triggerFileDownload(item: RoomItem): void {
  const mime = resolveImageMime(item);
  const fileName = resolveNormalizedImageFileName(item, mime);
  const link = document.createElement('a');
  link.href = getDownloadUrl(item, { fresh: true });
  link.download = fileName;
  link.style.position = 'fixed';
  link.style.left = '-9999px';
  link.style.top = '-9999px';
  link.style.opacity = '0';
  link.style.pointerEvents = 'none';
  document.body.appendChild(link);
  link.click();
  window.setTimeout(() => {
    link.remove();
  }, 1500);
}

/**
 * 判断单图智能保存的默认 fallback 策略（HTTPS 分享不可用或失败时使用）。
 */
function resolveHttpFallbackResult(
  item: RoomItem,
  shareFailed: boolean,
): SaveImageResult {
  if (isSvgItem(item) || !isMobileBrowser()) {
    triggerFileDownload(item);
    return { action: 'downloaded-file' };
  }
  if (isInAppBrowser()) {
    return { action: 'open-lightbox-hint', reason: shareFailed ? 'share-fallback' : 'in-app' };
  }
  if (shareFailed) {
    return { action: 'open-lightbox-hint', reason: 'share-fallback' };
  }
  // 局域网 HTTP 下 Android 与 iOS 统一不走假「存相册」下载，引导长按大图保存
  return { action: 'open-lightbox-hint', reason: isIOS() ? 'ios-http' : 'android-http' };
}

/**
 * 单图智能保存：
 * - 通道 A（HTTPS 移动端 + navigator.canShare({ files })）：优先命中 LRU 缓存近 0ms 调用系统分享存相册
 * - 通道 B（移动端 HTTP：Android / iOS 统一，以及微信/QQ 等内置浏览器）：绝不触发假「存相册」下载，引导长按大图保存
 * - 通道 C（桌面浏览器 / SVG）：直接下载原图文件
 */
export async function saveImageToPhotos(
  item: RoomItem,
  options?: { skipAsyncShareFetch?: boolean },
): Promise<SaveImageResult> {
  if (isSvgItem(item)) {
    triggerFileDownload(item);
    return { action: 'downloaded-file' };
  }

  // 通道 D：桌面浏览器维持直接下载原图
  if (!isMobileBrowser()) {
    triggerFileDownload(item);
    return { action: 'downloaded-file' };
  }

  // 通道 A：HTTPS 原生文件分享存相册（内置浏览器通常限制或异常，仅在标准浏览器优先尝试）
  if (isSecureShareCapable() && !isInAppBrowser()) {
    const cached = getCachedImageFile(item.id);
    if (cached && canShareFilesSafely([cached])) {
      try {
        // 关键：命中缓存时直接同步发起 share，保持 iOS 用户手势有效
        await navigator.share({ files: [cached], title: cached.name });
        return { action: 'shared' };
      } catch (err: unknown) {
        if (isAbortError(err)) return { action: 'cancelled' };
        return resolveHttpFallbackResult(item, true);
      }
    }

    // iOS 跨异步 fetch 必丢 user activation，列表未命中缓存时直接转入灯箱并预取原图
    if (isIOS() && options?.skipAsyncShareFetch) {
      return { action: 'open-lightbox-hint', reason: 'share-fallback' };
    }

    const sizeBytes = item.fileMeta?.sizeBytes ?? 0;
    if (sizeBytes <= IMAGE_CACHE_MAX_BYTES) {
      const fetched = await getOrFetchImageFile(item);
      if (fetched && canShareFilesSafely([fetched])) {
        try {
          await navigator.share({ files: [fetched], title: fetched.name });
          return { action: 'shared' };
        } catch (err: unknown) {
          if (isAbortError(err)) return { action: 'cancelled' };
          return resolveHttpFallbackResult(item, true);
        }
      }
    }
  }

  // 通道 B / C
  return resolveHttpFallbackResult(item, false);
}

function probeBatchCanShare(count: number): boolean {
  if (!isSecureShareCapable() || count <= 0) return false;
  try {
    const sampleCount = Math.min(count, BATCH_SHARE_MAX_COUNT);
    const dummyFiles: File[] = [];
    for (let i = 0; i < sampleCount; i += 1) {
      dummyFiles.push(new File([''], `probe-${i}.jpg`, { type: 'image/jpeg' }));
    }
    return navigator.canShare({ files: dummyFiles });
  } catch {
    return false;
  }
}

/**
 * 批量存图策略决策：
 * - 桌面浏览器 → desktop-throttle（320ms 节流下载）
 * - HTTPS 标准移动浏览器且单批 <= 10 张、总大小 <= 50MB 且支持批量 canShare → native-share
 * - 其余所有移动端（含 iOS HTTP、Android HTTP、内置浏览器、HTTPS 超批量上限） → open-lightbox-guide
 */
export function resolveBatchSaveStrategy(items: RoomItem[]): BatchSaveStrategy {
  if (!isMobileBrowser()) {
    return 'desktop-throttle';
  }

  const rasterItems = items.filter((item) => item.fileMeta && !isSvgItem(item));
  const totalBytes = rasterItems.reduce((sum, item) => sum + (item.fileMeta?.sizeBytes ?? 0), 0);

  if (
    isSecureShareCapable() &&
    !isInAppBrowser() &&
    rasterItems.length > 0 &&
    rasterItems.length <= BATCH_SHARE_MAX_COUNT &&
    totalBytes <= BATCH_SHARE_MAX_BYTES &&
    probeBatchCanShare(rasterItems.length)
  ) {
    return 'native-share';
  }

  return 'open-lightbox-guide';
}

/**
 * 执行 HTTPS 批量原生分享存相册（单批 <= 10 张且总大小 <= 50MB 防 OOM）。
 */
export async function shareBatchImagesToPhotos(
  items: RoomItem[],
  onProgress?: (loaded: number, total: number) => void,
): Promise<BatchShareResult> {
  const rasterItems = items.filter((item) => item.fileMeta && !isSvgItem(item));
  const fallback = (): BatchShareResult => ({ action: 'fallback-guide' });

  if (
    !isSecureShareCapable() ||
    isInAppBrowser() ||
    rasterItems.length === 0 ||
    rasterItems.length > BATCH_SHARE_MAX_COUNT
  ) {
    return fallback();
  }

  const totalEstimated = rasterItems.reduce((sum, item) => sum + (item.fileMeta?.sizeBytes ?? 0), 0);
  if (totalEstimated > BATCH_SHARE_MAX_BYTES) {
    return fallback();
  }

  const files: File[] = [];
  let loadedBytes = 0;
  for (let i = 0; i < rasterItems.length; i += 1) {
    onProgress?.(i + 1, rasterItems.length);
    const file = await getOrFetchImageFile(rasterItems[i], { allowCache: false });
    if (!file) {
      return fallback();
    }
    loadedBytes += file.size;
    if (loadedBytes > BATCH_SHARE_MAX_BYTES) {
      return fallback();
    }
    files.push(file);
  }

  if (!canShareFilesSafely(files)) {
    return fallback();
  }

  try {
    await navigator.share({ files });
    return { action: 'shared' };
  } catch (err: unknown) {
    if (isAbortError(err)) return { action: 'cancelled' };
    return fallback();
  }
}
