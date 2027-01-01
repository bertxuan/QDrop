import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FileImage,
  FileText,
  Laptop,
  Link2,
  Monitor,
  Orbit,
  Package,
  Paperclip,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Smartphone,
  Sparkles,
  Tablet,
  X,
} from 'lucide-react';
import type {
  ConnectedClient,
  DevicePlatform,
  ItemKind,
  PeerDevice,
  RoomItem,
  ToastLevel,
} from '@qdrop/shared-types';
import {
  formatBytes,
  formatRelativeTime,
  getFriendlyDeviceName,
  getItemDisplayLabel,
  getPlatformLabel,
} from '../utils/format';
import {
  playCometLaunch,
  playSonarPing,
  prewarmSoundEngine,
} from '../utils/sound';
import { pickFiles } from '../api/bridge';
import { useActiveTransfers } from '../utils/transferStore';

interface RadarTabProps {
  isActive?: boolean;
  effectiveTheme?: 'light' | 'dark';
  peers: PeerDevice[];
  clients?: ConnectedClient[];
  hostName?: string;
  soundEnabled?: boolean;
  items: RoomItem[];
  onRefreshPeers: () => Promise<void>;
  onSendToPeer: (peerId: string, itemIds: string[]) => Promise<boolean>;
  onSendPulseWave?: (clientId: string, itemId?: string | null) => Promise<boolean>;
  onSendPulseToPeer?: (peerId: string, itemId?: string | null) => Promise<boolean>;
  onSendTextToPeer?: (
    peerId: string,
    content: string,
    title?: string | null,
  ) => Promise<boolean>;
  onSendFilesToPeer?: (peerId: string, paths: string[]) => Promise<boolean>;
  onToast?: (level: ToastLevel, title: string, description?: string) => void;
}

interface ActiveSonar {
  startTime: number;
  durationMs: number;
  accent: string;
}

interface ActiveOrb {
  id: string;
  nodeKey: string;
  startX: number;
  startY: number;
  startTime: number;
  durationMs: number;
  accent: string;
  arcSign: number;
  arcMagnitude: number;
  lastEndX: number;
  lastEndY: number;
  onArrive?: () => void;
}

interface ActiveRipple {
  x: number;
  y: number;
  startTime: number;
  durationMs: number;
  accent: string;
  nodeKey: string;
}

interface PendingOrbLaunch {
  nodeKey: string;
  accent: string;
  createdAt: number;
}

interface GhostDrag {
  itemId: string;
  label: string;
  kind: ItemKind;
  x: number;
  y: number;
}

interface PointerDragState {
  pointerId: number;
  itemId: string;
  label: string;
  kind: ItemKind;
  startX: number;
  startY: number;
  active: boolean;
}

const STAGE_HEIGHT = 324;
const INNER_ORBIT_RADIUS = 74;
const OUTER_ORBIT_RADIUS = 134;
const INNER_PAGE_SIZE = 8;
const OUTER_PAGE_SIZE = 8;
const LIST_DENSITY_THRESHOLD = 6;
const COMET_DURATION_MS = 560;
const RIPPLE_DURATION_MS = 620;
const SONAR_DURATION_MS = 1450;
const REDUCED_FLASH_MS = 300;
const MAX_ACTIVE_ORBS = 24;
const MAX_ACTIVE_RIPPLES = 24;
const MAX_ACTIVE_SONARS = 12;
const SOUND_THROTTLE_MS = 70;
const PENDING_LAUNCH_TTL_MS = 1500;
const SLING_EXIT_MS = 160;
const MAGNET_RADIUS_PX = 56;
const DRAG_ACTIVATION_PX = 5;

function PlatformIcon({
  platform,
  className = 'h-4 w-4',
}: {
  platform: DevicePlatform;
  className?: string;
}) {
  switch (platform) {
    case 'macos':
    case 'linux':
      return <Laptop className={className} />;
    case 'windows':
      return <Monitor className={className} />;
    case 'ios':
    case 'android':
    case 'harmonyOs':
      return <Smartphone className={className} />;
    default:
      return <Tablet className={className} />;
  }
}

function SmallKindIcon({ kind }: { kind: ItemKind }) {
  if (kind === 'image') return <FileImage className="h-3 w-3 shrink-0" />;
  if (kind === 'package') return <Package className="h-3 w-3 shrink-0" />;
  if (kind === 'link') return <Link2 className="h-3 w-3 shrink-0" />;
  return <FileText className="h-3 w-3 shrink-0" />;
}

function evalQuadBezier(
  p0x: number,
  p0y: number,
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  t: number,
): { x: number; y: number } {
  const u = 1 - t;
  return {
    x: u * u * p0x + 2 * u * t * p1x + t * t * p2x,
    y: u * u * p0y + 2 * u * t * p1y + t * t * p2y,
  };
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 将星轨内每个反旋设备节点的 CSS 动画时间轴严格对齐到父星环的 `startTime`/`currentTime`。
 * 彻底杜绝后接入设备、后台预加载或高密度翻页时因挂载时刻晚于父星环导致的节点倾斜。
 */
function syncOrbitCounterAnimations(
  orbitEl: HTMLDivElement | null,
  counterSelector: string,
): void {
  try {
    if (!orbitEl || typeof orbitEl.getAnimations !== 'function') return;
    const isOrbitAnim = (anim: Animation): boolean =>
      'animationName' in anim &&
      (anim as CSSAnimation).animationName === 'qdrop-orbit-rotate';
    const parentAnim = orbitEl.getAnimations().find(isOrbitAnim);
    if (!parentAnim) return;
    const parentStart = parentAnim.startTime;
    const parentCurrent = parentAnim.currentTime;
    orbitEl.querySelectorAll<HTMLElement>(counterSelector).forEach((child) => {
      if (typeof child.getAnimations !== 'function') return;
      const childAnim = child.getAnimations().find(isOrbitAnim);
      if (!childAnim) return;
      if (parentStart !== null) {
        childAnim.startTime = parentStart;
      } else if (parentCurrent !== null) {
        childAnim.currentTime = parentCurrent;
      }
    });
  } catch {
    // 忽略 WKWebView 在离屏/pending timeline 下的异常，避免击穿 TabErrorBoundary
  }
}

interface ClipRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function intersectRects(a: ClipRect, b: ClipRect): ClipRect | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return `rgba(0, 229, 212, ${alpha})`;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
    return `rgba(0, 229, 212, ${alpha})`;
  }
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * 活体星轨雷达页。
 * 核心渲染与交互设计：
 * - 单 `<canvas>` + 单按需 `requestAnimationFrame` 引擎驱动多光球二次贝塞尔飞行、命中扩散涟漪
 *   及高 DPI 矢量声呐波（替代 CSS `scale()` 以消除 macOS WKWebView 放大发糊）；队列清空立即停帧保证静止 0% CPU；
 * - 所有动画态保存在 ref 中，零 React 逐帧重渲染，且对光球/涟漪/声呐设并发上限；
 * - 通过 `syncOrbitCounterAnimations` 将反旋子节点动画 `startTime` 锁死到父星环，避免后挂载节点倾斜；
 * - 引力甩传采用纯 Pointer Events 绕过 Win11 WebView2 HTML5 OLE DnD 冲突，并支持星轨气泡 + 列表卡片
 *   双目标欧氏距离/矩形磁吸投递（含跨轨道页自动切页与 `pendingLaunchRef` 延迟发射）。
 */
