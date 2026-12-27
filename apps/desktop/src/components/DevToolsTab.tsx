import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  History,
  Monitor,
  Moon,
  RefreshCw,
  Search,
  Settings,
  Smartphone,
  Sun,
  Terminal,
  Trash2,
  Wrench,
  Zap,
} from 'lucide-react';
import type {
  AdbHdcDevice,
  AddWatcherRequest,
  AppSettings,
  HistoryRecord,
  InstallResult,
  RoomItem,
  ThemePreference,
  WatchedFolder,
} from '@qdrop/shared-types';
import {
  formatBytes,
  formatClockTime,
  formatRelativeTime,
  formatSpeed,
  getDirectionLabel,
  getPackageBadgeMeta,
  isInstallablePackage,
} from '../utils/format';
import { DraggableTabBar } from './DraggableTabBar';

const HISTORY_BATCH_SIZE = 40;
const HISTORY_SEARCH_DEBOUNCE_MS = 200;

export type ToolsSubTab = 'devdrop' | 'history' | 'settings';
export type ShelfEdge = 'left' | 'right';

interface DevToolsTabProps {
  subTab: ToolsSubTab;
  onSubTabChange: (sub: ToolsSubTab) => void;
  items: RoomItem[];
  devices: AdbHdcDevice[];
  watchers: WatchedFolder[];
  history: HistoryRecord[];
  settings: AppSettings;
  shelfEdge: ShelfEdge;
  autoCopyClipboard: boolean;
  preselectedInstallItemId: string | null;
  installLog: string[];
  installing: boolean;
  onRefreshDevices: () => Promise<void>;
  onInstallPackage: (
    device: AdbHdcDevice,
    filePath: string,
    itemId?: string,
  ) => Promise<InstallResult | null>;
  onClearInstallLog: () => void;
  onPickLocalPackage: () => Promise<string | null>;
  onAddWatcher: (req: AddWatcherRequest) => Promise<void>;
  onToggleWatcher: (id: string, enabled: boolean) => Promise<void>;
  onRemoveWatcher: (id: string) => Promise<void>;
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
  items,
  devices,
  watchers,
  history,
  settings,
  shelfEdge,
  autoCopyClipboard,
  preselectedInstallItemId,
  installLog,
  installing,
  onRefreshDevices,
  onInstallPackage,
  onClearInstallLog,
  onPickLocalPackage,
  onAddWatcher,
  onToggleWatcher,
  onRemoveWatcher,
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
  const packageItems = useMemo(
    () => items.filter((item) => isInstallablePackage(item) && item.fileMeta?.localPath),
    [items],
  );

  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [selectedItemId, setSelectedItemId] = useState<string>('');
  const [refreshingDevices, setRefreshingDevices] = useState(false);
  const [historyQuery, setHistoryQuery] = useState(initialHistoryQuery);
  const [visibleHistoryCount, setVisibleHistoryCount] = useState(HISTORY_BATCH_SIZE);
  const [confirmClearHist, setConfirmClearHist] = useState(false);
  const [addingWatcher, setAddingWatcher] = useState(false);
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

  useEffect(() => {
    if (devices.length === 0) {
      setSelectedDeviceId('');
      return;
    }
    if (!devices.some((d) => d.id === selectedDeviceId)) {
      setSelectedDeviceId(devices[0].id);
    }
  }, [devices, selectedDeviceId]);

  useEffect(() => {
    if (preselectedInstallItemId) {
      setSelectedItemId(preselectedInstallItemId);
      const target = packageItems.find((i) => i.id === preselectedInstallItemId);
      const needKind =
        target?.fileMeta?.packageMeta?.kind === 'apk' ? 'adb' : 'hdc';
      const matchDev = devices.find((d) => d.kind === needKind);
      if (matchDev) setSelectedDeviceId(matchDev.id);
      return;
    }
    if (packageItems.length > 0 && !packageItems.some((i) => i.id === selectedItemId)) {
      setSelectedItemId(packageItems[0].id);
    }
  }, [preselectedInstallItemId, packageItems, devices, selectedItemId]);

  const handleRefreshDevices = async () => {
    setRefreshingDevices(true);
    try {
      await onRefreshDevices();
    } finally {
      window.setTimeout(() => setRefreshingDevices(false), 360);
    }
  };

