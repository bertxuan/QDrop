import type { RoomItem } from '@qdrop/shared-types';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Hand,
  ImageDown,
  Loader2,
  RotateCw,
  Share2,
  X,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getDownloadUrl, getPreviewUrl, getThumbnailUrl } from '../lib/api';
import { formatBytes, triggerHaptic } from '../lib/format';
import {
  isAndroid,
  isInAppBrowser,
  isIOS,
  isMobileBrowser,
  isSecureShareCapable,
  isSvgItem,
  markImageDownloaded,
  prefetchImageFile,
  resolveImageMime,
  resolveNormalizedImageFileName,
  saveImageToPhotos,
} from '../lib/saveImage';

interface ImageLightboxProps {
  images: RoomItem[];
  activeIndex: number | null;
  onChangeIndex: (index: number) => void;
  onClose: () => void;
  onToast?: (
    level: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string,
  ) => void;
}

interface ViewState {
  scale: number;
  tx: number;
  ty: number;
  rotation: number;
}

interface VelocitySample {
  x: number;
  y: number;
  t: number;
}

type GestureAxis = 'none' | 'pan' | 'swipe-x' | 'dismiss-y' | 'pinch';

interface ActiveGesture {
  axis: GestureAxis;
  startTime: number;
  startX: number;
  startY: number;
  startTx: number;
  startTy: number;
  startScale: number;
  pinchStartDist: number;
  pinchStartMidX: number;
  pinchStartMidY: number;
  pinchStartScale: number;
  pinchStartTx: number;
  pinchStartTy: number;
  moved: boolean;
  maxMoveDist: number;
  hadMultiTouch: boolean;
  samples: VelocitySample[];
}

const SPRING_TRANSITION = 'transform 280ms cubic-bezier(0.22, 1, 0.36, 1)';
const BACKDROP_TRANSITION = 'opacity 280ms cubic-bezier(0.22, 1, 0.36, 1)';
const DOUBLE_TAP_WINDOW_MS = 280;
const DOUBLE_TAP_MAX_DIST_PX = 24;
const MAX_TAP_DURATION_MS = 450;
const STALE_POINTER_MS = 2000;
const DOUBLE_TAP_TARGET_SCALE = 2.5;
const PINCH_MIN_SCALE = 0.72;
const PINCH_MAX_SCALE = 4.5;
const PINCH_SNAP_MAX_SCALE = 4;
const ZOOM_THRESHOLD = 1.02;
const RUBBER_BAND_FACTOR = 0.28;
const SWIPE_SWITCH_DISTANCE_PX = 64;
const SWIPE_SWITCH_VELOCITY = 0.42;
const DISMISS_DISTANCE_PX = 95;
const DISMISS_VELOCITY = 0.55;
const DISMISS_SHRINK_RANGE_PX = 260;
const DISMISS_MIN_SCALE = 0.78;
const INERTIA_PROJECTION_MS = 160;
const VELOCITY_WINDOW_MS = 100;
const FILMSTRIP_RADIUS = 12;
const PRELOAD_DEBOUNCE_MS = 140;
const PRELOAD_MAX_BYTES = 15 * 1024 * 1024;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function applyRubberBand(value: number, min: number, max: number, factor: number = RUBBER_BAND_FACTOR): number {
  if (value < min) return min + (value - min) * factor;
  if (value > max) return max + (value - max) * factor;
  return value;
}

function isSwappedRotation(rotation: number): boolean {
  return ((rotation % 180) + 180) % 180 === 90;
}

function computeFitMetrics(
  naturalW: number,
  naturalH: number,
  viewportW: number,
  viewportH: number,
  rotation: number,
): { fitW: number; fitH: number; imgBoxW: number; imgBoxH: number } {
  const safeVw = Math.max(1, viewportW);
  const safeVh = Math.max(1, viewportH);
  const swapped = isSwappedRotation(rotation);

  if (naturalW <= 0 || naturalH <= 0) {
    return {
      fitW: safeVw,
      fitH: safeVh,
      imgBoxW: swapped ? safeVh : safeVw,
      imgBoxH: swapped ? safeVw : safeVh,
    };
  }

  const effW = swapped ? naturalH : naturalW;
  const effH = swapped ? naturalW : naturalH;
  const ratio = Math.min(safeVw / effW, safeVh / effH);
  const fitW = effW * ratio;
  const fitH = effH * ratio;

  return {
    fitW,
    fitH,
    imgBoxW: swapped ? fitH : fitW,
    imgBoxH: swapped ? fitW : fitH,
  };
}

function computePanBounds(
  fitW: number,
  fitH: number,
  viewportW: number,
  viewportH: number,
  scale: number,
): { maxTx: number; maxTy: number } {
  return {
    maxTx: Math.max(0, (fitW * scale - viewportW) / 2),
    maxTy: Math.max(0, (fitH * scale - viewportH) / 2),
  };
}

function computeVelocity(samples: VelocitySample[]): { vx: number; vy: number } {
  if (samples.length < 2) return { vx: 0, vy: 0 };
  const last = samples[samples.length - 1];
  const cutoff = last.t - VELOCITY_WINDOW_MS;
  let first = samples[0];
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    first = samples[i];
    if (first.t <= cutoff) break;
  }
  const dt = last.t - first.t;
  if (dt <= 0) return { vx: 0, vy: 0 };
  return {
    vx: (last.x - first.x) / dt,
    vy: (last.y - first.y) / dt,
  };
}

interface FilmstripThumbProps {
  item: RoomItem;
  index: number;
  active: boolean;
  onSelectIndex: (index: number) => void;
}

const FilmstripThumb = memo(function FilmstripThumb({
  item,
  index,
  active,
  onSelectIndex,
}: FilmstripThumbProps) {
  const [fallback, setFallback] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (active && btnRef.current) {
      btnRef.current.scrollIntoView({
        behavior: 'smooth',
        inline: 'center',
        block: 'nearest',
      });
    }
  }, [active]);

  const src = fallback ? getPreviewUrl(item) : getThumbnailUrl(item, 320);

  return (
    <button
      ref={btnRef}
      type="button"
      onClick={() => {
        triggerHaptic(6);
        onSelectIndex(index);
      }}
      aria-label={`切换到 ${item.fileMeta?.fileName || '图片'}`}
      aria-current={active ? 'true' : undefined}
      className={`relative h-11 w-11 shrink-0 overflow-hidden rounded-[10px] transition-all duration-200 ${
        active
          ? 'scale-105 opacity-100 ring-2 ring-[#00E5D4] shadow-[0_0_12px_rgba(0,229,212,0.45)]'
          : 'opacity-55 hover:opacity-85'
      }`}
    >
      <img
        src={src}
        alt=""
        decoding="async"
        draggable={false}
        onError={() => {
          if (!fallback) setFallback(true);
        }}
        className="h-full w-full object-cover"
      />
    </button>
  );
});

