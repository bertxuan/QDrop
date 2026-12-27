import { Lock, Monitor, Moon, Pencil, Sun, Volume2, VolumeX } from 'lucide-react';
import type { ThemePreference } from '@qdrop/shared-types';
import type { WsConnectionStatus } from '../types';

interface TopHeaderProps {
  roomId: string;
  hostName: string;
  wsStatus: WsConnectionStatus;
  clientCount: number;
  deviceName: string;
  readOnly: boolean;
  themePreference: ThemePreference;
  resolvedTheme: 'dark' | 'light';
  soundEnabled: boolean;
  auroraPulseKey?: number;
  echoPulseKey?: number;
  onToggleTheme: () => void;
  onToggleSound: () => void;
  onEditDeviceName: () => void;
}

const STATUS_META: Record<WsConnectionStatus, { label: string; color: string; pulse: boolean }> = {
  connected: { label: '已连接', color: 'var(--brand-cyan)', pulse: true },
  connecting: { label: '连接中', color: 'var(--status-warning)', pulse: true },
  reconnecting: { label: '重连中', color: 'var(--status-warning)', pulse: true },
  offline: { label: '离线', color: 'var(--status-danger)', pulse: false },
};

export function TopHeader({
  roomId,
  hostName,
  wsStatus,
  clientCount,
  deviceName,
  readOnly,
  themePreference,
  resolvedTheme,
  soundEnabled,
  auroraPulseKey = 0,
  echoPulseKey = 0,
  onToggleTheme,
  onToggleSound,
  onEditDeviceName,
}: TopHeaderProps) {
  const meta = STATUS_META[wsStatus];

  return (
    <header className="pt-safe sticky top-0 z-30 w-full">
      {/* NameDrop 同款：首次连接绽放的青→天蓝流体极光光幕脉冲 */}
      {auroraPulseKey > 0 && (
        <div
          key={`aurora-${auroraPulseKey}`}
          aria-hidden="true"
          className="pointer-events-none fixed inset-x-0 top-0 z-40 overflow-hidden"
          style={{ height: '190px' }}
        >
          <div className="aurora-connect-veil absolute inset-x-[-10%] top-[-28px] h-[165px]" />
          <div className="aurora-connect-rim absolute inset-x-0 top-0 h-[3px]" />
        </div>
      )}

      {/* 电脑端推送新条目时的轻柔微光呼应 */}
      {echoPulseKey > 0 && (
        <div
          key={`echo-${echoPulseKey}`}
          aria-hidden="true"
          className="pointer-events-none fixed inset-x-0 top-0 z-35 overflow-hidden"
          style={{ height: '110px' }}
        >
          <div className="aurora-echo-veil absolute inset-x-[-6%] top-[-18px] h-[96px]" />
        </div>
      )}

      <div className="mx-auto max-w-[680px] px-3 pt-3 pb-2 sm:px-4 lg:max-w-[1080px] lg:px-6 lg:pt-4 lg:pb-3">
        <div className="glass-pill flex items-center justify-between gap-1.5 rounded-[20px] px-2.5 py-2 sm:gap-2 sm:px-3 lg:px-4">
          {/* 左侧：品牌与房间名 */}
          <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
            <img
              src="/icons/icon-192.png"
              alt="QDrop"
              className="h-9 w-9 shrink-0 object-contain drop-shadow-[0_4px_10px_rgba(13,110,255,0.24)]"
            />

            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="shrink-0 text-[15px] font-bold tracking-tight">
                  QDrop
                </span>
                {hostName && hostName !== 'QDrop' && (
                  <span
                    className="truncate text-[12px] font-medium"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    · {hostName}
                  </span>
                )}
                {readOnly && (
                  <span
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                    style={{
                      background: 'var(--status-warning-bg)',
                      color: 'var(--status-warning)',
                    }}
                  >
                    <Lock className="h-2.5 w-2.5" />
                    只读
                  </span>
                )}
              </div>

              <div className="flex flex-nowrap items-center gap-1 overflow-hidden whitespace-nowrap text-[11px] sm:gap-1.5" style={{ color: 'var(--text-secondary)' }}>
                {/* 连接呼吸灯 */}
                <span className="relative flex h-2 w-2 shrink-0 items-center justify-center">
                  {meta.pulse && (
                    <span
                      className="animate-ring absolute inset-0 rounded-full"
                      style={{ backgroundColor: meta.color }}
                    />
                  )}
                  <span
                    className={`relative h-2 w-2 rounded-full ${meta.pulse ? 'animate-breathe' : ''}`}
                    style={{ backgroundColor: meta.color }}
                  />
                </span>
                <span className="shrink-0 whitespace-nowrap">{meta.label}</span>
                <span className="shrink-0 opacity-40">·</span>
                <span className="shrink-0 whitespace-nowrap tabular-nums">{Math.max(1, clientCount)} 台在线</span>
                {roomId && (
                  <>
                    <span className="hidden opacity-40 sm:inline">·</span>
                    <span className="hidden font-mono-num opacity-70 sm:inline">#{roomId.slice(0, 6)}</span>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* 右侧：设备名胶囊 + 主题切换 */}
          <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            <button
              type="button"
              onClick={onEditDeviceName}
              className="pressable inline-flex max-w-[92px] items-center gap-1 rounded-full px-2 py-1.5 text-[11px] font-medium sm:max-w-[140px] sm:px-2.5 lg:max-w-[180px]"
              style={{
                background: 'var(--bg-inset)',
                color: 'var(--text-secondary)',
                border: '1px solid var(--border-subtle)',
              }}
              aria-label={`修改设备名称（当前：${deviceName}）`}
              title="修改设备展示名"
            >
              <span className="truncate">{deviceName}</span>
              <Pencil className="h-3 w-3 shrink-0 opacity-65" />
            </button>

            <button
              type="button"
              onClick={onToggleSound}
              className="pressable flex h-8 w-8 items-center justify-center rounded-full sm:h-8.5 sm:w-8.5"
              style={{
                background: 'var(--bg-inset)',
                color: soundEnabled ? 'var(--text-secondary)' : 'var(--text-tertiary)',
                border: '1px solid var(--border-subtle)',
              }}
              aria-label={soundEnabled ? '静音提示音' : '开启提示音'}
              aria-pressed={!soundEnabled}
              title={soundEnabled ? '提示音已开启（点击静音）' : '提示音已静音（点击开启）'}
            >
              {soundEnabled ? (
                <Volume2 className="h-4 w-4" />
              ) : (
                <VolumeX className="h-4 w-4 opacity-70" />
              )}
            </button>

            <button
              type="button"
              onClick={onToggleTheme}
              className="pressable flex h-8 w-8 items-center justify-center rounded-full sm:h-8.5 sm:w-8.5"
              style={{
                background: 'var(--bg-inset)',
                color: 'var(--text-secondary)',
                border: '1px solid var(--border-subtle)',
              }}
              aria-label={`切换主题（当前：${themePreference === 'system' ? '跟随系统' : resolvedTheme === 'light' ? '浅色' : '深色'}）`}
              title={`当前：${themePreference === 'system' ? '跟随系统' : resolvedTheme === 'light' ? '浅色' : '深色'}（点击切换）`}
            >
              {themePreference === 'system' ? (
                <Monitor className="h-4 w-4" />
              ) : resolvedTheme === 'light' ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </button>
          </div>
        </div>
      </div>
    </header>
  );
}
