import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  ExternalLink,
  FolderOpen,
  History,
  Monitor,
  Moon,
  Search,
  Settings,
  Sun,
  Trash2,
} from 'lucide-react';
import type {
  AppSettings,
  HistoryRecord,
  ThemePreference,
} from '@qdrop/shared-types';
import {
  formatBytes,
  formatClockTime,
  formatSpeed,
  getDirectionLabel,
} from '../utils/format';
import {
  formatHotkeyDisplay,
  IS_MACOS,
  LOCATE_DIR_LABEL,
} from '../utils/platform';
import { DraggableTabBar } from './DraggableTabBar';

const HISTORY_BATCH_SIZE = 40;
const HISTORY_SEARCH_DEBOUNCE_MS = 200;

export type ToolsSubTab = 'history' | 'settings';
export type ShelfEdge = 'left' | 'right';

interface DevToolsTabProps {
  subTab: ToolsSubTab;
  onSubTabChange: (sub: ToolsSubTab) => void;
  history: HistoryRecord[];
  settings: AppSettings;
  shelfEdge: ShelfEdge;
  autoCopyClipboard: boolean;
  onPickFolder: () => Promise<string | null>;
  initialHistoryQuery?: string;
  onQueryHistory: (query: string) => Promise<void>;
  onClearHistory: () => Promise<void>;
  onOpenFile: (path: string) => Promise<void>;
  onRevealFile: (path: string) => Promise<void>;
  onUpdateSettings: (next: AppSettings) => Promise<void>;
  onChangeShelfEdge: (edge: ShelfEdge) => void;
  onChangeAutoCopyClipboard: (enabled: boolean) => void;
}

