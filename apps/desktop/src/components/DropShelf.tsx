import { useCallback, useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Copy,
  ExternalLink,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Info,
  Link2,
  Maximize2,
  Package,
  PanelLeftClose,
  PanelRightClose,
  Paperclip,
  QrCode,
  Sparkles,
  Undo2,
  UploadCloud,
  X,
} from 'lucide-react';
import type {
  AppStateSnapshot,
  ItemKind,
  RoomItem,
  ToastLevel,
  TransferProgressEvent,
  WsServerEvent,
} from '@qdrop/shared-types';
import {
  addLocalFiles,
  copyTextToClipboard,
  isTauriEnv,
  listenHotkeyTriggered,
  listenWsEvent,
  openFile,
  pickFiles,
  pushClipboardToRoom,
  removeItem,
  revealInExplorer,
  setShelfMode,
  showMainWindow,
  subscribeFileDragDrop,
  type ShelfMode,
} from '../api/bridge';
import {
  formatBytes,
  formatRelativeTime,
  formatSpeed,
  resolveMediaUrl,
} from '../utils/format';
import { playTabTick } from '../utils/sound';
import {
  useHasActiveTransfer,
  usePrimaryActiveTransfer,
} from '../utils/transferStore';
import { BrandLogo } from './BrandLogo';

interface DropShelfProps {
  state: AppStateSnapshot;
  onToast: (level: ToastLevel, title: string, description?: string) => void;
}

type IslandPhase = 'sent' | 'received' | 'transferring' | 'done' | 'error';

interface IslandPayload {
  id: string;
  phase: IslandPhase;
  actionLabel: string;
  subtitle: string;
  kind: ItemKind | 'clipboard';
  progress: number;
  thumbUrl: string | null;
  transferId?: string | null;
  itemId?: string;
  localPath?: string | null;
  textContent?: string | null;
}

interface MiniToast {
  id: string;
  level: ToastLevel;
  title: string;
  description?: string;
}

interface ShelfUndoBanner {
  id: string;
  itemId: string;
  title: string;
  busy: boolean;
}

const ISLAND_ITEM_DURATION_MS = 2800;
const ISLAND_COMPLETE_HOLD_MS = 2000;
const ISLAND_HOVER_RESUME_MS = 1600;
const MINI_TOAST_DURATION_MS = 1800;
const SHELF_UNDO_DURATION_MS = 5500;
const RECENT_DEDUP_TTL_MS = 6000;
const RING_RADIUS = 20.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const ISLAND_STYLES = `
.qdrop-shelf-shell {
  background:
    radial-gradient(240px 180px at 12% 0%, rgba(0, 204, 194, 0.13) 0%, transparent 72%),
    radial-gradient(240px 200px at 96% 100%, rgba(13, 110, 255, 0.11) 0%, transparent 74%),
    linear-gradient(165deg, rgba(250, 253, 255, 0.96) 0%, rgba(235, 245, 253, 0.95) 100%);
  border: 1px solid rgba(15, 76, 129, 0.16);
  box-shadow:
    0 18px 42px rgba(15, 76, 129, 0.18),
    0 4px 12px rgba(11, 27, 46, 0.08),
    inset 0 1px 0 rgba(255, 255, 255, 1);
}

[data-theme="dark"] .qdrop-shelf-shell {
  background: var(--bg-surface-hover);
  border: 1px solid var(--border-default);
  box-shadow: var(--shadow-md), var(--inner-glow);
}

.qdrop-island-surface {
  background: rgba(255, 255, 255, 0.97);
  backdrop-filter: blur(22px) saturate(185%);
  -webkit-backdrop-filter: blur(22px) saturate(185%);
  border: 1px solid rgba(0, 184, 176, 0.42);
  box-shadow:
    0 14px 32px rgba(15, 76, 129, 0.18),
    0 2px 10px rgba(11, 27, 46, 0.08),
    0 0 0 1px rgba(13, 110, 255, 0.10),
    0 0 18px rgba(0, 200, 190, 0.14),
    inset 0 1px 0 rgba(255, 255, 255, 1);
}

[data-theme="dark"] .qdrop-island-surface {
  background: rgba(16, 30, 51, 0.95);
  border: 1px solid rgba(0, 229, 212, 0.32);
  box-shadow:
    0 14px 34px rgba(2, 8, 20, 0.56),
    0 0 18px rgba(0, 229, 212, 0.16),
    0 0 0 1px rgba(56, 189, 248, 0.14),
    inset 0 1px 0 rgba(255, 255, 255, 0.10);
}

.qdrop-island-surface-done {
  border-color: rgba(4, 120, 87, 0.38);
  box-shadow:
    0 14px 32px rgba(16, 185, 129, 0.18),
    0 2px 10px rgba(11, 27, 46, 0.08),
    0 0 16px rgba(0, 200, 190, 0.18),
    inset 0 1px 0 rgba(255, 255, 255, 1);
}

[data-theme="dark"] .qdrop-island-surface-done {
  border-color: rgba(52, 211, 153, 0.42);
  box-shadow:
    0 14px 34px rgba(2, 8, 20, 0.58),
    0 0 20px rgba(16, 185, 129, 0.22),
    inset 0 1px 0 rgba(255, 255, 255, 0.12);
}

.qdrop-island-surface-error {
  border-color: rgba(190, 18, 60, 0.38);
}

[data-theme="dark"] .qdrop-island-surface-error {
  border-color: rgba(244, 63, 94, 0.42);
}

@keyframes qdrop-island-pop {
  0% {
    opacity: 0;
    transform: translateX(10px) scale(0.92);
  }
  65% {
    opacity: 1;
    transform: translateX(-2px) scale(1.015);
  }
  100% {
    opacity: 1;
    transform: translateX(0) scale(1);
  }
}

.qdrop-island-pop-right {
  animation: qdrop-island-pop 280ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

@keyframes qdrop-island-pop-left {
  0% {
    opacity: 0;
    transform: translateX(-10px) scale(0.92);
  }
  65% {
    opacity: 1;
    transform: translateX(2px) scale(1.015);
  }
  100% {
    opacity: 1;
    transform: translateX(0) scale(1);
  }
}

.qdrop-island-pop-left {
  animation: qdrop-island-pop-left 280ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

@keyframes qdrop-island-ring-glow {
  0%, 100% {
    opacity: 0.72;
  }
  50% {
    opacity: 1;
  }
}

.qdrop-island-glow-ring {
  animation: qdrop-island-ring-glow 1.8s ease-in-out infinite;
}

@keyframes qdrop-plane-fly {
  0% {
    opacity: 0;
    transform: translate(-12px, 8px) rotate(-18deg) scale(0.72);
  }
  18% {
    opacity: 1;
    transform: translate(-3px, 1px) rotate(-10deg) scale(0.98);
  }
  56% {
    opacity: 1;
    transform: translate(3px, -3px) rotate(-6deg) scale(1.04);
  }
  100% {
    opacity: 0;
    transform: translate(15px, -11px) rotate(6deg) scale(0.84);
  }
}

.qdrop-plane-fly {
  animation: qdrop-plane-fly 1.15s cubic-bezier(0.22, 0.9, 0.32, 1) forwards;
}

@keyframes qdrop-plane-cruise {
  0%, 100% {
    transform: translate(-1px, 1px) rotate(-8deg);
    opacity: 0.92;
  }
  50% {
    transform: translate(2.5px, -2.5px) rotate(-2deg);
    opacity: 1;
  }
}

.qdrop-plane-cruise {
  animation: qdrop-plane-cruise 1.35s ease-in-out infinite;
}

@keyframes qdrop-plane-trail {
  0% {
    stroke-dashoffset: 38;
    opacity: 0;
  }
  25% {
    opacity: 0.85;
  }
  75% {
    stroke-dashoffset: 0;
    opacity: 0.45;
  }
  100% {
    stroke-dashoffset: -12;
    opacity: 0;
  }
}

.qdrop-plane-trail {
  stroke-dasharray: 28 38;
  animation: qdrop-plane-trail 1.15s cubic-bezier(0.22, 0.9, 0.32, 1) forwards;
}

@keyframes qdrop-check-reveal {
  0% {
    opacity: 0;
    transform: scale(0.5);
  }
  70% {
    opacity: 1;
    transform: scale(1.12);
  }
  100% {
    opacity: 1;
    transform: scale(1);
  }
}

.qdrop-check-reveal {
  animation: qdrop-check-reveal 340ms cubic-bezier(0.22, 1, 0.36, 1) 860ms both;
}

.qdrop-island-chip {
  background: linear-gradient(135deg, rgba(0, 196, 186, 0.17) 0%, rgba(13, 110, 255, 0.14) 100%);
  color: #0352c9;
  border: 1px solid rgba(13, 110, 255, 0.14);
}

[data-theme="dark"] .qdrop-island-chip {
  background: linear-gradient(135deg, rgba(0, 229, 212, 0.20) 0%, rgba(13, 110, 255, 0.22) 100%);
  color: var(--text-brand);
  border: 1px solid rgba(56, 189, 248, 0.20);
}

.qdrop-island-chip-done {
  background: rgba(16, 185, 129, 0.15);
  color: #047857;
  border: 1px solid rgba(4, 120, 87, 0.16);
}

[data-theme="dark"] .qdrop-island-chip-done {
  background: var(--status-success-bg);
  color: var(--status-success);
  border: 1px solid rgba(74, 222, 128, 0.20);
}

.qdrop-island-chip-error {
  background: rgba(244, 63, 94, 0.13);
  color: #be123c;
  border: 1px solid rgba(190, 18, 60, 0.16);
}

[data-theme="dark"] .qdrop-island-chip-error {
  background: rgba(251, 113, 133, 0.18);
  color: #fb7185;
  border: 1px solid rgba(251, 113, 133, 0.22);
}

.qdrop-shelf-handle {
  transition:
    transform 180ms cubic-bezier(0.22, 1, 0.36, 1),
    filter 180ms ease;
}

.qdrop-shelf-handle:hover {
  filter: brightness(1.09);
}

.qdrop-shelf-handle-right:hover {
  transform: translateX(-2px) scale(1.04);
}

.qdrop-shelf-handle-left:hover {
  transform: translateX(2px) scale(1.04);
}

.qdrop-shelf-handle:active {
  transform: scale(0.95);
}

.qdrop-collapse-btn {
  background: linear-gradient(
    135deg,
    rgba(0, 200, 190, 0.22) 0%,
    rgba(13, 110, 255, 0.17) 100%
  );
  color: #0245a8;
  border: 1px solid rgba(0, 168, 162, 0.65);
  box-shadow:
    0 2px 10px rgba(13, 110, 255, 0.16),
    0 0 0 1px rgba(0, 200, 190, 0.12),
    inset 0 1px 0 rgba(255, 255, 255, 0.85);
  transition:
    transform 180ms cubic-bezier(0.22, 1, 0.36, 1),
    background 180ms ease,
    border-color 180ms ease,
    box-shadow 180ms ease,
    color 180ms ease;
}

.qdrop-collapse-btn:hover {
  background: linear-gradient(
    135deg,
    rgba(0, 200, 190, 0.34) 0%,
    rgba(13, 110, 255, 0.26) 100%
  );
  color: #013585;
  border-color: rgba(13, 110, 255, 0.62);
  box-shadow:
    0 4px 14px rgba(13, 110, 255, 0.24),
    0 0 12px rgba(0, 200, 190, 0.24),
    inset 0 1px 0 rgba(255, 255, 255, 0.95);
}

[data-theme="dark"] .qdrop-collapse-btn {
  background: linear-gradient(
    135deg,
    rgba(0, 229, 212, 0.24) 0%,
    rgba(37, 128, 255, 0.24) 100%
  );
  color: #e6fbff;
  border: 1px solid rgba(66, 242, 228, 0.62);
  box-shadow:
    0 2px 12px rgba(0, 229, 212, 0.22),
    0 0 10px rgba(13, 110, 255, 0.18),
    inset 0 1px 0 rgba(255, 255, 255, 0.18);
}

[data-theme="dark"] .qdrop-collapse-btn:hover {
  background: linear-gradient(
    135deg,
    rgba(0, 229, 212, 0.36) 0%,
    rgba(37, 128, 255, 0.35) 100%
  );
  color: #ffffff;
  border-color: rgba(110, 250, 238, 0.88);
  box-shadow:
    0 4px 16px rgba(0, 229, 212, 0.34),
    0 0 16px rgba(13, 110, 255, 0.26),
    inset 0 1px 0 rgba(255, 255, 255, 0.28);
}

.qdrop-collapse-btn-right:hover {
  transform: translateX(2px);
}

.qdrop-collapse-btn-left:hover {
  transform: translateX(-2px);
}

.qdrop-collapse-btn:active {
  transform: scale(0.95);
}

.qdrop-collapse-icon {
  transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
}

.qdrop-collapse-btn-right:hover .qdrop-collapse-icon {
  transform: translateX(1px);
}

.qdrop-collapse-btn-left:hover .qdrop-collapse-icon {
  transform: translateX(-1px);
}

@media (prefers-reduced-motion: reduce) {
  .qdrop-island-pop-right,
  .qdrop-island-pop-left,
  .qdrop-island-glow-ring,
  .qdrop-plane-fly,
  .qdrop-plane-cruise,
  .qdrop-plane-trail,
  .qdrop-check-reveal {
    animation: none !important;
  }

  .qdrop-shelf-handle,
  .qdrop-collapse-btn,
  .qdrop-collapse-icon {
    transition: none !important;
  }
}
`;

