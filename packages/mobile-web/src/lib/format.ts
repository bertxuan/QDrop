import type { RoomItem } from '@qdrop/shared-types';
import type { InAppBrowserInfo } from '../types';

export type LocalPackageKind =
  | 'apk'
  | 'hap'
  | 'hsp'
  | 'app'
  | 'ipa'
  | 'msi'
  | 'exe'
  | 'dmg'
  | 'other';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const decimals = unitIdx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[unitIdx]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 KB/s';
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(2)} MB/s`;
  }
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KB/s`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '计算中';
  if (seconds < 1) return '即将完成';
  const rounded = Math.ceil(seconds);
  if (rounded < 60) return `${rounded} 秒`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins}分${secs}秒` : `${mins}分钟`;
  }
  const hours = Math.floor(mins / 60);
  return `${hours}小时${mins % 60}分`;
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatRelativeTime(timestampMs: number, nowMs: number = Date.now()): string {
  const diffSec = Math.floor((nowMs - timestampMs) / 1000);
  if (diffSec < 10) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const date = new Date(timestampMs);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hour}:${minute}`;
}

export function formatExpiryRemaining(expiresAtMs: number | null, nowMs: number = Date.now()): string | null {
  if (!expiresAtMs) return null;
  const remaining = expiresAtMs - nowMs;
  if (remaining <= 0) return '已过期';
  const secs = Math.floor(remaining / 1000);
  if (secs < 60) return `${secs}秒后过期`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}分钟后过期`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}小时后过期`;
  return `${Math.floor(hours / 24)}天后过期`;
}

export function shortSha256(sha: string | null | undefined): string {
  if (!sha) return '';
  const clean = sha.trim();
  if (clean.length <= 14) return clean;
  return `${clean.slice(0, 8)}…${clean.slice(-6)}`;
}

export function detectInAppBrowser(ua: string = navigator.userAgent): InAppBrowserInfo {
  const lower = ua.toLowerCase();
  if (lower.includes('micromessenger')) {
    return { isInApp: true, appName: '微信' };
  }
  if (lower.includes('dingtalk')) {
    return { isInApp: true, appName: '钉钉' };
  }
  if (/\bqq\//i.test(ua)) {
    return { isInApp: true, appName: 'QQ' };
  }
  return { isInApp: false, appName: '' };
}

const AIRY_NICKNAMES = ['清风', '微光', '流云', '星汐', '晴川', '晨露', '浅浪', '青岚'];

export function friendlyDeviceLabel(name: string | null | undefined, seed: string = ''): string {
  const trimmed = (name || '').trim();
  const isRawIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed);
  const isHostCode = /^DESKTOP-[A-Z0-9]+$/i.test(trimmed);
  if (trimmed && !isRawIp && !isHostCode && trimmed.toLowerCase() !== 'unknown') {
    return trimmed;
  }
  let hash = 0;
  const source = seed || trimmed || 'qdrop';
  for (let i = 0; i < source.length; i += 1) {
    hash = (hash * 31 + source.charCodeAt(i)) >>> 0;
  }
  return AIRY_NICKNAMES[hash % AIRY_NICKNAMES.length];
}

export function detectDefaultDeviceName(ua: string = navigator.userAgent): string {
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/HarmonyOS|ArkWeb|OpenHarmony/i.test(ua)) return 'HarmonyOS 手机';
  if (/Android/i.test(ua)) {
    const match = ua.match(/Android[^;]*;\s*([^;)]+)\s*Build/i);
    if (match && match[1]) {
      return match[1].trim().slice(0, 24);
    }
    return 'Android 手机';
  }
  if (/Macintosh/i.test(ua)) return 'Mac 浏览器';
  if (/Windows/i.test(ua)) return 'Windows 浏览器';
  return friendlyDeviceLabel('', ua);
}

export function triggerHaptic(pattern: number | number[] = 12): void {
  try {
    if (typeof navigator === 'undefined') return;
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
    if (typeof navigator.vibrate === 'function') {
      navigator.vibrate(pattern);
    }
  } catch {
    // ignore unsupported environments
  }
}

export function isLikelyUrl(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  return /^https?:\/\/[^\s]+$/i.test(trimmed);
}

