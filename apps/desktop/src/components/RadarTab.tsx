import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  FileImage,
  FileText,
  Laptop,
  Link2,
  Monitor,
  Orbit,
  Package,
  Radio,
  RefreshCw,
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
  getPlatformLabel,
} from '../utils/format';
import { playCometLaunch } from '../utils/sound';
import { useActiveTransfers } from '../utils/transferStore';

interface RadarTabProps {
  peers: PeerDevice[];
  clients?: ConnectedClient[];
  hostName?: string;
  soundEnabled?: boolean;
  items: RoomItem[];
  onRefreshPeers: () => Promise<void>;
  onSendToPeer: (peerId: string, itemIds: string[]) => Promise<void>;
  onSendPulseWave?: (clientId: string, itemId?: string | null) => Promise<void>;
  onToast?: (level: ToastLevel, title: string, description?: string) => void;
}

interface SonarPulse {
  id: string;
  delayMs: number;
}

interface CometFlight {
  id: string;
  stageWidth: number;
  stageHeight: number;
  startX: number;
  startY: number;
  ctrlX: number;
  ctrlY: number;
  endX: number;
  endY: number;
  progress: number;
  accent: string;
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

interface ImpactRipple {
  id: string;
  x: number;
  y: number;
  accent: string;
}

const STAGE_HEIGHT = 324;
const INNER_ORBIT_RADIUS = 74;
const OUTER_ORBIT_RADIUS = 134;
const COMET_DURATION_MS = 550;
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

export function RadarTab({
  peers,
  clients = [],
  hostName = '本机主星',
  soundEnabled = false,
  items,
  onRefreshPeers,
  onSendToPeer,
  onSendPulseWave,
  onToast,
}: RadarTabProps) {
  const [selectedPeer, setSelectedPeer] = useState<PeerDevice | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [sending, setSending] = useState(false);
  const [ghostDrag, setGhostDrag] = useState<GhostDrag | null>(null);
  const [magnetTargetKey, setMagnetTargetKey] = useState<string | null>(null);
  const [sonarPulses, setSonarPulses] = useState<SonarPulse[]>([]);
  const [comets, setComets] = useState<CometFlight[]>([]);
  const [impacts, setImpacts] = useState<ImpactRipple[]>([]);
  const [stageSize, setStageSize] = useState({ width: 360, height: STAGE_HEIGHT });

  const stageRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const timersRef = useRef<number[]>([]);
  const rafIdsRef = useRef<number[]>([]);
  const pointerDragRef = useRef<PointerDragState | null>(null);
  const magnetKeyRef = useRef<string | null>(null);
  const windowDragListenersRef = useRef<{
    move: (ev: PointerEvent) => void;
    up: (ev: PointerEvent) => void;
    cancel: (ev: PointerEvent) => void;
  } | null>(null);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const clientsRef = useRef(clients);
  clientsRef.current = clients;
  const peersRef = useRef(peers);
  peersRef.current = peers;
  const onSendToPeerRef = useRef(onSendToPeer);
  onSendToPeerRef.current = onSendToPeer;
  const onSendPulseWaveRef = useRef(onSendPulseWave);
  onSendPulseWaveRef.current = onSendPulseWave;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const draggingItemId = ghostDrag?.itemId ?? null;
  const orbitPaused = Boolean(draggingItemId) || comets.length > 0;

  // 动态测量星盘尺寸（保证彗星坐标在任意窗口宽度下精准对齐）
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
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
  }, []);

  const cleanupDragListeners = useCallback(() => {
    const active = windowDragListenersRef.current;
    if (!active) return;
    window.removeEventListener('pointermove', active.move);
    window.removeEventListener('pointerup', active.up);
    window.removeEventListener('pointercancel', active.cancel);
    windowDragListenersRef.current = null;
  }, []);

  // 卸载时清理所有定时器、rAF 与全局指针监听
  useEffect(() => {
    return () => {
      cleanupDragListeners();
      timersRef.current.forEach((id) => window.clearTimeout(id));
      timersRef.current = [];
      rafIdsRef.current.forEach((id) => window.cancelAnimationFrame(id));
      rafIdsRef.current = [];
    };
  }, [cleanupDragListeners]);

  // 自动将选中条目与当前房间条目取交集
  useEffect(() => {
    const validSet = new Set(items.map((item) => item.id));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => validSet.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [items]);

  const scheduleTimer = (fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter((t) => t !== id);
      fn();
    }, ms);
    timersRef.current.push(id);
  };

  /** 触发中心主星 3 圈青蓝声呐扫描波 */
  const triggerSonarPulse = useCallback(() => {
    const batchId = `sonar_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const pulses: SonarPulse[] = [
      { id: `${batchId}_0`, delayMs: 0 },
      { id: `${batchId}_1`, delayMs: 210 },
      { id: `${batchId}_2`, delayMs: 420 },
    ];
    setSonarPulses((prev) => [...prev.slice(-6), ...pulses]);
    const ids = new Set(pulses.map((p) => p.id));
    scheduleTimer(() => {
      setSonarPulses((prev) => prev.filter((p) => !ids.has(p.id)));
    }, 2200);
  }, []);

  const handleRefresh = async () => {
    triggerSonarPulse();
    if (soundEnabled) {
      playCometLaunch();
    }
    setRefreshing(true);
    try {
      await onRefreshPeers();
    } finally {
      scheduleTimer(() => setRefreshing(false), 420);
    }
  };

  /** 沿二次贝塞尔弧线从中心主星发射青蓝流光彗星到目标星轨气泡 */
  const launchCometToNode = useCallback(
    (
      nodeKey: string,
      accent: string,
      onArrive?: () => void,
    ) => {
      if (soundEnabled) {
        playCometLaunch();
      }

      const stageEl = stageRef.current;
      const targetEl = nodeRefs.current[nodeKey];
      if (!stageEl || !targetEl || prefersReducedMotion()) {
        onArrive?.();
        return;
      }

      const stageRect = stageEl.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const stageWidth = stageRect.width || stageSize.width;
      const stageHeight = stageRect.height || stageSize.height;
      const startX = stageWidth / 2;
      const startY = stageHeight / 2;
      const endX = targetRect.left - stageRect.left + targetRect.width / 2;
      const endY = targetRect.top - stageRect.top + targetRect.height / 2;
      setStageSize((prev) =>
        Math.abs(prev.width - stageWidth) > 0.5 ||
        Math.abs(prev.height - stageHeight) > 0.5
          ? { width: stageWidth, height: stageHeight }
          : prev,
      );

      const dx = endX - startX;
      const dy = endY - startY;
      const dist = Math.hypot(dx, dy) || 1;
      // 垂直于连线的柔和甩传弧度控制点
      const nx = -dy / dist;
      const ny = dx / dist;
      const arcOffset = Math.min(54, dist * 0.42);
      const ctrlX = (startX + endX) / 2 + nx * arcOffset;
      const ctrlY = (startY + endY) / 2 + ny * arcOffset;

      const cometId = `c_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const startTime = performance.now();

      setComets((prev) => [
        ...prev.slice(-4),
        {
          id: cometId,
          stageWidth,
          stageHeight,
          startX,
          startY,
          ctrlX,
          ctrlY,
          endX,
          endY,
          progress: 0,
          accent,
        },
      ]);

      const step = (now: number) => {
        const raw = Math.min(1, (now - startTime) / COMET_DURATION_MS);
        // 丝滑先快后收缓动
        const eased = 1 - (1 - raw) ** 2.6;

        setComets((prev) =>
          prev.map((c) => (c.id === cometId ? { ...c, progress: eased } : c)),
        );

        if (raw < 1) {
          const rid = window.requestAnimationFrame(step);
          rafIdsRef.current.push(rid);
        } else {
          setComets((prev) => prev.filter((c) => c.id !== cometId));
          const impactId = `imp_${cometId}`;
          setImpacts((prev) => [
            ...prev.slice(-4),
            { id: impactId, x: endX, y: endY, accent },
          ]);
          scheduleTimer(() => {
            setImpacts((prev) => prev.filter((im) => im.id !== impactId));
          }, 620);
          onArrive?.();
        }
      };

      const initialRid = window.requestAnimationFrame(step);
      rafIdsRef.current.push(initialRid);
    },
    [soundEnabled],
  );

  const openPeer = (peer: PeerDevice) => {
    setSelectedPeer(peer);
    if (items.length > 0) {
      setSelectedIds([items[0].id]);
    } else {
      setSelectedIds([]);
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
    launchCometToNode(`peer:${peerSnapshot.id}`, '#0D6EFF');
    try {
      await onSendToPeer(peerSnapshot.id, validIds);
      setSelectedPeer(null);
    } finally {
      setSending(false);
    }
  };

  /** 按欧氏距离查找磁吸半径内的最近有效星轨节点 */
  const findNearestMagnetKey = useCallback((clientX: number, clientY: number): string | null => {
    const validKeys = new Set<string>([
      ...clientsRef.current.map((c) => `client:${c.clientId}`),
      ...peersRef.current.map((p) => `peer:${p.id}`),
    ]);
    let bestKey: string | null = null;
    let bestDist = MAGNET_RADIUS_PX;
    for (const [key, el] of Object.entries(nodeRefs.current)) {
      if (!el || !validKeys.has(key)) continue;
      const rect = el.getBoundingClientRect();
      const cxNode = rect.left + rect.width / 2;
      const cyNode = rect.top + rect.height / 2;
      const dist = Math.hypot(clientX - cxNode, clientY - cyNode);
      if (dist <= bestDist) {
        bestDist = dist;
        bestKey = key;
      }
    }
    return bestKey;
  }, []);

  /** 引力甩传投递到内轨手机或外轨电脑节点 */
  const handleDropOnClient = useCallback(
    (client: ConnectedClient, itemId: string) => {
      if (!itemsRef.current.some((i) => i.id === itemId)) return;
      const friendly = getFriendlyDeviceName(
        client.deviceName,
        client.clientId,
        client.platform,
      );
      if (onSendPulseWaveRef.current) {
        void onSendPulseWaveRef.current(client.clientId, itemId).catch(() => {});
      }
      launchCometToNode(`client:${client.clientId}`, '#00E5D4');
      onToastRef.current?.('success', `已提醒 ${friendly} 查看该文件`);
    },
    [launchCometToNode],
  );

  const handlePulseClient = useCallback(
    (client: ConnectedClient) => {
      const friendly = getFriendlyDeviceName(
        client.deviceName,
        client.clientId,
        client.platform,
      );
      if (onSendPulseWaveRef.current) {
        void onSendPulseWaveRef.current(client.clientId, null).catch(() => {});
      }
      launchCometToNode(`client:${client.clientId}`, '#00E5D4');
      onToastRef.current?.('success', `已向 ${friendly} 发送星轨光波`);
    },
    [launchCometToNode],
  );

  const handleDropOnPeer = useCallback(
    (peer: PeerDevice, itemId: string) => {
      if (!itemsRef.current.some((i) => i.id === itemId)) return;
      // 立即触发真实直传，避免用户切 Tab 卸载组件导致 rAF 回调丢文件
      void onSendToPeerRef.current(peer.id, [itemId]);
      launchCometToNode(`peer:${peer.id}`, '#0D6EFF');
    },
    [launchCometToNode],
  );

  /** 启动纯 Pointer Events 甩传（彻底规避 Windows Tauri WebView2 HTML5 OLE 拖放冲突） */
  const handleCapsulePointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>, item: RoomItem, label: string) => {
      if (e.button !== 0) return;
      cleanupDragListeners();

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
      windowDragListenersRef.current = { move: onMove, up: onUp, cancel: onCancel };
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
    [cleanupDragListeners, findNearestMagnetKey, handleDropOnClient, handleDropOnPeer],
  );

  const friendlyHost = getFriendlyDeviceName(hostName, 'qdrop-host');
  const cx = stageSize.width / 2;
  const cy = stageSize.height / 2;
  const recentCapsules = items.slice(0, 10);

  return (
    <div className="qdrop-scroll flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3.5 pb-3">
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
          onClick={() => void handleRefresh()}
          className="glass-card flex h-7.5 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition hover:bg-[var(--bg-surface-hover)] active:scale-95"
          style={{ color: 'var(--text-secondary)' }}
        >
          <RefreshCw
            className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`}
          />
          <span>声呐扫描</span>
        </button>
      </div>

      {/* 活体双星环宇宙舞台 */}
      <div
        className="glass-card relative w-full shrink-0 overflow-hidden rounded-[22px]"
        style={{
          height: STAGE_HEIGHT,
          background: 'var(--radar-stage-bg)',
          borderColor: 'var(--radar-stage-border)',
        }}
      >
        <div
          ref={stageRef}
          className="relative mx-auto h-full w-full max-w-[460px]"
        >
        {/* 静态星环轨道 + 温柔扫描光扇（SVG 层） */}
        <svg
          className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
          viewBox={`0 0 ${stageSize.width} ${stageSize.height}`}
          preserveAspectRatio="xMidYMid meet"
        >
          <defs>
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
          />

          {/* 外轨：电光蓝局域网节点星环 */}
          <circle
            cx={cx}
            cy={cy}
            r={OUTER_ORBIT_RADIUS}
            fill="none"
            stroke="var(--radar-orbit-outer)"
            strokeWidth="1.2"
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
            className={`animate-radar-spin ${orbitPaused ? 'orbit-paused' : ''}`}
            style={{ transformOrigin: `${cx}px ${cy}px` }}
          >
            <path
              d={`M ${cx} ${cy} L ${cx} ${cy - OUTER_ORBIT_RADIUS} A ${OUTER_ORBIT_RADIUS} ${OUTER_ORBIT_RADIUS} 0 0 1 ${cx + OUTER_ORBIT_RADIUS * 0.78} ${cy - OUTER_ORBIT_RADIUS * 0.62} Z`}
              fill="url(#qdropRadarSweep)"
            />
          </g>
        </svg>

        {/* 声呐扫描脉冲圈（点击主星绽放 3 圈） */}
        {sonarPulses.map((pulse) => (
          <span
            key={pulse.id}
            aria-hidden="true"
            className="animate-sonar-ring pointer-events-none absolute top-1/2 left-1/2 h-14 w-14 rounded-full border-2"
            style={{
              opacity: 0,
              borderColor: 'var(--radar-sonar-border)',
              animationDelay: `${pulse.delayMs}ms`,
              boxShadow: '0 0 22px var(--radar-sonar-glow)',
            }}
          />
        ))}

        {/* 内轨星环容器（旋转 + 拖起甩传瞄准时暂停） */}
        <div
          className={`animate-orbit-inner pointer-events-none absolute inset-0 ${
            orbitPaused ? 'orbit-paused' : ''
          }`}
          style={{ transformOrigin: '50% 50%' }}
        >
          {clients.map((client, idx) => {
            const angle =
              (idx / Math.max(1, clients.length)) * Math.PI * 2 - Math.PI / 2;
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
                <div
                  className={`animate-orbit-inner-counter ${
                    orbitPaused ? 'orbit-paused' : ''
                  }`}
                >
                  <button
                    ref={(el) => {
                      nodeRefs.current[nodeKey] = el;
                    }}
                    type="button"
                    onClick={() => handlePulseClient(client)}
                    className="group relative flex flex-col items-center gap-0.5 transition-transform duration-200 focus:outline-none"
                    style={{
                      transform: isMagnet ? 'scale(1.14)' : 'scale(1)',
                    }}
                    title={`${friendly} · 点击发送星轨光波（或拖卡提醒查看）`}
                  >
                    <div className="relative flex h-9.5 w-9.5 items-center justify-center rounded-full">
                      {/* 引力磁吸外光环 */}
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
                        <PlatformIcon
                          platform={client.platform}
                          className="h-4 w-4"
                        />
                        <span
                          className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--bg-canvas-elevated)]"
                          style={{ backgroundColor: 'var(--radar-dot-client)' }}
                        />
                      </div>
                    </div>
                    <span
                      className="glass-pill max-w-[132px] truncate whitespace-nowrap rounded-full px-2 py-[1px] text-[10px] font-medium"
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

        {/* 外轨星环容器（反相缓转 + 拖起甩传瞄准时暂停） */}
        <div
          className={`animate-orbit-outer pointer-events-none absolute inset-0 ${
            orbitPaused ? 'orbit-paused' : ''
          }`}
          style={{ transformOrigin: '50% 50%' }}
        >
          {peers.map((peer, idx) => {
            // 外轨起始相位设为 0°（水平对称），与内轨 -90° 正交错开，避免上下相邻标签重叠
            const angle =
              (idx / Math.max(1, peers.length)) * Math.PI * 2;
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
                <div
                  className={`animate-orbit-outer-counter ${
                    orbitPaused ? 'orbit-paused' : ''
                  }`}
                >
                  <button
                    ref={(el) => {
                      nodeRefs.current[nodeKey] = el;
                    }}
                    type="button"
                    onClick={() => openPeer(peer)}
                    className="group relative flex flex-col items-center gap-0.5 transition-transform duration-200 focus:outline-none"
                    style={{
                      transform: isMagnet ? 'scale(1.14)' : 'scale(1)',
                    }}
                    title={`${friendly} · ${peer.ip}:${peer.port}（点击或拖卡甩传）`}
                  >
                    <div className="relative flex h-10 w-10 items-center justify-center rounded-full">
                      {/* 引力磁吸外光环 */}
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

                      {/* 真实直传进度发光环：独立订阅 external store，进度刷新不重绘 RadarTab */}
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
                        <PlatformIcon
                          platform={peer.platform}
                          className="h-4.5 w-4.5"
                        />
                        {peer.acceptsDirectDrop && (
                          <span
                            className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--bg-canvas-elevated)]"
                            style={{ backgroundColor: 'var(--status-success)' }}
                          />
                        )}
                      </div>
                    </div>
                    <span
                      className="glass-pill max-w-[132px] truncate whitespace-nowrap rounded-full px-2 py-[1px] text-[10px] font-medium"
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

        {/* 实时二次贝塞尔流光彗星 + 拖尾粒子 SVG 覆盖层（每条彗星使用测量当下 stageRect 坐标） */}
        {comets.map((c) => {
          const head = evalQuadBezier(
            c.startX,
            c.startY,
            c.ctrlX,
            c.ctrlY,
            c.endX,
            c.endY,
            c.progress,
          );
          const trailPoints = [1, 2, 3, 4, 5, 6].map((k) => {
            const tt = Math.max(0, c.progress - k * 0.055);
            const pt = evalQuadBezier(
              c.startX,
              c.startY,
              c.ctrlX,
              c.ctrlY,
              c.endX,
              c.endY,
              tt,
            );
            return {
              ...pt,
              r: Math.max(1.2, 5.2 - k * 0.65),
              opacity: Math.max(0.08, 0.85 - k * 0.13),
            };
          });

          return (
            <svg
              key={c.id}
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-30 h-full w-full overflow-visible"
              viewBox={`0 0 ${c.stageWidth} ${c.stageHeight}`}
            >
              <g>
                <path
                  d={`M ${c.startX} ${c.startY} Q ${c.ctrlX} ${c.ctrlY} ${c.endX} ${c.endY}`}
                  fill="none"
                  stroke={c.accent}
                  strokeWidth="1.5"
                  strokeDasharray="4 6"
                  opacity="0.28"
                />
                {trailPoints.map((pt, idx) => (
                  <circle
                    key={idx}
                    cx={pt.x}
                    cy={pt.y}
                    r={pt.r}
                    fill={idx < 2 ? '#00E5D4' : c.accent}
                    opacity={pt.opacity}
                  />
                ))}
                <circle
                  cx={head.x}
                  cy={head.y}
                  r={6.2}
                  fill="#FFFFFF"
                  style={{
                    filter: `drop-shadow(0 0 8px ${c.accent})`,
                  }}
                />
                <circle
                  cx={head.x}
                  cy={head.y}
                  r={4}
                  fill="#00E5D4"
                />
              </g>
            </svg>
          );
        })}

        {/* 彗星撞击扩散涟漪 */}
        {impacts.map((imp) => (
          <span
            key={imp.id}
            aria-hidden="true"
            className="animate-impact-ring pointer-events-none absolute z-30 h-11 w-11 rounded-full border-2"
            style={{
              left: imp.x,
              top: imp.y,
              borderColor: imp.accent,
              boxShadow: `0 0 18px ${imp.accent}`,
            }}
          />
        ))}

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
      </div>

      {/* 引力甩传（Drag-to-Orbit）横向胶囊条 */}
      <div className="shrink-0">
        <div className="mb-1.5 flex items-center justify-between px-0.5">
          <span
            className="flex items-center gap-1 text-[11px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            <Sparkles className="h-3 w-3" style={{ color: 'var(--brand-cyan)' }} />
            <span>拖起文件卡甩向星轨</span>
          </span>
          {draggingItemId && (
            <span
              className="text-[10.5px] font-medium"
              style={{ color: 'var(--text-brand)' }}
            >
              松手即发射流光彗星…
            </span>
          )}
        </div>

        {recentCapsules.length === 0 ? (
          <div
            className="rounded-full px-3 py-1.5 text-center text-[11px]"
            style={{
              background: 'var(--bg-inset)',
              color: 'var(--text-tertiary)',
            }}
          >
            房间暂无可甩传内容，先去「房间」添加文件或文字
          </div>
        ) : (
          <div
            className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5 pr-6"
            style={{
              WebkitMaskImage:
                'linear-gradient(to right, #000 0%, #000 90%, transparent 100%)',
              maskImage:
                'linear-gradient(to right, #000 0%, #000 90%, transparent 100%)',
            }}
          >
            {recentCapsules.map((item) => {
              const isDraggingThis = draggingItemId === item.id;
              const displayName = item.fileMeta?.fileName ?? item.title;
              return (
                <button
                  key={item.id}
                  type="button"
                  onPointerDown={(e) => handleCapsulePointerDown(e, item, displayName)}
                  className="glass-card flex shrink-0 touch-none select-none cursor-grab items-center gap-1.5 rounded-full px-2.5 py-1.5 text-[11px] font-medium transition-all duration-150 hover:border-[var(--border-brand)] hover:bg-[var(--bg-surface-hover)] active:scale-95 active:cursor-grabbing"
                  style={{
                    color: 'var(--text-primary)',
                    opacity: isDraggingThis ? 0.45 : 1,
                    borderColor: isDraggingThis
                      ? 'var(--brand-cyan)'
                      : 'var(--border-subtle)',
                  }}
                  title={`拖动「${displayName}」到上方任意星轨气泡甩传`}
                >
                  <span style={{ color: 'var(--text-brand)' }}>
                    <SmallKindIcon kind={item.kind} />
                  </span>
                  <span className="max-w-[116px] truncate">{displayName}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 节点快速选择列表（扫码设备 + 局域网节点） */}
      {(clients.length > 0 || peers.length > 0) && !selectedPeer && (
        <div className="space-y-1.5">
          {clients.map((cli) => {
            const friendly = getFriendlyDeviceName(
              cli.deviceName,
              cli.clientId,
              cli.platform,
            );
            return (
              <button
                key={`list-cli-${cli.clientId}`}
                type="button"
                onClick={() => handlePulseClient(cli)}
                className="group glass-card glass-card-hover flex w-full items-center justify-between gap-2.5 rounded-[16px] px-3 py-2 text-left"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <div
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl"
                    style={{
                      background: 'var(--status-success-bg)',
                      color: 'var(--status-success)',
                    }}
                  >
                    <PlatformIcon platform={cli.platform} className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <p
                      className="truncate text-[12.5px] font-semibold"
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
                <span
                  className="shrink-0 rounded-full px-2.5 py-0.5 text-[10.5px] font-medium transition group-hover:brightness-95"
                  style={{
                    background: 'var(--status-success-bg)',
                    color: 'var(--status-success)',
                  }}
                >
                  发个光波
                </span>
              </button>
            );
          })}

          {peers.map((peer) => {
            const friendly = getFriendlyDeviceName(
              peer.name,
              peer.id,
              peer.platform,
            );
            return (
              <button
                key={`list-peer-${peer.id}`}
                type="button"
                onClick={() => openPeer(peer)}
                className="glass-card glass-card-hover flex w-full items-center justify-between gap-2.5 rounded-[16px] px-3 py-2.5 text-left"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <div
                    className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-xl"
                    style={{
                      background: 'var(--brand-gradient-soft)',
                      color: 'var(--text-brand)',
                    }}
                  >
                    <PlatformIcon platform={peer.platform} className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <p
                      className="truncate text-[12.5px] font-semibold"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {friendly}
                    </p>
                    <p
                      className="font-mono-tabular mt-0.5 truncate text-[10px]"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      外轨 · {getPlatformLabel(peer.platform)} · {peer.ip}:{peer.port} ·{' '}
                      {formatRelativeTime(peer.lastSeenAt)}
                    </p>
                  </div>
                </div>
                <span
                  className="flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
                  style={{
                    background: 'var(--brand-gradient-soft)',
                    color: 'var(--text-brand)',
                  }}
                >
                  <Send className="h-3 w-3" />
                  直传
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* 选中外轨节点的发送面板 */}
      {selectedPeer && (
        <div className="glass-card animate-panel-in rounded-[20px] p-3">
          <div className="mb-2.5 flex items-center justify-between">
            <div className="flex min-w-0 items-center gap-2">
              <div
                className="flex h-7 w-7 items-center justify-center rounded-full"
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
                  发送给{' '}
                  {getFriendlyDeviceName(
                    selectedPeer.name,
                    selectedPeer.id,
                    selectedPeer.platform,
                  )}
                </p>
                <p
                  className="font-mono-tabular text-[10px]"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  {selectedPeer.ip}:{selectedPeer.port}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSelectedPeer(null)}
              className="flex h-6.5 w-6.5 items-center justify-center rounded-full hover:bg-[var(--bg-inset)]"
              style={{ color: 'var(--text-tertiary)' }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {items.length === 0 ? (
            <p
              className="py-4 text-center text-[12px]"
              style={{ color: 'var(--text-tertiary)' }}
            >
              当前房间还没有条目，先去房间添加文件吧
            </p>
          ) : (
            <>
              <div className="qdrop-scroll max-h-36 space-y-1 overflow-y-auto pr-0.5">
                {items.map((item) => {
                  const checked = selectedIds.includes(item.id);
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
                        className="min-w-0 flex-1 truncate text-[12px]"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {item.fileMeta?.fileName ?? item.title}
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

              <div className="mt-2.5 flex items-center justify-between gap-2">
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
                  className="flex h-7.5 items-center gap-1 rounded-full px-3.5 text-[11.5px] font-semibold text-white transition active:scale-95 disabled:opacity-40"
                  style={{
                    background: 'var(--brand-gradient)',
                    boxShadow: 'var(--shadow-brand)',
                  }}
                >
                  <Send className="h-3 w-3" />
                  <span>{sending ? '发射中…' : '立即直传'}</span>
                </button>
              </div>
            </>
          )}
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
          <span className="max-w-[140px] truncate">{ghostDrag.label}</span>
        </div>
      )}
    </div>
  );
}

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