function miniIconFor(item: RoomItem) {
  if (item.kind === 'image') return <ImageIcon className="h-3.5 w-3.5" />;
  if (item.kind === 'package') return <Package className="h-3.5 w-3.5" />;
  return <FileText className="h-3.5 w-3.5" />;
}

function islandIconFor(kind: ItemKind | 'clipboard') {
  if (kind === 'clipboard') return <ClipboardPaste className="h-4 w-4" />;
  if (kind === 'image') return <ImageIcon className="h-4 w-4" />;
  if (kind === 'package') return <Package className="h-4 w-4" />;
  if (kind === 'link') return <Link2 className="h-4 w-4" />;
  return <FileText className="h-4 w-4" />;
}

function resolveItemSubtitle(item: RoomItem): string {
  if (item.fileMeta?.fileName) return item.fileMeta.fileName;
  if (item.textContent) {
    const clean = item.textContent.replace(/\s+/g, ' ').trim();
    if (clean) return clean;
  }
  return item.title || '新内容';
}

function resolveIslandThumb(state: AppStateSnapshot, item: RoomItem): string | null {
  if (item.kind !== 'image' || !item.fileMeta) return null;
  const raw = item.fileMeta.thumbnailUrl ?? item.fileMeta.previewUrl;
  return resolveMediaUrl(
    state.serverUrl,
    raw,
    state.security.token,
    state.security.tokenEnabled,
    state.hostPinSession,
  );
}

function buildIslandFromItem(
  state: AppStateSnapshot,
  item: RoomItem,
): IslandPayload {
  const isText = item.kind === 'text' || item.kind === 'link';
  let actionLabel: string;
  if (item.fromHost) {
    if (state.clients.length === 0) {
      actionLabel = '已加入房间';
    } else {
      actionLabel = '已飞传至手机';
    }
  } else {
    actionLabel = isText ? '收到剪贴板' : '收到新文件';
  }
  return {
    id: item.id,
    phase: item.fromHost ? 'sent' : 'received',
    actionLabel,
    subtitle: resolveItemSubtitle(item),
    kind: isText && item.title.includes('剪贴板') ? 'clipboard' : item.kind,
    progress: 100,
    thumbUrl: resolveIslandThumb(state, item),
    itemId: item.id,
    localPath: item.fileMeta?.localPath ?? null,
    textContent: item.textContent ?? null,
  };
}

function buildIslandFromTransfer(
  state: AppStateSnapshot,
  ev: TransferProgressEvent,
): IslandPayload {
  const matched = ev.itemId
    ? state.items.find((it) => it.id === ev.itemId)
    : undefined;
  const isActive = ev.status === 'active' || ev.status === 'pending';
  const isDone = ev.status === 'completed';
  const speedText =
    ev.speedBytesPerSec > 0
      ? formatSpeed(ev.speedBytesPerSec)
      : `${Math.round(Math.min(100, Math.max(0, ev.progressPercent)))}%`;

  const actionLabel = isActive
    ? `传输中 ${speedText}`
    : isDone
      ? ev.direction === 'peerSend' || ev.direction === 'download'
        ? '已飞传至手机'
        : '接收完成'
      : '传输已中断';

  return {
    id: `tr_${ev.transferId}`,
    transferId: ev.transferId,
    phase: isActive ? 'transferring' : isDone ? 'done' : 'error',
    actionLabel,
    subtitle: ev.fileName || matched?.fileMeta?.fileName || matched?.title || '传输任务',
    kind: matched?.kind ?? 'file',
    progress: isDone ? 100 : Math.min(100, Math.max(0, ev.progressPercent)),
    thumbUrl: matched ? resolveIslandThumb(state, matched) : null,
    itemId: ev.itemId ?? matched?.id,
    localPath: matched?.fileMeta?.localPath ?? null,
    textContent: matched?.textContent ?? null,
  };
}

function PaperPlaneGlyph({
  phase,
  animKey,
}: {
  phase: IslandPhase;
  animKey: number;
}) {
  const showCheck = phase === 'done' || phase === 'sent' || phase === 'received';
  const isTransferring = phase === 'transferring';
  const isError = phase === 'error';

  if (isError) {
    return (
      <div
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
        style={{
          background: 'rgba(244, 63, 94, 0.14)',
          color: '#e11d48',
        }}
      >
        <AlertCircle className="h-3.5 w-3.5" />
      </div>
    );
  }

  return (
    <div className="relative flex h-8 w-9 shrink-0 items-center justify-center overflow-visible">
      {/* 青蓝小纸飞机 + 弧线尾迹 */}
      <svg
        key={`plane_${animKey}_${phase}`}
        viewBox="0 0 36 28"
        className="absolute inset-0 h-full w-full overflow-visible"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id="qdrop-plane-grad" x1="0%" y1="100%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#00E5D4" />
            <stop offset="100%" stopColor="#0D6EFF" />
          </linearGradient>
          <linearGradient id="qdrop-trail-grad" x1="0%" y1="100%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#00E5D4" stopOpacity="0" />
            <stop offset="60%" stopColor="#00E5D4" stopOpacity="0.8" />
            <stop offset="100%" stopColor="#0D6EFF" stopOpacity="0.2" />
          </linearGradient>
        </defs>
        {!isTransferring && (
          <path
            d="M 4 23 Q 15 20 27 8"
            fill="none"
            stroke="url(#qdrop-trail-grad)"
            strokeWidth="1.6"
            strokeLinecap="round"
            className="qdrop-plane-trail"
          />
        )}
        <g className={isTransferring ? 'qdrop-plane-cruise' : 'qdrop-plane-fly'}>
          <path
            d="M 27 5 L 10 13.2 L 16.4 15.8 L 18.8 22 L 22.1 17.5 L 27 5 Z"
            fill="url(#qdrop-plane-grad)"
          />
          <path
            d="M 27 5 L 16.4 15.8 L 18.8 22 L 22.1 17.5"
            fill="rgba(255,255,255,0.28)"
          />
        </g>
      </svg>

      {/* 完成后平滑过渡成精致青绿勾号 */}
      {showCheck && (
        <div
          key={`chk_${animKey}_${phase}`}
          className="qdrop-check-reveal flex h-6 w-6 items-center justify-center rounded-full"
          style={{
            background:
              phase === 'done'
                ? 'var(--status-success-bg)'
                : 'linear-gradient(135deg, rgba(0, 229, 212, 0.18) 0%, rgba(13, 110, 255, 0.16) 100%)',
            color: phase === 'done' ? 'var(--status-success)' : 'var(--text-brand)',
          }}
        >
          <Check className="h-3.5 w-3.5 stroke-[2.5]" />
        </div>
      )}
    </div>
  );
}

