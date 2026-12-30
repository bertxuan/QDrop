import type { ThemePreference } from '@qdrop/shared-types';
import { detectDefaultDeviceName } from './format';

/**
 * 浏览器本地存储访问层。
 *
 * 作用域划分原则：
 * - `sessionStorage`（标签页级隔离）：访问口令 `token`、PIN 会话、`clientId`、内置浏览器横幅关闭态，
 *   避免多标签页互相覆盖会话或把临时授权长期残留到磁盘。
 * - `localStorage`（跨会话偏好）：设备显示名、主题与音效开关。
 *
 * 所有读写均包裹 `try/catch`，兼容 iOS Safari 无痕模式与受限 WebView 禁存/配额异常。
 */
const KEYS = {
  TOKEN: 'qdrop_token',
  PIN_SESSION: 'qdrop_pin_session',
  CLIENT_ID: 'qdrop_client_id',
  DEVICE_NAME: 'qdrop_device_name',
  THEME: 'qdrop_theme',
  SOUND_ENABLED: 'qdrop_sound_enabled',
  INAPP_BANNER_DISMISSED: 'qdrop_inapp_banner_dismissed',
} as const;

function randomId(prefix: string): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    }
  } catch {
    // Fallback below
  }
  const part = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  return `${prefix}_${part}`;
}

/** 从当前页 URL `?t=` 或 `?token=` 提取访问口令并写入 `sessionStorage`，若缺省则回退读取已存会话。 */
export function extractAndPersistUrlToken(): string | null {
  try {
    const params = new URLSearchParams(window.location.search);
    const urlToken = params.get('t')?.trim() || params.get('token')?.trim();
    if (urlToken) {
      sessionStorage.setItem(KEYS.TOKEN, urlToken);
      return urlToken;
    }
    return sessionStorage.getItem(KEYS.TOKEN)?.trim() || null;
  } catch {
    return null;
  }
}

export function getStoredToken(): string | null {
  try {
    return sessionStorage.getItem(KEYS.TOKEN)?.trim() || null;
  } catch {
    return null;
  }
}

export function setStoredToken(token: string | null): void {
  try {
    if (token && token.trim()) {
      sessionStorage.setItem(KEYS.TOKEN, token.trim());
    } else {
      sessionStorage.removeItem(KEYS.TOKEN);
    }
  } catch {
    // ignore storage errors
  }
}

export function getStoredPinSession(): string | null {
  try {
    return sessionStorage.getItem(KEYS.PIN_SESSION)?.trim() || null;
  } catch {
    return null;
  }
}

export function setStoredPinSession(token: string | null): void {
  try {
    if (token && token.trim()) {
      sessionStorage.setItem(KEYS.PIN_SESSION, token.trim());
    } else {
      sessionStorage.removeItem(KEYS.PIN_SESSION);
    }
  } catch {
    // ignore storage errors
  }
}

export function getOrCreateClientId(): string {
  try {
    const existing = sessionStorage.getItem(KEYS.CLIENT_ID);
    if (existing && existing.trim()) {
      return existing;
    }
    const created = randomId('mob');
    sessionStorage.setItem(KEYS.CLIENT_ID, created);
    return created;
  } catch {
    return randomId('mob');
  }
}

export function getStoredDeviceName(): string {
  try {
    const existing = localStorage.getItem(KEYS.DEVICE_NAME)?.trim();
    if (existing) {
      return existing;
    }
  } catch {
    // ignore
  }
  return detectDefaultDeviceName();
}

export function setStoredDeviceName(name: string): void {
  try {
    const trimmed = name.trim();
    if (trimmed) {
      localStorage.setItem(KEYS.DEVICE_NAME, trimmed);
    }
  } catch {
    // ignore
  }
}

export function getStoredTheme(): ThemePreference {
  try {
    const val = localStorage.getItem(KEYS.THEME);
    if (val === 'dark' || val === 'light' || val === 'system') {
      return val;
    }
  } catch {
    // ignore
  }
  return 'system';
}

export function setStoredTheme(theme: ThemePreference): void {
  try {
    localStorage.setItem(KEYS.THEME, theme);
  } catch {
    // ignore
  }
}

export function getStoredSoundEnabled(): boolean {
  try {
    const val = localStorage.getItem(KEYS.SOUND_ENABLED);
    if (val === '0' || val === 'false') {
      return false;
    }
  } catch {
    // ignore
  }
  return true;
}

export function setStoredSoundEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(KEYS.SOUND_ENABLED, enabled ? '1' : '0');
  } catch {
    // ignore
  }
}

export function isInAppBannerDismissed(): boolean {
  try {
    return sessionStorage.getItem(KEYS.INAPP_BANNER_DISMISSED) === '1';
  } catch {
    return false;
  }
}

export function setInAppBannerDismissed(): void {
  try {
    sessionStorage.setItem(KEYS.INAPP_BANNER_DISMISSED, '1');
  } catch {
    // ignore
  }
}
