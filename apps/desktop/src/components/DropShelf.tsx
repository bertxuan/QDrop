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
  beginShelfYDrag,
  copyTextToClipboard,
  dragShelfY,
  endShelfYDrag,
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
  getItemDisplayLabel,
  resolveMediaUrl,
} from '../utils/format';
import { playTabTick } from '../utils/sound';
import {
  COPY_SHORTCUT_LABEL,
  OPEN_FOLDER_LABEL,
  REVEAL_FILE_LABEL,
} from '../utils/platform';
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
  kind: ItemKind | 'clipboard' | 'pulse';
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

function miniIconFor(item: RoomItem) {
  if (item.kind === 'image') return <ImageIcon className="h-3.5 w-3.5" />;
  if (item.kind === 'package') return <Package className="h-3.5 w-3.5" />;
  return <FileText className="h-3.5 w-3.5" />;
}

function islandIconFor(kind: ItemKind | 'clipboard' | 'pulse') {
  if (kind === 'pulse') return <Sparkles className="h-4 w-4" />;
  if (kind === 'clipboard') return <ClipboardPaste className="h-4 w-4" />;
  if (kind === 'image') return <ImageIcon className="h-4 w-4" />;
  if (kind === 'package') return <Package className="h-4 w-4" />;
  if (kind === 'link') return <Link2 className="h-4 w-4" />;
  return <FileText className="h-4 w-4" />;
}

