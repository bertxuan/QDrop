import { useEffect, useRef, useState } from 'react';
import { playTabTick } from '../utils/sound';

export interface DraggableTabItem<T extends string> {
  key: T;
  label: string;
  icon?: React.ReactNode;
}

interface DraggableTabBarProps<T extends string> {
  items: DraggableTabItem<T>[];
  activeKey: T;
  onChange: (key: T) => void;
  onHoverKey?: (key: T) => void;
  ariaLabel?: string;
  variant?: 'main' | 'sub';
  soundEnabled?: boolean;
}

interface PointerSample {
  x: number;
  t: number;
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  startIndex: number;
  pressedIndex: number;
  innerLeft: number;
  slotW: number;
  isDragging: boolean;
  samples: PointerSample[];
}

const ACTIVE_DRAG_THRESHOLD_PX = 6;
const INACTIVE_DRAG_THRESHOLD_PX = 10;
const SNAP_DISTANCE_RATIO = 0.35;
const FLICK_VELOCITY_PX_PER_MS = 0.35;
const FLICK_MIN_RATIO = 0.12;
const RUBBER_BAND_FACTOR = 0.22;
const VELOCITY_WINDOW_MS = 80;
const SPRING_TRANSITION = 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)';

function computeVelocityX(samples: PointerSample[]): number {
  if (samples.length < 2) return 0;
  const last = samples[samples.length - 1];
  const cutoff = last.t - VELOCITY_WINDOW_MS;
  let first = samples[0];
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    first = samples[i];
    if (first.t <= cutoff) break;
  }
  const dt = last.t - first.t;
  if (dt <= 0) return 0;
  return (last.x - first.x) / dt;
}

function computeSnapIndex(
  startIndex: number,
  dx: number,
  slotW: number,
  count: number,
  velocityX: number,
): number {
  const maxIndex = count - 1;
  const deltaSlots = dx / slotW;
  const clampedFloat = Math.max(0, Math.min(maxIndex, startIndex + deltaSlots));

  if (Math.abs(deltaSlots) >= 1) {
    return Math.round(clampedFloat);
  }

  let target = startIndex;
  if (
    deltaSlots >= SNAP_DISTANCE_RATIO ||
    (velocityX >= FLICK_VELOCITY_PX_PER_MS && deltaSlots > FLICK_MIN_RATIO)
  ) {
    target = startIndex + 1;
  } else if (
    deltaSlots <= -SNAP_DISTANCE_RATIO ||
    (velocityX <= -FLICK_VELOCITY_PX_PER_MS && deltaSlots < -FLICK_MIN_RATIO)
  ) {
    target = startIndex - 1;
  }
  return Math.max(0, Math.min(maxIndex, target));
}

/**
 * 支持点击与横向拖动切换的液态胶囊页签栏。
 * 点击/拖动共存不变量：
 * - 在激活项按下时阈值较敏感（`ACTIVE_DRAG_THRESHOLD_PX = 6`），非激活项按下时阈值更宽（`INACTIVE_DRAG_THRESHOLD_PX = 10`）；
 * - 仅在确认进入拖拽后才调用 `setPointerCapture`，保证普通点击事件完整穿透至子 `<button>`；
 * - 松手若仍在轨道内且刚完成拖拽，通过 `suppressClickRef` 吞掉随后派发的合成 `click`（60ms 自动复位）；
 * - 支持滑动距离阈值/瞬时速度甩切、越界橡皮筋阻尼与方向键/Home/End roving `tabIndex` 键盘导航。
 */