  const handleInstallSelected = async () => {
    const dev = devices.find((d) => d.id === selectedDeviceId);
    const item = packageItems.find((i) => i.id === selectedItemId);
    if (!dev || !item?.fileMeta?.localPath) return;
    await onInstallPackage(dev, item.fileMeta.localPath, item.id);
  };

  const handleInstallLocalFile = async () => {
    const dev = devices.find((d) => d.id === selectedDeviceId);
    if (!dev) return;
    const path = await onPickLocalPackage();
    if (!path) return;
    await onInstallPackage(dev, path);
  };

  const handleCreateWatcher = async () => {
    setAddingWatcher(true);
    try {
      const folder = await onPickFolder();
      if (!folder) return;
      const folderName = folder.split(/[/\\]/).pop() || '构建目录';
      await onAddWatcher({
        path: folder,
        label: folderName,
        patterns: ['*.apk', '*.hap', '*.hsp'],
        autoPush: true,
      });
    } finally {
      setAddingWatcher(false);
    }
  };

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

  const selectedDevice = devices.find((d) => d.id === selectedDeviceId) ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col px-3.5 pb-3">
      {/* 二级清爽分段切换（支持拖动切换与阈值吸附） */}
      <div className="mb-2.5 shrink-0">
        <DraggableTabBar
          items={[
            { key: 'devdrop' as ToolsSubTab, label: 'DevDrop', icon: <Wrench className="h-3 w-3" /> },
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

      {/* 子区 1：DevDrop 工作台 */}
      {subTab === 'devdrop' && (
        <div className="qdrop-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-0.5">
          {/* 真机设备探测卡片 */}
          <section className="glass-card rounded-[20px] p-3">
            <div className="mb-2 flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <Smartphone
                  className="h-3.5 w-3.5"
                  style={{ color: 'var(--text-brand)' }}
                />
                <span
                  className="text-[12.5px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  已连接真机
                </span>
                <span
                  className="tabular-nums rounded-full px-1.5 py-[1px] text-[10px] font-medium"
                  style={{
                    background: 'var(--brand-gradient-soft)',
                    color: 'var(--text-brand)',
                  }}
                >
                  {devices.length}
                </span>
              </div>
              <button
                type="button"
                onClick={() => void handleRefreshDevices()}
                className="flex h-6.5 items-center gap-1 rounded-full px-2 text-[11px] font-medium transition hover:bg-[var(--bg-inset)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                <RefreshCw
                  className={`h-3 w-3 ${refreshingDevices ? 'animate-spin' : ''}`}
                />
                <span>刷新</span>
              </button>
            </div>

            {devices.length > 0 && (
              <div className="space-y-1.5">
                {devices.map((dev) => {
                  const active = dev.id === selectedDeviceId;
                  const isHdc = dev.kind === 'hdc';
                  return (
                    <button
                      key={dev.id}
                      type="button"
                      onClick={() => setSelectedDeviceId(dev.id)}
                      className="flex w-full items-center justify-between gap-2 rounded-2xl px-2.5 py-2 text-left transition-all duration-150"
                      style={{
                        background: active
                          ? 'var(--brand-gradient-soft)'
                          : 'var(--bg-inset)',
                        border: active
                          ? '1px solid var(--border-brand)'
                          : '1px solid transparent',
                      }}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span
                            className="truncate text-[12.5px] font-semibold"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {dev.name}
                          </span>
                          <span
                            className="rounded-full px-1.5 py-[1px] text-[9.5px] font-semibold uppercase"
                            style={{
                              background: isHdc
                                ? 'rgba(13, 110, 255, 0.14)'
                                : 'rgba(16, 185, 129, 0.14)',
                              color: isHdc ? 'var(--pkg-hap)' : 'var(--pkg-apk)',
                            }}
                          >
                            {dev.kind}
                          </span>
                          {dev.isEmulator && (
                            <span
                              className="rounded-full px-1.5 py-[1px] text-[9.5px]"
                              style={{
                                background: 'var(--bg-surface)',
                                color: 'var(--text-tertiary)',
                              }}
                            >
                              模拟器
                            </span>
                          )}
                        </div>
                        <p
                          className="font-mono-tabular mt-0.5 truncate text-[10px]"
                          style={{ color: 'var(--text-tertiary)' }}
                        >
                          {dev.osVersion || '未知系统'} · {dev.id}
                        </p>
                      </div>
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: 'var(--status-success)' }}
                      />
                    </button>
                  );
                })}
              </div>
            )}

            {/* 选择房间安装包一键推装 */}
            <div className={devices.length === 0 ? 'mt-3 space-y-2' : 'mt-2.5 space-y-2'}>
              {packageItems.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {packageItems.map((pkgItem) => {
                    const meta = getPackageBadgeMeta(
                      pkgItem.fileMeta?.packageMeta?.kind ?? 'other',
                    );
                    const active = selectedItemId === pkgItem.id;
                    return (
                      <button
                        key={pkgItem.id}
                        type="button"
                        onClick={() => setSelectedItemId(pkgItem.id)}
                        className="flex max-w-full items-center gap-1.5 rounded-full px-2 py-1 text-[11px] font-medium transition-all duration-150"
                        style={{
                          background: active ? meta.bg : 'var(--bg-inset)',
                          color: active ? meta.color : 'var(--text-secondary)',
                          border: active
                            ? `1px solid ${meta.color}`
                            : '1px solid transparent',
                        }}
                        title={pkgItem.fileMeta?.fileName ?? pkgItem.title}
                      >
                        <span
                          className="shrink-0 rounded-full px-1.5 py-[1px] text-[9.5px] font-bold"
                          style={{
                            background: 'var(--bg-surface-solid)',
                            color: meta.color,
                          }}
                        >
                          {meta.label}
                        </span>
                        <span className="whitespace-nowrap">
                          {truncateMiddle(
                            pkgItem.fileMeta?.fileName ?? pkgItem.title,
                            24,
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!selectedDevice || packageItems.length === 0 || installing}
                  onClick={() => void handleInstallSelected()}
                  className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-full text-[12px] font-semibold text-white transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
                  style={{
                    background: 'var(--brand-gradient)',
                    boxShadow:
                      selectedDevice && packageItems.length > 0
                        ? 'var(--shadow-brand)'
                        : 'none',
                  }}
                >
                  <Zap className="h-3.5 w-3.5" />
                  <span>{installing ? '正在推装…' : '一键推装选中包'}</span>
                </button>
                <button
                  type="button"
                  disabled={!selectedDevice || installing}
                  onClick={() => void handleInstallLocalFile()}
                  className="flex h-8 shrink-0 items-center gap-1 rounded-full px-3 text-[11.5px] font-medium transition hover:bg-[var(--bg-inset)] disabled:opacity-40"
                  style={{
                    color: 'var(--text-secondary)',
                    border: '1px solid var(--border-default)',
                  }}
                >
                  <FolderOpen className="h-3 w-3" />
                  <span>本地包</span>
                </button>
              </div>
            </div>
          </section>

          {/* 等宽暗色终端安装日志回显框 */}
          <section className="overflow-hidden rounded-[18px] border" style={{ background: 'var(--bg-terminal)', borderColor: 'var(--border-subtle)' }}>
            <div className="flex items-center justify-between border-b border-white/10 px-3 py-1.5">
              <div className="flex items-center gap-1.5 text-[11px] text-slate-300">
                <Terminal className="h-3 w-3 text-[#00E5D4]" />
                <span>推装日志终端</span>
              </div>
              {installLog.length > 0 && (
                <button
                  type="button"
                  onClick={onClearInstallLog}
                  className="text-[10.5px] text-slate-400 transition hover:text-white"
                >
                  清屏
                </button>
              )}
            </div>
            <pre className="qdrop-scroll font-mono-tabular max-h-28 min-h-[58px] overflow-y-auto px-3 py-2 text-[10.5px] leading-relaxed text-emerald-300/90 whitespace-pre-wrap break-all">
              {installLog.length > 0
                ? installLog.join('\n')
                : '# 就绪：选择设备与 .apk / .hap / .hsp 后点击一键推装'}
            </pre>
          </section>

          {/* Build Watcher 监听目录卡片 */}
          <section className="glass-card rounded-[20px] p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span
                className="text-[12.5px] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                Build Watcher 构建监听
              </span>
              <button
                type="button"
                disabled={addingWatcher}
                onClick={() => void handleCreateWatcher()}
                className="flex h-6.5 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition active:scale-95"
                style={{
                  background: 'var(--brand-gradient-soft)',
                  color: 'var(--text-brand)',
                }}
              >
                <FolderPlus className="h-3 w-3" />
                <span>添加目录</span>
              </button>
            </div>

            {watchers.length === 0 ? (
              <p
                className="rounded-xl py-3 text-center text-[11.5px]"
                style={{
                  background: 'var(--bg-inset)',
                  color: 'var(--text-tertiary)',
                }}
              >
                暂无监听目录，添加后自动捕获新构建的 .apk / .hap
              </p>
            ) : (
              <div className="space-y-1.5">
                {watchers.map((w) => (
                  <div
                    key={w.id}
                    className="flex items-start justify-between gap-2 rounded-2xl p-2.5"
                    style={{ background: 'var(--bg-inset)' }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span
                          className="truncate text-[12px] font-semibold"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {w.label}
                        </span>
                        <span
                          className="tabular-nums rounded-full px-1.5 py-[1px] text-[9.5px]"
                          style={{
                            background: 'var(--bg-surface)',
                            color: 'var(--text-tertiary)',
                          }}
                        >
                          已推 {w.pushedCount}
                        </span>
                      </div>
                      <p
                        className="font-mono-tabular mt-0.5 truncate text-[10px]"
                        style={{ color: 'var(--text-tertiary)' }}
                        title={w.path}
                      >
                        {w.path}
                      </p>
                      <div
                        className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px]"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <span>{w.patterns.join(' · ')}</span>
                        {w.lastTriggeredAt && (
                          <span style={{ color: 'var(--text-tertiary)' }}>
                            · {formatRelativeTime(w.lastTriggeredAt)}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <ToggleSwitch
                        checked={w.enabled}
                        onChange={() => void onToggleWatcher(w.id, !w.enabled)}
                      />
                      <button
                        type="button"
                        onClick={() => void onRemoveWatcher(w.id)}
                        className="flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-[var(--status-danger-bg)] hover:text-[var(--status-danger)]"
                        style={{ color: 'var(--text-tertiary)' }}
                        title="移除监听"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* 子区 2：历史记录 */}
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
                          background:
                            rec.direction === 'install'
                              ? 'var(--brand-gradient-soft)'
                              : isIncoming
                                ? 'var(--status-success-bg)'
                                : 'var(--status-info-bg)',
                          color:
                            rec.direction === 'install'
                              ? 'var(--text-brand)'
                              : isIncoming
                                ? 'var(--status-success)'
                                : 'var(--status-info)',
                        }}
                      >
                        {rec.direction === 'install' ? (
                          <Zap className="h-3.5 w-3.5" />
                        ) : isIncoming ? (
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
                            title="定位目录"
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

      {/* 子区 3：偏好设置 */}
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
              title="DevMode 开发者模式"
              desc="启用 adb / hdc 真机推装与构建产物监听"
              checked={settings.devMode}
              onToggle={() =>
                void onUpdateSettings({
                  ...settings,
                  devMode: !settings.devMode,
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
              title="启动时静默驻留托盘"
              desc="开启后首次启动直接驻留系统托盘；再次打开应用或点击托盘图标可唤起主窗"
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
                {settings.globalHotkeyShelf} · {settings.globalHotkeyClipboard}
              </span>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

function truncateMiddle(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const keepTail = Math.max(8, Math.floor(maxLen * 0.42));
  const keepHead = Math.max(8, maxLen - keepTail - 1);
  return `${text.slice(0, keepHead)}…${text.slice(text.length - keepTail)}`;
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
      className="relative h-5 w-9 shrink-0 rounded-full p-0.5 transition-all duration-200"
      style={{
        background: checked ? 'var(--brand-gradient)' : 'var(--bg-inset)',
        border: checked
          ? '1px solid transparent'
          : '1px solid var(--border-default)',
      }}
    >
      <span
        className={`block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform duration-200 ${
          checked ? 'translate-x-4' : 'translate-x-0'
        }`}
      />
    </button>
  );
}