function resolveItemSubtitle(item: RoomItem): string {
  return getItemDisplayLabel(item);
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
    subtitle:
      ev.fileName ||
      (matched ? getItemDisplayLabel(matched) : '传输任务'),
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

/**
 * 边缘磁吸悬浮舱（三态：`collapsed` 贴边胶囊 / `island` 无焦点灵动岛 / `expanded` 完整投递卡片）。
 * 关键工程不变量：
 * - 空闲时预挂载展开面板 DOM 并预解码 Logo 与顶部缩略图；从收起态展开时先完成宿主窗口扩尺并等待
 *   WebView 视口到位后再触发纯 GPU 过渡，消除首击卡顿与闪终态；
 * - 收到隐藏态下的新消息时以 `temporary_peek` 临时探出灵动岛，悬停暂停倒计时、离开恢复收起；
 * - 底部「无限循环轮盘卡组」使用触控板滚轮累计阈值（44px / 120ms 窗口复位 + 280ms 冷却）避免惯性连翻，
 *   并通过 `deckPointerDraggedRef` 隔离纵向拖拽翻卡与普通点击打开；
 * - `ShelfActiveTransferBar` 独立订阅 `transferStore`，高频进度不重绘整颗悬浮舱。
 */
export function DropShelf({ state, onToast }: DropShelfProps) {
  const [mode, setMode] = useState<ShelfMode>(() =>
    state.shelf.expanded ? 'expanded' : 'collapsed',
  );
  const [expandedPreloaded, setExpandedPreloaded] = useState<boolean>(
    () => state.shelf.expanded,
  );
  const [expandedVisualOpen, setExpandedVisualOpen] = useState<boolean>(
    () => state.shelf.expanded,
  );
  const [hideCollapsedDuringExpand, setHideCollapsedDuringExpand] = useState(false);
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
  const [edgeDragging, setEdgeDragging] = useState(false);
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
  const wheelDeltaAccRef = useRef(0);
  const lastWheelEventTsRef = useRef(0);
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
  const islandTriggeredIdsRef = useRef<Set<string>>(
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
  const expandingPendingRef = useRef(false);
  const expandedVisualOpenRef = useRef(expandedVisualOpen);
  expandedVisualOpenRef.current = expandedVisualOpen;

  // 贴边垂直拖拽控制器状态（左缘仅沿左缘上下滑动，右缘同理，拖拽自动抑制展开点击）
  const edgeDragSessionIdRef = useRef(0);
  const edgeDragPointerIdRef = useRef<number | null>(null);
  const edgeDragDownScreenXRef = useRef<number | null>(null);
  const edgeDragDownScreenYRef = useRef<number | null>(null);
  const edgeDragOriginScreenYRef = useRef<number | null>(null);
  const edgeDragActiveRef = useRef(false);
  const edgeDragSuppressClickOnEndRef = useRef(false);
  const edgeDragBeginPromiseRef = useRef<Promise<void> | null>(null);
  const edgeDragInFlightPromiseRef = useRef<Promise<void> | null>(null);
  const edgeDragPendingDeltaRef = useRef<number | null>(null);
  const edgeDragRafRef = useRef<number | null>(null);
  const edgeDragTargetRef = useRef<HTMLElement | null>(null);
  const edgeDragWindowListenersRef = useRef<{
    move: (e: PointerEvent) => void;
    up: (e: PointerEvent) => void;
    cancel: (e: PointerEvent) => void;
    blur: () => void;
  } | null>(null);
  const expandedPanelRef = useRef<HTMLDivElement | null>(null);
  const suppressHandleClickRef = useRef(false);
  const suppressHandleClickTimerRef = useRef<number | null>(null);

  const detachEdgeDragWindowListeners = useCallback(() => {
    if (edgeDragWindowListenersRef.current) {
      window.removeEventListener('pointermove', edgeDragWindowListenersRef.current.move);
      window.removeEventListener('pointerup', edgeDragWindowListenersRef.current.up);
      window.removeEventListener('pointercancel', edgeDragWindowListenersRef.current.cancel);
      window.removeEventListener('blur', edgeDragWindowListenersRef.current.blur);
      edgeDragWindowListenersRef.current = null;
    }
  }, []);

  const resetEdgeDragLocalState = useCallback(() => {
    const activePointerId = edgeDragPointerIdRef.current;
    const captureTarget = edgeDragTargetRef.current;
    detachEdgeDragWindowListeners();
    edgeDragTargetRef.current = null;
    edgeDragSessionIdRef.current += 1;
    edgeDragPointerIdRef.current = null;
    edgeDragDownScreenXRef.current = null;
    edgeDragDownScreenYRef.current = null;
    edgeDragOriginScreenYRef.current = null;
    edgeDragPendingDeltaRef.current = null;
    edgeDragActiveRef.current = false;
    edgeDragSuppressClickOnEndRef.current = false;
    edgeDragBeginPromiseRef.current = null;
    if (edgeDragRafRef.current !== null) {
      window.cancelAnimationFrame(edgeDragRafRef.current);
      edgeDragRafRef.current = null;
    }
    if (activePointerId !== null && captureTarget) {
      try {
        if (captureTarget.hasPointerCapture(activePointerId)) {
          captureTarget.releasePointerCapture(activePointerId);
        }
      } catch {
        // 忽略释放指针捕获异常
      }
    }
    setEdgeDragging(false);
  }, [detachEdgeDragWindowListeners]);

  const flushEdgeDrag = useCallback(() => {
    edgeDragRafRef.current = null;
    if (
      !edgeDragActiveRef.current ||
      edgeDragInFlightPromiseRef.current !== null ||
      edgeDragPendingDeltaRef.current === null
    ) {
      return;
    }
    const sessionId = edgeDragSessionIdRef.current;
    const nextDelta = edgeDragPendingDeltaRef.current;
    edgeDragPendingDeltaRef.current = null;
    const beginP = edgeDragBeginPromiseRef.current ?? Promise.resolve();
    const stepP = beginP
      .then(() => {
        if (edgeDragSessionIdRef.current !== sessionId) return;
        return dragShelfY(nextDelta);
      })
      .catch(() => {
        // 忽略单帧拖拽定位失败
      })
      .finally(() => {
        if (edgeDragInFlightPromiseRef.current === stepP) {
          edgeDragInFlightPromiseRef.current = null;
        }
        if (
          edgeDragSessionIdRef.current === sessionId &&
          edgeDragActiveRef.current &&
          edgeDragPendingDeltaRef.current !== null &&
          edgeDragRafRef.current === null
        ) {
          edgeDragRafRef.current = window.requestAnimationFrame(flushEdgeDrag);
        }
      });
    edgeDragInFlightPromiseRef.current = stepP;
  }, []);

  const processEdgeDragMove = useCallback(
    (pointerId: number, screenX: number, screenY: number) => {
      if (
        edgeDragPointerIdRef.current !== pointerId ||
        edgeDragDownScreenXRef.current === null ||
        edgeDragDownScreenYRef.current === null
      ) {
        return;
      }
      if (!edgeDragActiveRef.current) {
        const moveDist = Math.hypot(
          screenX - edgeDragDownScreenXRef.current,
          screenY - edgeDragDownScreenYRef.current,
        );
        if (moveDist < 6) {
          return;
        }
        const captureTarget = edgeDragTargetRef.current;
        if (captureTarget) {
          try {
            captureTarget.setPointerCapture(pointerId);
          } catch {
            // 忽略指针捕获异常
          }
        }
        const sessionId = ++edgeDragSessionIdRef.current;
        edgeDragActiveRef.current = true;
        edgeDragOriginScreenYRef.current = screenY;
        setEdgeDragging(true);
        if (edgeDragSuppressClickOnEndRef.current) {
          suppressHandleClickRef.current = true;
        }
        edgeDragBeginPromiseRef.current = beginShelfYDrag()
          .then(() => {
            if (
              edgeDragSessionIdRef.current !== sessionId &&
              !edgeDragActiveRef.current
            ) {
              void endShelfYDrag().catch(() => {
                // 忽略会话取消后残留拖拽清理失败
              });
            }
          })
          .catch(() => {
            // 忽略预览或窗口未就绪时的起点记录异常
          });
      }
      const originY =
        edgeDragOriginScreenYRef.current ?? edgeDragDownScreenYRef.current;
      edgeDragPendingDeltaRef.current = screenY - originY;
      if (
        edgeDragRafRef.current === null &&
        edgeDragInFlightPromiseRef.current === null
      ) {
        edgeDragRafRef.current = window.requestAnimationFrame(flushEdgeDrag);
      }
    },
    [flushEdgeDrag],
  );

  const finishEdgeDrag = useCallback(
    (pointerId: number, currentTarget?: HTMLElement | null) => {
      if (edgeDragPointerIdRef.current !== pointerId) return;
      const captureTarget = currentTarget ?? edgeDragTargetRef.current;
      detachEdgeDragWindowListeners();
      edgeDragTargetRef.current = null;
      const sessionId = edgeDragSessionIdRef.current;
      const finalPendingDelta = edgeDragPendingDeltaRef.current;
      edgeDragPointerIdRef.current = null;
      edgeDragDownScreenXRef.current = null;
      edgeDragDownScreenYRef.current = null;
      edgeDragOriginScreenYRef.current = null;
      edgeDragPendingDeltaRef.current = null;
      if (edgeDragRafRef.current !== null) {
        window.cancelAnimationFrame(edgeDragRafRef.current);
        edgeDragRafRef.current = null;
      }
      const wasDragging = edgeDragActiveRef.current;
      const shouldSuppressClick = edgeDragSuppressClickOnEndRef.current;
      edgeDragActiveRef.current = false;
      edgeDragSuppressClickOnEndRef.current = false;
      if (captureTarget) {
        try {
          if (captureTarget.hasPointerCapture(pointerId)) {
            captureTarget.releasePointerCapture(pointerId);
          }
        } catch {
          // 忽略释放指针捕获异常
        }
      }
      if (!wasDragging) return;

      setEdgeDragging(false);
      if (shouldSuppressClick) {
        suppressHandleClickRef.current = true;
        if (suppressHandleClickTimerRef.current !== null) {
          window.clearTimeout(suppressHandleClickTimerRef.current);
        }
        suppressHandleClickTimerRef.current = window.setTimeout(() => {
          suppressHandleClickRef.current = false;
          suppressHandleClickTimerRef.current = null;
        }, 0);
      }
      const beginP = edgeDragBeginPromiseRef.current;
      const inFlightP = edgeDragInFlightPromiseRef.current;
      edgeDragBeginPromiseRef.current = null;
      void Promise.allSettled([
        beginP ?? Promise.resolve(),
        inFlightP ?? Promise.resolve(),
      ]).then(async () => {
        if (edgeDragSessionIdRef.current !== sessionId) return;
        if (finalPendingDelta !== null) {
          try {
            await dragShelfY(finalPendingDelta);
          } catch {
            // 忽略短促快拖终态补发失败
          }
          if (edgeDragSessionIdRef.current !== sessionId) return;
        }
        try {
          await endShelfYDrag();
        } catch {
          // 忽略持久化失败
        }
      });
    },
    [detachEdgeDragWindowListeners],
  );

  const handleEdgeDragPointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
        finishEdgeDrag(e.pointerId, e.currentTarget);
        return;
      }
      processEdgeDragMove(e.pointerId, e.screenX, e.screenY);
    },
    [finishEdgeDrag, processEdgeDragMove],
  );

  const handleEdgeDragPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, ignoreButtons: boolean) => {
      if (!inTauri) return;
      if (e.pointerType === 'mouse' && (e.button !== 0 || e.ctrlKey)) return;
      if (ignoreButtons) {
        const targetEl = e.target as HTMLElement | null;
        if (targetEl?.closest('button')) return;
      }
      if (suppressHandleClickTimerRef.current !== null) {
        window.clearTimeout(suppressHandleClickTimerRef.current);
        suppressHandleClickTimerRef.current = null;
      }
      detachEdgeDragWindowListeners();
      suppressHandleClickRef.current = false;
      edgeDragTargetRef.current = e.currentTarget;
      edgeDragPointerIdRef.current = e.pointerId;
      edgeDragDownScreenXRef.current = e.screenX;
      edgeDragDownScreenYRef.current = e.screenY;
      edgeDragOriginScreenYRef.current = null;
      edgeDragActiveRef.current = false;
      edgeDragSuppressClickOnEndRef.current = !ignoreButtons;
      edgeDragPendingDeltaRef.current = null;
      const onWinMove = (ev: PointerEvent) => {
        if (ev.pointerType === 'mouse' && (ev.buttons & 1) === 0) {
          finishEdgeDrag(ev.pointerId);
          return;
        }
        processEdgeDragMove(ev.pointerId, ev.screenX, ev.screenY);
      };
      const onWinEnd = (ev: PointerEvent) => {
        finishEdgeDrag(ev.pointerId);
      };
      const onWinBlur = () => {
        if (edgeDragPointerIdRef.current !== null) {
          finishEdgeDrag(edgeDragPointerIdRef.current);
        } else {
          resetEdgeDragLocalState();
        }
      };
      edgeDragWindowListenersRef.current = {
        move: onWinMove,
        up: onWinEnd,
        cancel: onWinEnd,
        blur: onWinBlur,
      };
      window.addEventListener('pointermove', onWinMove);
      window.addEventListener('pointerup', onWinEnd);
      window.addEventListener('pointercancel', onWinEnd);
      window.addEventListener('blur', onWinBlur);
    },
    [
      detachEdgeDragWindowListeners,
      finishEdgeDrag,
      inTauri,
      processEdgeDragMove,
      resetEdgeDragLocalState,
    ],
  );

  // 收起过渡（150ms）期间主动失焦，兼容不支持 inert 的旧版 macOS WKWebView
  useEffect(() => {
    if (expandedVisualOpen) return;
    const panel = expandedPanelRef.current;
    const activeEl = document.activeElement;
    if (panel && activeEl instanceof HTMLElement && panel.contains(activeEl)) {
      activeEl.blur();
    }
  }, [expandedVisualOpen]);

  // 空闲预挂载展开态面板 DOM 并预解码 Logo / 顶层缩略图，避免首次点击展开时冷挂载卡顿
  useEffect(() => {
    let cancelled = false;
    const prewarmImages = () => {
      if (typeof Image === 'undefined') return;
      const urls: string[] = ['/qdrop-icon.png'];
      for (const item of stateRef.current.items.slice(0, 3)) {
        const thumb = resolveIslandThumb(stateRef.current, item);
        if (thumb) urls.push(thumb);
      }
      for (const url of urls) {
        const img = new Image();
        img.src = url;
        if (typeof img.decode === 'function') {
          void img.decode().catch(() => {});
        }
      }
    };

    const tid = window.setTimeout(() => {
      if (cancelled) return;
      setExpandedPreloaded(true);
      prewarmImages();
    }, 100);

    return () => {
      cancelled = true;
      window.clearTimeout(tid);
    };
  }, []);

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
      if (
        next === 'expanded' &&
        (modeRef.current === 'expanded' || expandingPendingRef.current)
      ) {
        return;
      }
      const reqId = ++modeReqIdRef.current;
      resetEdgeDragLocalState();
      if (next !== 'island') {
        islandHoveringRef.current = false;
        clearIslandTimer();
        clearDemoProgress();
      }
      if (next !== 'expanded') {
        expandingPendingRef.current = false;
        setHideCollapsedDuringExpand(false);
        setMiniQrOpen(false);
      } else {
        markAllRead();
      }

      // 扩大 OS 窗口（collapsed/island -> expanded）：
      // 展开面板已在后台以 324×424 预加载并处于 opacity:0 + 贴边位移状态；
      // 先隐藏收起胶囊并完成宿主窗口扩尺 → 等待 WebView 视口达到 368×468 后再平滑触发 GPU 过渡，
      // 彻底根治首击卡顿与闪一下终态再播动画的问题。
      if (next === 'expanded' && modeRef.current !== 'expanded') {
        expandingPendingRef.current = true;
        setExpandedPreloaded(true);
        setHideCollapsedDuringExpand(true);
        try {
          await setShelfMode(next, temporaryPeek);
        } catch {
          // 忽略预览模式窗口缩放错误
        }
        if (modeReqIdRef.current !== reqId) return;
        await new Promise<void>((resolve) => {
          let left = 6;
          const step = () => {
            if (!inTauri || window.innerWidth >= 300 || left <= 0) {
              // 再空等 1 帧，确保扩尺后的 WebView2 合成器已提交透明底帧
              window.requestAnimationFrame(() => resolve());
              return;
            }
            left -= 1;
            window.requestAnimationFrame(step);
          };
          window.requestAnimationFrame(step);
        });
        if (modeReqIdRef.current !== reqId) return;
        expandingPendingRef.current = false;
        setMode('expanded');
        modeRef.current = 'expanded';
        setExpandedVisualOpen(true);
        return;
      }

      // 展开态主动收起：先优雅缩回边缘（150ms），再缩小 OS 窗口并显现贴边胶囊
      if (
        next === 'collapsed' &&
        !temporaryPeek &&
        expandedVisualOpenRef.current
      ) {
        setExpandedVisualOpen(false);
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, 150);
        });
        if (modeReqIdRef.current !== reqId) return;
        setHideCollapsedDuringExpand(false);
        setMode('collapsed');
        modeRef.current = 'collapsed';
        try {
          await setShelfMode('collapsed', false);
        } catch {
          // 忽略预览模式窗口缩放错误
        }
        return;
      }

      // 临时 peek 收起隐藏时先通知宿主隐藏 OS 窗口，避免切 DOM 后闪 1~2 帧胶囊残影
      if (next === 'collapsed' && temporaryPeek) {
        setExpandedVisualOpen(false);
        setHideCollapsedDuringExpand(false);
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

      setHideCollapsedDuringExpand(false);
      setExpandedVisualOpen(next === 'expanded');
      setMode(next);
      modeRef.current = next;
      try {
        await setShelfMode(next, temporaryPeek);
      } catch {
        // 忽略预览模式窗口缩放错误
      }
    },
    [clearDemoProgress, clearIslandTimer, inTauri, markAllRead, resetEdgeDragLocalState],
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
      if (modeRef.current === 'expanded' || expandingPendingRef.current) return;
      const wasIsland = modeRef.current === 'island';
      const temporaryPeek = !stateRef.current.shelf.visible;

      setThumbFailed(false);
      setIslandPayload(payload);
      islandPayloadRef.current = payload;
      setPlaneKey((k) => k + 1);

      if (!wasIsland) {
        resetEdgeDragLocalState();
        islandHoveringRef.current = false;
        const reqId = ++modeReqIdRef.current;
        void setShelfMode('island', temporaryPeek)
          .catch(() => {
            // 忽略预览环境调用失败
          })
          .then(() => {
            if (modeReqIdRef.current !== reqId || modeRef.current === 'expanded') {
              return;
            }
            let left = 6;
            const step = () => {
              if (modeReqIdRef.current !== reqId || modeRef.current === 'expanded') {
                return;
              }
              if (!inTauri || window.innerWidth >= 280 || left <= 0) {
                setMode('island');
                modeRef.current = 'island';
                return;
              }
              left -= 1;
              window.requestAnimationFrame(step);
            };
            window.requestAnimationFrame(step);
          });
      }

      if (autoHideDelayMs === null) {
        clearIslandTimer();
      } else if (!islandHoveringRef.current) {
        scheduleIslandHide(autoHideDelayMs);
      }
    },
    [clearIslandTimer, inTauri, resetEdgeDragLocalState, scheduleIslandHide],
  );

  // 与宿主窗口同步展开/收起状态，但不打断正在展示的灵动岛或正在扩尺中的展开流程
  useEffect(() => {
    if (state.shelf.expanded) {
      if (expandingPendingRef.current) return;
      if (modeRef.current !== 'expanded') {
        resetEdgeDragLocalState();
        islandHoveringRef.current = false;
        clearIslandTimer();
        setExpandedPreloaded(true);
        setHideCollapsedDuringExpand(true);
        setMode('expanded');
        modeRef.current = 'expanded';
        window.requestAnimationFrame(() => {
          if (modeRef.current === 'expanded') {
            setExpandedVisualOpen(true);
          }
        });
      }
      markAllRead();
    } else if (modeRef.current === 'expanded' || expandingPendingRef.current) {
      resetEdgeDragLocalState();
      modeReqIdRef.current += 1;
      expandingPendingRef.current = false;
      islandHoveringRef.current = false;
      setExpandedVisualOpen(false);
      setHideCollapsedDuringExpand(false);
      setMode('collapsed');
      modeRef.current = 'collapsed';
      setMiniQrOpen(false);
    }
  }, [clearIslandTimer, markAllRead, resetEdgeDragLocalState, state.shelf.expanded]);

  // 同步已读集合与未读角标（首次加载已全部记为已读，清空房间自动归零）
  useEffect(() => {
    if (state.items.length === 0) {
      readItemIdsRef.current.clear();
      seenItemIdsRef.current.clear();
      islandTriggeredIdsRef.current.clear();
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
        if (!seenItemIdsRef.current.has(ev.payload.id)) {
          seenItemIdsRef.current.add(ev.payload.id);
          if (modeRef.current === 'expanded') {
            readItemIdsRef.current.add(ev.payload.id);
            setUnreadCount(0);
          } else if (!readItemIdsRef.current.has(ev.payload.id)) {
            setUnreadCount((c) => c + 1);
          }
        }
        if (islandTriggeredIdsRef.current.has(ev.payload.id)) return;
        islandTriggeredIdsRef.current.add(ev.payload.id);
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
      } else if (ev.type === 'pulseWave') {
        if (ev.payload.targetClientId !== 'host') return;
        if (modeRef.current === 'expanded') return;
        const sender = ev.payload.senderName?.trim() || '局域网电脑';
        const itemTitle = ev.payload.itemTitle?.trim() || null;
        triggerIsland(
          {
            id: `pulse_${ev.payload.sentAt}_${Math.random().toString(36).slice(2, 6)}`,
            phase: 'received',
            actionLabel: '收到星轨光波',
            subtitle: itemTitle ? `${sender} · ${itemTitle}` : sender,
            kind: 'pulse',
            progress: 100,
            thumbUrl: null,
            itemId: ev.payload.itemId ?? undefined,
          },
          ISLAND_ITEM_DURATION_MS,
        );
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
      if (edgeDragRafRef.current !== null) {
        window.cancelAnimationFrame(edgeDragRafRef.current);
      }
      if (suppressHandleClickTimerRef.current !== null) {
        window.clearTimeout(suppressHandleClickTimerRef.current);
      }
      detachEdgeDragWindowListeners();
      edgeDragTargetRef.current = null;
      if (deckWindowListenersRef.current) {
        window.removeEventListener('pointerup', deckWindowListenersRef.current.up);
        window.removeEventListener('pointercancel', deckWindowListenersRef.current.cancel);
        deckWindowListenersRef.current = null;
      }
    };
  }, [clearDemoProgress, clearIslandTimer, detachEdgeDragWindowListeners]);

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
      notify('warning', '复制失败', `请手动框选链接后按 ${COPY_SHORTCUT_LABEL} 复制`);
    }
  };

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void subscribeFileDragDrop({
      onDragState: (active) => {
        setDragging(active);
        if (active && modeRef.current !== 'expanded' && !expandingPendingRef.current) {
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
      const preview = getItemDisplayLabel(item, 22);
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
      const firstItem = stateRef.current.items[0];
      triggerIsland(
        {
          id: `demo_sent_${Date.now()}`,
          phase: 'sent',
          actionLabel: '已飞传至手机',
          subtitle:
            firstImage?.fileMeta?.fileName ??
            (firstItem ? getItemDisplayLabel(firstItem) : 'QDrop_设计稿终版.fig'),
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
      notify('error', `${OPEN_FOLDER_LABEL}失败`, String(err));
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
    if (e.pointerType === 'mouse' && (e.button !== 0 || e.ctrlKey)) return;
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

  // 触控板/滚轮惯性防连翻：120ms 静默复位累计值，单次翻卡后冷却 280ms，累计阈值 44px 触发一格
  deckWheelHandlerRef.current = (e: WheelEvent) => {
    if (totalDeckItems <= 1) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (e.deltaY === 0) return;
    e.preventDefault();
    const now = performance.now();
    if (now - lastWheelEventTsRef.current > 120) {
      wheelDeltaAccRef.current = 0;
    }
    lastWheelEventTsRef.current = now;
    if (now - lastWheelFlipAtRef.current < 280) {
      return;
    }
    if (
      wheelDeltaAccRef.current !== 0 &&
      Math.sign(e.deltaY) !== Math.sign(wheelDeltaAccRef.current)
    ) {
      wheelDeltaAccRef.current = 0;
    }
    wheelDeltaAccRef.current += e.deltaY;
    if (Math.abs(wheelDeltaAccRef.current) >= 44) {
      const dir = wheelDeltaAccRef.current > 0 ? 1 : -1;
      wheelDeltaAccRef.current = 0;
      lastWheelFlipAtRef.current = now;
      stepDeck(dir);
    }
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
  }, [expandedPreloaded, mode, miniQrOpen]);

  const pct = islandPayload ? Math.min(100, Math.max(0, islandPayload.progress)) : 0;
  const dashOffset = RING_CIRCUMFERENCE * (1 - pct / 100);
  const isIslandDone = islandPayload?.phase === 'done';
  const isIslandError = islandPayload?.phase === 'error';
  const ringGradId = isIslandDone
    ? 'qdrop-island-ring-done'
    : isIslandError
      ? 'qdrop-island-ring-err'
      : 'qdrop-island-ring-brand';
  const islandPrimaryTitle = islandPayload?.localPath
    ? '点击直接打开预览'
    : islandPayload?.textContent
      ? '点击复制文本'
      : '点击展开 QDrop 悬浮投送舱';

  return (
    <div
      className={`relative h-full w-full overflow-hidden ${
        inTauri ? '' : 'min-h-screen'
      }`}
      style={{ background: 'transparent' }}
    >
      {/* ==================== 1. 灵动岛态：Apple Dynamic Island × 青蓝水滴 ==================== */}
      {mode === 'island' && islandPayload && !hideCollapsedDuringExpand && (
        <div
          className={`relative flex h-full w-full items-center ${
            inTauri
              ? dockLeft
                ? 'justify-start px-[22px] py-[23px]'
                : 'justify-end px-[22px] py-[23px]'
              : 'min-h-screen flex-col justify-center gap-4 px-4'
          }`}
          style={{ background: 'transparent' }}
        >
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
              isIslandDone
                ? 'qdrop-island-surface-done'
                : isIslandError
                  ? 'qdrop-island-surface-error'
                  : ''
            } ${dockLeft ? 'qdrop-island-pop-left' : 'qdrop-island-pop-right'}`}
          >
            {/* 主体可点击区：左侧缩略图/图标 + 中部标题 */}
            <button
              type="button"
              onClick={(e) => {
                if (e.button !== 0 || e.ctrlKey) return;
                void handleIslandPrimaryClick();
              }}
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
                    color: isIslandDone
                      ? 'var(--status-success)'
                      : isIslandError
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
                    className={`font-mono-tabular inline-flex max-w-full items-center rounded-full px-2 py-[2px] text-[10.5px] font-semibold leading-snug ${
                      isIslandDone
                        ? 'qdrop-island-chip-done'
                        : isIslandError
                          ? 'qdrop-island-chip-error'
                          : 'qdrop-island-chip'
                    }`}
                  >
                    <span className="min-w-0 truncate">{islandPayload.actionLabel}</span>
                  </span>
                </div>
                <p
                  className="mt-1 truncate text-[12px] font-medium leading-snug"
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
                if (e.button !== 0 || e.ctrlKey) return;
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
      )}

      {/* ==================== 2. 收起态：贴边青蓝呼吸微光胶囊条 ==================== */}
      {mode === 'collapsed' && !hideCollapsedDuringExpand && (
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
          <button
            type="button"
            onPointerDown={(e) => handleEdgeDragPointerDown(e, false)}
            onPointerMove={handleEdgeDragPointerMove}
            onPointerUp={(e) => finishEdgeDrag(e.pointerId, e.currentTarget)}
            onPointerCancel={(e) => finishEdgeDrag(e.pointerId, e.currentTarget)}
            onLostPointerCapture={(e) => finishEdgeDrag(e.pointerId)}
            onClick={(e) => {
              if (e.button !== 0 || e.ctrlKey) return;
              if (suppressHandleClickRef.current) {
                suppressHandleClickRef.current = false;
                return;
              }
              void applyMode('expanded', false);
            }}
            className={`animate-capsule-breathe qdrop-shelf-handle touch-none select-none ${
              pauseCapsuleBreathe ? 'capsule-breathe-paused' : ''
            } ${
              dockLeft ? 'qdrop-shelf-handle-left' : 'qdrop-shelf-handle-right'
            } ${
              edgeDragging ? 'qdrop-shelf-handle-dragging cursor-ns-resize' : 'cursor-pointer'
            } group relative flex h-[60px] w-11 items-center justify-center gap-0.5 border border-white/25 text-white ${
              inTauri
                ? dockLeft
                  ? 'rounded-r-full rounded-l-md pl-0.5 pr-1'
                  : 'rounded-l-full rounded-r-md pl-1 pr-0.5'
                : 'rounded-full'
            }`}
            style={{
              background: 'var(--brand-gradient)',
            }}
            title="点击展开 · 沿屏幕边缘上下拖动调整位置"
            aria-label="点击展开或沿屏幕边缘上下拖动 QDrop 悬浮舱"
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
      )}

      {/* ==================== 3. 展开态：预加载保活 + 纯 GPU 弹簧过渡（零首击卡顿、零闪终态） ==================== */}
      {(expandedPreloaded || mode === 'expanded') && (
        <div
          ref={expandedPanelRef}
          className={`fixed inset-0 flex items-center justify-center ${
            inTauri ? '' : 'flex-col gap-3'
          } ${expandedVisualOpen ? '' : 'pointer-events-none'}`}
          style={{ background: 'transparent' }}
          aria-hidden={!expandedVisualOpen}
          inert={!expandedVisualOpen}
        >
          <div
            className={`qdrop-shelf-shell qdrop-shelf-panel-transition flex h-[424px] w-[324px] shrink-0 flex-col overflow-hidden rounded-[26px] ${
              expandedVisualOpen
                ? 'qdrop-shelf-panel-open'
                : dockLeft
                  ? 'qdrop-shelf-panel-closed-left'
                  : 'qdrop-shelf-panel-closed-right'
            } ${dragging ? 'animate-drop-glow' : ''}`}
          >
        {/* 顶部控制栏（仅沿停靠侧屏幕边缘上下拖动，不脱离贴边） */}
        <div
          onPointerDown={(e) => handleEdgeDragPointerDown(e, true)}
          onPointerMove={handleEdgeDragPointerMove}
          onPointerUp={(e) => finishEdgeDrag(e.pointerId, e.currentTarget)}
          onPointerCancel={(e) => finishEdgeDrag(e.pointerId, e.currentTarget)}
          onLostPointerCapture={(e) => finishEdgeDrag(e.pointerId)}
          title={inTauri ? '沿屏幕边缘上下拖动调整位置' : undefined}
          className={`flex h-11 shrink-0 touch-none select-none items-center justify-between gap-2 border-b px-3 ${
            inTauri ? 'cursor-ns-resize' : ''
          }`}
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="pointer-events-none flex shrink-0 items-center">
              <BrandLogo size={18} />
            </span>
            <span
              className="shrink-0 whitespace-nowrap text-[13px] font-semibold tracking-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              QDrop
            </span>
            <span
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
                className="font-mono-tabular pointer-events-none shrink-0 rounded-full px-1.5 py-[1px] text-[10px] font-semibold"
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
              onClick={() => void applyMode('collapsed', false)}
              className={`qdrop-collapse-btn ${
                dockLeft ? 'qdrop-collapse-btn-left' : 'qdrop-collapse-btn-right'
              } ml-0.5 flex h-7 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[11.5px] font-semibold leading-tight`}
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
                    className="font-mono-tabular text-[10.5px] font-medium leading-tight"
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
                      const displayName = getItemDisplayLabel(item);
                      const topTooltip = topLocalPath
                        ? `${displayName} · 点击打开预览`
                        : item.textContent
                          ? `${displayName} · 点击复制`
                          : `${displayName} · 点击在主窗查看`;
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
                                      title={REVEAL_FILE_LABEL}
                                      aria-label={REVEAL_FILE_LABEL}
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
                                    ? 'text-[10.5px] leading-[17px]'
                                    : 'text-[10px] leading-[17px]'
                                }`}
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {displayName}
                              </span>
                              {depth === 1 && (
                                <span
                                  className="font-mono-tabular shrink-0 text-[9.5px] leading-[17px]"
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

          {/* 展开态底缘轻量撤回条（绝对定位，不撑破 324×424 卡片高度、不挤压主内容） */}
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

      {!inTauri && expandedVisualOpen && (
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
      )}
    </div>
  );
}

/** 悬浮舱内嵌活跃传输进度条：独立订阅 `usePrimaryActiveTransfer` 实现高频重绘隔离。 */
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