/**
 * 全屏沉浸式图片灯箱（GPU 手势引擎 + 移动浏览器兼容适配）。
 *
 * 核心设计要点：
 * 1. **Portal 全黑沉浸**：挂载到 `document.body` 脱离祖先 stacking context/transform；
 *    开启期间临时将 `#theme-color-meta`、`html`/`body` 背景设为 `#000000` 并用 `-inset-16` 扩大蒙层，
 *    消除 iOS 刘海/灵动岛及移动浏览器地址栏伸缩时的露底色断层。
 * 2. **延迟 `setPointerCapture` 释放原生长按**：`pointerdown` 不立即捕获指针，仅在真实移动 > 8px
 *    或双指按下时捕获；同时舞台不加 `select-none`、`<img>` 显式保留 `WebkitTouchCallout: 'default'`，
 *    确保 iOS Safari / Android Chrome 静止长按图片可原生弹出「存储到“照片”」/「保存图片」。
 * 3. **僵尸指针三重清理**：`STALE_POINTER_MS`（2s）超时清扫、`blur`/`visibilitychange`/`onContextMenu`
 *    全量释放、`!gestureRef.current` 兜底重置，防止长按弹出系统菜单吞掉 `pointerup` 导致后续单指误变双指捏合。
 * 4. **Android Chrome `<a download>` 防吞下载**：点击下载当下严禁任何同步 `setState`/DOM 覆写/卸载子节点，
 *    避免 React 19 同步重渲染中断 Blink 下载管线；统一延迟 350ms 后再更新 `_dl` 纪元与弹 toast。
 */