export function DraggableTabBar<T extends string>({
  items,
  activeKey,
  onChange,
  onHoverKey,
  ariaLabel,
  variant = 'main',
  soundEnabled = false,
}: DraggableTabBarProps<T>) {
  const count = items.length;
  const activeIndex = Math.max(
    0,
    items.findIndex((item) => item.key === activeKey),
  );

  const trackRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const dragRef = useRef<DragState | null>(null);
  const lastTickIndexRef = useRef<number>(activeIndex);
  const suppressClickRef = useRef(false);
  const suppressTimerRef = useRef<number | null>(null);
  const windowListenersRef = useRef<{
    up: (ev: PointerEvent) => void;
    cancel: (ev: PointerEvent) => void;
  } | null>(null);
  const finishDragRef = useRef<
    (pointerId: number, clientX: number, clientY: number, cancelled: boolean) => void
  >(() => {});

  const [isDragging, setIsDragging] = useState(false);
  const [dragTranslatePx, setDragTranslatePx] = useState(0);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);

  const visualIndex = previewIndex !== null ? previewIndex : activeIndex;

  const cleanupWindowListeners = () => {
    const active = windowListenersRef.current;
    if (!active) return;
    window.removeEventListener('pointerup', active.up);
    window.removeEventListener('pointercancel', active.cancel);
    windowListenersRef.current = null;
  };

  useEffect(() => {
    return () => {
      cleanupWindowListeners();
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current);
      }
    };
  }, []);

  const scheduleClearSuppressClick = () => {
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current);
    }
    suppressTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false;
      suppressTimerRef.current = null;
    }, 60);
  };

  const resetDragVisual = () => {
    cleanupWindowListeners();
    dragRef.current = null;
    setIsDragging(false);
    setPreviewIndex(null);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.ctrlKey || count <= 1) return;
    const track = trackRef.current;
    if (!track) return;

    cleanupWindowListeners();

    const rect = track.getBoundingClientRect();
    const style = window.getComputedStyle(track);
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    const innerLeft = rect.left + padLeft;
    const innerWidth = Math.max(1, rect.width - padLeft - padRight);
    const slotW = innerWidth / count;
    const pressedIndex = Math.max(
      0,
      Math.min(count - 1, Math.floor((e.clientX - innerLeft) / slotW)),
    );

    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startIndex: activeIndex,
      pressedIndex,
      innerLeft,
      slotW,
      isDragging: false,
      samples: [{ x: e.clientX, t: e.timeStamp }],
    };
    lastTickIndexRef.current = activeIndex;

    // 兜底清理：若指针未达拖拽阈值便在轨道外松开，避免 dragRef 残留
    const onWindowUp = (ev: PointerEvent) => {
      finishDragRef.current(ev.pointerId, ev.clientX, ev.clientY, false);
    };
    const onWindowCancel = (ev: PointerEvent) => {
      finishDragRef.current(ev.pointerId, ev.clientX, ev.clientY, true);
    };
    windowListenersRef.current = { up: onWindowUp, cancel: onWindowCancel };
    window.addEventListener('pointerup', onWindowUp);
    window.addEventListener('pointercancel', onWindowCancel);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== e.pointerId) return;

    const dx = e.clientX - state.startX;
    const dy = e.clientY - state.startY;
    const startedOnActive = state.pressedIndex === state.startIndex;
    if (!state.isDragging) {
      const exceeded = startedOnActive
        ? Math.abs(dx) >= ACTIVE_DRAG_THRESHOLD_PX
        : Math.abs(dx) > INACTIVE_DRAG_THRESHOLD_PX;
      if (!exceeded || Math.abs(dx) <= Math.abs(dy)) {
        return;
      }

      state.isDragging = true;
      setIsDragging(true);
      // 延迟到确认进入拖拽后再捕获指针，确保普通点击能直达子 <button> onClick
      try {
        trackRef.current?.setPointerCapture(e.pointerId);
      } catch {
        // 忽略不支持指针捕获的环境
      }
    }

    state.samples.push({ x: e.clientX, t: e.timeStamp });
    const cutoff = e.timeStamp - VELOCITY_WINDOW_MS * 2;
    while (state.samples.length > 2 && state.samples[0].t < cutoff) {
      state.samples.shift();
    }

    const maxIndex = count - 1;
    const rawFloat = startedOnActive
      ? state.startIndex + dx / state.slotW
      : (e.clientX - state.innerLeft) / state.slotW - 0.5;
    let clampedPx: number;
    if (rawFloat < 0) {
      clampedPx = rawFloat * state.slotW * RUBBER_BAND_FACTOR;
    } else if (rawFloat > maxIndex) {
      clampedPx =
        maxIndex * state.slotW +
        (rawFloat - maxIndex) * state.slotW * RUBBER_BAND_FACTOR;
    } else {
      clampedPx = rawFloat * state.slotW;
    }

    const hovered = Math.round(Math.max(0, Math.min(maxIndex, rawFloat)));
    if (soundEnabled && hovered !== lastTickIndexRef.current) {
      lastTickIndexRef.current = hovered;
      playTabTick();
    }
    setDragTranslatePx(clampedPx);
    setPreviewIndex(hovered);
  };

  const finishDragById = (
    pointerId: number,
    clientX: number,
    clientY: number,
    cancelled: boolean,
  ) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== pointerId) return;

    const track = trackRef.current;
    let releasedInsideTrack = false;
    if (track) {
      const rect = track.getBoundingClientRect();
      releasedInsideTrack =
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom;
      try {
        if (track.hasPointerCapture(pointerId)) {
          track.releasePointerCapture(pointerId);
        }
      } catch {
        // 忽略异常
      }
    }

    const wasDragging = state.isDragging;
    const dx = clientX - state.startX;
    const startedOnActive = state.pressedIndex === state.startIndex;
    const maxIndex = count - 1;
    let nextIndex = state.startIndex;
    if (wasDragging && !cancelled) {
      if (startedOnActive) {
        const velocityX = computeVelocityX(state.samples);
        nextIndex = computeSnapIndex(state.startIndex, dx, state.slotW, count, velocityX);
      } else {
        const rawFloat = (clientX - state.innerLeft) / state.slotW - 0.5;
        nextIndex = Math.round(Math.max(0, Math.min(maxIndex, rawFloat)));
      }
    }

    resetDragVisual();

    if (wasDragging) {
      if (releasedInsideTrack) {
        suppressClickRef.current = true;
        scheduleClearSuppressClick();
      }
      const target = items[nextIndex];
      if (!cancelled && target && target.key !== activeKey) {
        onChange(target.key);
      }
    }
  };

  finishDragRef.current = finishDragById;

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    finishDragById(e.pointerId, e.clientX, e.clientY, cancelled);
  };

  const handleClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressClickRef.current) {
      e.preventDefault();
      e.stopPropagation();
      suppressClickRef.current = false;
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current);
        suppressTimerRef.current = null;
      }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (count <= 1) return;
    let nextIndex = -1;
    if (e.key === 'ArrowRight') {
      nextIndex = (activeIndex + 1) % count;
    } else if (e.key === 'ArrowLeft') {
      nextIndex = (activeIndex - 1 + count) % count;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = count - 1;
    }
    if (nextIndex >= 0) {
      e.preventDefault();
      const target = items[nextIndex];
      if (target) {
        if (soundEnabled && target.key !== activeKey) {
          playTabTick();
        }
        onChange(target.key);
        buttonRefs.current[nextIndex]?.focus();
      }
    }
  };

  const isMain = variant === 'main';

  return (
    <div
      ref={trackRef}
      role="tablist"
      aria-label={ariaLabel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishDrag(e, false)}
      onPointerCancel={(e) => finishDrag(e, true)}
      onLostPointerCapture={(e) => finishDrag(e, true)}
      onClickCapture={handleClickCapture}
      onKeyDown={handleKeyDown}
      className={`relative grid w-full select-none rounded-full p-1 ${
        isMain ? 'glass-card' : ''
      }`}
      style={{
        gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))`,
        touchAction: 'pan-y',
        cursor: isDragging ? 'grabbing' : 'pointer',
        background: isMain ? undefined : 'var(--bg-inset)',
      }}
    >
      {/* 可拖动液态高亮胶囊 */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-1 bottom-1 left-1 rounded-full will-change-transform"
        style={{
          width: `calc((100% - 8px) / ${count})`,
          background: isMain ? 'var(--brand-gradient)' : 'var(--bg-surface-solid)',
          boxShadow: isMain ? 'var(--shadow-brand)' : 'var(--shadow-sm)',
          transform: isDragging
            ? `translate3d(${dragTranslatePx}px, 0, 0) scale(0.985)`
            : `translate3d(${activeIndex * 100}%, 0, 0)`,
          transition: isDragging ? 'none' : SPRING_TRANSITION,
        }}
      />

      {items.map((item, idx) => {
        const selected = activeKey === item.key;
        const highlighted = visualIndex === idx;
        return (
          <button
            key={item.key}
            ref={(el) => {
              buttonRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onMouseEnter={() => {
              onHoverKey?.(item.key);
            }}
            onClick={() => {
              if (soundEnabled && item.key !== activeKey) {
                playTabTick();
              }
              onChange(item.key);
            }}
            className={`relative z-10 flex items-center justify-center gap-1 rounded-full font-medium whitespace-nowrap transition-colors duration-150 ${
              isMain ? 'h-8 text-[12px]' : 'h-7 text-[11.5px]'
            }`}
            style={{
              color: highlighted
                ? isMain
                  ? '#FFFFFF'
                  : 'var(--text-brand)'
                : 'var(--text-secondary)',
            }}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        );
      })}
    </div>
  );
}