export function DropShelf({ state, onToast }: DropShelfProps) {
  const [mode, setMode] = useState<ShelfMode>(() =>
    state.shelf.expanded ? 'expanded' : 'collapsed',
  );
  const [islandPayload, setIslandPayload] = useState<IslandPayload | null>(null);
  const [planeKey, setPlaneKey] = useState(0);
  const [thumbFailed, setThumbFailed] = useState(false);
  const [failedStackThumbIds, setFailedStackThumbIds] = useState<Record<string, boolean>>({});
  const [dragging, setDragging] = useState(false);
  const [miniQrOpen, setMiniQrOpen] = useState(false);
  const [miniUrlCopied, setMiniUrlCopied] = useState(false);
  const [miniToasts, setMiniToasts] = useState<MiniToast[]>([]);
  const [undoBanner, setUndoBanner] = useState<ShelfUndoBanner | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [deckIndex, setDeckIndex] = useState(0);
  const [hoveredBackDepth, setHoveredBackDepth] = useState<number | null>(null);
  const [pageHidden, setPageHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false,
  );

  useEffect(() => {
    const onVisibilityChange = () => {
      setPageHidden(document.visibilityState === 'hidden');
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const copyTimerRef = useRef<number | null>(null);
  const islandTimerRef = useRef<number | null>(null);
  const demoProgressTimerRef = useRef<number | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const miniToastTimersRef = useRef<number[]>([]);
  const demoIndexRef = useRef(0);
  const modeReqIdRef = useRef(0);
  const deckRef = useRef<HTMLDivElement | null>(null);
  const deckWheelHandlerRef = useRef<(e: WheelEvent) => void>(() => {});
  const lastWheelFlipAtRef = useRef(0);
  const deckPointerStartYRef = useRef<number | null>(null);
  const deckPointerIdRef = useRef<number | null>(null);
  const deckPointerDraggedRef = useRef(false);
  const deckFlippedDuringDragRef = useRef(false);
  const deckDragResetTimerRef = useRef<number | null>(null);
  const deckWindowListenersRef = useRef<{
    up: (e: PointerEvent) => void;
    cancel: (e: PointerEvent) => void;
  } | null>(null);
  const prevItemIdsRef = useRef<Set<string>>(
    new Set(state.items.map((item) => item.id)),
  );
  const recentHotkeyItemIdsRef = useRef<Map<string, number>>(new Map());
  const recentIslandItemIdsRef = useRef<Map<string, number>>(new Map());
  const seenItemIdsRef = useRef<Set<string>>(
    new Set(state.items.map((item) => item.id)),
  );
  const readItemIdsRef = useRef<Set<string>>(
    new Set(state.items.map((item) => item.id)),
  );

  const markAllRead = useCallback((itemsToMark?: RoomItem[]) => {
    const list = itemsToMark ?? stateRef.current.items;
    for (const item of list) {
      readItemIdsRef.current.add(item.id);
      seenItemIdsRef.current.add(item.id);
    }
    setUnreadCount(0);
  }, []);

  const notify = useCallback(
    (level: ToastLevel, title: string, description?: string) => {
      const id = `mt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setMiniToasts((prev) => [...prev.slice(-1), { id, level, title, description }]);
      const tid = window.setTimeout(() => {
        miniToastTimersRef.current = miniToastTimersRef.current.filter((t) => t !== tid);
        setMiniToasts((prev) => prev.filter((item) => item.id !== id));
      }, MINI_TOAST_DURATION_MS);
      miniToastTimersRef.current.push(tid);
      onToast(level, title, description);
    },
    [onToast],
  );

  const dockLeft = state.settings.shelfEdge === 'left';
  const inTauri = isTauriEnv();

  const stateRef = useRef(state);
  stateRef.current = state;
  const modeRef = useRef<ShelfMode>(mode);
  modeRef.current = mode;
  const islandPayloadRef = useRef<IslandPayload | null>(islandPayload);
  islandPayloadRef.current = islandPayload;
  const islandHoveringRef = useRef(false);

  const clearIslandTimer = useCallback(() => {
    if (islandTimerRef.current !== null) {
      window.clearTimeout(islandTimerRef.current);
      islandTimerRef.current = null;
    }
  }, []);

  const clearDemoProgress = useCallback(() => {
    if (demoProgressTimerRef.current !== null) {
      window.clearInterval(demoProgressTimerRef.current);
      demoProgressTimerRef.current = null;
    }
  }, []);

  const applyMode = useCallback(
    async (next: ShelfMode, temporaryPeek = false) => {
      const reqId = ++modeReqIdRef.current;
      if (next !== 'island') {
        clearIslandTimer();
        clearDemoProgress();
      }
      if (next !== 'expanded') {
        setMiniQrOpen(false);
      } else {
        markAllRead();
      }

      // 临时 peek 收起隐藏时先通知宿主隐藏 OS 窗口，避免切 DOM 后闪 1~2 帧胶囊残影
      if (next === 'collapsed' && temporaryPeek) {
        try {
          await setShelfMode(next, true);
        } catch {
          // 忽略预览模式窗口缩放错误
        }
        if (modeReqIdRef.current !== reqId) return;
        setMode(next);
        modeRef.current = next;
        return;
      }

      setMode(next);
      modeRef.current = next;
      try {
        await setShelfMode(next, temporaryPeek);
      } catch {
        // 忽略预览模式窗口缩放错误
      }
    },
    [clearDemoProgress, clearIslandTimer, markAllRead],
  );

  const scheduleIslandHide = useCallback(
    (delayMs: number) => {
      clearIslandTimer();
      islandTimerRef.current = window.setTimeout(() => {
        islandTimerRef.current = null;
        if (
          modeRef.current !== 'island' ||
          islandHoveringRef.current ||
          islandPayloadRef.current?.phase === 'transferring'
        ) {
          return;
        }
        setIslandPayload(null);
        islandPayloadRef.current = null;
        void applyMode('collapsed', true);
      }, delayMs);
    },
    [applyMode, clearIslandTimer],
  );

  const triggerIsland = useCallback(
    (payload: IslandPayload, autoHideDelayMs: number | null) => {
      if (modeRef.current === 'expanded') return;
      const wasIsland = modeRef.current === 'island';
      const temporaryPeek = !stateRef.current.shelf.visible;

      setThumbFailed(false);
      setIslandPayload(payload);
      islandPayloadRef.current = payload;
      setPlaneKey((k) => k + 1);

      if (!wasIsland) {
        setMode('island');
        modeRef.current = 'island';
        void setShelfMode('island', temporaryPeek).catch(() => {
          // 忽略预览环境调用失败
        });
      }

      if (autoHideDelayMs === null) {
        clearIslandTimer();
      } else if (!islandHoveringRef.current) {
        scheduleIslandHide(autoHideDelayMs);
      }
    },
    [clearIslandTimer, scheduleIslandHide],
  );

  // 与宿主窗口同步展开/收起状态，但不打断正在展示的灵动岛
  useEffect(() => {
    if (state.shelf.expanded) {
      if (modeRef.current !== 'expanded') {
        clearIslandTimer();
        setMode('expanded');
        modeRef.current = 'expanded';
      }
      markAllRead();
    } else if (modeRef.current === 'expanded') {
      setMode('collapsed');
      modeRef.current = 'collapsed';
      setMiniQrOpen(false);
    }
  }, [clearIslandTimer, markAllRead, state.shelf.expanded]);

  // 同步已读集合与未读角标（首次加载已全部记为已读，清空房间自动归零）
  useEffect(() => {
    if (state.items.length === 0) {
      readItemIdsRef.current.clear();
      seenItemIdsRef.current.clear();
      setUnreadCount(0);
      return;
    }
    if (modeRef.current === 'expanded') {
      markAllRead(state.items);
      return;
    }
    let newlyUnread = 0;
    for (const item of state.items) {
      if (!seenItemIdsRef.current.has(item.id)) {
        seenItemIdsRef.current.add(item.id);
        if (!readItemIdsRef.current.has(item.id)) {
          newlyUnread += 1;
        }
      }
    }
    if (newlyUnread > 0) {
      setUnreadCount((c) => c + newlyUnread);
    }
  }, [markAllRead, state.items]);

  // 卡组索引同步：全新条目到来复位至 0，列表缩短时自动 clamp
  useEffect(() => {
    const prevIds = prevItemIdsRef.current;
    const topId = state.items[0]?.id ?? null;
    const isBrandNewTop = Boolean(topId && !prevIds.has(topId));
    prevItemIdsRef.current = new Set(state.items.map((item) => item.id));
    if (isBrandNewTop) {
      setDeckIndex(0);
    } else {
      const maxIdx = Math.max(0, state.items.length - 1);
      setDeckIndex((prev) => (prev > maxIdx ? maxIdx : prev));
    }
  }, [state.items]);

  // 订阅 WebSocket 核心事件 & 全局热键：触发贴边灵动岛
  useEffect(() => {
    let active = true;
    const unlisteners: Array<() => void> = [];

    const pruneRecentMap = (map: Map<string, number>, now: number) => {
      for (const [k, ts] of map.entries()) {
        if (now - ts > RECENT_DEDUP_TTL_MS) map.delete(k);
      }
    };

    const handleWsEvent = (ev: WsServerEvent) => {
      if (!active) return;
      const now = Date.now();
      if (ev.type === 'itemAdded') {
        if (seenItemIdsRef.current.has(ev.payload.id)) return;
        seenItemIdsRef.current.add(ev.payload.id);
        if (modeRef.current === 'expanded') {
          readItemIdsRef.current.add(ev.payload.id);
          setUnreadCount(0);
        } else if (!readItemIdsRef.current.has(ev.payload.id)) {
          setUnreadCount((c) => c + 1);
        }
        pruneRecentMap(recentHotkeyItemIdsRef.current, now);
        // 若刚因含 itemId 的热键触发展示过，跳过重复覆盖重播飞机
        if (recentHotkeyItemIdsRef.current.has(ev.payload.id)) {
          recentIslandItemIdsRef.current.set(ev.payload.id, now);
          return;
        }
        if (modeRef.current === 'expanded') return;
        recentIslandItemIdsRef.current.set(ev.payload.id, now);
        const payload = buildIslandFromItem(stateRef.current, ev.payload);
        triggerIsland(payload, ISLAND_ITEM_DURATION_MS);
      } else if (ev.type === 'transferProgress') {
        if (modeRef.current === 'expanded') return;
        const itemId = ev.payload.itemId;
        pruneRecentMap(recentIslandItemIdsRef.current, now);
        // 若同一 itemId 刚由 itemAdded 展示了灵动岛，跳过紧随的 completed 覆盖（防丢缩略图与二次重播）
        if (
          ev.payload.status === 'completed' &&
          itemId &&
          recentIslandItemIdsRef.current.has(itemId)
        ) {
          return;
        }
        const payload = buildIslandFromTransfer(stateRef.current, ev.payload);
        const isActive =
          ev.payload.status === 'active' || ev.payload.status === 'pending';
        triggerIsland(payload, isActive ? null : ISLAND_COMPLETE_HOLD_MS);
      }
    };

    void Promise.all([
      listenWsEvent(handleWsEvent),
      listenHotkeyTriggered((payload) => {
        if (!active) return;
        if (
          payload.action === 'push_clipboard' ||
          payload.action === 'clipboard-push'
        ) {
          const hotkeyItemId = (payload as { action: string; itemId?: string })
            .itemId;
          // 仅在后端确认成功并携带 itemId 时才提前播报灵动岛，避免剪贴板为空误报或双播
          if (!hotkeyItemId || modeRef.current === 'expanded') return;
          recentHotkeyItemIdsRef.current.set(hotkeyItemId, Date.now());
          recentIslandItemIdsRef.current.set(hotkeyItemId, Date.now());
          triggerIsland(
            {
              id: `clip_${hotkeyItemId}`,
              phase: 'sent',
              actionLabel: '剪贴板已飞传',
              subtitle: '已同步当前剪贴板内容到房间',
              kind: 'clipboard',
              progress: 100,
              thumbUrl: null,
            },
            ISLAND_ITEM_DURATION_MS,
          );
        }
      }),
    ]).then((fns) => {
      if (!active) {
        fns.forEach((fn) => fn());
        return;
      }
      unlisteners.push(...fns);
    });

    return () => {
      active = false;
      unlisteners.forEach((fn) => fn());
    };
  }, [triggerIsland]);

  useEffect(() => {
    return () => {
      clearIslandTimer();
      clearDemoProgress();
      miniToastTimersRef.current.forEach((id) => window.clearTimeout(id));
      miniToastTimersRef.current = [];
      if (undoTimerRef.current !== null) {
        window.clearTimeout(undoTimerRef.current);
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (deckDragResetTimerRef.current !== null) {
        window.clearTimeout(deckDragResetTimerRef.current);
      }
      if (deckWindowListenersRef.current) {
        window.removeEventListener('pointerup', deckWindowListenersRef.current.up);
        window.removeEventListener('pointercancel', deckWindowListenersRef.current.cancel);
        deckWindowListenersRef.current = null;
      }
    };
  }, [clearDemoProgress, clearIslandTimer]);

  const handleCopyMiniUrl = async () => {
    const target = state.qrUrl || state.serverUrl;
    try {
      await copyTextToClipboard(target);
      setMiniUrlCopied(true);
      notify('success', '已复制房间链接', target);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setMiniUrlCopied(false);
        copyTimerRef.current = null;
      }, 1600);
    } catch {
      notify('warning', '复制失败', '请手动框选链接后按 Ctrl+C 复制');
    }
  };

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void subscribeFileDragDrop({
      onDragState: (active) => {
        setDragging(active);
        if (active && modeRef.current !== 'expanded') {
          void applyMode('expanded', false);
        }
      },
      onDropPaths: (paths) => {
        void (async () => {
          try {
            const added = await addLocalFiles(paths);
            if (added.length === 0) {
              notify('warning', '所选目录暂无可添加文件');
              return;
            }
            notify('success', `已投递 ${added.length} 项到房间`);
          } catch (err) {
            notify('error', '投递失败', String(err));
          }
        })();
      },
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [applyMode, notify]);

  const handlePickFiles = async () => {
    try {
      const paths = await pickFiles(true);
      if (paths.length === 0) return;
      const added = await addLocalFiles(paths);
      if (added.length === 0) {
        notify('warning', '所选位置暂无可添加文件');
        return;
      }
      notify('success', `已加入 ${added.length} 个文件`);
    } catch (err) {
      notify('error', '选择文件失败', String(err));
    }
  };

  const clearUndoBanner = useCallback(() => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    setUndoBanner(null);
  }, []);

  const handlePushClipboard = async () => {
    try {
      const item = await pushClipboardToRoom();
      if (undoTimerRef.current !== null) {
        window.clearTimeout(undoTimerRef.current);
      }
      const raw = item.fileMeta?.fileName ?? item.textContent ?? item.title ?? '';
      const compact = raw.replace(/\s+/g, ' ').trim();
      const preview =
        compact.length > 22 ? `${compact.slice(0, 22)}…` : compact || item.title;
      const bannerId = `undo_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setUndoBanner({
        id: bannerId,
        itemId: item.id,
        title: preview,
        busy: false,
      });
      undoTimerRef.current = window.setTimeout(() => {
        undoTimerRef.current = null;
        setUndoBanner((prev) => (prev?.id === bannerId ? null : prev));
      }, SHELF_UNDO_DURATION_MS);
    } catch (err) {
      notify('error', '剪贴板投送失败', String(err));
    }
  };

  const handleUndoClipboard = async () => {
    if (!undoBanner || undoBanner.busy) return;
    const target = undoBanner;
    setUndoBanner((prev) =>
      prev && prev.id === target.id ? { ...prev, busy: true } : prev,
    );
    try {
      await removeItem(target.itemId);
      if (undoTimerRef.current !== null) {
        window.clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }
      setUndoBanner((prev) => (prev?.id === target.id ? null : prev));
      notify('info', '已撤回剪贴板投送');
    } catch (err) {
      setUndoBanner((prev) =>
        prev && prev.id === target.id ? { ...prev, busy: false } : prev,
      );
      notify('error', '撤回失败', String(err));
    }
  };

  const handleTestIsland = () => {
    clearDemoProgress();
    const scenario = demoIndexRef.current % 3;
    demoIndexRef.current += 1;

    if (scenario === 0) {
      const firstImage = stateRef.current.items.find((i) => i.kind === 'image');
      triggerIsland(
        {
          id: `demo_sent_${Date.now()}`,
          phase: 'sent',
          actionLabel: '已飞传至手机',
          subtitle:
            firstImage?.fileMeta?.fileName ??
            stateRef.current.items[0]?.title ??
            'QDrop_设计稿终版.fig',
          kind: firstImage ? 'image' : 'file',
          progress: 100,
          thumbUrl: firstImage
            ? resolveIslandThumb(stateRef.current, firstImage)
            : null,
        },
        ISLAND_ITEM_DURATION_MS,
      );
      return;
    }

    if (scenario === 1) {
      triggerIsland(
        {
          id: `demo_recv_${Date.now()}`,
          phase: 'received',
          actionLabel: '收到新文件',
          subtitle: 'IMG_20261226_灵动岛预览.png',
          kind: 'image',
          progress: 100,
          thumbUrl: null,
        },
        ISLAND_ITEM_DURATION_MS,
      );
      return;
    }

    // 场景 2：模拟实时进度从 18% 丝滑涨至 100% 完成并延留 2 秒
    let progress = 18;
    const trId = `demo_tr_${Date.now()}`;
    triggerIsland(
      {
        id: trId,
        phase: 'transferring',
        actionLabel: '传输中 42.6 MB/s',
        subtitle: 'entry-default-signed.hap',
        kind: 'package',
        progress,
        thumbUrl: null,
      },
      null,
    );
    demoProgressTimerRef.current = window.setInterval(() => {
      progress = Math.min(100, progress + 18);
      if (progress >= 100) {
        clearDemoProgress();
        triggerIsland(
          {
            id: `${trId}_done`,
            phase: 'done',
            actionLabel: '传输完成',
            subtitle: 'entry-default-signed.hap',
            kind: 'package',
            progress: 100,
            thumbUrl: null,
          },
          ISLAND_COMPLETE_HOLD_MS,
        );
      } else {
        const speed = (38 + (progress % 17)).toFixed(1);
        setIslandPayload({
          id: trId,
          phase: 'transferring',
          actionLabel: `传输中 ${speed} MB/s`,
          subtitle: 'entry-default-signed.hap',
          kind: 'package',
          progress,
          thumbUrl: null,
        });
      }
    }, 360);
  };

  const handleIslandPrimaryClick = async () => {
    markAllRead();
    const payload = islandPayloadRef.current;
    if (!payload) {
      void applyMode('expanded', false);
      return;
    }
    if (payload.localPath) {
      try {
        await openFile(payload.localPath);
        void applyMode('collapsed', true);
      } catch (err) {
        notify('error', '打开预览失败', String(err));
      }
      return;
    }
    if (payload.textContent) {
      try {
        await copyTextToClipboard(payload.textContent);
        notify('success', '已复制文本');
        void applyMode('collapsed', true);
      } catch (err) {
        notify('error', '复制文本失败', String(err));
      }
      return;
    }
    void applyMode('expanded', false);
  };

  const handleTopCardClick = async (item: RoomItem) => {
    const localPath = item.fileMeta?.localPath;
    if (localPath) {
      try {
        await openFile(localPath);
      } catch (err) {
        notify('error', '打开预览失败', String(err));
      }
      return;
    }
    if (item.textContent) {
      try {
        await copyTextToClipboard(item.textContent);
        notify('success', '已复制文本');
      } catch (err) {
        notify('error', '复制文本失败', String(err));
      }
      return;
    }
    void showMainWindow();
  };

  const handleOpenTopCardFile = async (localPath: string) => {
    try {
      await openFile(localPath);
    } catch (err) {
      notify('error', '打开失败', String(err));
    }
  };

  const handleRevealTopCard = async (localPath: string) => {
    try {
      await revealInExplorer(localPath);
    } catch (err) {
      notify('error', '打开文件夹失败', String(err));
    }
  };

  const hasActiveTransfer = useHasActiveTransfer();
  const pauseCapsuleBreathe = pageHidden || !state.shelf.visible;
  const totalDeckItems = state.items.length;
  const normalizeDeckIndex = (idx: number, len: number) =>
    len <= 0 ? 0 : ((idx % len) + len) % len;
  const safeDeckIndex = normalizeDeckIndex(deckIndex, totalDeckItems);
  const visibleDeckCount = Math.min(3, totalDeckItems);
  const stackedEntries = Array.from({ length: visibleDeckCount }, (_, depth) => {
    const targetDeckIdx = (safeDeckIndex + depth) % totalDeckItems;
    return {
      item: state.items[targetDeckIdx],
      depth,
      targetDeckIdx,
    };
  }).sort((a, b) => a.item.id.localeCompare(b.item.id));

  const jumpToDeckIndex = (targetIdx: number) => {
    if (totalDeckItems <= 1) return;
    const next = normalizeDeckIndex(targetIdx, totalDeckItems);
    if (next === safeDeckIndex) return;
    setDeckIndex(next);
    setHoveredBackDepth(null);
    if (state.settings.soundEnabled) {
      playTabTick();
    }
  };

  const stepDeck = (delta: number) => {
    jumpToDeckIndex(safeDeckIndex + delta);
  };

  const scheduleDeckDragReset = () => {
    if (deckDragResetTimerRef.current !== null) {
      window.clearTimeout(deckDragResetTimerRef.current);
    }
    deckDragResetTimerRef.current = window.setTimeout(() => {
      deckPointerDraggedRef.current = false;
      deckDragResetTimerRef.current = null;
    }, 0);
  };

  const detachDeckWindowListeners = () => {
    if (deckWindowListenersRef.current) {
      window.removeEventListener('pointerup', deckWindowListenersRef.current.up);
      window.removeEventListener('pointercancel', deckWindowListenersRef.current.cancel);
      deckWindowListenersRef.current = null;
    }
  };

  const finishDeckPointer = (pointerId: number) => {
    if (deckPointerIdRef.current !== pointerId) return;
    deckPointerStartYRef.current = null;
    deckPointerIdRef.current = null;
    deckFlippedDuringDragRef.current = false;
    detachDeckWindowListeners();
    if (deckPointerDraggedRef.current) {
      scheduleDeckDragReset();
    }
  };

  const handleDeckPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (totalDeckItems <= 1) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest('button')) return;
    if (deckDragResetTimerRef.current !== null) {
      window.clearTimeout(deckDragResetTimerRef.current);
      deckDragResetTimerRef.current = null;
    }
    detachDeckWindowListeners();
    deckPointerStartYRef.current = e.clientY;
    deckPointerIdRef.current = e.pointerId;
    deckPointerDraggedRef.current = false;
    deckFlippedDuringDragRef.current = false;
    const onWinEnd = (ev: PointerEvent) => {
      finishDeckPointer(ev.pointerId);
    };
    deckWindowListenersRef.current = { up: onWinEnd, cancel: onWinEnd };
    window.addEventListener('pointerup', onWinEnd);
    window.addEventListener('pointercancel', onWinEnd);
  };

  const handleDeckPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (
      deckPointerStartYRef.current === null ||
      deckPointerIdRef.current !== e.pointerId ||
      deckFlippedDuringDragRef.current
    ) {
      return;
    }
    const dy = e.clientY - deckPointerStartYRef.current;
    if (Math.abs(dy) >= 26) {
      deckPointerDraggedRef.current = true;
      deckFlippedDuringDragRef.current = true;
      stepDeck(dy < 0 ? 1 : -1);
    }
  };

  const handleDeckPointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    finishDeckPointer(e.pointerId);
  };

  deckWheelHandlerRef.current = (e: WheelEvent) => {
    if (totalDeckItems <= 1) return;
    if (Math.abs(e.deltaY) < 4) return;
    e.preventDefault();
    const now = performance.now();
    if (now - lastWheelFlipAtRef.current < 130) return;
    lastWheelFlipAtRef.current = now;
    stepDeck(e.deltaY > 0 ? 1 : -1);
  };

  useEffect(() => {
    const el = deckRef.current;
    if (!el) return;
    const handler = (e: WheelEvent) => {
      deckWheelHandlerRef.current(e);
    };
    el.addEventListener('wheel', handler, { passive: false });
    return () => {
      el.removeEventListener('wheel', handler);
    };
  }, [mode, miniQrOpen]);

  /* ==================== 灵动岛态：Apple Dynamic Island × 青蓝水滴 ==================== */
  if (mode === 'island' && islandPayload) {
    const pct = Math.min(100, Math.max(0, islandPayload.progress));
    const dashOffset = RING_CIRCUMFERENCE * (1 - pct / 100);
    const isDone = islandPayload.phase === 'done';
    const isError = islandPayload.phase === 'error';
    const ringGradId = isDone
      ? 'qdrop-island-ring-done'
      : isError
        ? 'qdrop-island-ring-err'
        : 'qdrop-island-ring-brand';
    const islandPrimaryTitle = islandPayload.localPath
      ? '点击直接打开预览'
      : islandPayload.textContent
        ? '点击复制文本'
        : '点击展开 QDrop 悬浮投送舱';

    return (
      <div
        className={`relative flex h-full w-full items-center ${
          inTauri
            ? dockLeft
              ? 'justify-start px-2.5 py-2'
              : 'justify-end px-2.5 py-2'
            : 'min-h-screen flex-col justify-center gap-4 px-4'
        }`}
        style={{ background: 'transparent' }}
      >
        <style>{ISLAND_STYLES}</style>
        <div
          onMouseEnter={() => {
            islandHoveringRef.current = true;
            clearIslandTimer();
          }}
          onMouseLeave={() => {
            islandHoveringRef.current = false;
            if (
              modeRef.current === 'island' &&
              islandPayloadRef.current?.phase !== 'transferring'
            ) {
              scheduleIslandHide(ISLAND_HOVER_RESUME_MS);
            }
          }}
          className={`flex h-[66px] w-[288px] max-w-full items-center gap-1.5 rounded-full px-2.5 qdrop-island-surface ${
            isDone
              ? 'qdrop-island-surface-done'
              : isError
                ? 'qdrop-island-surface-error'
                : ''
          } ${dockLeft ? 'qdrop-island-pop-left' : 'qdrop-island-pop-right'}`}
        >
          {/* 主体可点击区：左侧缩略图/图标 + 中部标题 */}
          <button
            type="button"
            onClick={() => void handleIslandPrimaryClick()}
            className="group flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-full py-1 pl-0.5 pr-1 text-left transition-transform duration-150 hover:scale-[1.01] active:scale-[0.985]"
            title={islandPrimaryTitle}
            aria-label={`${islandPayload.actionLabel}：${islandPayload.subtitle}`}
          >
            {/* 左侧：缩略图 / 图标 + SVG 环形流光进度圈 */}
            <div className="relative flex h-12 w-12 shrink-0 items-center justify-center">
              <svg
                viewBox="0 0 48 48"
                className="absolute inset-0 h-full w-full -rotate-90"
                aria-hidden="true"
              >
                <defs>
                  <linearGradient
                    id="qdrop-island-ring-brand"
                    x1="0%"
                    y1="0%"
                    x2="100%"
                    y2="100%"
                  >
                    <stop offset="0%" stopColor="#00E5D4" />
                    <stop offset="100%" stopColor="#0D6EFF" />
                  </linearGradient>
                  <linearGradient
                    id="qdrop-island-ring-done"
                    x1="0%"
                    y1="0%"
                    x2="100%"
                    y2="100%"
                  >
                    <stop offset="0%" stopColor="#10B981" />
                    <stop offset="100%" stopColor="#00E5D4" />
                  </linearGradient>
                  <linearGradient
                    id="qdrop-island-ring-err"
                    x1="0%"
                    y1="0%"
                    x2="100%"
                    y2="100%"
                  >
                    <stop offset="0%" stopColor="#F43F5E" />
                    <stop offset="100%" stopColor="#FB7185" />
                  </linearGradient>
                </defs>
                <circle
                  cx="24"
                  cy="24"
                  r={RING_RADIUS}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  style={{ color: 'var(--border-default)', opacity: 0.55 }}
                />
                <circle
                  cx="24"
                  cy="24"
                  r={RING_RADIUS}
                  fill="none"
                  stroke={`url(#${ringGradId})`}
                  strokeWidth="2.8"
                  strokeLinecap="round"
                  strokeDasharray={RING_CIRCUMFERENCE}
                  strokeDashoffset={dashOffset}
                  className={
                    islandPayload.phase === 'transferring'
                      ? 'qdrop-island-glow-ring transition-[stroke-dashoffset] duration-200 ease-out'
                      : 'transition-[stroke-dashoffset] duration-300 ease-out'
                  }
                />
              </svg>

              <div
                className="flex h-[35px] w-[35px] items-center justify-center overflow-hidden rounded-full"
                style={{
                  background: 'var(--brand-gradient-soft)',
                  color: isDone
                    ? 'var(--status-success)'
                    : isError
                      ? 'var(--status-danger)'
                      : 'var(--text-brand)',
                }}
              >
                {islandPayload.thumbUrl && !thumbFailed ? (
                  <img
                    src={islandPayload.thumbUrl}
                    alt=""
                    onError={() => setThumbFailed(true)}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  islandIconFor(islandPayload.kind)
                )}
              </div>
            </div>

            {/* 中部：超简洁两行 */}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span
                  className={`font-mono-tabular inline-flex max-w-full items-center truncate rounded-full px-2 py-[2px] text-[10.5px] font-semibold leading-tight ${
                    isDone
                      ? 'qdrop-island-chip-done'
                      : isError
                        ? 'qdrop-island-chip-error'
                        : 'qdrop-island-chip'
                  }`}
                >
                  {islandPayload.actionLabel}
                </span>
              </div>
              <p
                className="mt-1 truncate text-[12px] font-medium leading-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                {islandPayload.subtitle}
              </p>
            </div>
          </button>

          {/* 右侧：独立展开悬浮投送舱小按钮 */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void applyMode('expanded', false);
            }}
            className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-[var(--bg-inset)] active:scale-95"
            title="展开悬浮投送舱"
            aria-label="展开悬浮投送舱"
          >
            <PaperPlaneGlyph phase={islandPayload.phase} animKey={planeKey} />
          </button>
        </div>

        {!inTauri && (
          <button
            type="button"
            onClick={handleTestIsland}
            className="glass-pill flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] font-medium transition hover:scale-105 active:scale-95"
            style={{ color: 'var(--text-brand)' }}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>切换测试灵动岛</span>
          </button>
        )}
      </div>
    );
  }

  /* ==================== 收起态：贴边青蓝呼吸微光胶囊条 ==================== */
  if (mode === 'collapsed') {
    return (
      <div
        className={`relative flex h-full w-full items-center ${
          inTauri
            ? dockLeft
              ? 'justify-start pl-0'
              : 'justify-end pr-0'
            : 'min-h-screen flex-col justify-center gap-5'
        }`}
        style={{ background: 'transparent' }}
      >
        <style>{ISLAND_STYLES}</style>
        <button
          type="button"
          onClick={() => void applyMode('expanded', false)}
          className={`animate-capsule-breathe qdrop-shelf-handle ${
            pauseCapsuleBreathe ? 'capsule-breathe-paused' : ''
          } ${
            dockLeft ? 'qdrop-shelf-handle-left' : 'qdrop-shelf-handle-right'
          } group relative flex h-[60px] w-11 cursor-pointer items-center justify-center gap-0.5 border border-white/25 text-white ${
            inTauri
              ? dockLeft
                ? 'rounded-r-full rounded-l-md pl-0.5 pr-1'
                : 'rounded-l-full rounded-r-md pl-1 pr-0.5'
              : 'rounded-full'
          }`}
          style={{
            background: 'var(--brand-gradient)',
          }}
          title="点击展开 QDrop 悬浮舱"
          aria-label="点击展开 QDrop 悬浮舱"
        >
          {!dockLeft && (
            <ChevronLeft className="h-3.5 w-3.5 shrink-0 text-white/90 transition-transform duration-150 group-hover:-translate-x-0.5" />
          )}
          <span className="h-5 w-1 shrink-0 rounded-full bg-white/90 shadow-xs transition-all duration-150 group-hover:h-6 group-hover:bg-white" />
          {dockLeft && (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-white/90 transition-transform duration-150 group-hover:translate-x-0.5" />
          )}
          {unreadCount > 0 && (
            <span
              className={`font-mono-tabular absolute -top-1.5 flex h-4.5 min-w-[18px] items-center justify-center rounded-full bg-white px-1 text-[10px] font-bold text-[#0D6EFF] shadow-sm ${
                dockLeft ? '-right-1' : '-left-1'
              }`}
            >
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          )}
        </button>

        {!inTauri && (
          <button
            type="button"
            onClick={handleTestIsland}
            className="glass-pill fixed bottom-6 flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium transition hover:scale-105 active:scale-95"
            style={{ color: 'var(--text-brand)' }}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>测试灵动岛</span>
          </button>
        )}
      </div>
    );
  }

  /* ==================== 展开态：轻盈叠放卡片悬浮投送舱 ==================== */
  return (
    <div
      className={`relative flex h-full w-full items-center justify-center p-2 ${
        inTauri ? '' : 'min-h-screen flex-col gap-3'
      }`}
      style={{ background: 'transparent' }}
    >
      <style>{ISLAND_STYLES}</style>
      <div
        className={`glass-elevated qdrop-shelf-shell animate-panel-in flex h-full max-h-[424px] w-full max-w-[324px] flex-col overflow-hidden rounded-[26px] transition-all duration-200 ${
          dragging ? 'animate-drop-glow' : ''
        }`}
      >
        {/* 顶部控制栏 */}
        <div
          data-tauri-drag-region
          className="flex h-11 shrink-0 items-center justify-between gap-2 border-b px-3"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div data-tauri-drag-region className="flex min-w-0 items-center gap-1.5">
            <BrandLogo size={18} />
            <span
              data-tauri-drag-region
              className="shrink-0 whitespace-nowrap text-[13px] font-semibold tracking-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              QDrop
            </span>
            <span
              data-tauri-drag-region
              className="shrink-0 whitespace-nowrap rounded-full px-1.5 py-[1px] text-[10px] font-medium leading-tight"
              style={{
                background: 'var(--bg-inset)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              悬浮舱
            </span>
            {unreadCount > 0 && (
              <span
                className="font-mono-tabular shrink-0 rounded-full px-1.5 py-[1px] text-[10px] font-semibold"
                style={{
                  background: 'var(--brand-gradient-soft)',
                  color: 'var(--text-brand)',
                }}
              >
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => void showMainWindow()}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition hover:bg-[var(--bg-inset)]"
              style={{ color: 'var(--text-secondary)' }}
              title="回到主窗口"
              aria-label="回到主窗口"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setMiniQrOpen((v) => !v)}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition hover:bg-[var(--bg-inset)]"
              style={{
                color: miniQrOpen ? 'var(--text-brand)' : 'var(--text-secondary)',
                background: miniQrOpen ? 'var(--brand-gradient-soft)' : 'transparent',
              }}
              title="切换迷你二维码"
              aria-label="切换迷你二维码"
            >
              <QrCode className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void applyMode('collapsed', false)}
              className={`qdrop-collapse-btn ${
                dockLeft ? 'qdrop-collapse-btn-left' : 'qdrop-collapse-btn-right'
              } ml-0.5 flex h-7 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[11.5px] font-semibold leading-none`}
              title="收起悬浮舱至屏幕边缘"
              aria-label="收起悬浮舱"
            >
              {dockLeft ? (
                <PanelLeftClose className="qdrop-collapse-icon h-3.5 w-3.5 shrink-0" />
              ) : (
                <PanelRightClose className="qdrop-collapse-icon h-3.5 w-3.5 shrink-0" />
              )}
              <span>收起</span>
            </button>
          </div>
        </div>

        {/* 中部：迷你 QR 或 磁性投递槽 + 真·可翻阅叠放卡组 */}
        <div className="relative flex min-h-0 flex-1 flex-col gap-2 overflow-hidden px-3.5 py-2.5">
          {/* 展开卡顶部内置轻量迷你条状反馈（1.8s 自动淡出） */}
          {miniToasts.length > 0 && (
            <div
              aria-live="polite"
              className="pointer-events-none absolute inset-x-3 top-2 z-30 flex flex-col gap-1"
            >
              {miniToasts.map((toast) => {
                const color =
                  toast.level === 'success'
                    ? 'var(--status-success)'
                    : toast.level === 'warning'
                      ? 'var(--status-warning)'
                      : toast.level === 'error'
                        ? 'var(--status-danger)'
                        : 'var(--text-brand)';
                const Icon =
                  toast.level === 'success'
                    ? CheckCircle2
                    : toast.level === 'warning'
                      ? AlertTriangle
                      : toast.level === 'error'
                        ? AlertCircle
                        : Info;
                return (
                  <div
                    key={toast.id}
                    className="animate-panel-in flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[11px] font-medium"
                    style={{
                      background: 'var(--bg-surface-solid)',
                      border: '1px solid var(--border-default)',
                      boxShadow: 'var(--shadow-md)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" style={{ color }} />
                    <span className="min-w-0 flex-1 truncate">{toast.title}</span>
                  </div>
                );
              })}
            </div>
          )}

          {miniQrOpen ? (
            <div className="animate-panel-in flex flex-1 flex-col items-center justify-center gap-2.5 text-center">
              <div className="brand-ring-frame">
                <div className="rounded-[18px] bg-white p-2.5">
                  <QRCodeSVG
                    value={state.qrUrl || state.serverUrl}
                    size={146}
                    level="M"
                    fgColor="#0F2136"
                    bgColor="#FFFFFF"
                  />
                </div>
              </div>
              <div
                className="w-full max-w-[248px] rounded-xl px-2.5 py-1.5"
                style={{
                  background: 'var(--bg-inset)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <p
                  data-testid="shelf-qr-copyable-url"
                  className="selectable-text font-mono-tabular no-scrollbar select-text cursor-text overflow-x-auto whitespace-nowrap text-[11px] leading-snug"
                  style={{ color: 'var(--text-secondary)' }}
                  title={state.qrUrl || state.serverUrl}
                >
                  {state.qrUrl || state.serverUrl}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyMiniUrl()}
                className="flex items-center gap-1 rounded-full px-3 py-1 text-[11px] font-medium transition-all duration-150 hover:bg-[var(--bg-surface-hover)] active:scale-95"
                style={{
                  background: miniUrlCopied
                    ? 'var(--status-success-bg)'
                    : 'var(--bg-surface)',
                  color: miniUrlCopied
                    ? 'var(--status-success)'
                    : 'var(--text-secondary)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                {miniUrlCopied ? (
                  <Check className="h-3 w-3" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                <span>{miniUrlCopied ? '已复制链接' : '复制链接'}</span>
              </button>
              <span
                className="text-[11px]"
                style={{ color: 'var(--text-tertiary)' }}
              >
                手机扫码即可秒速加入当前房间
              </span>
            </div>
          ) : (
            <>
              {/* 磁性文件投递槽（弹性占满上方剩余空间，不挤压底部固定卡组与底栏） */}
              <button
                type="button"
                onClick={() => void handlePickFiles()}
                className={`flex min-h-[84px] flex-1 flex-col items-center justify-center rounded-[20px] border border-dashed px-4 text-center transition-all duration-200 hover:scale-[1.006] active:scale-[0.99] ${
                  hasActiveTransfer ? 'py-1.5' : 'py-2.5'
                }`}
                style={{
                  borderColor: dragging
                    ? 'var(--brand-cyan)'
                    : 'var(--border-brand)',
                  background: dragging
                    ? 'var(--brand-gradient-soft)'
                    : 'var(--bg-inset)',
                }}
              >
                <div
                  className={`flex items-center justify-center text-white ${
                    hasActiveTransfer
                      ? 'mb-1 h-7.5 w-7.5 rounded-xl'
                      : 'mb-2 h-10 w-10 rounded-2xl'
                  }`}
                  style={{
                    background: 'var(--brand-gradient)',
                    boxShadow: 'var(--shadow-brand)',
                  }}
                >
                  <UploadCloud className={hasActiveTransfer ? 'h-4 w-4' : 'h-5 w-5'} />
                </div>
                <p
                  className={`font-semibold leading-tight ${
                    hasActiveTransfer ? 'text-[11.5px]' : 'text-[12.5px]'
                  }`}
                  style={{ color: 'var(--text-primary)' }}
                >
                  {dragging ? '松开即可轻盈投送' : '拖入文件到此处'}
                </p>
                <p
                  className={`mt-0.5 leading-tight ${
                    hasActiveTransfer ? 'text-[10px]' : 'text-[11px]'
                  }`}
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  {hasActiveTransfer
                    ? '或点击选择文件 / 图片 / 安装包'
                    : '或点击挑选本地文件 / 图片 / 安装包'}
                </p>
              </button>

              {/* 活跃传输流光进度条：独立订阅 external store，进度刷新不重绘悬浮舱 */}
              <ShelfActiveTransferBar />

              {/* 恒定高度 · 无限循环轮盘卡组（Infinite Circular Rolodex） */}
              <div
                ref={deckRef}
                data-testid="shelf-deck"
                className="relative shrink-0 pt-0.5 select-none"
                title={
                  totalDeckItems > 1
                    ? '滚轮、拖拽或点击后卡循环翻阅'
                    : undefined
                }
              >
                <div
                  data-testid="shelf-deck-header"
                  className="mb-1 flex h-[22px] items-center justify-between px-0.5"
                >
                  <span
                    className="font-mono-tabular text-[10.5px] font-medium leading-none"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    {totalDeckItems > 0
                      ? `最近内容 · ${safeDeckIndex + 1} / ${totalDeckItems}`
                      : '最近内容'}
                  </span>
                  {totalDeckItems > 1 && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => stepDeck(-1)}
                        className="flex h-5.5 w-5.5 items-center justify-center rounded-full border transition-all duration-150 hover:border-[var(--border-brand)] hover:bg-[var(--bg-surface-solid)] active:scale-92"
                        style={{
                          background: 'var(--bg-surface)',
                          borderColor: 'var(--border-subtle)',
                          color: 'var(--text-secondary)',
                        }}
                        title="上一条（循环翻阅）"
                        aria-label="上一条"
                      >
                        <ChevronLeft className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => stepDeck(1)}
                        className="flex h-5.5 w-5.5 items-center justify-center rounded-full border transition-all duration-150 hover:border-[var(--border-brand)] hover:bg-[var(--bg-surface-solid)] active:scale-92"
                        style={{
                          background: 'var(--bg-surface)',
                          borderColor: 'var(--border-subtle)',
                          color: 'var(--text-secondary)',
                        }}
                        title="下一条（循环翻阅）"
                        aria-label="下一条"
                      >
                        <ChevronRight className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                </div>

                {stackedEntries.length === 0 ? (
                  <div
                    data-testid="shelf-deck-stack"
                    className="flex h-[108px] flex-col items-center justify-center rounded-2xl text-center"
                    style={{
                      background: 'var(--bg-inset)',
                      color: 'var(--text-tertiary)',
                    }}
                  >
                    <Sparkles className="mb-1 h-4 w-4 opacity-60" />
                    <span className="text-[11px]">房间空空如也，随时准备接住灵感</span>
                  </div>
                ) : (
                  <div
                    data-testid="shelf-deck-stack"
                    className="relative"
                    style={{ height: 108, touchAction: 'none' }}
                    onPointerDown={handleDeckPointerDown}
                    onPointerMove={handleDeckPointerMove}
                    onPointerUp={handleDeckPointerEnd}
                    onPointerCancel={handleDeckPointerEnd}
                  >
                    {stackedEntries.map(({ item, depth, targetDeckIdx }) => {
                      const isTop = depth === 0;
                      const isHoveredBack = !isTop && hoveredBackDepth === depth;
                      const rotate =
                        depth === 0 ? 0 : depth === 1 ? -0.6 : 0.6;
                      const translateY =
                        depth === 0
                          ? 0
                          : depth === 1
                            ? isHoveredBack
                              ? -26
                              : -22
                            : isHoveredBack
                              ? -46
                              : -43;
                      const scale =
                        depth === 0 ? 1 : depth === 1 ? 0.96 : 0.92;
                      const topThumbUrl = isTop
                        ? resolveIslandThumb(state, item)
                        : null;
                      const showTopThumb =
                        isTop &&
                        topThumbUrl !== null &&
                        !failedStackThumbIds[item.id];
                      const topLocalPath = item.fileMeta?.localPath ?? null;
                      const displayName = item.fileMeta?.fileName ?? item.title;
                      const topTooltip = topLocalPath
                        ? '点击打开预览'
                        : item.textContent
                          ? '点击复制'
                          : '点击在主窗查看';
                      return (
                        <div
                          key={item.id}
                          role="button"
                          tabIndex={0}
                          data-deck-depth={depth}
                          title={
                            isTop
                              ? topTooltip
                              : `点击切换查看：${displayName}`
                          }
                          onMouseEnter={
                            !isTop ? () => setHoveredBackDepth(depth) : undefined
                          }
                          onMouseLeave={
                            !isTop
                              ? () =>
                                  setHoveredBackDepth((prev) =>
                                    prev === depth ? null : prev,
                                  )
                              : undefined
                          }
                          onClick={() => {
                            if (deckPointerDraggedRef.current) {
                              deckPointerDraggedRef.current = false;
                              return;
                            }
                            if (isTop) {
                              void handleTopCardClick(item);
                            } else {
                              jumpToDeckIndex(targetDeckIdx);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (
                              e.target === e.currentTarget &&
                              (e.key === 'Enter' || e.key === ' ')
                            ) {
                              e.preventDefault();
                              if (isTop) {
                                void handleTopCardClick(item);
                              } else {
                                jumpToDeckIndex(targetDeckIdx);
                              }
                            }
                          }}
                          className={`absolute inset-x-0 bottom-0 flex origin-top cursor-pointer rounded-[18px] border px-3 ${
                            isTop
                              ? 'items-center gap-2.5 py-2.5 border-[var(--border-default)] bg-[var(--bg-surface-solid)] hover:border-[var(--border-brand)] hover:bg-[var(--bg-surface-hover)] active:scale-[0.99]'
                              : 'items-start gap-1.5 pt-[3px] pb-1 border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-brand)] hover:bg-[var(--bg-surface-hover)]'
                          }`}
                          style={{
                            transform: `translateY(${translateY}px) rotate(${isHoveredBack ? 0 : rotate}deg) scale(${isHoveredBack ? scale + 0.015 : scale})`,
                            transition:
                              'transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease, border-color 150ms ease, box-shadow 200ms ease',
                            zIndex: 10 - depth,
                            boxShadow: isTop
                              ? 'var(--shadow-md), var(--inner-glow)'
                              : isHoveredBack
                                ? 'var(--shadow-md), var(--inner-glow)'
                                : 'var(--shadow-sm), var(--inner-glow)',
                            opacity: isTop
                              ? 1
                              : isHoveredBack
                                ? 0.98
                                : depth === 1
                                  ? 0.94
                                  : 0.86,
                            height: 62,
                          }}
                        >
                          {isTop ? (
                            <>
                              <div
                                className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-xl"
                                style={{
                                  background: 'var(--brand-gradient-soft)',
                                  color: 'var(--text-brand)',
                                }}
                              >
                                {showTopThumb && topThumbUrl ? (
                                  <img
                                    src={topThumbUrl}
                                    alt=""
                                    onError={() =>
                                      setFailedStackThumbIds((prev) => ({
                                        ...prev,
                                        [item.id]: true,
                                      }))
                                    }
                                    className="h-full w-full object-cover"
                                  />
                                ) : (
                                  miniIconFor(item)
                                )}
                              </div>
                              <div className="min-w-0 flex-1">
                                <p
                                  className="truncate text-[12px] font-medium"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {displayName}
                                </p>
                                <p
                                  className="font-mono-tabular text-[10px]"
                                  style={{ color: 'var(--text-tertiary)' }}
                                >
                                  {item.fileMeta
                                    ? formatBytes(item.fileMeta.sizeBytes)
                                    : '文本'}
                                  {' · '}
                                  {formatRelativeTime(item.createdAt)}
                                </p>
                              </div>
                              <div className="flex shrink-0 items-center gap-0.5">
                                {topLocalPath && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleOpenTopCardFile(topLocalPath);
                                      }}
                                      className="flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-[var(--bg-inset)]"
                                      style={{ color: 'var(--text-tertiary)' }}
                                      title="用系统默认程序打开"
                                      aria-label="用系统默认程序打开"
                                    >
                                      <ExternalLink className="h-3 w-3" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleRevealTopCard(topLocalPath);
                                      }}
                                      className="flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-[var(--bg-inset)]"
                                      style={{ color: 'var(--text-tertiary)' }}
                                      title="打开所在文件夹"
                                      aria-label="打开所在文件夹"
                                    >
                                      <FolderOpen className="h-3 w-3" />
                                    </button>
                                  </>
                                )}
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void showMainWindow();
                                  }}
                                  className="flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-[var(--bg-inset)]"
                                  style={{ color: 'var(--text-tertiary)' }}
                                  title="在主窗查看"
                                  aria-label="在主窗查看"
                                >
                                  <Maximize2 className="h-3 w-3" />
                                </button>
                              </div>
                            </>
                          ) : (
                            <div className="flex w-full min-w-0 items-center justify-between gap-2">
                              <span
                                className={`min-w-0 flex-1 truncate font-medium ${
                                  depth === 1
                                    ? 'text-[10.5px] leading-[16px]'
                                    : 'text-[10px] leading-[15px]'
                                }`}
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {displayName}
                              </span>
                              {depth === 1 && (
                                <span
                                  className="font-mono-tabular shrink-0 text-[9.5px] leading-[16px]"
                                  style={{ color: 'var(--text-tertiary)' }}
                                >
                                  {item.fileMeta
                                    ? formatBytes(item.fileMeta.sizeBytes)
                                    : '文本'}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}

          {/* 展开态底缘轻量撤回条（绝对定位，不撑破 340×440 高度、不挤压主内容） */}
          {undoBanner && (
            <div
              role="status"
              aria-live="polite"
              className="animate-panel-in pointer-events-auto absolute inset-x-3 bottom-2 z-30 flex items-center gap-1.5 rounded-2xl px-2.5 py-1.5"
              style={{
                background: 'var(--bg-surface-solid)',
                border: '1px solid var(--border-brand)',
                boxShadow: 'var(--shadow-md)',
              }}
            >
              <CheckCircle2
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--status-success)' }}
              />
              <span
                className="min-w-0 flex-1 truncate text-[11px] font-medium"
                style={{ color: 'var(--text-primary)' }}
                title={`已发送剪贴板：${undoBanner.title}`}
              >
                已发送剪贴板
              </span>
              <button
                type="button"
                disabled={undoBanner.busy}
                onClick={() => void handleUndoClipboard()}
                className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-semibold transition hover:opacity-90 active:scale-95 disabled:opacity-55"
                style={{
                  background: 'var(--brand-gradient-soft)',
                  color: 'var(--text-brand)',
                  border: '1px solid var(--border-brand)',
                }}
              >
                <Undo2 className="h-2.5 w-2.5 shrink-0" />
                <span>{undoBanner.busy ? '撤回中' : '撤回'}</span>
              </button>
              <button
                type="button"
                onClick={clearUndoBanner}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition hover:bg-[var(--bg-inset)]"
                style={{ color: 'var(--text-tertiary)' }}
                aria-label="关闭撤回提示"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>

        {/* 底部快捷操作栏 */}
        <div
          data-testid="shelf-footer"
          className="relative z-20 grid shrink-0 grid-cols-3 gap-1.5 border-t p-2.5"
          style={{
            borderColor: 'var(--border-subtle)',
            background: 'var(--bg-surface-solid)',
          }}
        >
          <button
            type="button"
            onClick={() => void handlePushClipboard()}
            className="flex h-8 items-center justify-center gap-1 whitespace-nowrap rounded-full px-1.5 text-[11px] font-medium transition hover:bg-[var(--bg-inset)] active:scale-95"
            style={{ color: 'var(--text-secondary)' }}
            title="读取并立即发送系统剪贴板中的文本、截图或文件（可撤回）"
            aria-label="发剪贴板"
          >
            <ClipboardPaste className="h-3.5 w-3.5 shrink-0" />
            <span>发剪贴板</span>
          </button>
          <button
            type="button"
            onClick={() => void handlePickFiles()}
            className="flex h-8 items-center justify-center gap-1 whitespace-nowrap rounded-full px-1.5 text-[11px] font-semibold text-white transition active:scale-95"
            style={{
              background: 'var(--brand-gradient)',
              boxShadow: 'var(--shadow-brand)',
            }}
          >
            <Paperclip className="h-3.5 w-3.5 shrink-0" />
            <span>选文件</span>
          </button>
          <button
            type="button"
            onClick={() => setMiniQrOpen((v) => !v)}
            className="flex h-8 items-center justify-center gap-1 whitespace-nowrap rounded-full px-1.5 text-[11px] font-medium transition hover:bg-[var(--bg-inset)] active:scale-95"
            style={{
              color: miniQrOpen ? 'var(--text-brand)' : 'var(--text-secondary)',
            }}
          >
            <QrCode className="h-3.5 w-3.5 shrink-0" />
            <span>二维码</span>
          </button>
        </div>
      </div>

      {!inTauri && (
        <button
          type="button"
          onClick={() => {
            void applyMode('collapsed', false).then(() => {
              handleTestIsland();
            });
          }}
          className="glass-pill flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium transition hover:scale-105 active:scale-95"
          style={{ color: 'var(--text-brand)' }}
        >
          <Sparkles className="h-3.5 w-3.5" />
          <span>测试灵动岛</span>
        </button>
      )}
    </div>
  );
}

function ShelfActiveTransferBar() {
  const activeTransfer = usePrimaryActiveTransfer();
  if (!activeTransfer) return null;

  return (
    <div className="glass-card shrink-0 rounded-2xl px-2.5 py-1.5">
      <div className="flex items-center justify-between gap-2 text-[11px] leading-[15px]">
        <span
          className="truncate font-medium"
          style={{ color: 'var(--text-primary)' }}
        >
          {activeTransfer.fileName}
        </span>
        <span
          className="font-mono-tabular shrink-0 font-semibold"
          style={{ color: 'var(--text-brand)' }}
        >
          {activeTransfer.progressPercent.toFixed(0)}%
        </span>
      </div>
      <div
        className="mt-1 h-1.5 overflow-hidden rounded-full"
        style={{ background: 'var(--bg-inset)' }}
      >
        <div
          className="brand-bg animate-shimmer h-full rounded-full transition-all duration-200"
          style={{
            width: `${Math.min(100, Math.max(5, activeTransfer.progressPercent))}%`,
          }}
        />
      </div>
    </div>
  );
}
