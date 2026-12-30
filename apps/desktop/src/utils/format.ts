import type {
  DevicePlatform,
  ItemKind,
  RoomItem,
  TransferDirection,
} from '@qdrop/shared-types';

/** 将字节数格式化为人类可读的 1024 进制单位字符串（>=100 或字节级省略小数位）。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / 1024 ** exp;
  return `${val >= 100 || exp === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[exp]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return '0 KB/s';
  }
  return `${formatBytes(bytesPerSec)}/s`;
}

/** 将预计剩余秒数格式化为紧凑倒计时（如 `42s`、`3m12s`）；无效值返回 `'--'`。 */
export function formatEta(etaSecs: number | null): string {
  if (etaSecs === null || !Number.isFinite(etaSecs) || etaSecs <= 0) {
    return '--';
  }
  const secs = Math.round(etaSecs);
  if (secs < 60) {
    return `${secs}s`;
  }
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m${rem > 0 ? `${rem}s` : ''}`;
}

export function formatRelativeTime(timestampMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 10) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const d = new Date(timestampMs);
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hour = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hour}:${min}`;
}

export function formatClockTime(timestampMs: number): string {
  const d = new Date(timestampMs);
  const hour = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const sec = String(d.getSeconds()).padStart(2, '0');
  return `${hour}:${min}:${sec}`;
}

export function getPlatformLabel(platform: DevicePlatform): string {
  switch (platform) {
    case 'windows':
      return 'Windows';
    case 'macos':
      return 'macOS';
    case 'linux':
      return 'Linux';
    case 'android':
      return 'Android';
    case 'harmonyOs':
      return 'HarmonyOS';
    case 'ios':
      return 'iOS';
    case 'web':
      return 'Web';
    default:
      return '设备';
  }
}

export function getDirectionLabel(direction: TransferDirection): string {
  switch (direction) {
    case 'upload':
      return '收到';
    case 'download':
      return '发出';
    case 'install':
      return '安装';
    case 'peerSend':
      return '直发';
    case 'peerReceive':
      return '直收';
  }
}

export interface PackageBadgeMeta {
  label: string;
  color: string;
  bg: string;
  platformName: string;
}

export function getPackageBadgeMeta(
  ext: string | null | undefined,
): PackageBadgeMeta {
  const normalized = (ext ?? '').replace(/^\./, '').toLowerCase();
  switch (normalized) {
    case 'apk':
      return {
        label: '.APK',
        color: 'var(--pkg-apk)',
        bg: 'rgba(16, 185, 129, 0.14)',
        platformName: 'Android',
      };
    case 'hap':
      return {
        label: '.HAP',
        color: 'var(--pkg-hap)',
        bg: 'rgba(10, 89, 247, 0.16)',
        platformName: 'HarmonyOS',
      };
    case 'hsp':
      return {
        label: '.HSP',
        color: 'var(--pkg-hap)',
        bg: 'rgba(10, 89, 247, 0.16)',
        platformName: 'HarmonyOS',
      };
    case 'app':
      return {
        label: '.APP',
        color: 'var(--pkg-hap)',
        bg: 'rgba(10, 89, 247, 0.14)',
        platformName: 'HarmonyOS',
      };
    case 'ipa':
      return {
        label: '.IPA',
        color: 'var(--pkg-ipa)',
        bg: 'rgba(129, 140, 248, 0.16)',
        platformName: 'iOS',
      };
    case 'msi':
      return {
        label: '.MSI',
        color: 'var(--text-brand)',
        bg: 'var(--brand-gradient-soft)',
        platformName: 'Windows',
      };
    case 'exe':
      return {
        label: '.EXE',
        color: 'var(--text-brand)',
        bg: 'var(--brand-gradient-soft)',
        platformName: 'Windows',
      };
    case 'dmg':
      return {
        label: '.DMG',
        color: 'var(--pkg-ipa)',
        bg: 'rgba(129, 140, 248, 0.14)',
        platformName: 'macOS',
      };
    default:
      return {
        label: normalized ? `.${normalized.toUpperCase()}` : '.PKG',
        color: 'var(--pkg-other)',
        bg: 'rgba(148, 163, 184, 0.14)',
        platformName: '安装包',
      };
  }
}

export function getItemKindLabel(kind: ItemKind): string {
  switch (kind) {
    case 'image':
      return '图片';
    case 'video':
      return '视频';
    case 'audio':
      return '音频';
    case 'package':
      return '安装包';
    case 'text':
      return '文本';
    case 'link':
      return '链接';
    default:
      return '文件';
  }
}

/**
 * 将核心引擎返回的相对媒体路径解析为可直接访问的完整 URL：
 * - `data:` / `blob:` / `http(s)://` 绝对地址原样透传；
 * - 相对路径按需注入房间访问令牌 `t`、宿主机 PIN 会话 `pin_session` 与额外查询参数（如缩略图宽度 `w`）。
 */