export function DevToolsTab({
  subTab,
  onSubTabChange,
  history,
  settings,
  shelfEdge,
  autoCopyClipboard,
  onPickFolder,
  initialHistoryQuery = '',
  onQueryHistory,
  onClearHistory,
  onOpenFile,
  onRevealFile,
  onUpdateSettings,
  onChangeShelfEdge,
  onChangeAutoCopyClipboard,
}: DevToolsTabProps) {
  const [historyQuery, setHistoryQuery] = useState(initialHistoryQuery);
  const [visibleHistoryCount, setVisibleHistoryCount] = useState(HISTORY_BATCH_SIZE);
  const [confirmClearHist, setConfirmClearHist] = useState(false);
  const [deviceNameDraft, setDeviceNameDraft] = useState(settings.deviceName);
  const historyDebounceRef = useRef<number | null>(null);
  const historyReqSeqRef = useRef(0);
  const historyScrollRef = useRef<HTMLDivElement>(null);
  const historySentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      if (historyDebounceRef.current !== null) {
        window.clearTimeout(historyDebounceRef.current);
        historyDebounceRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (subTab === 'history') return;
    if (historyDebounceRef.current !== null) {
      window.clearTimeout(historyDebounceRef.current);
      historyDebounceRef.current = null;
    }
  }, [subTab]);

  useEffect(() => {
    if (history.length === 0) {
      setVisibleHistoryCount(HISTORY_BATCH_SIZE);
    }
  }, [history.length]);

  useEffect(() => {
    if (subTab !== 'history') return;
    setVisibleHistoryCount(HISTORY_BATCH_SIZE);
    if (historyScrollRef.current) {
      historyScrollRef.current.scrollTop = 0;
    }
  }, [subTab, historyQuery]);

  const visibleHistory = useMemo(
    () => history.slice(0, visibleHistoryCount),
    [history, visibleHistoryCount],
  );
  const hasMoreHistory = history.length > visibleHistory.length;

  useEffect(() => {
    if (subTab !== 'history' || !hasMoreHistory) return;
    const sentinel = historySentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleHistoryCount((prev) =>
            Math.min(history.length, prev + HISTORY_BATCH_SIZE),
          );
        }
      },
      {
        root: historyScrollRef.current,
        rootMargin: '240px',
      },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [subTab, history.length, hasMoreHistory, visibleHistoryCount]);

  useEffect(() => {
    setDeviceNameDraft(settings.deviceName);
  }, [settings.deviceName]);

  const handleHistorySearch = (value: string) => {
    setHistoryQuery(value);
    const seq = ++historyReqSeqRef.current;
    if (historyDebounceRef.current !== null) {
      window.clearTimeout(historyDebounceRef.current);
    }
    historyDebounceRef.current = window.setTimeout(() => {
      historyDebounceRef.current = null;
      if (seq !== historyReqSeqRef.current) return;
      void onQueryHistory(value);
    }, HISTORY_SEARCH_DEBOUNCE_MS);
  };

  const handleClearHist = async () => {
    if (!confirmClearHist) {
      setConfirmClearHist(true);
      window.setTimeout(() => setConfirmClearHist(false), 3000);
      return;
    }
    setConfirmClearHist(false);
    await onClearHistory();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col px-3.5 pb-3">
      {/* 二级清爽分段切换（支持拖动切换与阈值吸附） */}
      <div className="mb-2.5 shrink-0">
        <DraggableTabBar
          items={[
            { key: 'history' as ToolsSubTab, label: '历史记录', icon: <History className="h-3 w-3" /> },
            { key: 'settings' as ToolsSubTab, label: '偏好设置', icon: <Settings className="h-3 w-3" /> },
          ]}
          activeKey={subTab}
          ariaLabel="工具箱子页切换"
          variant="sub"
          soundEnabled={settings.soundEnabled}
          onChange={onSubTabChange}
        />
      </div>

      {/* 子区 1：历史记录 */}
      {subTab === 'history' && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="mb-2.5 flex shrink-0 items-center gap-1.5">
            <div
              className="glass-card flex h-8.5 min-w-0 flex-1 items-center gap-2 rounded-full px-3"
            >
              <Search
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--text-tertiary)' }}
              />
              <input
                type="text"
                value={historyQuery}
                onChange={(e) => handleHistorySearch(e.target.value)}
                placeholder="搜索文件名、文本或设备…"
                className="min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-[var(--text-tertiary)]"
                style={{ color: 'var(--text-primary)' }}
              />
            </div>

            {history.length > 0 && (
              <button
                type="button"
                onClick={() => void handleClearHist()}
                className="flex h-8.5 shrink-0 items-center gap-1 rounded-full px-3 text-[11.5px] font-medium transition"
                style={{
                  background: confirmClearHist
                    ? 'var(--status-danger-bg)'
                    : 'var(--bg-surface)',
                  color: confirmClearHist
                    ? 'var(--status-danger)'
                    : 'var(--text-secondary)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <Trash2 className="h-3 w-3" />
                <span>{confirmClearHist ? '确认' : '清空'}</span>
              </button>
            )}
          </div>

          <div
            ref={historyScrollRef}
            className="qdrop-scroll min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-0.5"
          >
            {history.length === 0 ? (
              <div
                className="glass-card flex h-44 flex-col items-center justify-center rounded-[20px] text-center"
                style={{ color: 'var(--text-tertiary)' }}
              >
                <History className="mb-2 h-6 w-6 opacity-50" />
                <p className="text-[12.5px]">暂无传输历史记录</p>
              </div>
            ) : (
              <>
                {visibleHistory.map((rec) => {
                  const isIncoming =
                    rec.direction === 'upload' || rec.direction === 'peerReceive';
                  return (
                    <div
                      key={rec.id}
                      className="glass-card-lite glass-card-hover qdrop-list-item qdrop-history-item flex items-center gap-2.5 rounded-[16px] px-3 py-2.5"
                    >
                      <div
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl"
                        style={{
                          background: isIncoming
                            ? 'var(--status-success-bg)'
                            : 'var(--status-info-bg)',
                          color: isIncoming
                            ? 'var(--status-success)'
                            : 'var(--status-info)',
                        }}
                      >
                        {isIncoming ? (
                          <ArrowDownLeft className="h-3.5 w-3.5" />
                        ) : (
                          <ArrowUpRight className="h-3.5 w-3.5" />
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span
                            className="truncate text-[12.5px] font-medium"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {rec.fileName ?? rec.title}
                          </span>
                          <span
                            className="shrink-0 rounded-full px-1.5 py-[1px] text-[9.5px]"
                            style={{
                              background: 'var(--bg-inset)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            {getDirectionLabel(rec.direction)}
                          </span>
                        </div>
                        <p
                          className="font-mono-tabular mt-0.5 truncate text-[10px]"
                          style={{ color: 'var(--text-tertiary)' }}
                        >
                          {formatBytes(rec.sizeBytes)} ·{' '}
                          {formatSpeed(rec.avgSpeedBytesPerSec)} · {rec.peerDevice} ·{' '}
                          {formatClockTime(rec.createdAt)}
                        </p>
                      </div>

                      {rec.localPath && (
                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => void onOpenFile(rec.localPath!)}
                            className="flex h-6.5 w-6.5 items-center justify-center rounded-full hover:bg-[var(--bg-inset)]"
                            style={{ color: 'var(--text-tertiary)' }}
                            title="用系统默认程序打开"
                            aria-label="用系统默认程序打开"
                          >
                            <ExternalLink className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void onRevealFile(rec.localPath!)}
                            className="flex h-6.5 w-6.5 items-center justify-center rounded-full hover:bg-[var(--bg-inset)]"
                            style={{ color: 'var(--text-tertiary)' }}
                            title={LOCATE_DIR_LABEL}
                            aria-label={LOCATE_DIR_LABEL}
                          >
                            <FolderOpen className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}

                {hasMoreHistory && (
                  <div
                    ref={historySentinelRef}
                    className="flex justify-center pt-1 pb-2"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setVisibleHistoryCount((prev) =>
                          Math.min(history.length, prev + HISTORY_BATCH_SIZE),
                        )
                      }
                      className="font-mono-tabular rounded-full px-3 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-surface-hover)] active:scale-95"
                      style={{
                        background: 'var(--bg-inset)',
                        color: 'var(--text-tertiary)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      已显示 {visibleHistory.length} / {history.length} 条，向下滚动加载更多
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* 子区 2：偏好设置 */}
      {subTab === 'settings' && (
        <div className="qdrop-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-0.5">
          {/* 基本与保存目录 */}
          <section className="glass-card space-y-3 rounded-[20px] p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span
                className="text-[12.5px] font-medium"
                style={{ color: 'var(--text-primary)' }}
              >
                本机展示名称
              </span>
              <input
                type="text"
                value={deviceNameDraft}
                onChange={(e) => setDeviceNameDraft(e.target.value)}
                onBlur={() => {
                  const trimmed = deviceNameDraft.trim();
                  if (trimmed && trimmed !== settings.deviceName) {
                    void onUpdateSettings({ ...settings, deviceName: trimmed });
                  } else {
                    setDeviceNameDraft(settings.deviceName);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
                className="h-7 w-40 rounded-lg border px-2.5 text-right text-[12px] outline-none focus:border-[var(--brand-blue)]"
                style={{
                  background: 'var(--bg-inset)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <span
                  className="text-[12.5px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  默认接收保存目录
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    const folder = await onPickFolder();
                    if (folder) {
                      await onUpdateSettings({ ...settings, downloadDir: folder });
                    }
                  }}
                  className="flex h-6 items-center gap-1 rounded-full px-2 text-[11px] font-medium transition"
                  style={{
                    background: 'var(--brand-gradient-soft)',
                    color: 'var(--text-brand)',
                  }}
                >
                  <FolderOpen className="h-3 w-3" />
                  <span>更改</span>
                </button>
              </div>
              <p
                className="font-mono-tabular truncate rounded-xl px-2.5 py-1.5 text-[10.5px]"
                style={{
                  background: 'var(--bg-inset)',
                  color: 'var(--text-secondary)',
                }}
                title={settings.downloadDir}
              >
                {settings.downloadDir}
              </p>
            </div>
          </section>

          {/* 交互与自动化开关 */}
          <section className="glass-card space-y-3 rounded-[20px] p-3.5">
            <SettingRow
              title="收到文本自动写入剪贴板"
              desc="手机发来文本/链接时立即同步到本机剪贴板"
              checked={autoCopyClipboard}
              onToggle={() => onChangeAutoCopyClipboard(!autoCopyClipboard)}
            />
            <SettingRow
              title="自动打开收到的文件"
              desc="传输完成后使用系统默认程序预览"
              checked={settings.autoOpenReceived}
              onToggle={() =>
                void onUpdateSettings({
                  ...settings,
                  autoOpenReceived: !settings.autoOpenReceived,
                })
              }
            />
            <SettingRow
              title="轻盈提示音"
              desc="收到新内容或传输完成时播放提示音"
              checked={settings.soundEnabled}
              onToggle={() =>
                void onUpdateSettings({
                  ...settings,
                  soundEnabled: !settings.soundEnabled,
                })
              }
            />
            <SettingRow
              title={IS_MACOS ? '启动时静默驻留菜单栏' : '启动时静默驻留托盘'}
              desc={
                IS_MACOS
                  ? '开启后首次启动直接驻留顶部菜单栏；点击程序坞或菜单栏图标可唤起主窗'
                  : '开启后首次启动直接驻留系统托盘；再次打开应用或点击托盘图标可唤起主窗'
              }
              checked={settings.startMinimizedToTray}
              onToggle={() =>
                void onUpdateSettings({
                  ...settings,
                  startMinimizedToTray: !settings.startMinimizedToTray,
                })
              }
            />
          </section>

          {/* 外观与悬浮胶囊停靠 */}
          <section className="glass-card space-y-3 rounded-[20px] p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span
                className="text-[12.5px] font-medium"
                style={{ color: 'var(--text-primary)' }}
              >
                外观主题
              </span>
              <div
                className="flex rounded-full p-0.5"
                style={{ background: 'var(--bg-inset)' }}
              >
                {(
                  [
                    { key: 'light', label: '浅色', icon: <Sun className="h-3 w-3" /> },
                    { key: 'dark', label: '暗色', icon: <Moon className="h-3 w-3" /> },
                    { key: 'system', label: '系统', icon: <Monitor className="h-3 w-3" /> },
                  ] as { key: ThemePreference; label: string; icon: React.ReactNode }[]
                ).map((opt) => {
                  const active = settings.theme === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() =>
                        void onUpdateSettings({ ...settings, theme: opt.key })
                      }
                      className="flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium transition"
                      style={{
                        background: active
                          ? 'var(--bg-surface-solid)'
                          : 'transparent',
                        color: active
                          ? 'var(--text-brand)'
                          : 'var(--text-secondary)',
                        boxShadow: active ? 'var(--shadow-sm)' : 'none',
                      }}
                    >
                      {opt.icon}
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span
                className="text-[12.5px] font-medium"
                style={{ color: 'var(--text-primary)' }}
              >
                悬浮胶囊停靠边
              </span>
              <div
                className="flex rounded-full p-0.5"
                style={{ background: 'var(--bg-inset)' }}
              >
                {(['left', 'right'] as ShelfEdge[]).map((edge) => {
                  const active = shelfEdge === edge;
                  return (
                    <button
                      key={edge}
                      type="button"
                      onClick={() => onChangeShelfEdge(edge)}
                      className="rounded-full px-3 py-1 text-[11px] font-medium transition"
                      style={{
                        background: active
                          ? 'var(--bg-surface-solid)'
                          : 'transparent',
                        color: active
                          ? 'var(--text-brand)'
                          : 'var(--text-secondary)',
                        boxShadow: active ? 'var(--shadow-sm)' : 'none',
                      }}
                    >
                      {edge === 'left' ? '左侧' : '右侧'}
                    </button>
                  );
                })}
              </div>
            </div>

            <div
              className="flex items-center justify-between border-t pt-2.5 text-[11px]"
              style={{
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-tertiary)',
              }}
            >
              <span>全局快捷键（悬浮胶囊 / 发剪贴板）</span>
              <span className="font-mono-tabular">
                {formatHotkeyDisplay(settings.globalHotkeyShelf)} ·{' '}
                {formatHotkeyDisplay(settings.globalHotkeyClipboard)}
              </span>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

function SettingRow({
  title,
  desc,
  checked,
  onToggle,
}: {
  title: string;
  desc: string;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <p
          className="text-[12.5px] font-medium"
          style={{ color: 'var(--text-primary)' }}
        >
          {title}
        </p>
        <p
          className="mt-0.5 text-[10.5px]"
          style={{ color: 'var(--text-tertiary)' }}
        >
          {desc}
        </p>
      </div>
      <ToggleSwitch checked={checked} onChange={onToggle} />
    </div>
  );
}

function ToggleSwitch({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={onChange}
      className="relative h-5 w-9 shrink-0 overflow-hidden rounded-full p-[3px] transition-shadow duration-200 ease-out"
      style={{
        background: 'var(--bg-inset)',
        boxShadow: checked ? 'none' : 'inset 0 0 0 1px var(--border-default)',
      }}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded-full transition-opacity duration-200 ease-out"
        style={{
          background: 'var(--brand-gradient)',
          opacity: checked ? 1 : 0,
        }}
      />
      <span
        className={`relative z-10 block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform duration-200 ease-out ${
          checked ? 'translate-x-4' : 'translate-x-0'
        }`}
      />
    </button>
  );
}
