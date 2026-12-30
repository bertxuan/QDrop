import {
  Minus,
  Moon,
  PictureInPicture2,
  Pin,
  PinOff,
  Sun,
  X,
} from 'lucide-react';
import { BrandLogo } from './BrandLogo';
import { TRAY_NAME_LABEL } from '../utils/platform';

interface TitleBarProps {
  shelfVisible: boolean;
  effectiveTheme: 'light' | 'dark';
  pinned: boolean;
  serverRunning: boolean;
  onToggleShelf: () => void;
  onToggleTheme: () => void;
  onTogglePin: () => void;
  onMinimize: () => void;
  onHideToTray: () => void;
}

export function TitleBar({
  shelfVisible,
  effectiveTheme,
  pinned,
  serverRunning,
  onToggleShelf,
  onToggleTheme,
  onTogglePin,
  onMinimize,
  onHideToTray,
}: TitleBarProps) {
  return (
    <header
      data-tauri-drag-region
      className="relative z-20 flex h-12 shrink-0 items-center justify-between px-3.5 pt-1"
    >
      {/* 左侧品牌徽标 */}
      <div
        data-tauri-drag-region
        className="flex items-center gap-2"
      >
        <div className="pointer-events-none relative flex items-center">
          <BrandLogo size={24} className="drop-shadow-sm" />
          <span
            className="absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-[var(--bg-canvas)]"
            style={{
              backgroundColor: serverRunning
                ? 'var(--brand-cyan)'
                : 'var(--status-warning)',
            }}
          />
        </div>
        <span
          data-tauri-drag-region
          className="brand-text-gradient text-[15px] font-bold tracking-tight"
        >
          QDrop
        </span>
      </div>

      {/* 右侧轻盈图标控制栏 */}
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={onToggleShelf}
          className="flex h-7 w-7 items-center justify-center rounded-full transition-all duration-150 active:scale-95"
          style={{
            background: shelfVisible ? 'var(--brand-gradient-soft)' : 'transparent',
            color: shelfVisible ? 'var(--text-brand)' : 'var(--text-secondary)',
          }}
          title={shelfVisible ? '隐藏 QDrop 悬浮舱' : '唤出 QDrop 悬浮舱'}
          aria-label="切换 QDrop 悬浮舱"
        >
          <PictureInPicture2 className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={onToggleTheme}
          className="flex h-7 w-7 items-center justify-center rounded-full transition-all duration-150 hover:bg-[var(--bg-inset)] active:scale-95"
          style={{ color: 'var(--text-secondary)' }}
          title={effectiveTheme === 'light' ? '切换为深海薄雾暗色' : '切换为冰白天青浅色'}
          aria-label="切换明暗主题"
        >
          {effectiveTheme === 'light' ? (
            <Moon className="h-3.5 w-3.5" />
          ) : (
            <Sun className="h-3.5 w-3.5" />
          )}
        </button>

        <button
          type="button"
          onClick={onTogglePin}
          className="flex h-7 w-7 items-center justify-center rounded-full transition-all duration-150 hover:bg-[var(--bg-inset)] active:scale-95"
          style={{
            color: pinned ? 'var(--text-brand)' : 'var(--text-secondary)',
            background: pinned ? 'var(--brand-gradient-soft)' : 'transparent',
          }}
          title={pinned ? '取消窗口置顶' : '窗口置顶'}
          aria-label="切换置顶"
        >
          {pinned ? (
            <Pin className="h-3.5 w-3.5" />
          ) : (
            <PinOff className="h-3.5 w-3.5" />
          )}
        </button>

        <div
          className="mx-0.5 h-3.5 w-px"
          style={{ backgroundColor: 'var(--border-subtle)' }}
        />

        <button
          type="button"
          onClick={onMinimize}
          className="flex h-7 w-7 items-center justify-center rounded-full transition-all duration-150 hover:bg-[var(--bg-inset)] active:scale-95"
          style={{ color: 'var(--text-secondary)' }}
          title="最小化"
          aria-label="最小化"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={onHideToTray}
          className="flex h-7 w-7 items-center justify-center rounded-full transition-all duration-150 hover:bg-[var(--status-danger-bg)] hover:text-[var(--status-danger)] active:scale-95"
          style={{ color: 'var(--text-secondary)' }}
          title={`隐藏到${TRAY_NAME_LABEL}`}
          aria-label={`隐藏到${TRAY_NAME_LABEL}`}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </header>
  );
}