export function resolveMediaUrl(
  serverUrl: string,
  rawUrl: string | null | undefined,
  token: string,
  tokenEnabled: boolean,
  hostPinSession?: string,
  extraParams?: Record<string, string | number | boolean | null | undefined>,
): string | null {
  if (!rawUrl) return null;
  if (
    rawUrl.startsWith('data:') ||
    rawUrl.startsWith('blob:') ||
    rawUrl.startsWith('http://') ||
    rawUrl.startsWith('https://')
  ) {
    return rawUrl;
  }
  const base = serverUrl.replace(/\/+$/, '');
  const path = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
  const qIdx = path.indexOf('?');
  const pathname = qIdx >= 0 ? path.slice(0, qIdx) : path;
  const search = new URLSearchParams(qIdx >= 0 ? path.slice(qIdx + 1) : '');
  if (extraParams) {
    for (const [key, value] of Object.entries(extraParams)) {
      if (value === null || value === undefined || value === '') continue;
      search.set(key, String(value));
    }
  }
  if (tokenEnabled && token) {
    search.set('t', token);
  }
  if (hostPinSession) {
    search.set('pin_session', hostPinSession);
  }
  const qs = search.toString();
  return qs ? `${base}${pathname}?${qs}` : `${base}${pathname}`;
}

/** 启发式判断多行文本是否为代码/命令片段，用于切换等宽字体卡片样式。 */
export function isCodeLikeText(text: string): boolean {
  return (
    text.includes('\n') &&
    /[{};()=>]|const |let |import |fn |class |struct |SELECT |curl /i.test(text)
  );
}

/** 判断单行纯文本是否为可点击打开的 HTTP/HTTPS 链接。 */
export function isUrlText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.includes('\n') || trimmed.includes(' ')) return false;
  return /^https?:\/\/[^\s]+$/i.test(trimmed);
}

export function formatRemainingTtl(expiresAt: number | null): string | null {
  if (!expiresAt) return null;
  const diffSec = Math.floor((expiresAt - Date.now()) / 1000);
  if (diffSec <= 0) return '即将过期';
  if (diffSec < 60) return `${diffSec}s 后过期`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m 后过期`;
  const diffHour = Math.floor(diffMin / 60);
  return `${diffHour}h 后过期`;
}

const AIRY_NICKNAMES = [
  '清风',
  '微光',
  '流云',
  '星汐',
  '晨雾',
  '青岚',
  '晴空',
  '溪月',
  '浮羽',
  '初雪',
];

function hashSeed(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

/** 借鉴 PairDrop：当设备名缺失或为冰冷主机/IP 时，映射为轻盈中文代号 */
export function getFriendlyDeviceName(
  rawName: string | null | undefined,
  seed: string,
  platform?: DevicePlatform,
): string {
  const trimmed = (rawName ?? '').trim();
  const isColdName =
    !trimmed ||
    /^(DESKTOP|LAPTOP|WIN|PC|HOST|USER)-[A-Z0-9_-]+$/i.test(trimmed) ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed) ||
    trimmed.toLowerCase() === 'unknown';
  if (!isColdName) {
    return trimmed;
  }
  const alias = AIRY_NICKNAMES[hashSeed(seed || trimmed || 'qdrop') % AIRY_NICKNAMES.length];
  if (platform) {
    return `${alias} · ${getPlatformLabel(platform)}`;
  }
  return alias;
}

const FILE_ITEM_KINDS = new Set<ItemKind>([
  'file',
  'image',
  'video',
  'audio',
  'package',
]);

/**
 * 生成面向用户的条目直观展示标题：
 * 1. 文件类条目优先返回 `fileMeta.fileName`（去除首尾空白）；
 * 2. 否则若 `textContent` 非空，取首条非空行并将行内连续空白折叠为单个空格；
 * 3. 兜底回退 `item.title` 或 `'未命名内容'`；
 * 4. 若传入正整数 `maxLen`，按 Unicode 码点安全截断并追加 `'…'`。
 */
export function getItemDisplayLabel(item: RoomItem, maxLen?: number): string {
  let label = '';
  const trimmedFileName = item.fileMeta?.fileName?.trim() ?? '';
  if (FILE_ITEM_KINDS.has(item.kind) && trimmedFileName) {
    label = trimmedFileName;
  } else if (item.textContent) {
    const lines = item.textContent.split(/\r?\n/);
    for (const line of lines) {
      const compact = line.replace(/\s+/g, ' ').trim();
      if (compact) {
        label = compact;
        break;
      }
    }
  }
  if (!label) {
    label = item.title?.trim() || '未命名内容';
  }
  if (
    typeof maxLen === 'number' &&
    Number.isInteger(maxLen) &&
    maxLen > 0
  ) {
    const chars = Array.from(label);
    if (chars.length > maxLen) {
      return `${chars.slice(0, maxLen).join('')}…`;
    }
  }
  return label;
}

export function extractUrlHost(url: string): string {
  try {
    const u = new URL(url.trim());
    return u.hostname;
  } catch {
    return url.trim().slice(0, 32);
  }
}