export function isLikelyCode(text: string, mimeType: string | null): boolean {
  if (mimeType) {
    const lower = mimeType.toLowerCase();
    if (
      lower.includes('json') ||
      lower.includes('javascript') ||
      lower.includes('typescript') ||
      lower.includes('xml') ||
      lower.includes('html') ||
      lower.includes('css') ||
      lower.includes('yaml') ||
      lower.includes('sql') ||
      lower.includes('shell') ||
      lower.includes('code') ||
      lower.includes('markdown')
    ) {
      return true;
    }
  }
  const trimmed = text.trim();
  if (trimmed.length < 4) return false;
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      JSON.parse(trimmed);
      return true;
    } catch {
      // continue heuristic
    }
  }
  const hasNewline = trimmed.includes('\n');
  if (!hasNewline) return false;
  const codeSignals = [
    /^\s*(import|export|const|let|var|function|class|def|fn|pub|struct|interface|type|package|SELECT|INSERT|UPDATE)\b/m,
    /[{};]\s*$/m,
    /=>/,
    /^\s*```\w*/m,
    /^\s*#{1,4}\s+/m,
  ];
  return codeSignals.some((re) => re.test(trimmed));
}

export function getPackageKind(item: RoomItem): LocalPackageKind {
  const ext = (item.fileMeta?.extension || item.fileMeta?.fileName.split('.').pop() || '')
    .toLowerCase()
    .replace(/^\./, '');
  if (ext === 'apk') return 'apk';
  if (ext === 'hap') return 'hap';
  if (ext === 'hsp') return 'hsp';
  if (ext === 'app') return 'app';
  if (ext === 'ipa') return 'ipa';
  if (ext === 'msi') return 'msi';
  if (ext === 'exe') return 'exe';
  if (ext === 'dmg') return 'dmg';
  return 'other';
}

export function getPackageBadgeInfo(
  kind: LocalPackageKind,
): { label: string; platformText: string; colorVar: string; bgSoft: string; hint: string } {
  if (kind === 'apk') {
    return {
      label: '.APK',
      platformText: 'Android',
      colorVar: 'var(--pkg-apk)',
      bgSoft: 'rgba(16, 185, 129, 0.14)',
      hint: 'Android 安装包：下载完成后在系统文件管理器点击安装（如提示风险请选择“允许未知来源”）。',
    };
  }
  if (kind === 'hap' || kind === 'hsp' || kind === 'app') {
    return {
      label: `.${kind.toUpperCase()}`,
      platformText: 'HarmonyOS',
      colorVar: 'var(--pkg-hap)',
      bgSoft: 'rgba(10, 89, 247, 0.15)',
      hint: 'HarmonyOS 安装包：下载到本地后可通过系统安装工具或开发工具安装。',
    };
  }
  if (kind === 'ipa') {
    return {
      label: '.IPA',
      platformText: 'iOS',
      colorVar: 'var(--pkg-ipa)',
      bgSoft: 'rgba(129, 140, 248, 0.16)',
      hint: 'iOS 安装包：需通过 TestFlight、企业签名或 Xcode / 签名工具安装。',
    };
  }
  if (kind === 'msi' || kind === 'exe') {
    return {
      label: `.${kind.toUpperCase()}`,
      platformText: 'Windows',
      colorVar: 'var(--pkg-other)',
      bgSoft: 'rgba(14, 165, 233, 0.14)',
      hint: 'Windows 安装包：下载完成后在电脑端双击运行安装。',
    };
  }
  if (kind === 'dmg') {
    return {
      label: '.DMG',
      platformText: 'macOS',
      colorVar: 'var(--pkg-other)',
      bgSoft: 'rgba(148, 163, 184, 0.16)',
      hint: 'macOS 安装镜像：下载完成后在 Mac 上双击挂载并拖入“应用程序”安装。',
    };
  }
  return {
    label: 'PKG',
    platformText: '安装包',
    colorVar: 'var(--pkg-other)',
    bgSoft: 'rgba(148, 163, 184, 0.16)',
    hint: '点击下载到本地保存，使用对应平台的安装工具打开。',
  };
}

export function isPackageItem(item: RoomItem): boolean {
  if (item.kind === 'package') return true;
  if (!item.fileMeta) return false;
  const ext = (item.fileMeta.extension || item.fileMeta.fileName.split('.').pop() || '')
    .toLowerCase()
    .replace(/^\./, '');
  return (
    ext === 'apk' ||
    ext === 'hap' ||
    ext === 'hsp' ||
    ext === 'ipa' ||
    ext === 'app' ||
    ext === 'msi' ||
    ext === 'exe' ||
    ext === 'dmg'
  );
}

export function isDownloadableFileItem(item: RoomItem): boolean {
  return Boolean(item.fileMeta) && item.kind !== 'text' && item.kind !== 'link';
}
