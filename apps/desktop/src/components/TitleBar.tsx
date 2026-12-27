import {
  Minus,
  Moon,
  PictureInPicture2,
  Pin,
  PinOff,
  Sun,
  Wrench,
  X,
} from 'lucide-react';
import { BrandLogo } from './BrandLogo';

interface TitleBarProps {
  devMode: boolean;
  shelfVisible: boolean;
  effectiveTheme: 'light' | 'dark';
  pinned: boolean;
  serverRunning: boolean;
  onToggleDevMode: () => void;
  onToggleShelf: () => void;
  onToggleTheme: () => void;
  onTogglePin: () => void;
  onMinimize: () => void;
  onHideToTray: () => void;
}

export function TitleBar({
  devMode,
  shelfVisible,
  effectiveTheme,
  pinned,
  serverRunning,
  onToggleDevMode,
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
        <div className="relative flex items-center">
          <BrandLogo size={24} className="drop-shadow-sm" />
          <span
            className="absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-[var(--bg-canvas)]"
            style={{
              backgroundColor: serverRunning
                ? 'var(--brand-cyan)'
                : 'var(--status-warning)',
            }}
            title={serverRunning ? '局域网服务在线' : '服务未启动'}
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
          onClick={onToggleDevMode}
          className="flex h-7 items-center gap-1 rounded-full px-2 text-[11px] font-medium transition-all duration-150 active:scale-95"
          style={{
            background: devMode ? 'var(--brand-gradient-soft)' : 'transparent',
            color: devMode ? 'var(--text-brand)' : 'var(--text-tertiary)',
            border: devMode
              ? '1px solid var(--border-brand)'
              : '1px solid transparent',
          }}
          title={devMode ? 'DevDrop 已开启（点击关闭）' : '点击开启 DevDrop 开发者推装模式'}
        >
          <Wrench className="h-3 w-3" />
          <span>Dev</span>
        </button>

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
          title="隐藏到系统托盘"
          aria-label="隐藏到系统托盘"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </header>
  );
}
