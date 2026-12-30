/**
 * 桌面运行平台检测与跨平台文案/快捷键映射层。
 * 统一收口 Win11 与 macOS 的系统术语（访达/资源管理器、顶部菜单栏/系统托盘）与修饰键符号差异。
 */
export type DesktopPlatform = 'macos' | 'windows' | 'other';

type NavigatorWithUAData = Navigator & {
  userAgentData?: {
    platform?: string;
  };
};

/** 按 `userAgentData.platform` → `navigator.platform` → `userAgent` 优先级识别桌面平台。 */
export function detectDesktopPlatform(): DesktopPlatform {
  if (typeof navigator === 'undefined') {
    return 'other';
  }
  const nav = navigator as NavigatorWithUAData;
  const candidates = [
    nav.userAgentData?.platform ?? '',
    nav.platform ?? '',
    nav.userAgent ?? '',
  ];
  for (const raw of candidates) {
    const lower = raw.toLowerCase();
    if (!lower) continue;
    if (lower.includes('mac')) {
      return 'macos';
    }
    if (lower.includes('win')) {
      return 'windows';
    }
  }
  return 'other';
}

export const DESKTOP_PLATFORM: DesktopPlatform = detectDesktopPlatform();
export const IS_MACOS: boolean = DESKTOP_PLATFORM === 'macos';

export const PASTE_SHORTCUT_LABEL: string = IS_MACOS ? '⌘V' : 'Ctrl+V';
export const COPY_SHORTCUT_LABEL: string = IS_MACOS ? '⌘C' : 'Ctrl+C';
export const REVEAL_FILE_LABEL: string = IS_MACOS
  ? '在访达中显示'
  : '打开所在文件夹';
export const OPEN_FOLDER_LABEL: string = IS_MACOS
  ? '在访达中显示'
  : '打开文件夹';
export const LOCATE_DIR_LABEL: string = IS_MACOS ? '在访达中显示' : '定位目录';
export const TRAY_NAME_LABEL: string = IS_MACOS ? '顶部菜单栏' : '系统托盘';

/**
 * 将全局快捷键配置字符串（如 `Alt+Shift+Q`）在 macOS 上转换为原生符号组合（`⌥⇧Q`）；
 * Windows 与其他平台保留可读文本原样返回。
 */
export function formatHotkeyDisplay(raw: string): string {
  if (!IS_MACOS || !raw) {
    return raw;
  }
  const parts = raw
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return raw;
  }
  return parts
    .map((part) => {
      switch (part.toLowerCase()) {
        case 'cmdorcontrol':
        case 'command':
        case 'super':
        case 'meta':
          return '⌘';
        case 'ctrl':
        case 'control':
          return '⌃';
        case 'alt':
        case 'option':
          return '⌥';
        case 'shift':
          return '⇧';
        default:
          return part;
      }
    })
    .join('');
}