export function RadarTab({
  isActive = true,
  effectiveTheme,
  peers,
  clients = [],
  hostName = '本机主星',
  soundEnabled = false,
  items,
  onRefreshPeers,
  onSendToPeer,
  onSendPulseWave,
  onSendPulseToPeer,
  onSendTextToPeer,
  onSendFilesToPeer,
  onToast,
}: RadarTabProps) {
  const [selectedPeer, setSelectedPeer] = useState<PeerDevice | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [peerTextDraft, setPeerTextDraft] = useState('');
  const [sendingPeerTextIds, setSendingPeerTextIds] = useState<Record<string, boolean>>({});
  const [sendingPeerFilesIds, setSendingPeerFilesIds] = useState<Record<string, boolean>>({});
  const [roomPickerOpen, setRoomPickerOpen] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [sending, setSending] = useState(false);
  const [ghostDrag, setGhostDrag] = useState<GhostDrag | null>(null);
  const [magnetTargetKey, setMagnetTargetKey] = useState<string | null>(null);
  const [stageSize, setStageSize] = useState({ width: 360, height: STAGE_HEIGHT });

  // 甩传栏：已甩隐藏集合（不删除房间原内容）+ 平滑退场态 + 滚轮/按钮溢出状态
  const [dismissedSlingIds, setDismissedSlingIds] = useState<Set<string>>(() => new Set());
  const [exitingSlingIds, setExitingSlingIds] = useState<Set<string>>(() => new Set());
  const [trayScrollState, setTrayScrollState] = useState({
    hasOverflow: false,
    canLeft: false,
    canRight: false,
  });

  // 高密度星轨分页 & 列表筛选
  const [orbitPage, setOrbitPage] = useState(0);
  const [deviceQuery, setDeviceQuery] = useState('');

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const innerOrbitRef = useRef<HTMLDivElement>(null);
  const outerOrbitRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const trayScrollRef = useRef<HTMLDivElement>(null);
  const trayContentRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const listCardRefs = useRef<Record<string, HTMLElement | null>>({});

  // 单 Canvas + 单 rAF 引擎状态（全 ref 驱动，零 React 逐帧重渲染）
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const canvasWarmedRef = useRef(false);
  const orbsRef = useRef<ActiveOrb[]>([]);
  const ripplesRef = useRef<ActiveRipple[]>([]);
  const sonarsRef = useRef<ActiveSonar[]>([]);
  const rafIdRef = useRef<number | null>(null);
  const orbCounterRef = useRef(0);
  const reducedFlashGenRef = useRef(0);
  const lastSoundAtRef = useRef(0);
  const lastSonarSoundAtRef = useRef(0);
  const pendingLaunchRef = useRef<PendingOrbLaunch | null>(null);
  const stageMetricsRef = useRef({ width: 360, height: STAGE_HEIGHT, dpr: 1 });
  const mountedRef = useRef(true);
  const refreshingRef = useRef(false);
  const selectedPeerIdRef = useRef<string | null>(null);
  selectedPeerIdRef.current = selectedPeer?.id ?? null;
  const sendingPeerTextIdsRef = useRef<Record<string, boolean>>({});
  sendingPeerTextIdsRef.current = sendingPeerTextIds;
  const sendingPeerFilesIdsRef = useRef<Record<string, boolean>>({});
  sendingPeerFilesIdsRef.current = sendingPeerFilesIds;

  const timersRef = useRef<number[]>([]);
  const slingResetGenRef = useRef(0);
  const slingItemGenRef = useRef<Map<string, number>>(new Map());
  const pointerDragRef = useRef<PointerDragState | null>(null);
  const magnetKeyRef = useRef<string | null>(null);
  const windowDragListenersRef = useRef<{
    move: (ev: PointerEvent) => void;
    up: (ev: PointerEvent) => void;
    cancel: (ev: PointerEvent) => void;
    blur: () => void;
    targetEl: HTMLButtonElement;
    lostCapture: (ev: PointerEvent) => void;
  } | null>(null);

  // 最新 props / 状态快照 refs
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const clientsRef = useRef(clients);
  clientsRef.current = clients;
  const peersRef = useRef(peers);
  peersRef.current = peers;
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const onSendToPeerRef = useRef(onSendToPeer);
  onSendToPeerRef.current = onSendToPeer;
  const onSendPulseWaveRef = useRef(onSendPulseWave);
  onSendPulseWaveRef.current = onSendPulseWave;
  const onSendPulseToPeerRef = useRef(onSendPulseToPeer);
  onSendPulseToPeerRef.current = onSendPulseToPeer;
  const onSendTextToPeerRef = useRef(onSendTextToPeer);
  onSendTextToPeerRef.current = onSendTextToPeer;
  const onSendFilesToPeerRef = useRef(onSendFilesToPeer);
  onSendFilesToPeerRef.current = onSendFilesToPeer;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  // 分页计算（内外轨各 <= 8 台时绝不展示分页控件）
  const totalOrbitPages = Math.max(
    1,
    Math.ceil(clients.length / INNER_PAGE_SIZE),
    Math.ceil(peers.length / OUTER_PAGE_SIZE),
  );
  const hasOrbitPagination = totalOrbitPages > 1;
  const safeOrbitPage = Math.min(orbitPage, totalOrbitPages - 1);

  const visibleClients = useMemo(
    () =>
      clients.slice(
        safeOrbitPage * INNER_PAGE_SIZE,
        (safeOrbitPage + 1) * INNER_PAGE_SIZE,
      ),
    [clients, safeOrbitPage],
  );
  const visiblePeers = useMemo(
    () =>
      peers.slice(
        safeOrbitPage * OUTER_PAGE_SIZE,
        (safeOrbitPage + 1) * OUTER_PAGE_SIZE,
      ),
    [peers, safeOrbitPage],
  );

  const visibleClientsRef = useRef(visibleClients);
  visibleClientsRef.current = visibleClients;
  const visiblePeersRef = useRef(visiblePeers);
  visiblePeersRef.current = visiblePeers;

  const totalDeviceCount = clients.length + peers.length;
  const isHighDensityList = totalDeviceCount > LIST_DENSITY_THRESHOLD;

  const remainingCapsules = useMemo(
    () => items.filter((item) => !dismissedSlingIds.has(item.id)),
    [items, dismissedSlingIds],
  );
  const trayContentSignature = useMemo(
    () =>
      remainingCapsules
        .map((item) => `${item.id}:${getItemDisplayLabel(item, 22)}`)
        .join('|'),
    [remainingCapsules],
  );
  const hasVisibleCapsules = remainingCapsules.length > 0;
  const dismissedCount = useMemo(() => {
    const union = new Set<string>(dismissedSlingIds);
    exitingSlingIds.forEach((id) => union.add(id));
    return union.size;
  }, [dismissedSlingIds, exitingSlingIds]);

  const draggingItemId = ghostDrag?.itemId ?? null;

  const sendingPeerText = selectedPeer
    ? Boolean(sendingPeerTextIds[selectedPeer.id])
    : false;
  const sendingPeerFiles = selectedPeer
    ? Boolean(sendingPeerFilesIds[selectedPeer.id])
    : false;

  const scheduleTimer = useCallback((fn: () => void, ms: number): number => {
    if (!mountedRef.current) return -1;
    const id = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter((t) => t !== id);
      fn();
    }, ms);
    timersRef.current.push(id);
    return id;
  }, []);

  /** 轻量音效节流（70ms 冷却防极端连点爆音） */
  const playThrottledLaunchSound = useCallback(() => {
    if (!soundEnabledRef.current) return;
    const now = performance.now();
    if (now - lastSoundAtRef.current < SOUND_THROTTLE_MS) return;
    lastSoundAtRef.current = now;
    playCometLaunch();
  }, []);

  /** 声呐扫描探测音效节流（260ms 冷却防连点叠加刺耳） */
  const playThrottledSonarSound = useCallback(() => {
    if (!soundEnabledRef.current) return;
    const now = performance.now();
    if (now - lastSonarSoundAtRef.current < 260) return;
    lastSonarSoundAtRef.current = now;
    playSonarPing();
  }, []);

  /** 同步高 DPI Canvas 像素缓冲 */
  const syncCanvasSize = useCallback((width: number, height: number) => {
    const canvas = canvasRef.current;
    if (!canvas || width <= 0 || height <= 0) return null;
    const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    const prev = stageMetricsRef.current;
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (
      canvas.width !== targetW ||
      canvas.height !== targetH ||
      prev.width !== width ||
      prev.height !== height ||
      prev.dpr !== dpr
    ) {
      canvas.width = targetW;
      canvas.height = targetH;
      stageMetricsRef.current = { width, height, dpr };
    }
    return stageMetricsRef.current;
  }, []);

  /** 首次可见时预热 Canvas GPU 纹理与虚线/径向渐变着色器管线，彻底消除首次点击发射光球掉帧 */
  const warmupCanvas = useCallback(
    (width: number, height: number) => {
      const metrics = syncCanvasSize(width, height);
      if (!metrics) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = ctxRef.current ?? canvas.getContext('2d');
      if (!ctx) return;
      ctxRef.current = ctx;
      if (canvasWarmedRef.current) return;
      canvasWarmedRef.current = true;

      ctx.save();
      ctx.setTransform(metrics.dpr, 0, 0, metrics.dpr, 0, 0);
      ctx.globalAlpha = 0.001;
      // 预编译虚线二次贝塞尔曲线管线
      ctx.beginPath();
      ctx.setLineDash([4, 6]);
      ctx.moveTo(4, 4);
      ctx.quadraticCurveTo(16, 12, 28, 4);
      ctx.strokeStyle = 'rgba(0, 229, 212, 1)';
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.setLineDash([]);
      // 预编译径向渐变与圆环管线
      const grad = ctx.createRadialGradient(16, 16, 0.5, 16, 16, 15);
      grad.addColorStop(0, 'rgba(255, 255, 255, 1)');
      grad.addColorStop(1, 'rgba(0, 229, 212, 0)');
      ctx.beginPath();
      ctx.arc(16, 16, 15, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.restore();

      ctx.setTransform(metrics.dpr, 0, 0, metrics.dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
    },
    [syncCanvasSize],
  );

  /** 单 rAF 渲染循环（队列为空立即自动停止，静止 0% CPU） */
  const runRenderFrame = useCallback(
    (now: number) => {
      if (!mountedRef.current) {
        rafIdRef.current = null;
        return;
      }

      const stageEl = stageRef.current;
      const canvas = canvasRef.current;
      if (!stageEl || !canvas) {
        rafIdRef.current = null;
        return;
      }

      const ctx = ctxRef.current ?? canvas.getContext('2d');
      if (!ctx) {
        rafIdRef.current = null;
        return;
      }
      ctxRef.current = ctx;

      const stageRect = stageEl.getBoundingClientRect();
      const width = stageRect.width || stageMetricsRef.current.width;
      const height = stageRect.height || stageMetricsRef.current.height;
      const metrics = syncCanvasSize(width, height);
      if (!metrics) {
        rafIdRef.current = null;
        return;
      }

      ctx.setTransform(metrics.dpr, 0, 0, metrics.dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      // 0. 绘制中心主星高 DPI 矢量声呐扫描波（替代 CSS scale()，根治 macOS WKWebView 放大发糊与尺寸失控）
      const nextSonars: ActiveSonar[] = [];
      const centerX = width / 2;
      const centerY = height / 2;
      const sonarStartR = 24;
      const sonarMaxR = Math.max(sonarStartR + 48, Math.min(width, height) * 0.49);
      for (const sonar of sonarsRef.current) {
        if (now < sonar.startTime) {
          nextSonars.push(sonar);
          continue;
        }
        const t = (now - sonar.startTime) / sonar.durationMs;
        if (t >= 1) continue;
        const et = 1 - (1 - t) ** 2.4;
        const radius = sonarStartR + et * (sonarMaxR - sonarStartR);
        const fade = (1 - t) ** 1.25;

        // 柔和外辉环（恒定细宽度，不随半径膨胀发糊）
        ctx.beginPath();
        ctx.arc(centerX, centerY, radius, 0, Math.PI * 2);
        ctx.strokeStyle = hexToRgba(sonar.accent, 0.16 * fade);
        ctx.lineWidth = 4.2;
        ctx.stroke();

        // 锐利矢量主波环
        ctx.beginPath();
        ctx.arc(centerX, centerY, radius, 0, Math.PI * 2);
        ctx.strokeStyle = hexToRgba(sonar.accent, 0.86 * fade);
        ctx.lineWidth = Math.max(1.0, 2.0 - t * 0.85);
        ctx.stroke();

        // 细腻内尾环
        if (radius > sonarStartR + 6) {
          ctx.beginPath();
          ctx.arc(centerX, centerY, radius - 4, 0, Math.PI * 2);
          ctx.strokeStyle = hexToRgba(sonar.accent, 0.24 * fade);
          ctx.lineWidth = 0.8;
          ctx.stroke();
        }

        nextSonars.push(sonar);
      }
      sonarsRef.current = nextSonars;

      // 1. 绘制并更新所有飞行中的光球（逐帧读取目标实时坐标）
      const nextOrbs: ActiveOrb[] = [];
      for (const orb of orbsRef.current) {
        if (orb.startTime < 0) {
          orb.startTime = now;
        }
        const el = nodeRefs.current[orb.nodeKey];
        let endX = orb.lastEndX;
        let endY = orb.lastEndY;
        if (el && el.isConnected) {
          const rect = el.getBoundingClientRect();
          endX = rect.left - stageRect.left + rect.width / 2;
          endY = rect.top - stageRect.top + rect.height / 2;
          orb.lastEndX = endX;
          orb.lastEndY = endY;
        }

        const raw = Math.min(1, Math.max(0, (now - orb.startTime) / orb.durationMs));
        const eased = 1 - (1 - raw) ** 2.6;

        const dx = endX - orb.startX;
        const dy = endY - orb.startY;
        const dist = Math.hypot(dx, dy) || 1;
        const nx = -dy / dist;
        const ny = dx / dist;
        const arcOffset = Math.min(orb.arcMagnitude, dist * 0.44) * orb.arcSign;
        const ctrlX = (orb.startX + endX) / 2 + nx * arcOffset;
        const ctrlY = (orb.startY + endY) / 2 + ny * arcOffset;

        // 柔和虚线引导轨
        ctx.save();
        ctx.beginPath();
        ctx.setLineDash([4, 6]);
        ctx.moveTo(orb.startX, orb.startY);
        ctx.quadraticCurveTo(ctrlX, ctrlY, endX, endY);
        ctx.strokeStyle = hexToRgba(orb.accent, 0.28 * (1 - raw * 0.35));
        ctx.lineWidth = 1.4;
        ctx.stroke();
        ctx.restore();

        // 流光渐变拖尾（连续细线 + 渐隐星点）
        const tailSteps = 10;
        const tailSpan = 0.34;
        let prevPt = evalQuadBezier(
          orb.startX,
          orb.startY,
          ctrlX,
          ctrlY,
          endX,
          endY,
          Math.max(0, eased - tailSpan),
        );
        for (let k = tailSteps - 1; k >= 0; k -= 1) {
          const frac = 1 - k / tailSteps; // 0 尾端 -> 1 头部
          const tt = Math.max(0, eased - (k / tailSteps) * tailSpan);
          const pt = evalQuadBezier(
            orb.startX,
            orb.startY,
            ctrlX,
            ctrlY,
            endX,
            endY,
            tt,
          );
          ctx.beginPath();
          ctx.moveTo(prevPt.x, prevPt.y);
          ctx.lineTo(pt.x, pt.y);
          ctx.strokeStyle =
            frac > 0.7
              ? hexToRgba('#00E5D4', 0.22 + frac * 0.56)
              : hexToRgba(orb.accent, 0.08 + frac * 0.52);
          ctx.lineWidth = Math.max(1.1, frac * 4.4);
          ctx.lineCap = 'round';
          ctx.stroke();
          prevPt = pt;
        }

        // 渐隐彗尾微粒
        for (let k = 1; k <= 5; k += 1) {
          const tt = Math.max(0, eased - k * 0.056);
          const pt = evalQuadBezier(
            orb.startX,
            orb.startY,
            ctrlX,
            ctrlY,
            endX,
            endY,
            tt,
          );
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, Math.max(1.1, 4.6 - k * 0.65), 0, Math.PI * 2);
          ctx.fillStyle =
            k <= 2
              ? hexToRgba('#00E5D4', Math.max(0.08, 0.8 - k * 0.14))
              : hexToRgba(orb.accent, Math.max(0.06, 0.72 - k * 0.13));
          ctx.fill();
        }

        // 发光白青核心（纯 radialGradient，无昂贵 shadowBlur）
        const head = evalQuadBezier(
          orb.startX,
          orb.startY,
          ctrlX,
          ctrlY,
          endX,
          endY,
          eased,
        );
        const glow = ctx.createRadialGradient(head.x, head.y, 0.5, head.x, head.y, 15);
        glow.addColorStop(0, 'rgba(255, 255, 255, 0.98)');
        glow.addColorStop(0.28, hexToRgba('#00E5D4', 0.82));
        glow.addColorStop(0.62, hexToRgba(orb.accent, 0.32));
        glow.addColorStop(1, hexToRgba(orb.accent, 0));
        ctx.beginPath();
        ctx.arc(head.x, head.y, 15, 0, Math.PI * 2);
        ctx.fillStyle = glow;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(head.x, head.y, 3.6, 0, Math.PI * 2);
        ctx.fillStyle = '#00E5D4';
        ctx.fill();

        ctx.beginPath();
        ctx.arc(head.x, head.y, 2.2, 0, Math.PI * 2);
        ctx.fillStyle = '#FFFFFF';
        ctx.fill();

        if (raw < 1) {
          nextOrbs.push(orb);
        } else {
          // 命中瞬间在当前实时坐标绽放扩散涟漪
          ripplesRef.current.push({
            x: endX,
            y: endY,
            startTime: now,
            durationMs: RIPPLE_DURATION_MS,
            accent: orb.accent,
            nodeKey: orb.nodeKey,
          });
          if (ripplesRef.current.length > MAX_ACTIVE_RIPPLES) {
            ripplesRef.current.splice(0, ripplesRef.current.length - MAX_ACTIVE_RIPPLES);
          }
          orb.onArrive?.();
        }
      }
      orbsRef.current = nextOrbs;

      // 2. 绘制并更新所有命中扩散涟漪（持续追踪目标实时位置）
      const nextRipples: ActiveRipple[] = [];
      for (const rip of ripplesRef.current) {
        const el = nodeRefs.current[rip.nodeKey];
        let rx = rip.x;
        let ry = rip.y;
        if (el && el.isConnected) {
          const rect = el.getBoundingClientRect();
          rx = rect.left - stageRect.left + rect.width / 2;
          ry = rect.top - stageRect.top + rect.height / 2;
          rip.x = rx;
          rip.y = ry;
        }

        const t = Math.min(1, Math.max(0, (now - rip.startTime) / rip.durationMs));
        if (t >= 1) continue;
        const et = 1 - (1 - t) ** 3;

        // 外扩散主环
        ctx.beginPath();
        ctx.arc(rx, ry, 10 + et * 30, 0, Math.PI * 2);
        ctx.strokeStyle = hexToRgba(rip.accent, 0.88 * (1 - t));
        ctx.lineWidth = Math.max(0.8, 2.3 * (1 - t * 0.55));
        ctx.stroke();

        // 内扩散柔环
        ctx.beginPath();
        ctx.arc(rx, ry, 6 + et * 19, 0, Math.PI * 2);
        ctx.strokeStyle = hexToRgba('#00E5D4', 0.45 * (1 - t));
        ctx.lineWidth = Math.max(0.6, 1.4 * (1 - t * 0.6));
        ctx.stroke();

        nextRipples.push(rip);
      }
      ripplesRef.current = nextRipples;

      if (
        orbsRef.current.length > 0 ||
        ripplesRef.current.length > 0 ||
        sonarsRef.current.length > 0
      ) {
        rafIdRef.current = window.requestAnimationFrame(runRenderFrame);
      } else {
        rafIdRef.current = null;
      }
    },
    [syncCanvasSize],
  );

  const ensureLoopRunning = useCallback(() => {
    if (rafIdRef.current !== null) return;
    rafIdRef.current = window.requestAnimationFrame(runRenderFrame);
  }, [runRenderFrame]);

  /** 减弱动效模式下：无飞行动画，仅在目标位置闪现一圈静态柔光后收起 */
  const drawReducedMotionGlow = useCallback(
    (nodeKey: string, accent: string) => {
      const stageEl = stageRef.current;
      const canvas = canvasRef.current;
      const targetEl = nodeRefs.current[nodeKey];
      if (!stageEl || !canvas || !targetEl || !targetEl.isConnected) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const stageRect = stageEl.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const width = stageRect.width || stageMetricsRef.current.width;
      const height = stageRect.height || stageMetricsRef.current.height;
      const metrics = syncCanvasSize(width, height);
      if (!metrics) return;

      const tx = targetRect.left - stageRect.left + targetRect.width / 2;
      const ty = targetRect.top - stageRect.top + targetRect.height / 2;
      ctx.setTransform(metrics.dpr, 0, 0, metrics.dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.beginPath();
      ctx.arc(tx, ty, 22, 0, Math.PI * 2);
      ctx.strokeStyle = hexToRgba(accent, 0.72);
      ctx.lineWidth = 2.4;
      ctx.stroke();

      reducedFlashGenRef.current += 1;
      const flashGen = reducedFlashGenRef.current;
      scheduleTimer(() => {
        if (
          !mountedRef.current ||
          rafIdRef.current !== null ||
          reducedFlashGenRef.current !== flashGen
        ) {
          return;
        }
        const clearCanvas = canvasRef.current;
        const clearCtx = clearCanvas?.getContext('2d');
        if (clearCanvas && clearCtx) {
          const m = stageMetricsRef.current;
          clearCtx.setTransform(m.dpr, 0, 0, m.dpr, 0, 0);
          clearCtx.clearRect(0, 0, m.width, m.height);
        }
      }, REDUCED_FLASH_MS);
    },
    [scheduleTimer, syncCanvasSize],
  );

  /** 向目标星轨节点发射独立并发动态追踪光球（零暂停、零 React 逐帧开销） */
  const launchCometToNode = useCallback(
    (nodeKey: string, accent: string, onArrive?: () => void) => {
      const stageEl = stageRef.current;
      const targetEl = nodeRefs.current[nodeKey];
      if (!stageEl || !targetEl || !targetEl.isConnected) {
        playThrottledLaunchSound();
        onArrive?.();
        return;
      }

      if (prefersReducedMotion()) {
        drawReducedMotionGlow(nodeKey, accent);
        playThrottledLaunchSound();
        onArrive?.();
        return;
      }

      const stageRect = stageEl.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const stageWidth = stageRect.width || stageMetricsRef.current.width;
      const stageHeight = stageRect.height || stageMetricsRef.current.height;
      syncCanvasSize(stageWidth, stageHeight);

      const startX = stageWidth / 2;
      const startY = stageHeight / 2;
      const endX = targetRect.left - stageRect.left + targetRect.width / 2;
      const endY = targetRect.top - stageRect.top + targetRect.height / 2;

      const counter = orbCounterRef.current;
      orbCounterRef.current += 1;
      const arcSign = counter % 2 === 0 ? 1 : -1;
      const arcMagnitude = 36 + (counter % 3) * 10;

      orbsRef.current.push({
        id: `orb_${Date.now()}_${counter}`,
        nodeKey,
        startX,
        startY,
        // 首帧 rAF 渲染时再锚定起点时间戳，避免点击同步开销造成第一帧跳步
        startTime: -1,
        durationMs: COMET_DURATION_MS,
        accent,
        arcSign,
        arcMagnitude,
        lastEndX: endX,
        lastEndY: endY,
        onArrive,
      });

      if (orbsRef.current.length > MAX_ACTIVE_ORBS) {
        orbsRef.current.splice(0, orbsRef.current.length - MAX_ACTIVE_ORBS);
      }

      ensureLoopRunning();
      playThrottledLaunchSound();
    },
    [drawReducedMotionGlow, ensureLoopRunning, playThrottledLaunchSound, syncCanvasSize],
  );

  // 动态测量星盘尺寸 & 同步/预热 Canvas GPU 缓冲（保证任意窗口宽度下坐标精准且首击零卡顿）
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        warmupCanvas(rect.width, rect.height);
        setStageSize((prev) =>
          Math.abs(prev.width - rect.width) > 0.5 ||
          Math.abs(prev.height - rect.height) > 0.5
            ? { width: rect.width, height: rect.height }
            : prev,
        );
      }
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [warmupCanvas]);

  const cleanupDragListeners = useCallback(() => {
    const active = windowDragListenersRef.current;
    if (!active) return;
    window.removeEventListener('pointermove', active.move);
    window.removeEventListener('pointerup', active.up);
    window.removeEventListener('pointercancel', active.cancel);
    window.removeEventListener('blur', active.blur);
    active.targetEl.removeEventListener('lostpointercapture', active.lostCapture);
    windowDragListenersRef.current = null;
  }, []);

  // 卸载时彻底清理所有定时器、单 rAF 循环、队列与全局监听
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupDragListeners();
      timersRef.current.forEach((id) => window.clearTimeout(id));
      timersRef.current = [];
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      orbsRef.current = [];
      ripplesRef.current = [];
      sonarsRef.current = [];
      pendingLaunchRef.current = null;
      slingItemGenRef.current.clear();
    };
  }, [cleanupDragListeners]);

  // 自动将选中条目与已甩隐藏集合和当前房间条目同步（房间清空自动清理防堆积）
  useEffect(() => {
    const validSet = new Set(items.map((item) => item.id));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => validSet.has(id));
      return next.length === prev.length ? prev : next;
    });
    setDismissedSlingIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => {
        if (validSet.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      });
      return changed ? next : prev;
    });
    setExitingSlingIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => {
        if (validSet.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      });
      return changed ? next : prev;
    });
    slingItemGenRef.current.forEach((_, id) => {
      if (!validSet.has(id)) {
        slingItemGenRef.current.delete(id);
      }
    });
  }, [items]);

  // 当设备离线导致页数缩小时自动回夹当前轨道页
  useEffect(() => {
    setOrbitPage((prev) => (prev >= totalOrbitPages ? totalOrbitPages - 1 : prev));
  }, [totalOrbitPages]);

  // 当设备总数回到 <= 6（搜索框隐藏）时清空筛选词避免隐式过滤
  useEffect(() => {
    if (!isHighDensityList) {
      setDeviceQuery('');
    }
  }, [isHighDensityList]);

  // 跨页点击设备后：目标节点在当前轨道页完成挂载即刻在下一帧精准追踪发射光球
  useEffect(() => {
    const pending = pendingLaunchRef.current;
    if (!pending) return;

    const isExpired = performance.now() - pending.createdAt > PENDING_LAUNCH_TTL_MS;
    const existsAnywhere =
      clients.some((c) => `client:${c.clientId}` === pending.nodeKey) ||
      peers.some((p) => `peer:${p.id}` === pending.nodeKey);
    if (isExpired || !existsAnywhere) {
      pendingLaunchRef.current = null;
      return;
    }

    const isVisibleNow =
      visibleClients.some((c) => `client:${c.clientId}` === pending.nodeKey) ||
      visiblePeers.some((p) => `peer:${p.id}` === pending.nodeKey);
    if (!isVisibleNow) return;

    const rid = window.requestAnimationFrame(() => {
      if (!mountedRef.current) return;
      const current = pendingLaunchRef.current;
      if (!current || current !== pending) return;
      pendingLaunchRef.current = null;
      if (performance.now() - current.createdAt > PENDING_LAUNCH_TTL_MS) return;
      launchCometToNode(current.nodeKey, current.accent);
    });
    return () => window.cancelAnimationFrame(rid);
  }, [clients, launchCometToNode, peers, safeOrbitPage, visibleClients, visiblePeers]);

  // 更新甩传栏横向滚动溢出状态
  const updateTrayScrollState = useCallback(() => {
    const el = trayScrollRef.current;
    if (!el) {
      setTrayScrollState((prev) =>
        prev.hasOverflow || prev.canLeft || prev.canRight
          ? { hasOverflow: false, canLeft: false, canRight: false }
          : prev,
      );
      return;
    }
    const maxScroll = el.scrollWidth - el.clientWidth;
    const hasOverflow = maxScroll > 2;
    const canLeft = hasOverflow && el.scrollLeft > 2;
    const canRight = hasOverflow && el.scrollLeft < maxScroll - 2;
    setTrayScrollState((prev) =>
      prev.hasOverflow === hasOverflow &&
      prev.canLeft === canLeft &&
      prev.canRight === canRight
        ? prev
        : { hasOverflow, canLeft, canRight },
    );
  }, []);

  // 原生非被动 wheel 横向滚动监听 + scroll/ResizeObserver 溢出监听
  useEffect(() => {
    if (!hasVisibleCapsules) {
      updateTrayScrollState();
      return;
    }
    const el = trayScrollRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      const maxScroll = el.scrollWidth - el.clientWidth;
      if (maxScroll <= 1) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) * 1.25) {
        const canConsume =
          (e.deltaY > 0 && el.scrollLeft < maxScroll - 1) ||
          (e.deltaY < 0 && el.scrollLeft > 1);
        if (!canConsume) return;
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };

    const onScroll = () => updateTrayScrollState();
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('scroll', onScroll, { passive: true });
    updateTrayScrollState();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(updateTrayScrollState);
      ro.observe(el);
      if (trayContentRef.current) {
        ro.observe(trayContentRef.current);
      }
    } else {
      window.addEventListener('resize', updateTrayScrollState);
    }

    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('scroll', onScroll);
      if (ro) {
        ro.disconnect();
      } else {
        window.removeEventListener('resize', updateTrayScrollState);
      }
    };
  }, [hasVisibleCapsules, updateTrayScrollState]);

  // 文案变化（即使胶囊数量与容器宽度不变）时立即重算横向溢出与边缘蒙版
  useEffect(() => {
    updateTrayScrollState();
  }, [trayContentSignature, updateTrayScrollState]);

  // 节点列表、轨道页或切回雷达变化时，在绘制前锁死父环与反旋子节点相位，杜绝节点歪斜
  useLayoutEffect(() => {
    const syncBoth = () => {
      syncOrbitCounterAnimations(innerOrbitRef.current, '.animate-orbit-inner-counter');
      syncOrbitCounterAnimations(outerOrbitRef.current, '.animate-orbit-outer-counter');
    };
    syncBoth();
    const rid = window.requestAnimationFrame(syncBoth);
    return () => window.cancelAnimationFrame(rid);
  }, [isActive, visibleClients, visiblePeers]);

  // Tab 保活切换同步：进入雷达时立刻预热 Canvas GPU 管线/音频引擎并校准溢出态；离开时停帧保 0% 后台占用
  useEffect(() => {
    if (isActive) {
      if (soundEnabledRef.current) {
        prewarmSoundEngine();
      }
      const rid = window.requestAnimationFrame(() => {
        if (!mountedRef.current) return;
        const el = stageRef.current;
        if (el) {
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            warmupCanvas(rect.width, rect.height);
            setStageSize((prev) =>
              Math.abs(prev.width - rect.width) > 0.5 ||
              Math.abs(prev.height - rect.height) > 0.5
                ? { width: rect.width, height: rect.height }
                : prev,
            );
          }
        }
        updateTrayScrollState();
      });
      return () => window.cancelAnimationFrame(rid);
    }

    const activeDrag = pointerDragRef.current;
    const captureTarget = windowDragListenersRef.current?.targetEl;
    if (activeDrag && captureTarget) {
      try {
        if (captureTarget.hasPointerCapture?.(activeDrag.pointerId)) {
          captureTarget.releasePointerCapture(activeDrag.pointerId);
        }
      } catch {
        // 指针已自然释放或目标已卸载时忽略
      }
    }
    cleanupDragListeners();
    pointerDragRef.current = null;
    magnetKeyRef.current = null;
    setGhostDrag(null);
    setMagnetTargetKey(null);
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    const pendingOrbs = orbsRef.current;
    orbsRef.current = [];
    ripplesRef.current = [];
    sonarsRef.current = [];
    pendingLaunchRef.current = null;
    pendingOrbs.forEach((orb) => orb.onArrive?.());
    const ctx = ctxRef.current;
    if (ctx) {
      const m = stageMetricsRef.current;
      ctx.setTransform(m.dpr, 0, 0, m.dpr, 0, 0);
      ctx.clearRect(0, 0, m.width, m.height);
    }
    return undefined;
  }, [cleanupDragListeners, isActive, updateTrayScrollState, warmupCanvas]);

  const scrollTrayBy = (direction: -1 | 1) => {
    const el = trayScrollRef.current;
    if (!el) return;
    const step = Math.max(150, Math.round(el.clientWidth * 0.65));
    el.scrollBy({ left: direction * step, behavior: 'smooth' });
  };

  /** 标记某条目已完成甩传：短暂平滑退出后移出待甩栏（绝不删除房间原内容） */
  const markSlingDismissed = useCallback(
    (itemId: string) => {
      const resetGen = slingResetGenRef.current;
      const itemGen = (slingItemGenRef.current.get(itemId) ?? 0) + 1;
      slingItemGenRef.current.set(itemId, itemGen);

      if (prefersReducedMotion()) {
        setDismissedSlingIds((prev) => {
          if (prev.has(itemId)) return prev;
          const next = new Set(prev);
          next.add(itemId);
          return next;
        });
        return;
      }

      setExitingSlingIds((prev) => {
        if (prev.has(itemId)) return prev;
        const next = new Set(prev);
        next.add(itemId);
        return next;
      });
      scheduleTimer(() => {
        if (
          !mountedRef.current ||
          slingResetGenRef.current !== resetGen ||
          slingItemGenRef.current.get(itemId) !== itemGen
        ) {
          return;
        }
        setExitingSlingIds((prev) => {
          if (!prev.has(itemId)) return prev;
          const next = new Set(prev);
          next.delete(itemId);
          return next;
        });
        setDismissedSlingIds((prev) => {
          if (prev.has(itemId)) return prev;
          const next = new Set(prev);
          next.add(itemId);
          return next;
        });
      }, SLING_EXIT_MS);
    },
    [scheduleTimer],
  );

  /** 投递失败时撤回已甩隐藏/退场态并使在途退场定时器失效 */
  const restoreSlingItem = useCallback((itemId: string) => {
    const nextGen = (slingItemGenRef.current.get(itemId) ?? 0) + 1;
    slingItemGenRef.current.set(itemId, nextGen);
    if (!mountedRef.current) return;
    setExitingSlingIds((prev) => {
      if (!prev.has(itemId)) return prev;
      const next = new Set(prev);
      next.delete(itemId);
      return next;
    });
    setDismissedSlingIds((prev) => {
      if (!prev.has(itemId)) return prev;
      const next = new Set(prev);
      next.delete(itemId);
      return next;
    });
  }, []);

  const handleResetSlingTray = () => {
    slingResetGenRef.current += 1;
    slingItemGenRef.current.clear();
    setExitingSlingIds(new Set());
    setDismissedSlingIds(new Set());
    if (trayScrollRef.current) {
      trayScrollRef.current.scrollLeft = 0;
    }
  };

  /** 触发中心主星 3 圈高 DPI 矢量青蓝声呐扫描波（走单 Canvas 矢量绘制，macOS Retina 放大零发糊） */
  const triggerSonarPulse = useCallback(() => {
    if (prefersReducedMotion()) return;
    const stageEl = stageRef.current;
    if (stageEl) {
      const rect = stageEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        syncCanvasSize(rect.width, rect.height);
      }
    }
    const isDark = document.documentElement.dataset.theme === 'dark';
    const accent = isDark ? '#00E5D4' : '#00B4AC';
    const baseTime = performance.now();
    sonarsRef.current.push(
      { startTime: baseTime, durationMs: SONAR_DURATION_MS, accent },
      { startTime: baseTime + 210, durationMs: SONAR_DURATION_MS, accent },
      { startTime: baseTime + 420, durationMs: SONAR_DURATION_MS, accent },
    );
    if (sonarsRef.current.length > MAX_ACTIVE_SONARS) {
      sonarsRef.current.splice(0, sonarsRef.current.length - MAX_ACTIVE_SONARS);
    }
    ensureLoopRunning();
  }, [ensureLoopRunning, syncCanvasSize]);

  const handleRefresh = async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    triggerSonarPulse();
    playThrottledSonarSound();
    setRefreshing(true);
    try {
      await onRefreshPeers();
    } catch (err) {
      onToastRef.current?.('error', '扫描节点失败', String(err));
    } finally {
      scheduleTimer(() => {
        refreshingRef.current = false;
        if (mountedRef.current) {
          setRefreshing(false);
        }
      }, 420);
      if (!mountedRef.current) {
        refreshingRef.current = false;
      }
    }
  };

  /** 发射或切页后发射追踪光球到指定设备节点 */
  const focusAndLaunchToClient = useCallback(
    (client: ConnectedClient) => {
      const idx = clientsRef.current.findIndex((c) => c.clientId === client.clientId);
      const targetPage = idx >= 0 ? Math.floor(idx / INNER_PAGE_SIZE) : safeOrbitPage;
      const nodeKey = `client:${client.clientId}`;
      if (targetPage !== safeOrbitPage) {
        pendingLaunchRef.current = {
          nodeKey,
          accent: '#00E5D4',
          createdAt: performance.now(),
        };
        setOrbitPage(targetPage);
      } else {
        launchCometToNode(nodeKey, '#00E5D4');
      }
    },
    [launchCometToNode, safeOrbitPage],
  );

  /** 发射或切页后发射追踪光球到指定外轨局域网节点 */
  const focusAndLaunchToPeer = useCallback(
    (peer: PeerDevice) => {
      const idx = peersRef.current.findIndex((p) => p.id === peer.id);
      const targetPage = idx >= 0 ? Math.floor(idx / OUTER_PAGE_SIZE) : safeOrbitPage;
      const nodeKey = `peer:${peer.id}`;
      if (targetPage !== safeOrbitPage) {
        pendingLaunchRef.current = {
          nodeKey,
          accent: '#0D6EFF',
          createdAt: performance.now(),
        };
        setOrbitPage(targetPage);
      } else {
        launchCometToNode(nodeKey, '#0D6EFF');
      }
    },
    [launchCometToNode, safeOrbitPage],
  );

  const openPeer = useCallback(
    (peer: PeerDevice, shouldLaunchOnPageSwitch = false) => {
      setSelectedPeer(peer);
      setPeerTextDraft('');
      setRoomPickerOpen(itemsRef.current.length > 0);
      if (itemsRef.current.length > 0) {
        setSelectedIds([itemsRef.current[0].id]);
      } else {
        setSelectedIds([]);
      }
      if (shouldLaunchOnPageSwitch) {
        const idx = peersRef.current.findIndex((p) => p.id === peer.id);
        const targetPage = idx >= 0 ? Math.floor(idx / OUTER_PAGE_SIZE) : safeOrbitPage;
        if (targetPage !== safeOrbitPage) {
          pendingLaunchRef.current = {
            nodeKey: `peer:${peer.id}`,
            accent: '#0D6EFF',
            createdAt: performance.now(),
          };
          setOrbitPage(targetPage);
        }
      }
    },
    [safeOrbitPage],
  );

  /** 向外轨电脑节点发送跨电脑星轨光波（不展开面板） */
  const handlePulsePeer = useCallback(
    (peer: PeerDevice) => {
      const friendly = getFriendlyDeviceName(peer.name, peer.id, peer.platform);
      focusAndLaunchToPeer(peer);
      if (onSendPulseToPeerRef.current) {
        void onSendPulseToPeerRef.current(peer.id, null)
          .then((ok) => {
            if (ok) {
              onToastRef.current?.('success', `已向 ${friendly} 发送星轨光波`);
            }
          })
          .catch(() => {});
      } else {
        onToastRef.current?.('success', `已向 ${friendly} 发送星轨光波`);
      }
    },
    [focusAndLaunchToPeer],
  );

  const handleSendPeerText = async () => {
    const trimmed = peerTextDraft.trim();
    if (
      !selectedPeer ||
      !trimmed ||
      sendingPeerTextIdsRef.current[selectedPeer.id] ||
      !onSendTextToPeerRef.current
    ) {
      return;
    }
    const peerSnapshot = selectedPeer;
    sendingPeerTextIdsRef.current = {
      ...sendingPeerTextIdsRef.current,
      [peerSnapshot.id]: true,
    };
    setSendingPeerTextIds((prev) => ({ ...prev, [peerSnapshot.id]: true }));
    focusAndLaunchToPeer(peerSnapshot);
    try {
      const ok = await onSendTextToPeerRef.current(peerSnapshot.id, trimmed, null);
      if (ok) {
        setPeerTextDraft((cur) =>
          selectedPeerIdRef.current === peerSnapshot.id && cur.trim() === trimmed
            ? ''
            : cur,
        );
      }
    } catch {
      // 失败保留输入内容便于重试
    } finally {
      const nextRef = { ...sendingPeerTextIdsRef.current };
      delete nextRef[peerSnapshot.id];
      sendingPeerTextIdsRef.current = nextRef;
      if (mountedRef.current) {
        setSendingPeerTextIds((prev) => {
          if (!prev[peerSnapshot.id]) return prev;
          const next = { ...prev };
          delete next[peerSnapshot.id];
          return next;
        });
      }
    }
  };

  const handlePickAndSendPeerFiles = async () => {
    if (
      !selectedPeer ||
      sendingPeerFilesIdsRef.current[selectedPeer.id] ||
      !onSendFilesToPeerRef.current
    ) {
      return;
    }
    const peerSnapshot = selectedPeer;
    let paths: string[] = [];
    try {
      paths = await pickFiles(true);
    } catch (err) {
      onToastRef.current?.('error', '选择文件失败', String(err));
      return;
    }
    if (paths.length === 0 || sendingPeerFilesIdsRef.current[peerSnapshot.id]) {
      return;
    }
    sendingPeerFilesIdsRef.current = {
      ...sendingPeerFilesIdsRef.current,
      [peerSnapshot.id]: true,
    };
    setSendingPeerFilesIds((prev) => ({ ...prev, [peerSnapshot.id]: true }));
    focusAndLaunchToPeer(peerSnapshot);
    try {
      await onSendFilesToPeerRef.current(peerSnapshot.id, paths);
    } catch {
      // 错误提示由上层回调处理
    } finally {
      const nextRef = { ...sendingPeerFilesIdsRef.current };
      delete nextRef[peerSnapshot.id];
      sendingPeerFilesIdsRef.current = nextRef;
      if (mountedRef.current) {
        setSendingPeerFilesIds((prev) => {
          if (!prev[peerSnapshot.id]) return prev;
          const next = { ...prev };
          delete next[peerSnapshot.id];
          return next;
        });
      }
    }
  };

  const toggleItem = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleSend = async () => {
    const validIds = selectedIds.filter((id) => items.some((item) => item.id === id));
    if (!selectedPeer || validIds.length === 0 || sending) return;
    const peerSnapshot = selectedPeer;
    setSending(true);
    const idx = peersRef.current.findIndex((p) => p.id === peerSnapshot.id);
    const targetPage = idx >= 0 ? Math.floor(idx / OUTER_PAGE_SIZE) : safeOrbitPage;
    if (targetPage !== safeOrbitPage) {
      pendingLaunchRef.current = {
        nodeKey: `peer:${peerSnapshot.id}`,
        accent: '#0D6EFF',
        createdAt: performance.now(),
      };
      setOrbitPage(targetPage);
    } else {
      launchCometToNode(`peer:${peerSnapshot.id}`, '#0D6EFF');
    }
    try {
      const ok = await onSendToPeer(peerSnapshot.id, validIds);
      if (ok) {
        setSelectedPeer(null);
      }
    } catch {
      // 失败时保留面板与多选状态便于用户重试
    } finally {
      setSending(false);
    }
  };

  /** 按欧氏距离查找当前轨道页磁吸节点，并同步支持直接拖放到下方任意设备卡片（含跨页设备），按可视区裁剪 */
  const findNearestMagnetKey = useCallback((clientX: number, clientY: number): string | null => {
    const scrollRect = scrollContainerRef.current?.getBoundingClientRect() ?? null;
    if (
      scrollRect &&
      (clientX < scrollRect.left ||
        clientX > scrollRect.right ||
        clientY < scrollRect.top ||
        clientY > scrollRect.bottom)
    ) {
      return null;
    }

    const stageRect = stageRef.current?.getBoundingClientRect() ?? null;
    const orbitClip =
      stageRect && scrollRect
        ? intersectRects(stageRect, scrollRect)
        : (stageRect ?? scrollRect);

    const validOrbitKeys = new Set<string>([
      ...visibleClientsRef.current.map((c) => `client:${c.clientId}`),
      ...visiblePeersRef.current.map((p) => `peer:${p.id}`),
    ]);
    let bestKey: string | null = null;
    let bestDist = MAGNET_RADIUS_PX;
    for (const [key, el] of Object.entries(nodeRefs.current)) {
      if (!el || !el.isConnected || !validOrbitKeys.has(key)) continue;
      const rect = el.getBoundingClientRect();
      if (orbitClip && !intersectRects(rect, orbitClip)) continue;
      const cxNode = rect.left + rect.width / 2;
      const cyNode = rect.top + rect.height / 2;
      const dist = Math.hypot(clientX - cxNode, clientY - cyNode);
      if (dist <= bestDist) {
        bestDist = dist;
        bestKey = key;
      }
    }
    if (bestKey) return bestKey;

    const allValidKeys = new Set<string>([
      ...clientsRef.current.map((c) => `client:${c.clientId}`),
      ...peersRef.current.map((p) => `peer:${p.id}`),
    ]);
    for (const [key, el] of Object.entries(listCardRefs.current)) {
      if (!el || !el.isConnected || !allValidKeys.has(key)) continue;
      const rect = el.getBoundingClientRect();
      const visibleRect = scrollRect ? intersectRects(rect, scrollRect) : rect;
      if (!visibleRect) continue;
      if (
        clientX >= visibleRect.left - 4 &&
        clientX <= visibleRect.right + 4 &&
        clientY >= visibleRect.top - 4 &&
        clientY <= visibleRect.bottom + 4
      ) {
        return key;
      }
    }
    return null;
  }, []);

  /** 引力甩传投递到内轨扫码设备（提醒查看 + 跨页自动切页发射光球 + 从待甩栏平滑收起，失败自动恢复） */
  const handleDropOnClient = useCallback(
    (client: ConnectedClient, itemId: string) => {
      if (!itemsRef.current.some((i) => i.id === itemId)) return;
      const friendly = getFriendlyDeviceName(
        client.deviceName,
        client.clientId,
        client.platform,
      );
      focusAndLaunchToClient(client);
      markSlingDismissed(itemId);
      if (onSendPulseWaveRef.current) {
        void onSendPulseWaveRef.current(client.clientId, itemId)
          .then((ok) => {
            if (ok) {
              onToastRef.current?.('success', `已提醒 ${friendly} 查看该内容`);
            } else {
              restoreSlingItem(itemId);
            }
          })
          .catch(() => {
            restoreSlingItem(itemId);
          });
      } else {
        onToastRef.current?.('success', `已提醒 ${friendly} 查看该内容`);
      }
    },
    [focusAndLaunchToClient, markSlingDismissed, restoreSlingItem],
  );

  /** 点击内轨设备或列表项：发射星轨光波（跨页自动切页并追踪） */
  const handlePulseClient = useCallback(
    (client: ConnectedClient) => {
      const friendly = getFriendlyDeviceName(
        client.deviceName,
        client.clientId,
        client.platform,
      );
      focusAndLaunchToClient(client);
      if (onSendPulseWaveRef.current) {
        void onSendPulseWaveRef.current(client.clientId, null)
          .then((ok) => {
            if (ok) {
              onToastRef.current?.('success', `已向 ${friendly} 发送星轨光波`);
            }
          })
          .catch(() => {});
      } else {
        onToastRef.current?.('success', `已向 ${friendly} 发送星轨光波`);
      }
    },
    [focusAndLaunchToClient],
  );

  /** 引力甩传投递到外轨节点（直传 + 跨页自动切页发射光球 + 从待甩栏平滑收起，失败自动恢复且零未捕获异常） */
  const handleDropOnPeer = useCallback(
    (peer: PeerDevice, itemId: string) => {
      if (!itemsRef.current.some((i) => i.id === itemId)) return;
      focusAndLaunchToPeer(peer);
      markSlingDismissed(itemId);
      // 立即触发真实直传，避免切 Tab 卸载丢失投递；失败或异常时撤回隐藏恢复显示
      void onSendToPeerRef.current(peer.id, [itemId])
        .then((ok) => {
          if (!ok) {
            restoreSlingItem(itemId);
          }
        })
        .catch(() => {
          restoreSlingItem(itemId);
        });
    },
    [focusAndLaunchToPeer, markSlingDismissed, restoreSlingItem],
  );

  /** 启动纯 Pointer Events 甩传（彻底规避 Windows Tauri WebView2 HTML5 OLE 拖放冲突） */
  const handleCapsulePointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>, item: RoomItem, label: string) => {
      if (e.button !== 0 || e.ctrlKey) return;
      cleanupDragListeners();

      const targetEl = e.currentTarget;
      let captured = false;

      pointerDragRef.current = {
        pointerId: e.pointerId,
        itemId: item.id,
        label,
        kind: item.kind,
        startX: e.clientX,
        startY: e.clientY,
        active: false,
      };
      magnetKeyRef.current = null;

      const onMove = (ev: PointerEvent) => {
        const drag = pointerDragRef.current;
        if (!drag || drag.pointerId !== ev.pointerId) return;

        if (!drag.active) {
          const dist = Math.hypot(ev.clientX - drag.startX, ev.clientY - drag.startY);
          if (dist <= DRAG_ACTIVATION_PX) return;
          drag.active = true;
          try {
            targetEl.setPointerCapture(ev.pointerId);
            captured = true;
          } catch {
            // 部分合成指针事件不支持捕获，由 window 监听兜底
          }
        }

        ev.preventDefault();
        setGhostDrag({
          itemId: drag.itemId,
          label: drag.label,
          kind: drag.kind,
          x: ev.clientX,
          y: ev.clientY,
        });

        const nextKey = findNearestMagnetKey(ev.clientX, ev.clientY);
        if (nextKey !== magnetKeyRef.current) {
          magnetKeyRef.current = nextKey;
          setMagnetTargetKey(nextKey);
        }
      };

      const finish = (ev: PointerEvent, cancelled: boolean) => {
        const drag = pointerDragRef.current;
        if (!drag || drag.pointerId !== ev.pointerId) return;

        cleanupDragListeners();
        pointerDragRef.current = null;
        if (captured) {
          captured = false;
          try {
            targetEl.releasePointerCapture(ev.pointerId);
          } catch {
            // 指针已自然释放时忽略
          }
        }

        const targetKey = cancelled ? null : magnetKeyRef.current;
        magnetKeyRef.current = null;
        setGhostDrag(null);
        setMagnetTargetKey(null);

        if (!drag.active || !targetKey) return;

        if (targetKey.startsWith('peer:')) {
          const peerId = targetKey.slice(5);
          const peer = peersRef.current.find((p) => p.id === peerId);
          if (peer) handleDropOnPeer(peer, drag.itemId);
        } else if (targetKey.startsWith('client:')) {
          const clientId = targetKey.slice(7);
          const client = clientsRef.current.find((c) => c.clientId === clientId);
          if (client) handleDropOnClient(client, drag.itemId);
        }
      };

      const onUp = (ev: PointerEvent) => finish(ev, false);
      const onCancel = (ev: PointerEvent) => finish(ev, true);
      const onLostCapture = (ev: PointerEvent) => finish(ev, true);
      const onBlur = () => {
        const drag = pointerDragRef.current;
        if (!drag) return;
        cleanupDragListeners();
        pointerDragRef.current = null;
        if (captured) {
          captured = false;
          try {
            targetEl.releasePointerCapture(drag.pointerId);
          } catch {
            // 指针已自然释放时忽略
          }
        }
        magnetKeyRef.current = null;
        setGhostDrag(null);
        setMagnetTargetKey(null);
      };
      windowDragListenersRef.current = {
        move: onMove,
        up: onUp,
        cancel: onCancel,
        blur: onBlur,
        targetEl,
        lostCapture: onLostCapture,
      };
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onBlur);
      targetEl.addEventListener('lostpointercapture', onLostCapture);
    },
    [cleanupDragListeners, findNearestMagnetKey, handleDropOnClient, handleDropOnPeer],
  );

  // 高密度设备列表过滤
  const normalizedQuery = deviceQuery.trim().toLowerCase();
  const filteredClients = useMemo(() => {
    if (!isHighDensityList || !normalizedQuery) return clients;
    return clients.filter((cli) => {
      const friendly = getFriendlyDeviceName(
        cli.deviceName,
        cli.clientId,
        cli.platform,
      );
      const hay = [
        friendly,
        cli.deviceName ?? '',
        getPlatformLabel(cli.platform),
        cli.platform,
        cli.ip,
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [clients, isHighDensityList, normalizedQuery]);

  const filteredPeers = useMemo(() => {
    if (!isHighDensityList || !normalizedQuery) return peers;
    return peers.filter((peer) => {
      const friendly = getFriendlyDeviceName(peer.name, peer.id, peer.platform);
      const hay = [
        friendly,
        peer.name,
        getPlatformLabel(peer.platform),
        peer.platform,
        peer.ip,
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [isHighDensityList, normalizedQuery, peers]);

  const friendlyHost = getFriendlyDeviceName(hostName, 'qdrop-host');
  const cx = stageSize.width / 2;
  const cy = stageSize.height / 2;

  // 外轨起始相位智能错开，避免与内轨同角度标签重叠
  const outerPhaseOffset =
    visibleClients.length > 0 && visiblePeers.length >= 4
      ? Math.PI / visiblePeers.length
      : 0;
  const innerLabelMaxW = visibleClients.length > 4 ? 'max-w-[92px]' : 'max-w-[126px]';
  const outerLabelMaxW = visiblePeers.length > 4 ? 'max-w-[104px]' : 'max-w-[132px]';
  const isInnerOrbitEmptyOnPage = hasOrbitPagination && visibleClients.length === 0;
  const isOuterOrbitEmptyOnPage = hasOrbitPagination && visiblePeers.length === 0;

  // 动态横向滚动边缘渐隐蒙版
  const trayMaskImage = trayScrollState.hasOverflow
    ? `linear-gradient(to right, ${trayScrollState.canLeft ? 'transparent 0%, #000 7%' : '#000 0%'}, ${trayScrollState.canRight ? '#000 92%, transparent 100%' : '#000 100%'})`
    : undefined;

  return (
    <div
      ref={scrollContainerRef}
      className="qdrop-scroll flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3.5 pb-3"
    >
      {/* 顶部栏 */}
      <div className="flex shrink-0 items-center justify-between">
        <div>
          <h2
            className="flex items-center gap-1.5 text-[13px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            <Orbit className="h-3.5 w-3.5" style={{ color: 'var(--text-brand)' }} />
            <span>活体星轨雷达</span>
          </h2>
          <p
            className="text-[11px]"
            style={{ color: 'var(--text-tertiary)' }}
          >
            内轨 {clients.length} 台扫码设备 · 外轨 {peers.length} 台局域网节点
          </p>
        </div>
        <button
          type="button"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
          className="glass-card flex h-7.5 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-surface-hover)] active:scale-95 disabled:opacity-60"
          style={{ color: 'var(--text-secondary)' }}
        >
          <RefreshCw
            className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`}
          />
          <span>声呐扫描</span>
        </button>
      </div>

      {/* 活体双星环宇宙舞台（点击发射光球全程零暂停，Canvas 单 rAF 60fps 追踪） */}
      <div
        className="glass-card relative flex w-full shrink-0 flex-col overflow-hidden rounded-[22px]"
        style={{
          background: 'var(--radar-stage-bg)',
          borderColor: 'var(--radar-stage-border)',
        }}
      >
        <div
          ref={stageRef}
          className="relative mx-auto w-full max-w-[460px]"
          style={{ height: STAGE_HEIGHT }}
        >
          {/* 静态星环轨道 + 温柔扫描光扇（SVG 层，永久流畅旋转不暂停） */}
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
            viewBox={`0 0 ${stageSize.width} ${stageSize.height}`}
            preserveAspectRatio="xMidYMid meet"
          >
            <defs key={effectiveTheme ?? 'auto'}>
              <linearGradient id="qdropRadarSweep" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop
                  offset="0%"
                  style={{
                    stopColor: 'var(--radar-sweep-start)',
                    stopOpacity: 'var(--radar-sweep-start-opacity)',
                  }}
                />
                <stop
                  offset="100%"
                  style={{
                    stopColor: 'var(--radar-sweep-end)',
                    stopOpacity: 'var(--radar-sweep-end-opacity)',
                  }}
                />
              </linearGradient>
              <radialGradient id="qdropCoreNebula" cx="50%" cy="50%" r="50%">
                <stop offset="0%" style={{ stopColor: 'var(--radar-nebula-core)' }} />
                <stop offset="55%" style={{ stopColor: 'var(--radar-nebula-mid)' }} />
                <stop offset="100%" style={{ stopColor: 'var(--radar-nebula-outer)' }} />
              </radialGradient>
            </defs>

            <circle cx={cx} cy={cy} r={156} fill="url(#qdropCoreNebula)" />

            {/* 内轨：青翠扫码设备星环 */}
            <circle
              cx={cx}
              cy={cy}
              r={INNER_ORBIT_RADIUS}
              fill="none"
              stroke="var(--radar-orbit-inner)"
              strokeDasharray="4 6"
              strokeWidth="1.25"
              className={`transition-opacity duration-300 ${isInnerOrbitEmptyOnPage ? 'opacity-35' : ''}`}
            />

            {/* 外轨：电光蓝局域网节点星环 */}
            <circle
              cx={cx}
              cy={cy}
              r={OUTER_ORBIT_RADIUS}
              fill="none"
              stroke="var(--radar-orbit-outer)"
              strokeWidth="1.2"
              className={`transition-opacity duration-300 ${isOuterOrbitEmptyOnPage ? 'opacity-35' : ''}`}
            />

            {/* 轻柔星尘微点 */}
            {[
              { a: 0.45, r: 52, o: 0.42 },
              { a: 1.95, r: 104, o: 0.34 },
              { a: 3.55, r: 152, o: 0.26 },
              { a: 5.15, r: 112, o: 0.36 },
              { a: 2.55, r: 148, o: 0.28 },
            ].map((d, idx) => (
              <circle
                key={idx}
                cx={cx + Math.cos(d.a) * d.r}
                cy={cy + Math.sin(d.a) * d.r}
                r={1.7}
                fill={idx % 2 === 0 ? 'var(--radar-dust-a)' : 'var(--radar-dust-b)'}
                opacity={d.o}
              />
            ))}

            {/* 柔美旋转扫描扇面 */}
            <g
              className="animate-radar-spin"
              style={{ transformOrigin: `${cx}px ${cy}px` }}
            >
              <path
                d={`M ${cx} ${cy} L ${cx} ${cy - OUTER_ORBIT_RADIUS} A ${OUTER_ORBIT_RADIUS} ${OUTER_ORBIT_RADIUS} 0 0 1 ${cx + OUTER_ORBIT_RADIUS * 0.78} ${cy - OUTER_ORBIT_RADIUS * 0.62} Z`}
                fill="url(#qdropRadarSweep)"
              />
            </g>
          </svg>

          {/* 内轨星环容器（当页最多 8 台，全程流畅旋转） */}
          <div
            ref={innerOrbitRef}
            className="animate-orbit-inner pointer-events-none absolute inset-0"
            style={{ transformOrigin: '50% 50%' }}
          >
            {visibleClients.map((client, idx) => {
              const angle =
                (idx / Math.max(1, visibleClients.length)) * Math.PI * 2 - Math.PI / 2;
              const offsetX = Math.cos(angle) * INNER_ORBIT_RADIUS;
              const offsetY = Math.sin(angle) * INNER_ORBIT_RADIUS;
              const nodeKey = `client:${client.clientId}`;
              const friendly = getFriendlyDeviceName(
                client.deviceName,
                client.clientId,
                client.platform,
              );
              const isMagnet = magnetTargetKey === nodeKey;

              return (
                <div
                  key={nodeKey}
                  className="pointer-events-auto absolute"
                  style={{
                    left: `calc(50% + ${offsetX}px)`,
                    top: `calc(50% + ${offsetY}px)`,
                    transform: 'translate(-50%, -50%)',
                  }}
                >
                  <div className="animate-orbit-inner-counter">
                    <button
                      ref={(el) => {
                        nodeRefs.current[nodeKey] = el;
                      }}
                      type="button"
                      onClick={() => handlePulseClient(client)}
                      className="group relative flex flex-col items-center gap-0.5 transition-transform duration-200 focus:outline-none"
                      style={{
                        transform: isMagnet ? 'scale(1.16)' : 'scale(1)',
                      }}
                      title={`${friendly} · 点击发送星轨光波（或拖卡提醒查看）`}
                    >
                      <div className="relative flex h-9.5 w-9.5 items-center justify-center rounded-full">
                        {isMagnet && (
                          <span
                            aria-hidden="true"
                            className="animate-magnet-halo pointer-events-none absolute -inset-1.5 rounded-full border-2"
                            style={{
                              borderColor: '#00E5D4',
                              boxShadow: '0 0 22px rgba(0, 229, 212, 0.58)',
                            }}
                          />
                        )}
                        <div
                          className="glass-elevated flex h-full w-full items-center justify-center rounded-full transition-shadow duration-200"
                          style={{
                            background: 'var(--radar-node-bg)',
                            borderColor: isMagnet
                              ? 'var(--brand-cyan)'
                              : 'var(--radar-node-client-border)',
                            color: 'var(--status-success)',
                            boxShadow: isMagnet
                              ? '0 0 22px rgba(0, 200, 190, 0.52)'
                              : 'var(--radar-node-client-shadow)',
                          }}
                        >
                          <PlatformIcon platform={client.platform} className="h-4 w-4" />
                          <span
                            className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--bg-canvas-elevated)]"
                            style={{ backgroundColor: 'var(--radar-dot-client)' }}
                          />
                        </div>
                      </div>
                      <span
                        className={`glass-pill ${innerLabelMaxW} truncate whitespace-nowrap rounded-full px-2 py-[1px] text-[10px] font-medium`}
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {friendly}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* 外轨星环容器（当页最多 8 台，与内轨反相缓转 + 相位错开） */}
          <div
            ref={outerOrbitRef}
            className="animate-orbit-outer pointer-events-none absolute inset-0"
            style={{ transformOrigin: '50% 50%' }}
          >
            {visiblePeers.map((peer, idx) => {
              const angle =
                (idx / Math.max(1, visiblePeers.length)) * Math.PI * 2 +
                outerPhaseOffset;
              const offsetX = Math.cos(angle) * OUTER_ORBIT_RADIUS;
              const offsetY = Math.sin(angle) * OUTER_ORBIT_RADIUS;
              const nodeKey = `peer:${peer.id}`;
              const friendly = getFriendlyDeviceName(
                peer.name,
                peer.id,
                peer.platform,
              );
              const selected = selectedPeer?.id === peer.id;
              const isMagnet = magnetTargetKey === nodeKey;

              return (
                <div
                  key={nodeKey}
                  className="pointer-events-auto absolute"
                  style={{
                    left: `calc(50% + ${offsetX}px)`,
                    top: `calc(50% + ${offsetY}px)`,
                    transform: 'translate(-50%, -50%)',
                  }}
                >
                  <div className="animate-orbit-outer-counter">
                    <button
                      ref={(el) => {
                        nodeRefs.current[nodeKey] = el;
                      }}
                      type="button"
                      onClick={() => openPeer(peer)}
                      className="group relative flex flex-col items-center gap-0.5 transition-transform duration-200 focus:outline-none"
                      style={{
                        transform: isMagnet ? 'scale(1.16)' : 'scale(1)',
                      }}
                      title={`${friendly} · ${peer.ip}:${peer.port}（点击或拖卡甩传）`}
                    >
                      <div className="relative flex h-10 w-10 items-center justify-center rounded-full">
                        {isMagnet && (
                          <span
                            aria-hidden="true"
                            className="animate-magnet-halo pointer-events-none absolute -inset-1.5 rounded-full border-2"
                            style={{
                              borderColor: '#0D6EFF',
                              boxShadow: '0 0 24px rgba(13, 110, 255, 0.56)',
                            }}
                          />
                        )}

                        <PeerProgressRing
                          peerId={peer.id}
                          peerName={peer.name}
                          peerIp={peer.ip}
                        />

                        <div
                          className="glass-elevated flex h-full w-full items-center justify-center rounded-full transition-shadow duration-200"
                          style={{
                            background: 'var(--radar-node-bg)',
                            borderColor:
                              isMagnet || selected
                                ? '#0D6EFF'
                                : 'var(--radar-node-peer-border)',
                            color: 'var(--brand-blue)',
                            boxShadow:
                              isMagnet || selected
                                ? 'var(--shadow-brand)'
                                : 'var(--radar-node-peer-shadow)',
                          }}
                        >
                          <PlatformIcon platform={peer.platform} className="h-4.5 w-4.5" />
                          {peer.acceptsDirectDrop && (
                            <span
                              className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--bg-canvas-elevated)]"
                              style={{ backgroundColor: 'var(--status-success)' }}
                            />
                          )}
                        </div>
                      </div>
                      <span
                        className={`glass-pill ${outerLabelMaxW} truncate whitespace-nowrap rounded-full px-2 py-[1px] text-[10px] font-medium`}
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {friendly}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* 中心可点击「本机主星」 */}
          <button
            type="button"
            onClick={() => void handleRefresh()}
            className="animate-core-breathe absolute top-1/2 left-1/2 z-20 flex h-12 w-12 items-center justify-center rounded-full text-white transition-transform active:scale-92"
            style={{
              background: 'var(--brand-gradient)',
            }}
            title="点击发出声呐扫描波并刷新节点"
            aria-label="点击发出声呐扫描波并刷新节点"
          >
            <Radio className="h-5 w-5" />
          </button>

          {/* 主星微标 */}
          <div className="pointer-events-none absolute top-[calc(50%+27px)] left-1/2 z-10 -translate-x-1/2">
            <span
              className="glass-pill max-w-[116px] truncate whitespace-nowrap rounded-full px-2 py-[0.5px] text-[9.5px] font-medium"
              style={{ color: 'var(--text-brand)' }}
            >
              {friendlyHost}
            </span>
          </div>

          {/* 单 Canvas 矢量声呐波 & 多目标动态追踪光球 & 命中涟漪层（高 DPI、按需 rAF、零重渲染） */}
          <canvas
            ref={canvasRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-30 h-full w-full"
          />

          {/* 空轨轻柔提示（底部） */}
          {peers.length === 0 && clients.length === 0 && (
            <div className="pointer-events-none absolute inset-x-0 bottom-2.5 z-10 text-center">
              <span
                className="glass-pill rounded-full px-3 py-1 text-[10.5px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                点击中心主星释放声呐波 · 扫码或局域网设备将入轨浮现
              </span>
            </div>
          )}
        </div>

        {/* 按需星轨翻页胶囊（仅当内轨或外轨 > 8 台时浮现，零重叠遮挡） */}
        {hasOrbitPagination && (
          <div className="flex justify-center pb-2.5">
            <div className="glass-pill inline-flex items-center gap-1 rounded-full px-1.5 py-0.5">
              <button
                type="button"
                disabled={safeOrbitPage <= 0}
                onClick={() => setOrbitPage((prev) => Math.max(0, prev - 1))}
                className="flex h-5.5 w-5.5 items-center justify-center rounded-full transition hover:bg-[var(--bg-inset)] disabled:opacity-30"
                style={{ color: 'var(--text-secondary)' }}
                aria-label="上一轨道页"
                title="上一轨道页"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span
                className="tabular-nums px-1.5 text-[10.5px] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                轨道 {safeOrbitPage + 1} / {totalOrbitPages}
                <span style={{ color: 'var(--text-tertiary)' }}>
                  {' '}
                  · 当页 {visibleClients.length + visiblePeers.length} 台
                </span>
              </span>
              <button
                type="button"
                disabled={safeOrbitPage >= totalOrbitPages - 1}
                onClick={() =>
                  setOrbitPage((prev) => Math.min(totalOrbitPages - 1, prev + 1))
                }
                className="flex h-5.5 w-5.5 items-center justify-center rounded-full transition hover:bg-[var(--bg-inset)] disabled:opacity-30"
                style={{ color: 'var(--text-secondary)' }}
                aria-label="下一轨道页"
                title="下一轨道页"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 引力甩传（Drag-to-Orbit）横向胶囊条 */}
      <div className="shrink-0">
        <div className="mb-1.5 flex items-center justify-between gap-2 px-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="flex shrink-0 items-center gap-1 text-[11px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Sparkles className="h-3 w-3" style={{ color: 'var(--brand-cyan)' }} />
              <span>拖起文件卡甩向星轨</span>
            </span>
            {draggingItemId && (
              <span
                className="truncate text-[10.5px] font-medium"
                style={{ color: 'var(--text-brand)' }}
              >
                松手发射光球…
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {dismissedCount > 0 && (
              <button
                type="button"
                onClick={handleResetSlingTray}
                className="inline-flex h-5.5 items-center gap-1 rounded-full px-2 text-[10.5px] font-medium transition hover:bg-[var(--bg-surface-hover)] active:scale-95"
                style={{
                  color: 'var(--text-tertiary)',
                  background: 'var(--bg-inset)',
                }}
                title="恢复显示全部已甩送的待甩条目（原房间内容始终保留）"
              >
                <RotateCcw className="h-2.5 w-2.5" />
                <span className="tabular-nums">复位 ({dismissedCount})</span>
              </button>
            )}

            {hasVisibleCapsules && trayScrollState.hasOverflow && (
              <div className="inline-flex items-center gap-0.5">
                <button
                  type="button"
                  disabled={!trayScrollState.canLeft}
                  onClick={() => scrollTrayBy(-1)}
                  className="glass-card flex h-5.5 w-5.5 items-center justify-center rounded-full transition hover:bg-[var(--bg-surface-hover)] active:scale-92 disabled:opacity-35"
                  style={{ color: 'var(--text-secondary)' }}
                  aria-label="向左滚动甩传栏"
                  title="向左滚动"
                >
                  <ChevronLeft className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  disabled={!trayScrollState.canRight}
                  onClick={() => scrollTrayBy(1)}
                  className="glass-card flex h-5.5 w-5.5 items-center justify-center rounded-full transition hover:bg-[var(--bg-surface-hover)] active:scale-92 disabled:opacity-35"
                  style={{ color: 'var(--text-secondary)' }}
                  aria-label="向右滚动甩传栏"
                  title="向右滚动"
                >
                  <ChevronRight className="h-3 w-3" />
                </button>
              </div>
            )}
          </div>
        </div>

        {items.length === 0 ? (
          <div
            className="rounded-full px-3 py-1.5 text-center text-[11px]"
            style={{
              background: 'var(--bg-inset)',
              color: 'var(--text-tertiary)',
            }}
          >
            房间暂无可甩传内容，先去「房间」添加文件或文字
          </div>
        ) : remainingCapsules.length === 0 ? (
          <div
            className="rounded-full px-3 py-1.5 text-center text-[11px]"
            style={{
              background: 'var(--bg-inset)',
              color: 'var(--text-tertiary)',
            }}
          >
            当前内容已全部甩送 · 可点右侧复位
          </div>
        ) : (
          <div
            ref={trayScrollRef}
            className="no-scrollbar overflow-x-auto pb-0.5"
            style={
              trayMaskImage
                ? {
                    WebkitMaskImage: trayMaskImage,
                    maskImage: trayMaskImage,
                  }
                : undefined
            }
          >
            <div ref={trayContentRef} className="flex w-max items-center gap-1.5">
              {remainingCapsules.map((item) => {
                const isDraggingThis = draggingItemId === item.id;
                const isExiting = exitingSlingIds.has(item.id);
                const shortLabel = getItemDisplayLabel(item, 22);
                const fullLabel = getItemDisplayLabel(item);
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={isExiting}
                    onPointerDown={(e) => handleCapsulePointerDown(e, item, shortLabel)}
                    className="glass-card flex shrink-0 touch-none select-none cursor-grab items-center gap-1.5 rounded-full px-2.5 py-1.5 text-[11px] font-medium transition-all duration-150 hover:border-[var(--border-brand)] hover:bg-[var(--bg-surface-hover)] active:scale-95 active:cursor-grabbing"
                    style={{
                      color: 'var(--text-primary)',
                      opacity: isExiting ? 0 : isDraggingThis ? 0.45 : 1,
                      transform: isExiting ? 'scale(0.86) translateY(-4px)' : undefined,
                      borderColor: isDraggingThis
                        ? 'var(--brand-cyan)'
                        : 'var(--border-subtle)',
                    }}
                    title={`拖动「${fullLabel}」到上方星轨气泡或下方设备卡片甩传`}
                  >
                    <span style={{ color: 'var(--text-brand)' }}>
                      <SmallKindIcon kind={item.kind} />
                    </span>
                    <span className="max-w-[144px] truncate">{shortLabel}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* 节点快速选择列表（> 6 台自动切换搜索框 + 紧凑双列网格） */}
      {totalDeviceCount > 0 && !selectedPeer && (
        <div className="space-y-1.5">
          {isHighDensityList && (
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2"
                style={{ color: 'var(--text-tertiary)' }}
              />
              <input
                type="text"
                value={deviceQuery}
                onChange={(e) => setDeviceQuery(e.target.value)}
                placeholder="筛选设备名、平台或 IP…"
                className="glass-card h-8 w-full rounded-full pr-8 pl-8 text-[11.5px] outline-none transition focus:border-[var(--border-brand)]"
                style={{
                  color: 'var(--text-primary)',
                  background: 'var(--bg-surface)',
                }}
              />
              {deviceQuery && (
                <button
                  type="button"
                  onClick={() => setDeviceQuery('')}
                  className="absolute top-1/2 right-2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full hover:bg-[var(--bg-inset)]"
                  style={{ color: 'var(--text-tertiary)' }}
                  aria-label="清空筛选"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          {filteredClients.length === 0 && filteredPeers.length === 0 ? (
            <div
              className="rounded-2xl px-3 py-4 text-center text-[11.5px]"
              style={{
                background: 'var(--bg-inset)',
                color: 'var(--text-tertiary)',
              }}
            >
              未找到匹配的在线设备
            </div>
          ) : (
            <div className={isHighDensityList ? 'grid grid-cols-2 gap-1.5' : 'space-y-1.5'}>
              {filteredClients.map((cli) => {
                const friendly = getFriendlyDeviceName(
                  cli.deviceName,
                  cli.clientId,
                  cli.platform,
                );
                const cardKey = `client:${cli.clientId}`;
                const isCardMagnet = Boolean(draggingItemId) && magnetTargetKey === cardKey;
                return (
                  <button
                    key={`list-cli-${cli.clientId}`}
                    ref={(el) => {
                      listCardRefs.current[cardKey] = el;
                    }}
                    type="button"
                    onClick={() => handlePulseClient(cli)}
                    className={`group glass-card glass-card-hover flex w-full items-center justify-between text-left transition-all duration-150 ${
                      isHighDensityList
                        ? 'gap-1.5 rounded-[14px] px-2.5 py-2'
                        : 'gap-2.5 rounded-[16px] px-3 py-2'
                    } ${isCardMagnet ? 'scale-[1.012]' : ''}`}
                    style={
                      isCardMagnet
                        ? {
                            borderColor: 'var(--brand-cyan)',
                            background: 'var(--bg-surface-hover)',
                            boxShadow:
                              '0 0 0 1.5px rgba(0, 229, 212, 0.55), 0 8px 22px rgba(0, 229, 212, 0.22)',
                          }
                        : undefined
                    }
                    title={`${friendly} · 内轨 · ${getPlatformLabel(cli.platform)} · ${cli.ip}（支持直接拖卡投送）`}
                  >
                    <div
                      className={`flex min-w-0 items-center ${
                        isHighDensityList ? 'gap-2' : 'gap-2.5'
                      }`}
                    >
                      <div
                        className={`flex shrink-0 items-center justify-center rounded-xl ${
                          isHighDensityList ? 'h-7 w-7' : 'h-8 w-8'
                        }`}
                        style={{
                          background: 'var(--status-success-bg)',
                          color: 'var(--status-success)',
                        }}
                      >
                        <PlatformIcon
                          platform={cli.platform}
                          className={isHighDensityList ? 'h-3.5 w-3.5' : 'h-4 w-4'}
                        />
                      </div>
                      <div className="min-w-0">
                        <p
                          className={`truncate font-semibold ${
                            isHighDensityList ? 'text-[11.5px]' : 'text-[12.5px]'
                          }`}
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {friendly}
                        </p>
                        <p
                          className="font-mono-tabular truncate text-[10px]"
                          style={{ color: 'var(--text-tertiary)' }}
                        >
                          内轨 · {getPlatformLabel(cli.platform)} · {cli.ip}
                        </p>
                      </div>
                    </div>
                    {!isHighDensityList && (
                      <span
                        className="shrink-0 rounded-full px-2.5 py-0.5 text-[10.5px] font-medium transition group-hover:brightness-95"
                        style={
                          isCardMagnet
                            ? {
                                background: 'var(--brand-gradient)',
                                color: '#FFFFFF',
                              }
                            : {
                                background: 'var(--status-success-bg)',
                                color: 'var(--status-success)',
                              }
                        }
                      >
                        {isCardMagnet ? '松手投送' : '发个光波'}
                      </span>
                    )}
                  </button>
                );
              })}

              {filteredPeers.map((peer) => {
                const friendly = getFriendlyDeviceName(
                  peer.name,
                  peer.id,
                  peer.platform,
                );
                const cardKey = `peer:${peer.id}`;
                const isCardMagnet = Boolean(draggingItemId) && magnetTargetKey === cardKey;
                return (
                  <div
                    key={`list-peer-${peer.id}`}
                    ref={(el) => {
                      listCardRefs.current[cardKey] = el;
                    }}
                    role="button"
                    tabIndex={0}
                    onClick={() => openPeer(peer, true)}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        openPeer(peer, true);
                      }
                    }}
                    className={`glass-card glass-card-hover flex w-full cursor-pointer items-center justify-between text-left transition-all duration-150 focus:outline-none ${
                      isHighDensityList
                        ? 'gap-1.5 rounded-[14px] px-2.5 py-2'
                        : 'gap-2.5 rounded-[16px] px-3 py-2.5'
                    } ${isCardMagnet ? 'scale-[1.012]' : ''}`}
                    style={
                      isCardMagnet
                        ? {
                            borderColor: 'var(--brand-blue)',
                            background: 'var(--bg-surface-hover)',
                            boxShadow:
                              '0 0 0 1.5px rgba(13, 110, 255, 0.52), 0 8px 22px rgba(13, 110, 255, 0.22)',
                          }
                        : undefined
                    }
                    title={`${friendly} · 外轨 · ${peer.ip}:${peer.port}（点击互动或直传，支持直接拖卡甩传）`}
                  >
                    <div
                      className={`flex min-w-0 items-center ${
                        isHighDensityList ? 'gap-2' : 'gap-2.5'
                      }`}
                    >
                      <div
                        className={`flex shrink-0 items-center justify-center rounded-xl ${
                          isHighDensityList ? 'h-7 w-7' : 'h-8.5 w-8.5'
                        }`}
                        style={{
                          background: 'var(--brand-gradient-soft)',
                          color: 'var(--text-brand)',
                        }}
                      >
                        <PlatformIcon
                          platform={peer.platform}
                          className={isHighDensityList ? 'h-3.5 w-3.5' : 'h-4 w-4'}
                        />
                      </div>
                      <div className="min-w-0">
                        <p
                          className={`truncate font-semibold ${
                            isHighDensityList ? 'text-[11.5px]' : 'text-[12.5px]'
                          }`}
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {friendly}
                        </p>
                        <p
                          className="font-mono-tabular mt-0.5 truncate text-[10px]"
                          style={{ color: 'var(--text-tertiary)' }}
                        >
                          {isHighDensityList
                            ? `外轨 · ${getPlatformLabel(peer.platform)} · ${peer.ip}`
                            : `外轨 · ${getPlatformLabel(peer.platform)} · ${peer.ip}:${peer.port} · ${formatRelativeTime(peer.lastSeenAt)}`}
                        </p>
                      </div>
                    </div>
                    {!isHighDensityList && (
                      <div className="flex shrink-0 items-center gap-1.5">
                        {isCardMagnet ? (
                          <span
                            className="flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
                            style={{
                              background: 'var(--brand-gradient)',
                              color: '#FFFFFF',
                            }}
                          >
                            <Send className="h-3 w-3" />
                            松手直传
                          </span>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handlePulsePeer(peer);
                              }}
                              className="flex h-6.5 shrink-0 items-center gap-1 rounded-full px-2.5 text-[10.5px] font-medium transition hover:brightness-95 active:scale-95"
                              style={{
                                background: 'var(--status-success-bg)',
                                color: 'var(--status-success)',
                              }}
                              title={`向 ${friendly} 发送星轨光波`}
                            >
                              <Sparkles className="h-2.5 w-2.5" />
                              <span>发个光波</span>
                            </button>
                            <span
                              className="flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
                              style={{
                                background: 'var(--brand-gradient-soft)',
                                color: 'var(--text-brand)',
                              }}
                            >
                              <Send className="h-3 w-3" />
                              互动
                            </span>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 选中外轨电脑节点的轻量「电脑互动面板」 */}
      {selectedPeer && (
        <div className="glass-card animate-panel-in space-y-2.5 rounded-[20px] p-3">
          {/* 1. 顶部：设备名 + IP:端口 + 快捷「发个光波」+ 关闭 */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <div
                className="flex h-7.5 w-7.5 shrink-0 items-center justify-center rounded-full"
                style={{
                  background: 'var(--brand-gradient-soft)',
                  color: 'var(--text-brand)',
                }}
              >
                <PlatformIcon
                  platform={selectedPeer.platform}
                  className="h-3.5 w-3.5"
                />
              </div>
              <div className="min-w-0">
                <p
                  className="truncate text-[12.5px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {getFriendlyDeviceName(
                    selectedPeer.name,
                    selectedPeer.id,
                    selectedPeer.platform,
                  )}
                </p>
                <p
                  className="font-mono-tabular truncate text-[10px]"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  {selectedPeer.ip}:{selectedPeer.port}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => handlePulsePeer(selectedPeer)}
                className="flex h-6.5 items-center gap-1 rounded-full px-2.5 text-[10.5px] font-medium transition hover:brightness-95 active:scale-95"
                style={{
                  background: 'var(--status-success-bg)',
                  color: 'var(--status-success)',
                }}
                title="向对方电脑发射星轨光波"
              >
                <Sparkles className="h-2.5 w-2.5" />
                <span>发个光波</span>
              </button>
              <button
                type="button"
                onClick={() => setSelectedPeer(null)}
                className="flex h-6.5 w-6.5 items-center justify-center rounded-full hover:bg-[var(--bg-inset)]"
                style={{ color: 'var(--text-tertiary)' }}
                aria-label="关闭互动面板"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* 2. 直接发消息输入框（回车直发，Shift+Enter 换行） */}
          <div
            className="flex items-end gap-1.5 rounded-2xl border p-1.5 pl-2.5 transition focus-within:border-[var(--border-brand)]"
            style={{
              background: 'var(--bg-inset)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <textarea
              rows={1}
              value={peerTextDraft}
              onChange={(e) => setPeerTextDraft(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.nativeEvent.keyCode !== 229
                ) {
                  e.preventDefault();
                  void handleSendPeerText();
                }
              }}
              placeholder="直接发消息到对方电脑（回车发送）…"
              className="qdrop-scroll max-h-20 min-h-[26px] flex-1 resize-none bg-transparent py-1 text-[12px] leading-snug outline-none"
              style={{ color: 'var(--text-primary)' }}
            />
            <button
              type="button"
              disabled={!peerTextDraft.trim() || sendingPeerText}
              onClick={() => void handleSendPeerText()}
              className="flex h-7 shrink-0 items-center gap-1 rounded-full px-3 text-[11px] font-semibold text-white transition active:scale-95 disabled:opacity-40"
              style={{
                background: 'var(--brand-gradient)',
                boxShadow: 'var(--shadow-brand)',
              }}
              title="直投文本到对方电脑房间"
            >
              <Send className="h-3 w-3" />
              <span>{sendingPeerText ? '发送中' : '发送'}</span>
            </button>
          </div>

          {/* 3. 直接选文件直传按钮 */}
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              disabled={sendingPeerFiles}
              onClick={() => void handlePickAndSendPeerFiles()}
              className="glass-card flex h-7.5 items-center gap-1.5 rounded-full px-3 text-[11.5px] font-medium transition hover:border-[var(--border-brand)] hover:bg-[var(--bg-surface-hover)] active:scale-95 disabled:opacity-50"
              style={{ color: 'var(--text-primary)' }}
            >
              <Paperclip
                className="h-3.5 w-3.5"
                style={{ color: 'var(--text-brand)' }}
              />
              <span>{sendingPeerFiles ? '正在直传文件…' : '选文件直传'}</span>
            </button>
            <span
              className="text-[10.5px]"
              style={{ color: 'var(--text-tertiary)' }}
            >
              免配对直投对方电脑房间
            </span>
          </div>

          {/* 4. 下方紧凑保留「从当前房间勾选直传」 */}
          <div
            className="border-t pt-2"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            {items.length === 0 ? (
              <p
                className="py-1 text-center text-[11px]"
                style={{ color: 'var(--text-tertiary)' }}
              >
                当前房间暂无内容，上方可直接发消息或选文件直传
              </p>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setRoomPickerOpen((v) => !v)}
                  className="flex w-full items-center justify-between rounded-lg px-1 py-0.5 text-[11px] font-medium transition hover:bg-[var(--bg-inset)]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span>从当前房间勾选直传（{items.length} 项）</span>
                  {roomPickerOpen ? (
                    <ChevronUp className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" />
                  )}
                </button>

                {roomPickerOpen && (
                  <div className="mt-1.5">
                    <div className="qdrop-scroll max-h-28 space-y-1 overflow-y-auto pr-0.5">
                      {items.map((item) => {
                        const checked = selectedIds.includes(item.id);
                        const displayLabel = getItemDisplayLabel(item);
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => toggleItem(item.id)}
                            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors"
                            style={{
                              background: checked
                                ? 'var(--brand-gradient-soft)'
                                : 'var(--bg-inset)',
                            }}
                            title={displayLabel}
                          >
                            <span
                              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-md border"
                              style={{
                                borderColor: checked
                                  ? 'transparent'
                                  : 'var(--border-default)',
                                background: checked
                                  ? 'var(--brand-gradient)'
                                  : 'transparent',
                                color: '#FFFFFF',
                              }}
                            >
                              {checked && <Check className="h-2.5 w-2.5" />}
                            </span>
                            <span
                              className="min-w-0 flex-1 truncate text-[11.5px]"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {displayLabel}
                            </span>
                            {item.fileMeta && (
                              <span
                                className="font-mono-tabular shrink-0 text-[10px]"
                                style={{ color: 'var(--text-tertiary)' }}
                              >
                                {formatBytes(item.fileMeta.sizeBytes)}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    <div className="mt-2 flex items-center justify-between gap-2">
                      <span
                        className="text-[11px]"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        已选 {selectedIds.length} 项
                      </span>
                      <button
                        type="button"
                        disabled={selectedIds.length === 0 || sending}
                        onClick={() => void handleSend()}
                        className="flex h-7 items-center gap-1 rounded-full px-3 text-[11px] font-semibold text-white transition active:scale-95 disabled:opacity-40"
                        style={{
                          background: 'var(--brand-gradient)',
                          boxShadow: 'var(--shadow-brand)',
                        }}
                      >
                        <Send className="h-3 w-3" />
                        <span>{sending ? '发射中…' : '立即直传'}</span>
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* Pointer Events 悬浮青蓝玻璃幽灵胶囊（1:1 跟手飞移） */}
      {ghostDrag && (
        <div
          aria-hidden="true"
          className="glass-elevated flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11.5px] font-semibold whitespace-nowrap"
          style={{
            position: 'fixed',
            left: ghostDrag.x,
            top: ghostDrag.y,
            transform: 'translate(-50%, -50%) scale(1.04)',
            pointerEvents: 'none',
            zIndex: 60,
            color: 'var(--text-primary)',
            borderColor: magnetTargetKey
              ? 'var(--brand-cyan)'
              : 'var(--border-brand)',
            boxShadow: magnetTargetKey
              ? '0 10px 28px rgba(0, 229, 212, 0.34), 0 0 0 1.5px rgba(0, 229, 212, 0.6)'
              : '0 10px 26px rgba(13, 110, 255, 0.24), 0 0 16px rgba(0, 229, 212, 0.26)',
          }}
        >
          <span style={{ color: 'var(--text-brand)' }}>
            <SmallKindIcon kind={ghostDrag.kind} />
          </span>
          <span className="max-w-[160px] truncate">{ghostDrag.label}</span>
        </div>
      )}
    </div>
  );
}

/** 外轨节点环形进度指示器：独立订阅 `useActiveTransfers`，避免 80ms 进度刷新重绘整个星轨舞台。 */
function PeerProgressRing({
  peerId,
  peerName,
  peerIp,
}: {
  peerId: string;
  peerName: string;
  peerIp: string;
}) {
  const activeTransfers = useActiveTransfers();
  let progress: number | undefined;

  for (const tr of activeTransfers) {
    if (tr.status !== 'active' && tr.status !== 'pending') continue;
    const matched = tr.clientId
      ? tr.clientId === peerId
      : Boolean(
          tr.deviceName &&
            (tr.deviceName === peerName || tr.deviceName.includes(peerIp)),
        );
    if (matched) {
      const clamped = Math.min(100, tr.progressPercent);
      progress = progress === undefined ? clamped : Math.max(progress, clamped);
    }
  }

  if (progress === undefined) return null;

  const ringRadius = 21;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const strokeDashoffset = ringCircumference * (1 - progress / 100);

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 48 48"
      className="pointer-events-none absolute -inset-1 -rotate-90"
    >
      <circle
        cx="24"
        cy="24"
        r={ringRadius}
        fill="none"
        stroke="rgba(13, 110, 255, 0.18)"
        strokeWidth="2.6"
      />
      <circle
        cx="24"
        cy="24"
        r={ringRadius}
        fill="none"
        stroke="#00E5D4"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeDasharray={ringCircumference}
        strokeDashoffset={strokeDashoffset}
        style={{
          transition: 'stroke-dashoffset 220ms ease-out',
          filter: 'drop-shadow(0 0 4px rgba(0, 229, 212, 0.7))',
        }}
      />
    </svg>
  );
}
