import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  ClipboardPaste,
  Copy,
  ExternalLink,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileText,
  FileVideo,
  FolderOpen,
  FolderPlus,
  Globe,
  Link2,
  Loader2,
  Package,
  Paperclip,
  Send,
  Smartphone,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  ItemKind,
  RoomItem,
} from '@qdrop/shared-types';
import { isTauriEnv } from '../api/bridge';
import { useActiveTransfers } from '../utils/transferStore';
import {
  extractUrlHost,
  formatBytes,
  formatEta,
  formatRelativeTime,
  formatRemainingTtl,
  getFriendlyDeviceName,
  getItemDisplayLabel,
  getPackageBadgeMeta,
  isCodeLikeText,
  isUrlText,
  resolveMediaUrl,
} from '../utils/format';
import { PASTE_SHORTCUT_LABEL, REVEAL_FILE_LABEL } from '../utils/platform';

const BATCH_SIZE = 40;

type FilterKey = 'all' | 'image' | 'file' | 'package' | 'text';

interface RoomTabProps {
  items: RoomItem[];
  serverUrl: string;
  token: string;
  tokenEnabled: boolean;
  hostPinSession?: string;
  recentRemoteIds?: ReadonlySet<string>;
  exportingZip?: boolean;
  onSendText: (text: string) => Promise<void>;
  onPickFiles: () => Promise<void>;
  onPickFolder: () => Promise<void>;
  onPushClipboard: () => Promise<void>;
  onCopyText: (text: string, label?: string) => Promise<void>;
  onOpenFile: (path: string) => Promise<void>;
  onOpenUrl: (url: string) => Promise<void>;
  onRevealFile: (path: string) => Promise<void>;
  onRemoveItem: (id: string) => Promise<void>;
  onClearRoom: () => Promise<void>;
  onExportZip: () => Promise<void>;
  onPreviewImage: (url: string, title: string) => void;
}

const FILTER_OPTIONS: { key: FilterKey; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'image', label: '图片' },
  { key: 'file', label: '文件' },
  { key: 'package', label: '安装包' },
  { key: 'text', label: '文本' },
];

function matchFilter(item: RoomItem, filter: FilterKey): boolean {
  if (filter === 'all') return true;
  if (filter === 'image') return item.kind === 'image';
  if (filter === 'package') return item.kind === 'package';
  if (filter === 'text') return item.kind === 'text' || item.kind === 'link';
  return (
    item.kind === 'file' || item.kind === 'video' || item.kind === 'audio'
  );
}

/** 将真实传输速率（B/s）平滑映射到液态波浪周期（秒） */
function computeWaveDurationSecs(speedBytesPerSec: number): number {
  const mbps = Math.max(0, speedBytesPerSec) / (1024 * 1024);
  if (mbps <= 1) return 4.2;
  if (mbps >= 20) return 1.2;
  const ratio = (mbps - 1) / (20 - 1);
  // 缓动加速：速度越快，波浪越轻快澎湃
  return Number((4.2 - ratio * 3.0).toFixed(2));
}

function getSpeedTierLabel(speedBytesPerSec: number): string {
  const mbps = Math.max(0, speedBytesPerSec) / (1024 * 1024);
  if (mbps >= 20) return '疾速涌动';
  if (mbps >= 6) return '畅快流动';
  if (mbps >= 1) return '轻盈传输';
  return '柔和推进';
}

function splitSpeedReadout(speedBytesPerSec: number): { num: string; unit: string } {
  const safe = Math.max(0, Number.isFinite(speedBytesPerSec) ? speedBytesPerSec : 0);
  if (safe >= 1024 * 1024) {
    const val = safe / (1024 * 1024);
    return { num: val >= 100 ? val.toFixed(0) : val.toFixed(1), unit: 'MB/s' };
  }
  if (safe >= 1024) {
    return { num: (safe / 1024).toFixed(0), unit: 'KB/s' };
  }
  return { num: safe.toFixed(0), unit: 'B/s' };
}

function getFileIcon(kind: ItemKind, ext: string | null) {
  const e = (ext ?? '').toLowerCase();
  if (kind === 'image') return <FileImage className="h-4.5 w-4.5" />;
  if (kind === 'video') return <FileVideo className="h-4.5 w-4.5" />;
  if (kind === 'audio') return <FileAudio className="h-4.5 w-4.5" />;
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(e)) {
    return <FileArchive className="h-4.5 w-4.5" />;
  }
  if (['ts', 'tsx', 'js', 'rs', 'ets', 'json', 'md', 'kt', 'py'].includes(e)) {
    return <FileCode2 className="h-4.5 w-4.5" />;
  }
  return <FileText className="h-4.5 w-4.5" />;
}