export function ImageLightbox({
  images,
  activeIndex,
  onChangeIndex,
  onClose,
  onToast,
}: ImageLightboxProps) {
  const isOpen =
    activeIndex !== null &&
    images.length > 0 &&
    activeIndex >= 0 &&
    activeIndex < images.length;
  const current = isOpen ? images[activeIndex] : null;
  const canPrev = isOpen && activeIndex > 0;
  const canNext = isOpen && activeIndex < images.length - 1;

  const envFlags = useMemo(() => {
    const mobile = isMobileBrowser();
    const ios = isIOS();
    const android = isAndroid();
    const inApp = isInAppBrowser();
    const secureShare = isSecureShareCapable();
    return {
      mobile,
      ios,
      android,
      inApp,
      secureShare,
      longPressGuideOnly: mobile && (inApp || !secureShare),
      desktopNativeShare:
        !mobile && typeof navigator !== 'undefined' && typeof navigator.share === 'function',
    };
  }, []);

  // DOM 引用
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);

  // 高频手势状态（直接写 DOM transform，保证 60/120fps 零卡顿）
  const viewRef = useRef<ViewState>({ scale: 1, tx: 0, ty: 0, rotation: 0 });
  const stageSizeRef = useRef<{ vw: number; vh: number }>({ vw: 390, vh: 844 });
  const naturalRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pointerLastSeenRef = useRef<Map<number, number>>(new Map());
  const capturedPointersRef = useRef<Set<number>>(new Set());
  const gestureRef = useRef<ActiveGesture | null>(null);
  const singleUseTriggeredIdsRef = useRef<Set<string>>(new Set());
  const lastTapRef = useRef<{ x: number; y: number; t: number } | null>(null);
  const singleTapTimerRef = useRef<number | null>(null);
  const switchIndexRef = useRef(onChangeIndex);
  const closeRef = useRef(onClose);
  const activeIndexRef = useRef(activeIndex);
  const imagesLenRef = useRef(images.length);
  const sharingRef = useRef(false);
  const savingRef = useRef(false);
  const savedTimerRef = useRef<number | null>(null);
  const downloadEpochTimerRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);

  switchIndexRef.current = onChangeIndex;
  closeRef.current = onClose;
  activeIndexRef.current = activeIndex;
  imagesLenRef.current = images.length;

  // React 状态（仅在布局尺寸变化、倍率显示变化、工具栏显隐或保存/分享状态变化时更新）
  const [stageSize, setStageSize] = useState<{ vw: number; vh: number }>({ vw: 390, vh: 844 });
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [rotationState, setRotationState] = useState(0);
  const [displayScale, setDisplayScale] = useState(1);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [sharing, setSharing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [downloadEpoch, setDownloadEpoch] = useState(0);

  const clearSavedTimer = useCallback(() => {
    if (savedTimerRef.current !== null) {
      window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = null;
    }
  }, []);

  const clearDownloadEpochTimer = useCallback(() => {
    if (downloadEpochTimerRef.current !== null) {
      window.clearTimeout(downloadEpochTimerRef.current);
      downloadEpochTimerRef.current = null;
    }
  }, []);

  const flashJustSaved = useCallback(() => {
    clearSavedTimer();
    setJustSaved(true);
    savedTimerRef.current = window.setTimeout(() => {
      savedTimerRef.current = null;
      if (!unmountedRef.current) {
        setJustSaved(false);
      }
    }, 1200);
  }, [clearSavedTimer]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearSavedTimer();
      clearDownloadEpochTimer();
    };
  }, [clearSavedTimer, clearDownloadEpochTimer]);

  useEffect(() => {
    clearSavedTimer();
    clearDownloadEpochTimer();
    setJustSaved(false);
  }, [current?.id, clearSavedTimer, clearDownloadEpochTimer]);

  const currentId = current?.id;
  const currentDownloadBaseUrl = current?.fileMeta?.downloadUrl;
  const freshDownloadUrl = useMemo(() => {
    if (!current) return '';
    void downloadEpoch;
    void currentDownloadBaseUrl;
    return getDownloadUrl(current, { fresh: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentId, currentDownloadBaseUrl, downloadEpoch]);

  const clearSingleTapTimer = useCallback(() => {
    if (singleTapTimerRef.current !== null) {
      window.clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
  }, []);

  const resetAllPointers = useCallback(() => {
    const stage = stageRef.current;
    if (stage) {
      for (const pid of capturedPointersRef.current) {
        try {
          if (stage.hasPointerCapture(pid)) {
            stage.releasePointerCapture(pid);
          }
        } catch {
          // ignore
        }
      }
    }
    capturedPointersRef.current.clear();
    pointersRef.current.clear();
    pointerLastSeenRef.current.clear();
    gestureRef.current = null;
  }, []);

  const syncDomTransform = useCallback(
    (state: ViewState, animate: boolean, backdropOpacity: number = 1, animateRotationBox: boolean = false) => {
      const img = imgRef.current;
      if (img) {
        if (animate && animateRotationBox) {
          img.style.transition = `${SPRING_TRANSITION}, width 280ms cubic-bezier(0.22, 1, 0.36, 1), height 280ms cubic-bezier(0.22, 1, 0.36, 1)`;
        } else {
          img.style.transition = animate ? SPRING_TRANSITION : 'none';
        }
        img.style.transform = `translate3d(${state.tx.toFixed(2)}px, ${state.ty.toFixed(2)}px, 0) scale(${state.scale.toFixed(4)}) rotate(${state.rotation}deg)`;
      }
      const backdrop = backdropRef.current;
      if (backdrop) {
        backdrop.style.transition = animate ? BACKDROP_TRANSITION : 'none';
        backdrop.style.opacity = String(clamp(backdropOpacity, 0, 1));
      }
    },
    [],
  );

  const commitView = useCallback(
    (next: ViewState, animate: boolean, backdropOpacity: number = 1, animateRotationBox: boolean = false) => {
      viewRef.current = next;
      syncDomTransform(next, animate, backdropOpacity, animateRotationBox);
      setDisplayScale((prev) => {
        if (Math.abs(next.scale - 1) <= 0.02 && prev !== 1) return 1;
        if (Math.abs(next.scale - prev) >= 0.02) return next.scale;
        return prev;
      });
    },
    [syncDomTransform],
  );

  const getCurrentFit = useCallback((rotationOverride?: number) => {
    const rot = rotationOverride !== undefined ? rotationOverride : viewRef.current.rotation;
    return computeFitMetrics(
      naturalRef.current.w,
      naturalRef.current.h,
      stageSizeRef.current.vw,
      stageSizeRef.current.vh,
      rot,
    );
  }, []);

  const getStageCenter = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) {
      return { cx: window.innerWidth / 2, cy: window.innerHeight / 2 };
    }
    const rect = stage.getBoundingClientRect();
    return { cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2 };
  }, []);

  // 打开/切图时复位视图并预填尺寸元数据
  useEffect(() => {
    if (!isOpen || !current) return;
    clearSingleTapTimer();
    lastTapRef.current = null;
    resetAllPointers();

    const metaW = current.fileMeta?.width ?? 0;
    const metaH = current.fileMeta?.height ?? 0;
    naturalRef.current = { w: metaW, h: metaH };
    setNaturalSize({ w: metaW, h: metaH });
    setRotationState(0);
    setDisplayScale(1);
    viewRef.current = { scale: 1, tx: 0, ty: 0, rotation: 0 };
    syncDomTransform(viewRef.current, false, 1);
  }, [activeIndex, isOpen, current?.id, clearSingleTapTimer, resetAllPointers, syncDomTransform]);

  // 防止长按弹出系统菜单、切后台或窗口失焦后遗留僵尸 pointer 导致后续单指误变双指捏合
  useEffect(() => {
    if (!isOpen) return;
    const onBlur = () => resetAllPointers();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        resetAllPointers();
      }
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      resetAllPointers();
    };
  }, [isOpen, resetAllPointers]);

  // 每次重新打开灯箱时恢复工具栏可见
  useEffect(() => {
    if (isOpen) {
      setChromeVisible(true);
    }
  }, [isOpen]);

  // 灯箱开启期间临时把系统状态栏 / html / body 背景切换为纯黑，彻底消除顶部刘海/灵动岛露底色断层
  useEffect(() => {
    if (!isOpen) return;
    const metaEl = document.getElementById('theme-color-meta') as HTMLMetaElement | null;
    const html = document.documentElement;
    const body = document.body;
    const prevHtmlBg = html.style.backgroundColor;
    const prevBodyBg = body.style.backgroundColor;
    const prevBodyBgImage = body.style.backgroundImage;
    const prevOverscroll = html.style.overscrollBehavior;
    const prevHtmlOverflow = html.style.overflow;
    const prevBodyOverflow = body.style.overflow;

    if (metaEl) metaEl.setAttribute('content', '#000000');
    html.style.backgroundColor = '#000000';
    body.style.backgroundColor = '#000000';
    body.style.backgroundImage = 'none';
    html.style.overscrollBehavior = 'none';
    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';

    return () => {
      if (metaEl) {
        const isLight = html.getAttribute('data-theme') === 'light';
        metaEl.setAttribute('content', isLight ? '#F8FCFF' : '#091220');
      }
      html.style.backgroundColor = prevHtmlBg;
      body.style.backgroundColor = prevBodyBg;
      body.style.backgroundImage = prevBodyBgImage;
      html.style.overscrollBehavior = prevOverscroll;
      html.style.overflow = prevHtmlOverflow;
      body.style.overflow = prevBodyOverflow;
    };
  }, [isOpen]);

  // HTTPS 移动端打开/切图时后台预取当前原图 File（<= 25MB，LRU 最多 3 张），供点击瞬间 0ms 调起系统分享
  useEffect(() => {
    if (!isOpen || !current || !envFlags.mobile || !envFlags.secureShare) return;
    prefetchImageFile(current);
  }, [isOpen, current, envFlags.mobile, envFlags.secureShare]);

  // 邻图原图预加载（停稳 140ms 后仅预加载 ±1 张且体积 <= 15 MB）
  useEffect(() => {
    if (!isOpen || activeIndex === null) return;
    const prevTarget = activeIndex > 0 ? images[activeIndex - 1] : null;
    const nextTarget = activeIndex < images.length - 1 ? images[activeIndex + 1] : null;
    if (!prevTarget && !nextTarget) return;

    const timer = window.setTimeout(() => {
      const targets: RoomItem[] = [];
      if (prevTarget) targets.push(prevTarget);
      if (nextTarget) targets.push(nextTarget);
      for (const target of targets) {
        const sizeBytes = target.fileMeta?.sizeBytes ?? 0;
        if (sizeBytes > PRELOAD_MAX_BYTES) continue;
        const loader = new Image();
        loader.src = getPreviewUrl(target);
      }
    }, PRELOAD_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [isOpen, activeIndex, images]);

  // 监听舞台容器尺寸
  useEffect(() => {
    if (!isOpen) return;
    const stage = stageRef.current;
    if (!stage) return;

    const updateSize = () => {
      const rect = stage.getBoundingClientRect();
      const vw = Math.max(1, Math.round(rect.width));
      const vh = Math.max(1, Math.round(rect.height));
      stageSizeRef.current = { vw, vh };
      setStageSize((prev) => (prev.vw === vw && prev.vh === vh ? prev : { vw, vh }));

      // 窗口尺寸变化后把当前偏移重新吸附在精确边界内
      const v = viewRef.current;
      const fit = computeFitMetrics(naturalRef.current.w, naturalRef.current.h, vw, vh, v.rotation);
      const bounds = computePanBounds(fit.fitW, fit.fitH, vw, vh, v.scale);
      const clampedTx = v.scale <= ZOOM_THRESHOLD ? 0 : clamp(v.tx, -bounds.maxTx, bounds.maxTx);
      const clampedTy = v.scale <= ZOOM_THRESHOLD ? 0 : clamp(v.ty, -bounds.maxTy, bounds.maxTy);
      if (clampedTx !== v.tx || clampedTy !== v.ty) {
        viewRef.current = { scale: v.scale, tx: clampedTx, ty: clampedTy, rotation: v.rotation };
        syncDomTransform(viewRef.current, false, 1);
      }
    };

    updateSize();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(updateSize);
      ro.observe(stage);
    }
    window.addEventListener('resize', updateSize);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', updateSize);
    };
  }, [isOpen, syncDomTransform]);

  // 旋转 90° 顺时针
  const handleRotate = useCallback(() => {
    triggerHaptic(8);
    const nextRot = viewRef.current.rotation + 90;
    setRotationState(nextRot);
    commitView({ scale: 1, tx: 0, ty: 0, rotation: nextRot }, true, 1, true);
  }, [commitView]);

  // 一键复位 1×
  const handleResetZoom = useCallback(() => {
    triggerHaptic(8);
    commitView({ scale: 1, tx: 0, ty: 0, rotation: viewRef.current.rotation }, true, 1);
  }, [commitView]);

  // 双击围绕点击点精准锚点缩放
  const handleDoubleTapAt = useCallback(
    (clientX: number, clientY: number) => {
      const v = viewRef.current;
      if (v.scale > 1.05) {
        triggerHaptic(8);
        commitView({ scale: 1, tx: 0, ty: 0, rotation: v.rotation }, true, 1);
        return;
      }

      const { cx, cy } = getStageCenter();
      const px = clientX - cx;
      const py = clientY - cy;
      const targetScale = DOUBLE_TAP_TARGET_SCALE;
      const ratio = targetScale / v.scale;
      const fit = getCurrentFit();
      const bounds = computePanBounds(
        fit.fitW,
        fit.fitH,
        stageSizeRef.current.vw,
        stageSizeRef.current.vh,
        targetScale,
      );
      const tx = clamp(px - (px - v.tx) * ratio, -bounds.maxTx, bounds.maxTx);
      const ty = clamp(py - (py - v.ty) * ratio, -bounds.maxTy, bounds.maxTy);

      triggerHaptic(10);
      commitView({ scale: targetScale, tx, ty, rotation: v.rotation }, true, 1);
    },
    [commitView, getCurrentFit, getStageCenter],
  );

  // 桌面滚轮以光标为锚点无级缩放
  useEffect(() => {
    if (!isOpen) return;
    const stage = stageRef.current;
    if (!stage) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = viewRef.current;
      const factor = Math.exp(-clamp(e.deltaY, -120, 120) * 0.0028);
      const nextScale = clamp(v.scale * factor, 1, PINCH_SNAP_MAX_SCALE);

      if (nextScale <= 1.005) {
        commitView({ scale: 1, tx: 0, ty: 0, rotation: v.rotation }, false, 1);
        return;
      }

      const { cx, cy } = getStageCenter();
      const px = e.clientX - cx;
      const py = e.clientY - cy;
      const ratio = nextScale / v.scale;
      const fit = getCurrentFit();
      const bounds = computePanBounds(
        fit.fitW,
        fit.fitH,
        stageSizeRef.current.vw,
        stageSizeRef.current.vh,
        nextScale,
      );
      const tx = clamp(px - (px - v.tx) * ratio, -bounds.maxTx, bounds.maxTx);
      const ty = clamp(py - (py - v.ty) * ratio, -bounds.maxTy, bounds.maxTy);

      commitView({ scale: nextScale, tx, ty, rotation: v.rotation }, false, 1);
    };

    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [isOpen, commitView, getCurrentFit, getStageCenter]);

  // 键盘快捷键
  useEffect(() => {
    if (!isOpen || activeIndex === null) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeRef.current();
      } else if (event.key === 'ArrowLeft' && activeIndex > 0) {
        switchIndexRef.current(activeIndex - 1);
      } else if (event.key === 'ArrowRight' && activeIndex < images.length - 1) {
        switchIndexRef.current(activeIndex + 1);
      } else if (event.key === 'r' || event.key === 'R') {
        handleRotate();
      } else if (event.key === '0') {
        handleResetZoom();
      } else if (event.key === '+' || event.key === '=') {
        const v = viewRef.current;
        const nextScale = clamp(v.scale * 1.25, 1, PINCH_SNAP_MAX_SCALE);
        const fit = getCurrentFit();
        const bounds = computePanBounds(
          fit.fitW,
          fit.fitH,
          stageSizeRef.current.vw,
          stageSizeRef.current.vh,
          nextScale,
        );
        commitView(
          {
            scale: nextScale,
            tx: clamp(v.tx * (nextScale / v.scale), -bounds.maxTx, bounds.maxTx),
            ty: clamp(v.ty * (nextScale / v.scale), -bounds.maxTy, bounds.maxTy),
            rotation: v.rotation,
          },
          true,
          1,
        );
      } else if (event.key === '-') {
        const v = viewRef.current;
        const nextScale = clamp(v.scale / 1.25, 1, PINCH_SNAP_MAX_SCALE);
        if (nextScale <= 1.02) {
          handleResetZoom();
        } else {
          const fit = getCurrentFit();
          const bounds = computePanBounds(
            fit.fitW,
            fit.fitH,
            stageSizeRef.current.vw,
            stageSizeRef.current.vh,
            nextScale,
          );
          commitView(
            {
              scale: nextScale,
              tx: clamp(v.tx * (nextScale / v.scale), -bounds.maxTx, bounds.maxTx),
              ty: clamp(v.ty * (nextScale / v.scale), -bounds.maxTy, bounds.maxTy),
              rotation: v.rotation,
            },
            true,
            1,
          );
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      clearSingleTapTimer();
    };
  }, [
    isOpen,
    activeIndex,
    images.length,
    handleRotate,
    handleResetZoom,
    getCurrentFit,
    commitView,
    clearSingleTapTimer,
  ]);

  // 指针手势引擎：双指捏合 / 双击锚点 / 放大拖动惯性 / 左右滑页切图 / 下滑缩小退出 / 单击沉浸
  const beginPinchFromPointers = (nowTs: number) => {
    const pts = Array.from(pointersRef.current.values());
    if (pts.length < 2) return;
    const p1 = pts[0];
    const p2 = pts[1];
    const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
    const midX = (p1.x + p2.x) / 2;
    const midY = (p1.y + p2.y) / 2;
    const v = viewRef.current;

    clearSingleTapTimer();
    lastTapRef.current = null;

    gestureRef.current = {
      axis: 'pinch',
      startTime: nowTs,
      startX: midX,
      startY: midY,
      startTx: v.tx,
      startTy: v.ty,
      startScale: v.scale,
      pinchStartDist: dist,
      pinchStartMidX: midX,
      pinchStartMidY: midY,
      pinchStartScale: v.scale,
      pinchStartTx: v.tx,
      pinchStartTy: v.ty,
      moved: true,
      maxMoveDist: 999,
      hadMultiTouch: true,
      samples: [{ x: midX, y: midY, t: nowTs }],
    };
  };

  const capturePointerIfNeeded = (el: HTMLDivElement, pointerId: number) => {
    if (capturedPointersRef.current.has(pointerId)) return;
    try {
      el.setPointerCapture(pointerId);
      capturedPointersRef.current.add(pointerId);
    } catch {
      // ignore unsupported capture
    }
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    // 清理可能被系统菜单/手势中断吞掉 pointerup 的残留僵尸指针
    if (!gestureRef.current && pointersRef.current.size > 0) {
      resetAllPointers();
    } else if (pointersRef.current.size > 0) {
      for (const [pid, lastTs] of Array.from(pointerLastSeenRef.current.entries())) {
        if (pid !== e.pointerId && e.timeStamp - lastTs > STALE_POINTER_MS) {
          try {
            if (e.currentTarget.hasPointerCapture(pid)) {
              e.currentTarget.releasePointerCapture(pid);
            }
          } catch {
            // ignore
          }
          capturedPointersRef.current.delete(pid);
          pointersRef.current.delete(pid);
          pointerLastSeenRef.current.delete(pid);
        }
      }
    }

    // 关键：不在 pointerdown 立即调用 setPointerCapture，确保静止长按 <img> 时
    // iOS/Android 100% 原生弹出「存储到“照片”」/「保存图片」菜单；真实移动超过 8px 或双指按下时再捕获
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    pointerLastSeenRef.current.set(e.pointerId, e.timeStamp);

    if (pointersRef.current.size === 1) {
      const v = viewRef.current;
      gestureRef.current = {
        axis: v.scale > ZOOM_THRESHOLD ? 'pan' : 'none',
        startTime: e.timeStamp,
        startX: e.clientX,
        startY: e.clientY,
        startTx: v.tx,
        startTy: v.ty,
        startScale: v.scale,
        pinchStartDist: 0,
        pinchStartMidX: 0,
        pinchStartMidY: 0,
        pinchStartScale: v.scale,
        pinchStartTx: v.tx,
        pinchStartTy: v.ty,
        moved: false,
        maxMoveDist: 0,
        hadMultiTouch: false,
        samples: [{ x: e.clientX, y: e.clientY, t: e.timeStamp }],
      };
    } else if (pointersRef.current.size >= 2) {
      for (const pid of pointersRef.current.keys()) {
        capturePointerIfNeeded(e.currentTarget, pid);
      }
      beginPinchFromPointers(e.timeStamp);
    }
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    pointerLastSeenRef.current.set(e.pointerId, e.timeStamp);

    const g = gestureRef.current;
    if (!g) return;

    // 双指捏合无级缩放（按双指中点实时锚定）
    if (pointersRef.current.size >= 2) {
      for (const pid of pointersRef.current.keys()) {
        capturePointerIfNeeded(e.currentTarget, pid);
      }
      if (g.axis !== 'pinch') {
        beginPinchFromPointers(e.timeStamp);
        return;
      }
      const pts = Array.from(pointersRef.current.values());
      const p1 = pts[0];
      const p2 = pts[1];
      const dist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const midX = (p1.x + p2.x) / 2;
      const midY = (p1.y + p2.y) / 2;

      const rawScale = g.pinchStartScale * (dist / g.pinchStartDist);
      const nextScale = clamp(rawScale, PINCH_MIN_SCALE, PINCH_MAX_SCALE);

      const { cx, cy } = getStageCenter();
      const startRelX = g.pinchStartMidX - cx;
      const startRelY = g.pinchStartMidY - cy;
      const curRelX = midX - cx;
      const curRelY = midY - cy;
      const ratio = nextScale / g.pinchStartScale;

      const nextTx = curRelX - (startRelX - g.pinchStartTx) * ratio;
      const nextTy = curRelY - (startRelY - g.pinchStartTy) * ratio;

      commitView(
        { scale: nextScale, tx: nextTx, ty: nextTy, rotation: viewRef.current.rotation },
        false,
        1,
      );
      return;
    }

    // 单指/鼠标拖动
    if (g.axis === 'pinch') return;

    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    const dist = Math.hypot(dx, dy);
    if (dist > g.maxMoveDist) g.maxMoveDist = dist;
    if (dist > 6) g.moved = true;
    // 真实移动超过 8px 时才锁定指针捕获，不干扰静止长按原图
    if (dist > 8) {
      capturePointerIfNeeded(e.currentTarget, e.pointerId);
    }

    g.samples.push({ x: e.clientX, y: e.clientY, t: e.timeStamp });
    const cutoff = e.timeStamp - VELOCITY_WINDOW_MS * 2;
    while (g.samples.length > 2 && g.samples[0].t < cutoff) {
      g.samples.shift();
    }

    const v = viewRef.current;

    if (g.axis === 'pan') {
      const fit = getCurrentFit();
      const bounds = computePanBounds(
        fit.fitW,
        fit.fitH,
        stageSizeRef.current.vw,
        stageSizeRef.current.vh,
        v.scale,
      );
      const nextTx = applyRubberBand(g.startTx + dx, -bounds.maxTx, bounds.maxTx);
      const nextTy = applyRubberBand(g.startTy + dy, -bounds.maxTy, bounds.maxTy);
      viewRef.current = { scale: v.scale, tx: nextTx, ty: nextTy, rotation: v.rotation };
      syncDomTransform(viewRef.current, false, 1);
      return;
    }

    // 未放大态判定手势方向
    if (g.axis === 'none') {
      if (dist < 8) return;
      if (Math.abs(dx) >= Math.abs(dy)) {
        g.axis = 'swipe-x';
      } else if (dy > 0) {
        g.axis = 'dismiss-y';
      } else {
        g.axis = 'swipe-x';
      }
    }

    if (g.axis === 'swipe-x') {
      const curIdx = activeIndexRef.current ?? 0;
      const canGoPrev = curIdx > 0;
      const canGoNext = curIdx < imagesLenRef.current - 1;
      const isValidDirection = (dx > 0 && canGoPrev) || (dx < 0 && canGoNext);
      const nextTx = isValidDirection ? dx : dx * RUBBER_BAND_FACTOR;
      viewRef.current = { scale: 1, tx: nextTx, ty: 0, rotation: v.rotation };
      syncDomTransform(viewRef.current, false, 1);
      return;
    }

    if (g.axis === 'dismiss-y') {
      const safeDy = Math.max(0, dy);
      const progress = clamp(safeDy / DISMISS_SHRINK_RANGE_PX, 0, 1);
      const dismissScale = 1 - progress * (1 - DISMISS_MIN_SCALE);
      const backdropOpacity = 1 - progress * 0.72;
      viewRef.current = {
        scale: dismissScale,
        tx: dx * 0.35,
        ty: safeDy,
        rotation: v.rotation,
      };
      syncDomTransform(viewRef.current, false, backdropOpacity);
    }
  };

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    capturedPointersRef.current.delete(e.pointerId);

    pointersRef.current.delete(e.pointerId);
    pointerLastSeenRef.current.delete(e.pointerId);
    const g = gestureRef.current;
    if (!g) return;

    // 从双指退回单指：如果处于合法放大范围则无缝交接为单指平移，否则等待最后一指松开再弹性回弹
    if (pointersRef.current.size === 1) {
      const remaining = Array.from(pointersRef.current.values())[0];
      const v = viewRef.current;
      if (v.scale > ZOOM_THRESHOLD && v.scale <= PINCH_SNAP_MAX_SCALE) {
        gestureRef.current = {
          axis: 'pan',
          startTime: e.timeStamp,
          startX: remaining.x,
          startY: remaining.y,
          startTx: v.tx,
          startTy: v.ty,
          startScale: v.scale,
          pinchStartDist: 0,
          pinchStartMidX: 0,
          pinchStartMidY: 0,
          pinchStartScale: v.scale,
          pinchStartTx: v.tx,
          pinchStartTy: v.ty,
          moved: true,
          maxMoveDist: 999,
          hadMultiTouch: true,
          samples: [{ x: remaining.x, y: remaining.y, t: e.timeStamp }],
        };
      }
      return;
    }

    // 全部手指/鼠标已离开
    gestureRef.current = null;
    const v = viewRef.current;

    // 1) 捏合结束弹性吸附：小于 1 弹回 1，大于 4 弹回 4 并边界吸附
    if (g.hadMultiTouch) {
      if (v.scale < 1) {
        commitView({ scale: 1, tx: 0, ty: 0, rotation: v.rotation }, true, 1);
      } else if (v.scale > PINCH_SNAP_MAX_SCALE) {
        const fit = getCurrentFit();
        const ratio = PINCH_SNAP_MAX_SCALE / v.scale;
        const bounds = computePanBounds(
          fit.fitW,
          fit.fitH,
          stageSizeRef.current.vw,
          stageSizeRef.current.vh,
          PINCH_SNAP_MAX_SCALE,
        );
        commitView(
          {
            scale: PINCH_SNAP_MAX_SCALE,
            tx: clamp(v.tx * ratio, -bounds.maxTx, bounds.maxTx),
            ty: clamp(v.ty * ratio, -bounds.maxTy, bounds.maxTy),
            rotation: v.rotation,
          },
          true,
          1,
        );
      } else {
        const fit = getCurrentFit();
        const bounds = computePanBounds(
          fit.fitW,
          fit.fitH,
          stageSizeRef.current.vw,
          stageSizeRef.current.vh,
          v.scale,
        );
        commitView(
          {
            scale: v.scale,
            tx: clamp(v.tx, -bounds.maxTx, bounds.maxTx),
            ty: clamp(v.ty, -bounds.maxTy, bounds.maxTy),
            rotation: v.rotation,
          },
          true,
          1,
        );
      }
      return;
    }

    // 2) 判定单击 / 双击（校验按压时长，防止长按 500ms+ 松手误藏工具栏或误触发双击放大）
    const pressDuration = e.timeStamp - g.startTime;
    if (!cancelled && g.maxMoveDist <= DOUBLE_TAP_MAX_DIST_PX && pressDuration < MAX_TAP_DURATION_MS) {
      const now = e.timeStamp;
      const last = lastTapRef.current;
      if (
        last &&
        now - last.t <= DOUBLE_TAP_WINDOW_MS &&
        Math.hypot(e.clientX - last.x, e.clientY - last.y) <= DOUBLE_TAP_MAX_DIST_PX
      ) {
        clearSingleTapTimer();
        lastTapRef.current = null;
        handleDoubleTapAt(e.clientX, e.clientY);
      } else if (g.maxMoveDist <= 12) {
        lastTapRef.current = { x: e.clientX, y: e.clientY, t: now };
        clearSingleTapTimer();
        singleTapTimerRef.current = window.setTimeout(() => {
          singleTapTimerRef.current = null;
          lastTapRef.current = null;
          setChromeVisible((vis) => !vis);
        }, DOUBLE_TAP_WINDOW_MS);
      } else {
        lastTapRef.current = { x: e.clientX, y: e.clientY, t: now };
      }
      // 复位微小位移
      if (g.axis !== 'pan' && (v.tx !== 0 || v.ty !== 0 || v.scale !== 1)) {
        commitView({ scale: 1, tx: 0, ty: 0, rotation: v.rotation }, true, 1);
      }
      return;
    }

    const { vx, vy } = computeVelocity(g.samples);

    // 3) 放大态单指拖动释放：短惯性滑行 + 弹簧吸附精确边界
    if (g.axis === 'pan') {
      const fit = getCurrentFit();
      const bounds = computePanBounds(
        fit.fitW,
        fit.fitH,
        stageSizeRef.current.vw,
        stageSizeRef.current.vh,
        v.scale,
      );
      const speed = Math.hypot(vx, vy);
      const allowInertia = !cancelled && speed > 0.14;
      const overX = v.tx < -bounds.maxTx || v.tx > bounds.maxTx;
      const overY = v.ty < -bounds.maxTy || v.ty > bounds.maxTy;
      const projX = allowInertia && !overX ? clamp(vx * INERTIA_PROJECTION_MS, -220, 220) : 0;
      const projY = allowInertia && !overY ? clamp(vy * INERTIA_PROJECTION_MS, -220, 220) : 0;
      const finalTx = clamp(v.tx + projX, -bounds.maxTx, bounds.maxTx);
      const finalTy = clamp(v.ty + projY, -bounds.maxTy, bounds.maxTy);
      commitView({ scale: v.scale, tx: finalTx, ty: finalTy, rotation: v.rotation }, true, 1);
      return;
    }

    // 4) 未放大态左右滑页切图
    if (g.axis === 'swipe-x' && !cancelled) {
      const dx = e.clientX - g.startX;
      const curIdx = activeIndexRef.current ?? 0;
      const canGoPrev = curIdx > 0;
      const canGoNext = curIdx < imagesLenRef.current - 1;

      if ((dx < -SWIPE_SWITCH_DISTANCE_PX || (vx < -SWIPE_SWITCH_VELOCITY && dx < -24)) && canGoNext) {
        triggerHaptic(8);
        switchIndexRef.current(curIdx + 1);
        return;
      }
      if ((dx > SWIPE_SWITCH_DISTANCE_PX || (vx > SWIPE_SWITCH_VELOCITY && dx > 24)) && canGoPrev) {
        triggerHaptic(8);
        switchIndexRef.current(curIdx - 1);
        return;
      }
      commitView({ scale: 1, tx: 0, ty: 0, rotation: v.rotation }, true, 1);
      return;
    }

    // 5) 未放大态下滑缩小退出
    if (g.axis === 'dismiss-y' && !cancelled) {
      const dy = e.clientY - g.startY;
      if (dy > DISMISS_DISTANCE_PX || (vy > DISMISS_VELOCITY && dy > 40)) {
        triggerHaptic(8);
        closeRef.current();
        return;
      }
    }

    commitView({ scale: 1, tx: 0, ty: 0, rotation: v.rotation }, true, 1);
  };

  // 桌面端原生分享（仅在桌面端且浏览器支持 navigator.share 时展示）
  const handleShare = useCallback(async () => {
    if (!current || !envFlags.desktopNativeShare || sharingRef.current) return;
    sharingRef.current = true;
    setSharing(true);
    triggerHaptic(8);
    try {
      const fullSrc = getPreviewUrl(current);
      const downloadUrl = getDownloadUrl(current);
      const fileName = current.fileMeta?.fileName || `qdrop-${current.id}.jpg`;

      const res = await fetch(fullSrc, { credentials: 'same-origin' });
      if (res.ok) {
        const blob = await res.blob();
        const file = new File([blob], fileName, {
          type: blob.type || current.fileMeta?.mimeType || 'image/jpeg',
        });
        if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: fileName });
          return;
        }
      }
      await navigator.share({
        title: fileName,
        url: new URL(downloadUrl, window.location.origin).toString(),
      });
    } catch {
      // 用户取消分享或环境不支持文件分享，静默忽略
    } finally {
      sharingRef.current = false;
      if (!unmountedRef.current) {
        setSharing(false);
      }
    }
  }, [current, envFlags.desktopNativeShare]);

  // 移动端智能存相册（无二级套娃浮层，局域网 HTTP / 内置浏览器统一长按当前大图直存相册）
  const handleSaveToPhotos = useCallback(async () => {
    if (!current || savingRef.current) return;
    if (current.singleUse && singleUseTriggeredIdsRef.current.has(current.id)) {
      onToast?.('warning', '阅后即焚文件已触发保存，完成后将自动销毁');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    triggerHaptic(10);
    try {
      const result = await saveImageToPhotos(current);
      if (unmountedRef.current) return;
      if (result.action === 'shared') {
        flashJustSaved();
        onToast?.('success', '已完成保存或分享');
      } else if (result.action === 'open-lightbox-hint') {
        const hint = envFlags.ios
          ? '长按当前大图 → 选择「存储到“照片”」'
          : '长按当前大图 → 选择「下载图片」即可存入相册';
        onToast?.(
          'info',
          result.reason === 'share-fallback' ? '未拉起系统分享，请直接长按大图保存' : hint,
          result.reason === 'share-fallback' ? hint : undefined,
        );
      } else if (result.action === 'downloaded-file') {
        flashJustSaved();
        if (current.singleUse) {
          singleUseTriggeredIdsRef.current.add(current.id);
          onToast?.('info', '阅后即焚文件已开始保存（完成后将自动销毁）');
        } else {
          onToast?.('info', '已开始下载原图文件');
        }
      }
    } finally {
      savingRef.current = false;
      if (!unmountedRef.current) {
        setSaving(false);
      }
    }
  }, [current, envFlags.ios, flashJustSaved, onToast]);

  // 真实 <a> 原生下载：点击当下零同步 state 变更 / 零 DOM 覆写 / 零卸载子节点，兼容 Android Chrome Blink
  const handleDownloadCurrent = useCallback(
    (e: React.MouseEvent<HTMLAnchorElement>, hapticMs: number) => {
      if (!current) {
        e.preventDefault();
        return;
      }
      if (current.singleUse && singleUseTriggeredIdsRef.current.has(current.id)) {
        e.preventDefault();
        onToast?.('warning', '阅后即焚文件已触发保存，完成后将自动销毁');
        return;
      }
      const isSingleUse = current.singleUse;
      let alreadyDownloaded = false;
      if (isSingleUse) {
        singleUseTriggeredIdsRef.current.add(current.id);
      } else if (envFlags.android) {
        alreadyDownloaded = markImageDownloaded(current.id);
      }
      triggerHaptic(hapticMs);
      clearDownloadEpochTimer();
      downloadEpochTimerRef.current = window.setTimeout(() => {
        downloadEpochTimerRef.current = null;
        if (unmountedRef.current) return;
        setDownloadEpoch((n) => n + 1);
        if (isSingleUse) {
          onToast?.('info', '阅后即焚文件已触发下载，完成后将自动销毁');
        } else if (alreadyDownloaded) {
          onToast?.('info', '这张图片已下载过，可在相册中查看', '若想另存一份可长按大图保存');
        } else if (envFlags.android) {
          onToast?.('success', '已开始下载图片，可在相册中查看');
        } else if (envFlags.ios) {
          // Safari 会弹出原生下载确认框，无法得知用户是否点 × 取消，交由系统反馈
        } else {
          onToast?.('success', '已开始下载原图');
        }
      }, 350);
    },
    [current, envFlags.android, envFlags.ios, clearDownloadEpochTimer, onToast],
  );

  const handleLongPressHintClick = useCallback(() => {
    triggerHaptic(8);
    onToast?.(
      'info',
      envFlags.ios
        ? '长按当前大图 → 选择「存储到“照片”」'
        : '长按当前大图 → 选择「下载图片」即可存入相册',
    );
  }, [envFlags.ios, onToast]);

  if (!isOpen || !current || activeIndex === null) return null;

  const fullSrc = getPreviewUrl(current);
  const fileName = current.fileMeta?.fileName || current.title || '图片';
  const normalizedDownloadName = resolveNormalizedImageFileName(current, resolveImageMime(current));
  const currentIsRaster = !isSvgItem(current);
  const fit = computeFitMetrics(
    naturalSize.w,
    naturalSize.h,
    stageSize.vw,
    stageSize.vh,
    rotationState,
  );
  const isZoomed = displayScale > ZOOM_THRESHOLD;
  const formattedScale =
    displayScale >= 10
      ? `${Math.round(displayScale)}×`
      : `${displayScale.toFixed(1).replace(/\.0$/, '')}×`;
  const dimsText =
    naturalSize.w > 0 && naturalSize.h > 0
      ? `${naturalSize.w}×${naturalSize.h}`
      : current.fileMeta?.width && current.fileMeta?.height
        ? `${current.fileMeta.width}×${current.fileMeta.height}`
        : '';
  const sizeText = current.fileMeta ? formatBytes(current.fileMeta.sizeBytes) : '';
  const filmStart = Math.max(0, activeIndex - FILMSTRIP_RADIUS);
  const filmEnd = Math.min(images.length, activeIndex + FILMSTRIP_RADIUS + 1);
  const visibleFilmstrip = images.length > 1 ? images.slice(filmStart, filmEnd) : [];

  const lightboxNode = (
    <div
      className="fixed inset-0 z-50 text-white"
      role="dialog"
      aria-modal="true"
      aria-label="图片大图预览"
    >
      {/* 纯黑蒙层（扩大至 -inset-16 防移动浏览器地址栏伸缩露边，下滑退出时同步渐隐） */}
      <div
        ref={backdropRef}
        aria-hidden="true"
        className="fixed -inset-16 bg-black"
        style={{ opacity: 1 }}
      />

      {/* 全屏 GPU 手势舞台（不加 select-none，释放 <img> 原生长按菜单） */}
      <div
        ref={stageRef}
        className="relative flex h-full w-full items-center justify-center overflow-hidden"
        style={{
          touchAction: 'none',
          cursor: isZoomed ? 'grab' : 'default',
        }}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={(e) => handleStagePointerUp(e, false)}
        onPointerCancel={(e) => handleStagePointerUp(e, true)}
        onContextMenu={() => resetAllPointers()}
      >
        <img
          ref={imgRef}
          key={current.id}
          src={fullSrc}
          alt={fileName}
          onDragStart={(e) => e.preventDefault()}
          onLoad={(e) => {
            const el = e.currentTarget;
            if (el.naturalWidth > 0 && el.naturalHeight > 0) {
              naturalRef.current = { w: el.naturalWidth, h: el.naturalHeight };
              setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
            }
          }}
          className="block max-w-none max-h-none will-change-transform"
          style={{
            width: `${fit.imgBoxW}px`,
            height: `${fit.imgBoxH}px`,
            objectFit: 'contain',
            transformOrigin: 'center center',
            transform: `translate3d(${viewRef.current.tx}px, ${viewRef.current.ty}px, 0) scale(${viewRef.current.scale}) rotate(${viewRef.current.rotation}deg)`,
            WebkitTouchCallout: 'default',
            WebkitUserSelect: 'auto',
            userSelect: 'auto',
            pointerEvents: 'auto',
          }}
        />
      </div>

      {/* 桌面端左右切换箭头 */}
      {canPrev && (
        <button
          type="button"
          onClick={() => {
            triggerHaptic(8);
            onChangeIndex(activeIndex - 1);
          }}
          aria-label="上一张"
          className={`pressable select-none absolute top-1/2 left-3 z-20 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/12 text-white backdrop-blur-md transition-opacity duration-200 hover:bg-white/22 sm:flex ${
            chromeVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
          }`}
        >
          <ChevronLeft className="h-5 w-5" />
        </button>
      )}
      {canNext && (
        <button
          type="button"
          onClick={() => {
            triggerHaptic(8);
            onChangeIndex(activeIndex + 1);
          }}
          aria-label="下一张"
          className={`pressable select-none absolute top-1/2 right-3 z-20 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/12 text-white backdrop-blur-md transition-opacity duration-200 hover:bg-white/22 sm:flex ${
            chromeVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
          }`}
        >
          <ChevronRight className="h-5 w-5" />
        </button>
      )}

      {/* 顶栏（叠加渲染，纯图模式淡隐；明确内联安全区防止 Tailwind utility 覆盖） */}
      <div
        className={`select-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-3 px-4 pb-6 transition-all duration-200 ${
          chromeVisible
            ? 'translate-y-0 opacity-100'
            : 'pointer-events-none -translate-y-2 opacity-0'
        }`}
        style={{
          paddingTop: 'calc(env(safe-area-inset-top, 0px) + 12px)',
          background:
            'linear-gradient(to bottom, rgba(0, 0, 0, 0.72) 0%, rgba(0, 0, 0, 0.28) 62%, transparent 100%)',
        }}
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭预览"
          className="pressable flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/14 text-white backdrop-blur-md"
        >
          <X className="h-5 w-5" />
        </button>

        <div className="min-w-0 flex-1 text-center">
          <div className="font-mono-num text-[13px] font-semibold">
            {activeIndex + 1} / {images.length}
          </div>
          <div className="truncate text-[11px] text-white/70">{fileName}</div>
        </div>

        {/* 右侧对称占位 / 缩放倍率胶囊 */}
        <div className="flex w-10 shrink-0 items-center justify-end">
          {isZoomed && (
            <button
              type="button"
              onClick={handleResetZoom}
              aria-label="点击复位 1 倍缩放"
              className="pressable font-mono-num inline-flex h-8 shrink-0 items-center justify-center rounded-full bg-white/20 px-2.5 text-[11.5px] font-semibold text-white backdrop-blur-md"
            >
              {formattedScale}
            </button>
          )}
        </div>
      </div>

      {/* 底栏（胶片缩略图条 + 实用工具条，纯图模式淡隐；明确内联安全区） */}
      <div
        className={`select-none absolute inset-x-0 bottom-0 z-20 px-3 pt-10 transition-all duration-200 sm:px-4 ${
          chromeVisible
            ? 'translate-y-0 opacity-100'
            : 'pointer-events-none translate-y-3 opacity-0'
        }`}
        style={{
          paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 12px)',
          background:
            'linear-gradient(to top, rgba(0, 0, 0, 0.80) 0%, rgba(0, 0, 0, 0.34) 68%, transparent 100%)',
        }}
      >
        <div className="mx-auto flex max-w-[720px] flex-col gap-2.5">
          {/* 底部可横向滑动迷你缩略图胶片条（仅渲染当前图 ±12 张窗口，避免大房间并发请求） */}
          {images.length > 1 && (
            <div className="no-scrollbar mx-auto flex max-w-full items-center gap-1.5 overflow-x-auto px-2 py-1">
              {visibleFilmstrip.map((img, localIdx) => {
                const actualIdx = filmStart + localIdx;
                return (
                  <FilmstripThumb
                    key={img.id}
                    item={img}
                    index={actualIdx}
                    active={actualIdx === activeIndex}
                    onSelectIndex={onChangeIndex}
                  />
                );
              })}
            </div>
          )}

          {/* 工具条 */}
          <div className="flex items-center justify-between gap-2 rounded-[20px] border border-white/12 bg-black/50 px-3 py-2.5 backdrop-blur-xl sm:px-4">
            {/* 左：旋转 + 原图信息 */}
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                onClick={handleRotate}
                aria-label="顺时针旋转 90 度"
                title="顺时针旋转 90°"
                className="pressable flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/12 text-white hover:bg-white/20"
              >
                <RotateCw className="h-4 w-4" />
              </button>

              <div className="min-w-0">
                <div className="font-mono-num truncate text-[12px] font-medium text-white/95">
                  {dimsText
                    ? `${dimsText}${sizeText ? ` · ${sizeText}` : ''}`
                    : sizeText || fileName}
                </div>
                <div className="truncate text-[10.5px] text-white/60">
                  {dimsText || sizeText ? fileName : '原图预览'}
                </div>
              </div>
            </div>

            {/* 右：移动端存相册 / 长按引导；桌面端维持保存原图 */}
            <div className="flex shrink-0 items-center gap-2">
              {envFlags.mobile ? (
                currentIsRaster ? (
                  envFlags.longPressGuideOnly ? (
                    <>
                      <button
                        type="button"
                        onClick={handleLongPressHintClick}
                        aria-label="长按图片存相册"
                        className="pressable inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12px] font-semibold text-white"
                        style={{
                          background: 'var(--brand-gradient-soft)',
                          border: '1px solid var(--border-brand)',
                        }}
                      >
                        <Hand className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--brand-cyan)' }} />
                        <span>长按图片存相册</span>
                      </button>

                      <a
                        href={freshDownloadUrl}
                        download={normalizedDownloadName}
                        title="下载原文件"
                        aria-label="下载原文件"
                        onClick={(e) => handleDownloadCurrent(e, 10)}
                        className="pressable flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/12 text-white/85 hover:bg-white/20"
                      >
                        <Download className="h-4 w-4" />
                      </a>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handleSaveToPhotos()}
                      disabled={saving}
                      aria-label="保存到相册"
                      className="pressable inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-semibold text-white disabled:opacity-70 sm:px-4"
                      style={{
                        background: 'var(--brand-gradient)',
                        boxShadow: 'var(--shadow-brand)',
                      }}
                    >
                      {saving ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>处理中</span>
                        </>
                      ) : justSaved ? (
                        <>
                          <Check className="h-3.5 w-3.5" />
                          <span>已保存</span>
                        </>
                      ) : (
                        <>
                          <ImageDown className="h-3.5 w-3.5" />
                          <span>存相册</span>
                        </>
                      )}
                    </button>
                  )
                ) : (
                  <a
                    href={freshDownloadUrl}
                    download={normalizedDownloadName}
                    onClick={(e) => handleDownloadCurrent(e, 12)}
                    className="pressable inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-semibold text-white sm:px-4"
                    style={{
                      background: 'var(--brand-gradient)',
                      boxShadow: 'var(--shadow-brand)',
                    }}
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>下载文件</span>
                  </a>
                )
              ) : (
                <>
                  {envFlags.desktopNativeShare && (
                    <button
                      type="button"
                      onClick={() => void handleShare()}
                      disabled={sharing}
                      aria-label="分享图片"
                      className="pressable inline-flex h-9 items-center gap-1 rounded-full bg-white/14 px-3 text-[12.5px] font-medium text-white hover:bg-white/22 disabled:opacity-60"
                    >
                      <Share2 className="h-3.5 w-3.5" />
                      <span>分享</span>
                    </button>
                  )}

                  <a
                    href={freshDownloadUrl}
                    download={normalizedDownloadName}
                    onClick={(e) => handleDownloadCurrent(e, 12)}
                    className="pressable inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-semibold text-white sm:px-4"
                    style={{
                      background: 'var(--brand-gradient)',
                      boxShadow: 'var(--shadow-brand)',
                    }}
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>保存原图</span>
                  </a>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(lightboxNode, document.body) : lightboxNode;
}
