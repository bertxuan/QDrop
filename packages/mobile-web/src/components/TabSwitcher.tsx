import { FileText, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { triggerHaptic } from '../lib/format';
import { playTabTick, unlockAudioContext } from '../lib/sound';
import type { MainTab } from '../types';

interface TabSwitcherProps {
  activeTab: MainTab;
  itemCount: number;
  collabHasUnread: boolean;
  onChange: (tab: MainTab) => void;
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

const TAB_ORDER: MainTab[] = ['live', 'collab'];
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
  velocityX: number,
): number {
  const maxIndex = TAB_ORDER.length - 1;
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

export function TabSwitcher({
  activeTab,
  itemCount,
  collabHasUnread,
  onChange,
}: TabSwitcherProps) {
  const activeIndex = activeTab === 'live' ? 0 : 1;

  const trackRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const dragRef = useRef<DragState | null>(null);
  const lastHoveredRef = useRef<number>(activeIndex);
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

  const select = (tab: MainTab, silent = false) => {
    if (tab !== activeTab) {
      if (!silent) {
        triggerHaptic(10);
        playTabTick();
      }
      onChange(tab);
    }
  };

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
    unlockAudioContext();
    if (e.button !== 0) return;
    const track = trackRef.current;
    if (!track) return;

    cleanupWindowListeners();

    const rect = track.getBoundingClientRect();
    const style = window.getComputedStyle(track);
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    const innerLeft = rect.left + padLeft;
    const innerWidth = Math.max(1, rect.width - padLeft - padRight);
    const slotW = innerWidth / TAB_ORDER.length;
    const pressedIndex = Math.max(
      0,
      Math.min(TAB_ORDER.length - 1, Math.floor((e.clientX - innerLeft) / slotW)),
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
    lastHoveredRef.current = activeIndex;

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
      // 纵向或斜向滚页绝不误抢手势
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

    const maxIndex = TAB_ORDER.length - 1;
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
    if (hovered !== lastHoveredRef.current) {
      lastHoveredRef.current = hovered;
      triggerHaptic(6);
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
    const maxIndex = TAB_ORDER.length - 1;
    let nextIndex = state.startIndex;
    if (wasDragging && !cancelled) {
      if (startedOnActive) {
        const velocityX = computeVelocityX(state.samples);
        nextIndex = computeSnapIndex(state.startIndex, dx, state.slotW, velocityX);
      } else {
        const rawFloat = (clientX - state.innerLeft) / state.slotW - 0.5;
        nextIndex = Math.round(Math.max(0, Math.min(maxIndex, rawFloat)));
      }
    }

    resetDragVisual();

    if (wasDragging) {
      // 仅当松手点仍在轨道内（浏览器可能紧接着派发 click）时抑制一次合成 click
      if (releasedInsideTrack) {
        suppressClickRef.current = true;
        scheduleClearSuppressClick();
      } else {
        suppressClickRef.current = false;
        if (suppressTimerRef.current !== null) {
          window.clearTimeout(suppressTimerRef.current);
          suppressTimerRef.current = null;
        }
      }
      if (!cancelled) {
        const alreadyTickedTarget = lastHoveredRef.current === nextIndex;
        select(TAB_ORDER[nextIndex], alreadyTickedTarget);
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
    let nextIndex = -1;
    if (e.key === 'ArrowRight') {
      nextIndex = (activeIndex + 1) % TAB_ORDER.length;
    } else if (e.key === 'ArrowLeft') {
      nextIndex = (activeIndex - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = TAB_ORDER.length - 1;
    }
    if (nextIndex >= 0) {
      e.preventDefault();
      select(TAB_ORDER[nextIndex]);
      buttonRefs.current[nextIndex]?.focus();
    }
  };

  const liveActive = visualIndex === 0;
  const collabActive = visualIndex === 1;

  return (
    <div className="mx-auto w-full shrink-0 max-w-[680px] px-4 pt-1 pb-2.5 lg:mx-0 lg:max-w-none lg:px-0 lg:pt-0">
      <div
        ref={trackRef}
        onTouchStart={() => unlockAudioContext()}
        onTouchEnd={() => unlockAudioContext()}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishDrag(e, false)}
        onPointerCancel={(e) => finishDrag(e, true)}
        onClickCapture={handleClickCapture}
        onKeyDown={handleKeyDown}
        className="glass-card relative grid w-full grid-cols-2 select-none rounded-full p-1"
        role="tablist"
        aria-label="房间视图切换"
        style={{
          touchAction: 'pan-y',
          cursor: isDragging ? 'grabbing' : 'pointer',
        }}
      >
        {/* 丝滑可拖动液态胶囊背景 */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-1 bottom-1 left-1 w-[calc(50%-4px)] rounded-full will-change-transform"
          style={{
            background: 'var(--brand-gradient)',
            boxShadow: 'var(--shadow-brand)',
            transform: isDragging
              ? `translate3d(${dragTranslatePx}px, 0, 0) scale(0.985)`
              : `translate3d(${activeIndex * 100}%, 0, 0)`,
            transition: isDragging ? 'none' : SPRING_TRANSITION,
          }}
        />

        <button
          ref={(el) => {
            buttonRefs.current[0] = el;
          }}
          type="button"
          role="tab"
          aria-selected={activeTab === 'live'}
          tabIndex={activeTab === 'live' ? 0 : -1}
          onClick={() => select('live')}
          className="pressable relative z-10 flex h-9.5 w-full min-w-0 items-center justify-center gap-1.5 overflow-hidden rounded-full px-4 text-[13px] leading-none font-semibold whitespace-nowrap transition-colors"
          style={{
            color: liveActive ? '#FFFFFF' : 'var(--text-secondary)',
          }}
        >
          <Sparkles className="h-3.5 w-3.5 shrink-0" />
          <span>房间流</span>
          <span
            className="font-mono-num inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] leading-none font-semibold"
            style={{
              background: liveActive
                ? 'rgba(255, 255, 255, 0.24)'
                : 'var(--bg-inset)',
              color: liveActive ? '#FFFFFF' : 'var(--text-tertiary)',
            }}
          >
            {itemCount}
          </span>
        </button>

        <button
          ref={(el) => {
            buttonRefs.current[1] = el;
          }}
          type="button"
          role="tab"
          aria-selected={activeTab === 'collab'}
          tabIndex={activeTab === 'collab' ? 0 : -1}
          onClick={() => select('collab')}
          className="pressable relative z-10 flex h-9.5 w-full min-w-0 items-center justify-center gap-1.5 overflow-hidden rounded-full px-4 text-[13px] leading-none font-semibold whitespace-nowrap transition-colors"
          style={{
            color: collabActive ? '#FFFFFF' : 'var(--text-secondary)',
          }}
        >
          <FileText className="h-3.5 w-3.5 shrink-0" />
          <span>实时协作</span>
          {collabHasUnread && activeTab !== 'collab' && !collabActive && (
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: 'var(--brand-cyan)' }}
            />
          )}
        </button>
      </div>
    </div>
  );
}