/**
 * 房间统一时间轴视图。
 * 性能与交互要点：
 * - 采用 `BATCH_SIZE = 40` 增量窗口化 + `IntersectionObserver` 哨兵懒加载，防止大列表首屏卡顿；
 * - `ActiveTransferBanner` 独立订阅 `transferStore`，将实时网速（B/s）映射为 CSS 双层流体波浪周期；
 * - `RoomItemCard` 使用 `memo` 隔离重渲染，图片卡片按缩略图 → 原图预览 → 失败重试三级降级；
 * - 底部输入框 `onPaste` 区分富文本（保留纯文本粘贴）与真实文件/原生截图（直接推入房间）。
 */
export function RoomTab({
  items,
  serverUrl,
  token,
  tokenEnabled,
  hostPinSession,
  recentRemoteIds,
  exportingZip = false,
  onSendText,
  onPickFiles,
  onPickFolder,
  onPushClipboard,
  onCopyText,
  onOpenFile,
  onOpenUrl,
  onRevealFile,
  onRemoveItem,
  onClearRoom,
  onExportZip,
  onPreviewImage,
}: RoomTabProps) {
  const [filter, setFilter] = useState<FilterKey>('all');
  const [visibleCount, setVisibleCount] = useState(BATCH_SIZE);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  const counts = useMemo(() => {
    const map: Record<FilterKey, number> = {
      all: items.length,
      image: 0,
      file: 0,
      package: 0,
      text: 0,
    };
    for (const item of items) {
      if (matchFilter(item, 'image')) map.image += 1;
      else if (matchFilter(item, 'package')) map.package += 1;
      else if (matchFilter(item, 'text')) map.text += 1;
      else map.file += 1;
    }
    return map;
  }, [items]);

  const filteredItems = useMemo(
    () => items.filter((item) => matchFilter(item, filter)),
    [items, filter],
  );

  // 清空房间后重置渲染窗口上限，后续新增条目重新按首批限流
  useEffect(() => {
    if (items.length === 0) {
      setVisibleCount(BATCH_SIZE);
    }
  }, [items.length]);

  // 切换筛选分类时重置首批渲染窗口
  useEffect(() => {
    setVisibleCount(BATCH_SIZE);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [filter]);

  const visibleItems = useMemo(
    () => filteredItems.slice(0, visibleCount),
    [filteredItems, visibleCount],
  );
  const hasMoreItems = filteredItems.length > visibleItems.length;

  useEffect(() => {
    if (!hasMoreItems) return;
    const sentinel = sentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((prev) =>
            Math.min(filteredItems.length, prev + BATCH_SIZE),
          );
        }
      },
      {
        root: scrollContainerRef.current,
        rootMargin: '240px',
      },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [filteredItems.length, hasMoreItems, visibleCount]);

  const exportableFileCount = useMemo(
    () => items.filter((item) => Boolean(item.fileMeta) && !item.singleUse).length,
    [items],
  );

  const handleSend = async () => {
    const content = draft.trim();
    if (!content || sending) return;
    setSending(true);
    try {
      await onSendText(content);
      setDraft('');
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }
    } finally {
      setSending(false);
    }
  };

  const handleCopy = useCallback(
    async (id: string, text: string, label?: string) => {
      await onCopyText(text, label);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === id ? null : prev));
      }, 1400);
    },
    [onCopyText],
  );

  const handleClearClick = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      window.setTimeout(() => setConfirmClear(false), 3000);
      return;
    }
    setConfirmClear(false);
    await onClearRoom();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 筛选芯片与清空行 */}
      <div className="flex shrink-0 items-center justify-between gap-2 px-3.5 pb-2">
        <div className="flex min-w-0 items-center gap-1 overflow-x-auto no-scrollbar">
          {FILTER_OPTIONS.map((opt) => {
            const active = filter === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                onClick={() => setFilter(opt.key)}
                className="flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-all duration-150 active:scale-95"
                style={{
                  background: active
                    ? 'var(--brand-gradient-soft)'
                    : 'transparent',
                  color: active ? 'var(--text-brand)' : 'var(--text-secondary)',
                  border: active
                    ? '1px solid var(--border-brand)'
                    : '1px solid transparent',
                }}
              >
                <span>{opt.label}</span>
                {counts[opt.key] > 0 && (
                  <span
                    className="tabular-nums text-[10px] opacity-75"
                  >
                    {counts[opt.key]}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {exportableFileCount >= 1 && (
            <button
              type="button"
              disabled={exportingZip}
              onClick={() => void onExportZip()}
              className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium transition-all duration-150 hover:bg-[var(--bg-surface-hover)] active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
              style={{
                background: 'var(--brand-gradient-soft)',
                color: 'var(--text-brand)',
                border: '1px solid var(--border-brand)',
              }}
              title="将房间内全部文件打包为 ZIP 保存到接收目录"
              aria-label="将房间内全部文件打包为 ZIP 保存到接收目录"
            >
              {exportingZip ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
              ) : (
                <Archive className="h-3 w-3 shrink-0" />
              )}
              <span>{exportingZip ? '打包中…' : '打包 ZIP'}</span>
            </button>
          )}

          {items.length > 0 && (
            <button
              type="button"
              onClick={handleClearClick}
              className="flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium transition-all duration-150 active:scale-95"
              style={{
                background: confirmClear ? 'var(--status-danger-bg)' : 'transparent',
                color: confirmClear ? 'var(--status-danger)' : 'var(--text-tertiary)',
              }}
              title={confirmClear ? '再次点击确认清空房间' : '清空当前房间（保留协作笔记）'}
            >
              <Trash2 className="h-3 w-3" />
              <span>{confirmClear ? '确认清空' : '清空'}</span>
            </button>
          )}
        </div>
      </div>

      {/* 真实网速「液态波浪进度（Liquid Velocity Wave）」：独立订阅 external store，进度刷新不重绘卡片流 */}
      <ActiveTransferBanner />

      {/* 统一时间轴卡片流（增量窗口化 + React.memo，零 content-visibility 裁切） */}
      <div
        ref={scrollContainerRef}
        className="qdrop-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3.5 pt-1 pb-3"
      >
        {filteredItems.length === 0 ? (
          <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-6 text-center">
            <div
              className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl"
              style={{
                background: 'var(--brand-gradient-soft)',
                color: 'var(--text-brand)',
              }}
            >
              <Sparkles className="h-5 w-5" />
            </div>
            <p
              className="text-[13.5px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {items.length === 0 ? '轻盈如风，拖入即传' : '该分类暂无条目'}
            </p>
            <p
              className="mt-1 text-[12px] leading-relaxed"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {items.length === 0
                ? `拖入文件、按 ${PASTE_SHORTCUT_LABEL} 直接粘贴，或让手机扫码投送`
                : '切换上方筛选标签查看更多房间内容'}
            </p>
          </div>
        ) : (
          <>
            {visibleItems.map((item) => (
              <RoomItemCard
                key={item.id}
                item={item}
                serverUrl={serverUrl}
                token={token}
                tokenEnabled={tokenEnabled}
                hostPinSession={hostPinSession}
                isRecentRemote={Boolean(recentRemoteIds?.has(item.id))}
                isCopied={copiedId === item.id}
                onCopy={handleCopy}
                onOpenFile={onOpenFile}
                onOpenUrl={onOpenUrl}
                onRevealFile={onRevealFile}
                onRemoveItem={onRemoveItem}
                onPreviewImage={onPreviewImage}
              />
            ))}

            {hasMoreItems && (
              <div ref={sentinelRef} className="flex justify-center pt-1 pb-2">
                <button
                  type="button"
                  onClick={() =>
                    setVisibleCount((prev) =>
                      Math.min(filteredItems.length, prev + BATCH_SIZE),
                    )
                  }
                  className="font-mono-tabular rounded-full px-3 py-1 text-[11px] font-medium transition hover:bg-[var(--bg-surface-hover)] active:scale-95"
                  style={{
                    background: 'var(--bg-inset)',
                    color: 'var(--text-tertiary)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  已显示 {visibleItems.length} / {filteredItems.length} 条，向下滚动加载更多
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* 底部轻盈 IM 快传栏（顶部轻柔羽化过渡，避免生硬截断列表） */}
      <div className="relative shrink-0 px-3.5 pb-3 pt-1">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 -top-6 h-6"
          style={{
            background:
              'linear-gradient(to bottom, transparent 0%, var(--bg-canvas) 95%)',
            opacity: 0.72,
          }}
        />
        <div className="glass-card rounded-[20px] p-2">
          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              const el = e.target;
              el.style.height = 'auto';
              el.style.height = `${Math.min(el.scrollHeight, 92)}px`;
            }}
            onPaste={(e) => {
              const clipItems = Array.from(e.clipboardData?.items ?? []);
              const clipFiles = Array.from(e.clipboardData?.files ?? []);
              const hasNonImageFile =
                clipFiles.some((f) => !f.type.startsWith('image/')) ||
                clipItems.some(
                  (it) => it.kind === 'file' && !it.type.startsWith('image/'),
                );
              const hasFiles =
                clipFiles.length > 0 || clipItems.some((it) => it.kind === 'file');
              const text = e.clipboardData?.getData('text/plain') ?? '';
              const hasPlainTextType = Array.from(
                e.clipboardData?.types ?? [],
              ).includes('text/plain');

              // 含非图片真实文件，或非纯文本且空内容（如纯图片截图/原生文件）时直推房间
              if (
                hasNonImageFile ||
                (text.length === 0 &&
                  !hasPlainTextType &&
                  (hasFiles || isTauriEnv())) ||
                (hasFiles && text.length === 0)
              ) {
                e.preventDefault();
                void onPushClipboard();
                return;
              }

              // 富文本（含非空 text/plain 与伴随 image/* 缩略图）放行原生纯文本粘贴进草稿
              const el = e.currentTarget;
              window.requestAnimationFrame(() => {
                el.style.height = 'auto';
                el.style.height = `${Math.min(el.scrollHeight, 92)}px`;
              });
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={`输入文本或链接回车发送 · 也可直接 ${PASTE_SHORTCUT_LABEL} 粘贴`}
            className="w-full resize-none bg-transparent px-2 py-1 text-[13px] leading-relaxed outline-none placeholder:text-[var(--text-tertiary)]"
            style={{ color: 'var(--text-primary)', maxHeight: 92 }}
          />

          <div className="mt-1 flex items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void onPickFiles()}
                className="flex h-7 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-inset)] active:scale-95"
                style={{ color: 'var(--text-secondary)' }}
                title="选择文件加入房间"
              >
                <Paperclip className="h-3.5 w-3.5" />
                <span>文件</span>
              </button>
              <button
                type="button"
                onClick={() => void onPickFolder()}
                className="flex h-7 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-inset)] active:scale-95"
                style={{ color: 'var(--text-secondary)' }}
                title="选择文件夹"
              >
                <FolderPlus className="h-3.5 w-3.5" />
                <span>目录</span>
              </button>
              <button
                type="button"
                onClick={() => void onPushClipboard()}
                className="flex h-7 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-inset)] active:scale-95"
                style={{ color: 'var(--text-secondary)' }}
                title="读取并立即发送系统剪贴板中的文本、截图或文件（可撤回）"
                aria-label="发剪贴板"
              >
                <ClipboardPaste className="h-3.5 w-3.5 shrink-0" />
                <span>发剪贴板</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={!draft.trim() || sending}
              className="flex h-7 items-center gap-1 rounded-full px-3 text-[11.5px] font-semibold transition-all duration-150 disabled:cursor-not-allowed active:scale-95"
              style={
                draft.trim() && !sending
                  ? {
                      background: 'var(--brand-gradient)',
                      color: '#FFFFFF',
                      boxShadow: 'var(--shadow-brand)',
                    }
                  : {
                      background: 'var(--bg-inset)',
                      color: 'var(--text-secondary)',
                      border: '1px solid var(--border-subtle)',
                    }
              }
            >
              <Send className="h-3 w-3" />
              <span>发送</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 实时传输液态波浪进度横幅：独立订阅 `useActiveTransfers`，高频进度刷新不波及房间条目流。 */
function ActiveTransferBanner() {
  const activeTransfers = useActiveTransfers();
  if (activeTransfers.length === 0) return null;

  return (
    <div className="shrink-0 space-y-2 px-3.5 pb-2">
      {activeTransfers.slice(0, 2).map((tr) => {
        const pct = Math.min(100, Math.max(6, tr.progressPercent));
        const waveDur = computeWaveDurationSecs(tr.speedBytesPerSec);
        const backWaveDur = Number((waveDur * 1.42).toFixed(2));
        const edgeWaveDur = Number((waveDur * 0.92).toFixed(2));
        const speedParts = splitSpeedReadout(tr.speedBytesPerSec);
        const isIncoming =
          tr.direction === 'upload' || tr.direction === 'peerReceive';
        const speedTier = getSpeedTierLabel(tr.speedBytesPerSec);

        return (
          <div
            key={tr.transferId}
            className="glass-card animate-card-enter relative overflow-hidden rounded-[20px] px-3.5 py-2.5"
            style={{
              borderColor: 'var(--border-brand)',
              boxShadow: 'var(--shadow-md), var(--inner-glow)',
            }}
          >
            {/* 双层半透明青蓝 SVG 流体波浪水位（宽度严格绑定真实 progress） */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 left-0 overflow-hidden transition-[width] duration-300 ease-out"
              style={{ width: `${pct}%` }}
            >
              {/* 液态水体底光 */}
              <div
                className="absolute inset-0"
                style={{
                  background:
                    'linear-gradient(90deg, rgba(0, 229, 212, 0.22) 0%, rgba(56, 189, 248, 0.24) 58%, rgba(13, 110, 255, 0.22) 100%)',
                }}
              />

              {/* 后层柔和反相起伏波浪 */}
              <div
                className="animate-wave-back absolute bottom-0 left-0 h-[112%] w-[200%] opacity-65 will-change-transform"
                style={{ animationDuration: `${backWaveDur}s` }}
              >
                <svg
                  viewBox="0 0 800 100"
                  preserveAspectRatio="none"
                  className="h-full w-full"
                >
                  <path
                    d="M0 32 C65 14, 135 50, 200 32 C265 14, 335 50, 400 32 C465 14, 535 50, 600 32 C665 14, 735 50, 800 32 L800 100 L0 100 Z"
                    fill="rgba(13, 110, 255, 0.20)"
                  />
                </svg>
              </div>

              {/* 前层明亮青蓝主波浪 */}
              <div
                className="animate-wave-front absolute bottom-0 left-0 h-[92%] w-[200%] opacity-85 will-change-transform"
                style={{ animationDuration: `${waveDur}s` }}
              >
                <svg
                  viewBox="0 0 800 100"
                  preserveAspectRatio="none"
                  className="h-full w-full"
                >
                  <path
                    d="M0 24 C50 40, 100 6, 150 24 C200 40, 250 6, 300 24 C350 40, 400 6, 450 24 C500 40, 550 6, 600 24 C650 40, 700 6, 750 24 C775 32, 790 28, 800 24 L800 100 L0 100 Z"
                    fill="rgba(0, 229, 212, 0.24)"
                  />
                  <path
                    d="M0 24 C50 40, 100 6, 150 24 C200 40, 250 6, 300 24 C350 40, 400 6, 450 24 C500 40, 550 6, 600 24 C650 40, 700 6, 750 24 C775 32, 790 28, 800 24"
                    fill="none"
                    stroke="rgba(0, 229, 212, 0.58)"
                    strokeWidth="2"
                  />
                </svg>
              </div>

              {/* 右侧推进前沿流体弯月面浪花 */}
              {pct < 99.2 && (
                <div
                  className="animate-wave-edge absolute -right-[5px] top-0 h-[200%] w-[10px] will-change-transform"
                  style={{ animationDuration: `${edgeWaveDur}s` }}
                >
                  <svg
                    viewBox="0 0 12 200"
                    preserveAspectRatio="none"
                    className="h-full w-full"
                  >
                    <path
                      d="M6 0 C11 25, 1 50, 6 75 C11 100, 1 125, 6 150 C11 175, 1 200, 6 200"
                      fill="none"
                      stroke="rgba(0, 229, 212, 0.85)"
                      strokeWidth="2.2"
                    />
                  </svg>
                </div>
              )}
            </div>

            {/* 前景清晰信息层 */}
            <div className="relative z-10 flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
                    style={{
                      background: 'var(--bg-surface-solid)',
                      border: '1px solid var(--border-subtle)',
                      color: 'var(--text-brand)',
                    }}
                  >
                    {isIncoming ? (
                      <ArrowDownLeft className="h-3 w-3" />
                    ) : (
                      <ArrowUpRight className="h-3 w-3" />
                    )}
                  </span>
                  <span
                    className="truncate text-[12.5px] font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {tr.fileName}
                  </span>
                </div>

                <div
                  className="font-mono-tabular mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span className="font-semibold" style={{ color: 'var(--text-brand)' }}>
                    {tr.progressPercent.toFixed(0)}%
                  </span>
                  <span>
                    {formatBytes(tr.bytesTransferred)} / {formatBytes(tr.totalBytes)}
                  </span>
                  <span>· 剩余 {formatEta(tr.etaSecs)}</span>
                </div>
              </div>

              {/* 大号等宽速率仪表 */}
              <div className="shrink-0 text-right">
                <div className="font-mono-tabular flex items-baseline justify-end gap-0.5 leading-none">
                  <span
                    className="text-[20px] font-bold tracking-tight"
                    style={{ color: 'var(--text-brand)' }}
                  >
                    {speedParts.num}
                  </span>
                  <span
                    className="text-[10.5px] font-semibold"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {speedParts.unit}
                  </span>
                </div>
                <div
                  className="mt-0.5 text-[10px] font-medium"
                  style={{ color: 'var(--text-tertiary)' }}
                  title={`波形周期 ${waveDur}s`}
                >
                  {speedTier}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface RoomItemCardProps {
  item: RoomItem;
  serverUrl: string;
  token: string;
  tokenEnabled: boolean;
  hostPinSession?: string;
  isRecentRemote: boolean;
  isCopied: boolean;
  onCopy: (id: string, text: string, label?: string) => Promise<void>;
  onOpenFile: (path: string) => Promise<void>;
  onOpenUrl: (url: string) => Promise<void>;
  onRevealFile: (path: string) => Promise<void>;
  onRemoveItem: (id: string) => Promise<void>;
  onPreviewImage: (url: string, title: string) => void;
}

const RoomItemCard = memo(function RoomItemCard({
  item,
  serverUrl,
  token,
  tokenEnabled,
  hostPinSession,
  isRecentRemote,
  isCopied,
  onCopy,
  onOpenFile,
  onOpenUrl,
  onRevealFile,
  onRemoveItem,
  onPreviewImage,
}: RoomItemCardProps) {
  const [imgStage, setImgStage] = useState<'thumb' | 'preview' | 'failed'>('thumb');
  const preferredThumbWidth =
    typeof window !== 'undefined' && window.devicePixelRatio > 1.25 ? 1440 : 1024;
  const thumbRawUrl = item.fileMeta?.thumbnailUrl ?? null;
  const previewRawUrl =
    item.fileMeta?.previewUrl ?? item.fileMeta?.downloadUrl ?? null;

  useEffect(() => {
    setImgStage('thumb');
  }, [item.id, thumbRawUrl, previewRawUrl, item.fileMeta?.sizeBytes]);

  const enterAnimClass = isRecentRemote
    ? 'animate-fly-in-bottom'
    : 'animate-card-enter';
  const friendlySender = getFriendlyDeviceName(
    item.senderDevice,
    item.senderClientId,
  );
  const ttlText = formatRemainingTtl(item.expiresAt);
  const localPath = item.fileMeta?.localPath ?? null;
  const textContent = item.textContent ?? '';
  const isLinkCard =
    item.kind === 'link' ||
    (item.kind === 'text' && isUrlText(textContent));
  const isCode =
    item.kind === 'text' && !isLinkCard && isCodeLikeText(textContent);

  /* 1. 安装包文件卡片 */
  if (item.kind === 'package' && item.fileMeta) {
    const badge = getPackageBadgeMeta(item.fileMeta.extension);

    return (
      <article
        className={`glass-card-lite glass-card-hover qdrop-list-item ${enterAnimClass} flex shrink-0 items-center gap-2.5 rounded-[18px] p-3`}
      >
        <div
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl"
          style={{ background: badge.bg, color: badge.color }}
        >
          <Package className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span
              className="truncate text-[13px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {item.fileMeta.fileName}
            </span>
            <span
              className="shrink-0 rounded-full px-1.5 py-[1px] text-[10px] font-semibold"
              style={{ background: badge.bg, color: badge.color }}
            >
              {badge.label}
            </span>
          </div>
          <p
            className="font-mono-tabular mt-0.5 truncate text-[10.5px]"
            style={{ color: 'var(--text-tertiary)' }}
          >
            {formatBytes(item.fileMeta.sizeBytes)} · {friendlySender} ·{' '}
            {formatRelativeTime(item.createdAt)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {localPath && (
            <>
              <IconAction
                icon={<ExternalLink className="h-3.5 w-3.5" />}
                title="用系统默认程序打开"
                onClick={() => void onOpenFile(localPath)}
              />
              <IconAction
                icon={<FolderOpen className="h-3.5 w-3.5" />}
                title={REVEAL_FILE_LABEL}
                onClick={() => void onRevealFile(localPath)}
              />
            </>
          )}
          <IconAction
            icon={<Trash2 className="h-3.5 w-3.5" />}
            title="移除条目"
            danger
            onClick={() => void onRemoveItem(item.id)}
          />
        </div>
      </article>
    );
  }

  /* 2. 图片缩略图卡片 */
  if (item.kind === 'image' && item.fileMeta) {
    const thumbUrl = thumbRawUrl
      ? resolveMediaUrl(
          serverUrl,
          thumbRawUrl,
          token,
          tokenEnabled,
          hostPinSession,
          { w: preferredThumbWidth },
        )
      : null;
    const previewUrl = resolveMediaUrl(
      serverUrl,
      previewRawUrl,
      token,
      tokenEnabled,
      hostPinSession,
    );
    const canFallbackToPreview = Boolean(
      thumbUrl && previewUrl && thumbUrl !== previewUrl,
    );
    const activeSrc =
      imgStage === 'preview' && previewUrl ? previewUrl : (thumbUrl ?? previewUrl);
    const isWideImage = Boolean(
      item.fileMeta.width &&
        item.fileMeta.height &&
        item.fileMeta.width / item.fileMeta.height >= 2.2,
    );

    const handleImageError = () => {
      if (imgStage === 'thumb' && canFallbackToPreview) {
        setImgStage('preview');
      } else {
        setImgStage('failed');
      }
    };

    return (
      <article
        className={`glass-card-lite glass-card-hover qdrop-list-item ${enterAnimClass} shrink-0 overflow-hidden rounded-[18px] p-2.5`}
      >
        {activeSrc && imgStage !== 'failed' ? (
          <button
            type="button"
            onClick={() =>
              onPreviewImage(
                previewUrl ?? activeSrc,
                getItemDisplayLabel(item),
              )
            }
            className={
              isWideImage
                ? 'group relative flex min-h-[112px] max-h-52 w-full items-center justify-center overflow-hidden rounded-[13px] p-1.5'
                : 'group relative block h-48 w-full overflow-hidden rounded-[13px]'
            }
            style={{ background: 'var(--bg-inset)' }}
          >
            <img
              src={activeSrc}
              alt={item.fileMeta.fileName}
              className={
                isWideImage
                  ? 'max-h-[196px] w-full rounded-[9px] object-contain transition-transform duration-300 group-hover:scale-[1.015]'
                  : 'h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]'
              }
              decoding="async"
              onError={handleImageError}
            />
            {item.fileMeta.width && item.fileMeta.height && (
              <span className="font-mono-tabular absolute right-2 bottom-2 rounded-full bg-black/45 px-2 py-0.5 text-[10px] text-white backdrop-blur-sm">
                {item.fileMeta.width}×{item.fileMeta.height}
              </span>
            )}
          </button>
        ) : (
          <div
            className="flex h-28 w-full flex-col items-center justify-center gap-1.5 rounded-[13px]"
            style={{
              background: 'var(--bg-inset)',
              color: 'var(--text-tertiary)',
            }}
          >
            <FileImage className="h-6 w-6 opacity-60" />
            <span className="text-[11px]">
              {imgStage === 'failed' ? '图片加载失败' : '暂无缩略图预览'}
            </span>
            {imgStage === 'failed' && activeSrc && (
              <button
                type="button"
                onClick={() => setImgStage('thumb')}
                className="rounded-full px-2.5 py-0.5 text-[10.5px] font-medium transition hover:opacity-85"
                style={{
                  background: 'var(--brand-gradient-soft)',
                  color: 'var(--text-brand)',
                }}
              >
                重试加载
              </button>
            )}
          </div>
        )}

        <div className="mt-2 flex items-center justify-between gap-2 px-0.5">
          <div className="min-w-0">
            <p
              className="truncate text-[12.5px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {item.fileMeta.fileName}
            </p>
            <p
              className="font-mono-tabular mt-0.5 truncate text-[10.5px]"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {formatBytes(item.fileMeta.sizeBytes)} · {friendlySender} ·{' '}
              {formatRelativeTime(item.createdAt)}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {localPath && (
              <>
                <IconAction
                  icon={<ExternalLink className="h-3.5 w-3.5" />}
                  title="用系统默认程序打开"
                  onClick={() => void onOpenFile(localPath)}
                />
                <IconAction
                  icon={<FolderOpen className="h-3.5 w-3.5" />}
                  title={REVEAL_FILE_LABEL}
                  onClick={() => void onRevealFile(localPath)}
                />
              </>
            )}
            <IconAction
              icon={<Trash2 className="h-3.5 w-3.5" />}
              title="删除"
              danger
              onClick={() => void onRemoveItem(item.id)}
            />
          </div>
        </div>
      </article>
    );
  }

  /* 3. 智能 URL 链接卡片（借鉴 PairDrop / Raycast） */
  if (isLinkCard) {
    const cleanUrl = textContent.trim();
    const host = extractUrlHost(cleanUrl);
    return (
      <article
        className={`glass-card-lite glass-card-hover qdrop-list-item ${enterAnimClass} shrink-0 rounded-[18px] p-3`}
      >
        <div className="flex items-start gap-2.5">
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl"
            style={{
              background: 'var(--brand-gradient-soft)',
              color: 'var(--text-brand)',
            }}
          >
            <Globe className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span
                className="truncate text-[12.5px] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {host}
              </span>
              <span
                className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-[1px] text-[10px] font-medium"
                style={{
                  background: 'var(--status-info-bg)',
                  color: 'var(--status-info)',
                }}
              >
                <Link2 className="h-2.5 w-2.5" />
                链接
              </span>
            </div>
            <p
              className="selectable-text mt-0.5 truncate text-[11.5px]"
              style={{ color: 'var(--text-brand)' }}
            >
              {cleanUrl}
            </p>
            <div className="mt-2 flex items-center justify-between gap-2">
              <span
                className="text-[10.5px]"
                style={{ color: 'var(--text-tertiary)' }}
              >
                {friendlySender} · {formatRelativeTime(item.createdAt)}
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => void onOpenUrl(cleanUrl)}
                  title="在浏览器中打开"
                  className="flex h-6.5 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition hover:opacity-85"
                  style={{
                    background: 'var(--brand-gradient-soft)',
                    color: 'var(--text-brand)',
                  }}
                >
                  <ExternalLink className="h-3 w-3" />
                  打开
                </button>
                <button
                  type="button"
                  onClick={() => void onCopy(item.id, cleanUrl, '链接已复制')}
                  className="flex h-6.5 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition hover:bg-[var(--bg-inset)]"
                  style={{
                    color: isCopied
                      ? 'var(--status-success)'
                      : 'var(--text-secondary)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  {isCopied ? (
                    <Check className="h-3 w-3" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {isCopied ? '已复制' : '复制'}
                </button>
                <IconAction
                  icon={<Trash2 className="h-3.5 w-3.5" />}
                  title="删除"
                  danger
                  onClick={() => void onRemoveItem(item.id)}
                />
              </div>
            </div>
          </div>
        </div>
      </article>
    );
  }

  /* 4. 文本 / 代码卡片 */
  if (item.kind === 'text') {
    return (
      <article
        className={`glass-card-lite glass-card-hover qdrop-list-item ${enterAnimClass} shrink-0 rounded-[18px] p-3`}
      >
        <div
          className={`selectable-text max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded-xl px-2.5 py-2 text-[12.5px] leading-relaxed qdrop-scroll ${
            isCode ? 'font-mono-tabular text-[11.5px]' : ''
          }`}
          style={{
            background: 'var(--bg-inset)',
            color: 'var(--text-primary)',
          }}
        >
          {textContent}
        </div>
        <div className="mt-2 flex items-center justify-between gap-2">
          <div
            className="flex flex-wrap items-center gap-1.5 text-[10.5px]"
            style={{ color: 'var(--text-tertiary)' }}
          >
            <Smartphone className="h-3 w-3 opacity-70" />
            <span>{friendlySender}</span>
            <span>· {formatRelativeTime(item.createdAt)}</span>
            {item.singleUse && (
              <span
                className="rounded-full px-1.5 py-[1px] text-[9.5px] font-medium"
                style={{
                  background: 'var(--status-warning-bg)',
                  color: 'var(--status-warning)',
                }}
              >
                阅后即焚
              </span>
            )}
            {ttlText && <span>· {ttlText}</span>}
          </div>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() =>
                void onCopy(item.id, textContent, '文本已复制到剪贴板')
              }
              className="flex h-6.5 items-center gap-1 rounded-full px-2 text-[11px] font-medium transition hover:bg-[var(--bg-inset)]"
              style={{
                color: isCopied
                  ? 'var(--status-success)'
                  : 'var(--text-brand)',
              }}
            >
              {isCopied ? (
                <Check className="h-3 w-3" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              <span>{isCopied ? '已复制' : '复制'}</span>
            </button>
            <IconAction
              icon={<Trash2 className="h-3.5 w-3.5" />}
              title="删除"
              danger
              onClick={() => void onRemoveItem(item.id)}
            />
          </div>
        </div>
      </article>
    );
  }

  /* 5. 通用文件卡片 */
  const fm = item.fileMeta;
  return (
    <article
      className={`glass-card-lite glass-card-hover qdrop-list-item ${enterAnimClass} flex shrink-0 items-center gap-2.5 rounded-[18px] p-3`}
    >
      <div
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl"
        style={{
          background: 'var(--brand-gradient-soft)',
          color: 'var(--text-brand)',
        }}
      >
        {getFileIcon(item.kind, fm?.extension ?? null)}
      </div>
      <div className="min-w-0 flex-1">
        <p
          className="truncate text-[13px] font-medium"
          style={{ color: 'var(--text-primary)' }}
        >
          {getItemDisplayLabel(item)}
        </p>
        <p
          className="font-mono-tabular mt-0.5 truncate text-[10.5px]"
          style={{ color: 'var(--text-tertiary)' }}
        >
          {fm ? formatBytes(fm.sizeBytes) : '--'} · {friendlySender} ·{' '}
          {formatRelativeTime(item.createdAt)}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {localPath && (
          <>
            <IconAction
              icon={<ExternalLink className="h-3.5 w-3.5" />}
              title="用系统默认程序打开"
              onClick={() => void onOpenFile(localPath)}
            />
            <IconAction
              icon={<FolderOpen className="h-3.5 w-3.5" />}
              title={REVEAL_FILE_LABEL}
              onClick={() => void onRevealFile(localPath)}
            />
          </>
        )}
        <IconAction
          icon={<Trash2 className="h-3.5 w-3.5" />}
          title="移除"
          danger
          onClick={() => void onRemoveItem(item.id)}
        />
      </div>
    </article>
  );
});

function IconAction({
  icon,
  title,
  danger = false,
  onClick,
}: {
  icon: React.ReactNode;
  title: string;
  danger?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      className={`flex h-7 w-7 items-center justify-center rounded-full transition-all duration-150 active:scale-92 ${
        danger
          ? 'hover:bg-[var(--status-danger-bg)] hover:text-[var(--status-danger)]'
          : 'hover:bg-[var(--bg-inset)] hover:text-[var(--text-primary)]'
      }`}
      style={{ color: 'var(--text-tertiary)' }}
    >
      {icon}
    </button>
  );
}
