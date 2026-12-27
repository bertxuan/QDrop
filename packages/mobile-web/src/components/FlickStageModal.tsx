import {
  ArrowUp,
  Camera,
  CheckCircle2,
  ClipboardPaste,
  ImagePlus,
  Loader2,
  Lock,
  PenLine,
  Send,
  Sparkles,
  WifiOff,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { formatBytes, isLikelyCode, isLikelyUrl, triggerHaptic } from '../lib/format';
import { playFlickLaunch } from '../lib/sound';

interface FlickStageModalProps {
  open: boolean;
  readOnly: boolean;
  connected: boolean;
  onClose: () => void;
  onUploadFiles: (files: File[]) => boolean;
  onSendText: (payload: {
    content: string;
    title: string | null;
    mimeType: string | null;
    ttlSecs: number | null;
  }) => Promise<boolean>;
  onToast: (level: 'success' | 'error' | 'info' | 'warning', title: string) => void;
}

type StageMode = 'photo' | 'note';

interface DragSample {
  y: number;
  t: number;
}

const FLICK_DISTANCE_PX = -68;
const FLICK_VELOCITY_PX_PER_MS = -0.45;
const VELOCITY_WINDOW_MS = 95;

function computeVelocityY(samples: DragSample[]): number {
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
  return (last.y - first.y) / dt;
}

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export function FlickStageModal({
  open,
  readOnly,
  connected,
  onClose,
  onUploadFiles,
  onSendText,
  onToast,
}: FlickStageModalProps) {
  const [mode, setMode] = useState<StageMode>('photo');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [noteText, setNoteText] = useState('');
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [launchedOk, setLaunchedOk] = useState(false);
  const [launchStreakKey, setLaunchStreakKey] = useState(0);
  const [sending, setSending] = useState(false);

  const albumInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const openSessionRef = useRef(0);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    samples: DragSample[];
  } | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearPreviewUrl = useCallback(() => {
    setPreviewUrl((prev) => {
      if (prev) {
        URL.revokeObjectURL(prev);
      }
      return null;
    });
  }, []);

  const resetStage = useCallback(() => {
    setDragOffset({ x: 0, y: 0 });
    setIsDragging(false);
    setLaunching(false);
    setLaunchedOk(false);
    setSending(false);
    dragStateRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const forceClose = useCallback(() => {
    openSessionRef.current += 1;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    resetStage();
    onClose();
  }, [resetStage, onClose]);

  useEffect(() => {
    openSessionRef.current += 1;
    if (!open) {
      resetStage();
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    }
  }, [open, resetStage]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        forceClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, forceClose]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    return () => {
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, [previewUrl]);

  const guardWritableAndConnected = useCallback((): boolean => {
    if (readOnly) {
      onToast('warning', '当前房间为只读模式，无法甩传');
      return false;
    }
    if (!connected) {
      onToast('warning', '连接已断开，请等待重连后再甩传');
      return false;
    }
    return true;
  }, [readOnly, connected, onToast]);

  const handleFileChosen = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!guardWritableAndConnected()) {
      return;
    }
    clearPreviewUrl();
    setSelectedFile(file);
    setMode('photo');
    if (file.type.startsWith('image/')) {
      setPreviewUrl(URL.createObjectURL(file));
    } else {
      setPreviewUrl(null);
    }
    setDragOffset({ x: 0, y: 0 });
    setLaunching(false);
    setLaunchedOk(false);
  };

  const handlePasteNote = async () => {
    if (readOnly) {
      onToast('warning', '当前房间为只读模式，无法粘贴便签');
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (text && text.trim()) {
        setNoteText(text);
        setMode('note');
        triggerHaptic(8);
      } else {
        onToast('info', '剪贴板为空');
      }
    } catch {
      onToast('info', '请直接在便签框中输入或长按粘贴');
    }
  };

  const hasPayload = mode === 'photo' ? Boolean(selectedFile) : Boolean(noteText.trim());
  const blockedReason = readOnly ? 'readOnly' : !connected ? 'offline' : null;
  const canLaunch = hasPayload && !launching && !sending && blockedReason === null;

  const fireLaunch = useCallback(
    async (driftX: number = 0) => {
      if (!hasPayload || launching || sending) return;
      if (!guardWritableAndConnected()) {
        setDragOffset({ x: 0, y: 0 });
        return;
      }

      const session = openSessionRef.current;
      const reduced = prefersReducedMotion();

      if (mode === 'photo') {
        if (!selectedFile) {
          onToast('warning', '请先选择要甩传的文件');
          setDragOffset({ x: 0, y: 0 });
          return;
        }
        // 先确认入队成功，再播放飞出动效与成功态，杜绝假成功
        const accepted = onUploadFiles([selectedFile]);
        if (!accepted) {
          setDragOffset({ x: 0, y: 0 });
          return;
        }
        setLaunching(true);
        setIsDragging(false);
        setDragOffset({ x: driftX * 0.55, y: 0 });
        setLaunchStreakKey((k) => k + 1);
        triggerHaptic([12, 20, 14]);
        playFlickLaunch();
      } else {
        const trimmed = noteText.trim();
        if (!trimmed) {
          setDragOffset({ x: 0, y: 0 });
          return;
        }
        setLaunching(true);
        setIsDragging(false);
        setDragOffset({ x: driftX * 0.55, y: 0 });
        setLaunchStreakKey((k) => k + 1);
        triggerHaptic([12, 20, 14]);
        playFlickLaunch();

        const mimeType = isLikelyUrl(trimmed)
          ? 'text/uri-list'
          : isLikelyCode(trimmed, null)
            ? 'text/x-code'
            : 'text/plain';
        setSending(true);
        const ok = await onSendText({
          content: noteText,
          title: null,
          mimeType,
          ttlSecs: null,
        });
        if (!mountedRef.current || openSessionRef.current !== session) {
          return;
        }
        setSending(false);
        if (!ok) {
          setLaunching(false);
          setDragOffset({ x: 0, y: 0 });
          return;
        }
      }

      setLaunchedOk(true);
      const delayMs = reduced ? 120 : 420;
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        if (!mountedRef.current || openSessionRef.current !== session) {
          return;
        }
        clearPreviewUrl();
        setSelectedFile(null);
        setNoteText('');
        resetStage();
        onClose();
      }, delayMs);
    },
    [
      hasPayload,
      launching,
      sending,
      guardWritableAndConnected,
      mode,
      selectedFile,
      noteText,
      onUploadFiles,
      onSendText,
      onToast,
      clearPreviewUrl,
      resetStage,
      onClose,
    ],
  );

  if (!open) return null;

  const beginCardDrag = (e: React.PointerEvent<HTMLElement>, allowFromAnyTarget: boolean) => {
    if (!hasPayload || launching || sending) return;
    if (e.button !== 0) return;
    if (!allowFromAnyTarget) {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'TEXTAREA' || target.tagName === 'BUTTON' || target.closest('button'))
      ) {
        return;
      }
    }
    if (blockedReason !== null) {
      void guardWritableAndConnected();
      return;
    }
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      samples: [{ y: e.clientY, t: e.timeStamp }],
    };
    setIsDragging(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const handleCardPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== e.pointerId) return;

    const rawDx = e.clientX - state.startX;
    const rawDy = e.clientY - state.startY;
    // 向下拖动施加阻尼，向上拖动 1:1 轻盈跟手
    const dy = rawDy > 0 ? rawDy * 0.24 : rawDy;
    const dx = Math.max(-72, Math.min(72, rawDx * 0.65));

    state.samples.push({ y: e.clientY, t: e.timeStamp });
    const cutoff = e.timeStamp - VELOCITY_WINDOW_MS * 2;
    while (state.samples.length > 2 && state.samples[0].t < cutoff) {
      state.samples.shift();
    }

    setDragOffset({ x: dx, y: dy });
  };

  const finishCardDrag = (e: React.PointerEvent<HTMLElement>, cancelled: boolean) => {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    const dx = e.clientX - state.startX;
    const dy = e.clientY - state.startY;
    const vy = computeVelocityY(state.samples);
    dragStateRef.current = null;
    setIsDragging(false);

    if (!cancelled && (dy <= FLICK_DISTANCE_PX || vy <= FLICK_VELOCITY_PX_PER_MS)) {
      void fireLaunch(dx);
      return;
    }

    setDragOffset({ x: 0, y: 0 });
  };

  const upProgress = Math.max(0, Math.min(1, -dragOffset.y / 110));
  const readyToFlick = dragOffset.y <= FLICK_DISTANCE_PX;
  const tiltDeg = Math.max(-13, Math.min(13, dragOffset.x * 0.12));
  const cardTransform = launching
    ? `translate3d(${dragOffset.x}px, -110vh, 0) scale(0.74) rotate(${tiltDeg * 0.7}deg)`
    : `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0) scale(${1 - upProgress * 0.08}) rotate(${tiltDeg}deg)`;

  const statusPillText = readOnly
    ? '只读模式 · 无法甩传'
    : !connected
      ? '连接已断开 · 重连后可甩传'
      : launching
        ? '飞向电脑中…'
        : readyToFlick
          ? '松开立刻隔空飞出'
          : '上滑甩向电脑端屏幕';

  const statusIsHighlight = blockedReason === null && (readyToFlick || launching);
  const showPhotoReadyCard = mode === 'photo' && Boolean(selectedFile);
  const showNoteCard = mode === 'note';
  const showBottomBar = showPhotoReadyCard || (showNoteCard && Boolean(noteText.trim()));

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col overflow-hidden backdrop-blur-2xl"
      style={{
        background:
          'radial-gradient(ellipse 90% 52% at 50% 0%, rgba(0, 229, 212, 0.18), transparent 62%), radial-gradient(ellipse 80% 55% at 50% 100%, rgba(13, 110, 255, 0.14), transparent 66%), var(--flick-backdrop)',
        backdropFilter: 'blur(24px) saturate(165%)',
        WebkitBackdropFilter: 'blur(24px) saturate(165%)',
      }}
      role="dialog"
      aria-modal="true"
      aria-label="隔空甩传台"
    >
      {/* 隐藏原生文件选择器 */}
      <input
        ref={albumInputRef}
        type="file"
        accept="image/*,video/*"
        onChange={handleFileChosen}
        className="hidden"
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handleFileChosen}
        className="hidden"
      />

      {/* 顶部目标屏幕指示与关闭按钮 */}
      <div className="pt-safe relative z-20 flex items-center justify-between px-4 pt-3 pb-2">
        <div
          className="flex items-center gap-2 rounded-full px-3 py-1.5 backdrop-blur-md"
          style={{
            background:
              blockedReason !== null
                ? 'var(--status-warning-bg)'
                : statusIsHighlight
                  ? 'var(--brand-gradient-soft)'
                  : 'var(--bg-surface)',
            border:
              blockedReason !== null
                ? '1px solid rgba(245, 176, 65, 0.35)'
                : statusIsHighlight
                  ? '1px solid var(--border-brand)'
                  : '1px solid var(--border-subtle)',
            color:
              blockedReason !== null
                ? 'var(--status-warning)'
                : statusIsHighlight
                  ? 'var(--text-brand)'
                  : 'var(--text-secondary)',
          }}
        >
          {readOnly ? (
            <Lock className="h-3.5 w-3.5 shrink-0" />
          ) : !connected ? (
            <WifiOff className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <ArrowUp
              className={`h-3.5 w-3.5 shrink-0 ${canLaunch && !launching ? 'animate-flick-cue' : ''}`}
            />
          )}
          <span className="text-[12px] font-semibold">{statusPillText}</span>
        </div>

        <button
          type="button"
          onClick={forceClose}
          aria-label="关闭甩传台"
          className="pressable glass-pill flex h-9 w-9 items-center justify-center rounded-full"
          style={{ color: 'var(--text-secondary)' }}
        >
          <X className="h-4.5 w-4.5" />
        </button>
      </div>

      {/* 顶部发射光弧 */}
      <div
        aria-hidden="true"
        className="pointer-events-none mx-auto -mt-1 h-[3px] w-44 rounded-full transition-all duration-200"
        style={{
          background: blockedReason !== null ? 'var(--status-warning)' : 'var(--brand-gradient)',
          opacity: blockedReason !== null ? 0.35 : launching ? 1 : 0.25 + upProgress * 0.75,
          transform: `scaleX(${0.55 + upProgress * 0.75})`,
          boxShadow: statusIsHighlight ? '0 0 22px rgba(0, 229, 212, 0.85)' : 'none',
        }}
      />

      {/* 发射彗星轨迹光束 */}
      {launchStreakKey > 0 && (
        <div
          key={`streak-${launchStreakKey}`}
          aria-hidden="true"
          className="animate-comet-streak pointer-events-none fixed bottom-[28%] left-1/2 z-10 h-[280px] w-[110px] -translate-x-1/2 rounded-full"
          style={{
            background:
              'linear-gradient(to top, transparent 0%, rgba(13, 110, 255, 0.34) 38%, rgba(0, 229, 212, 0.78) 78%, rgba(255, 255, 255, 0.92) 100%)',
            filter: 'blur(12px)',
          }}
        />
      )}

      {/* 中央悬浮舞台 */}
      <div className="relative z-20 flex flex-1 flex-col items-center justify-center px-6">
        {launchedOk ? (
          <div className="animate-fade-up flex flex-col items-center text-center">
            <div
              className="mb-3 flex h-14 w-14 items-center justify-center rounded-full"
              style={{
                background: 'var(--brand-gradient-soft)',
                color: 'var(--brand-cyan)',
                border: '1px solid var(--border-brand)',
                boxShadow: 'var(--shadow-brand)',
              }}
            >
              <CheckCircle2 className="h-7 w-7" />
            </div>
            <p className="text-[16px] font-bold" style={{ color: 'var(--text-primary)' }}>
              已隔空飞向电脑
            </p>
          </div>
        ) : (
          <div className="relative flex w-full max-w-[330px] flex-col items-center">
            {/* 拖动时的实时青蓝流光尾迹 */}
            {hasPayload && blockedReason === null && (upProgress > 0.04 || launching) && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute top-[55%] left-1/2 -z-10 w-[130px] -translate-x-1/2 rounded-full transition-opacity duration-150"
                style={{
                  height: `${Math.min(260, 80 + upProgress * 190)}px`,
                  background:
                    'linear-gradient(to bottom, rgba(0, 229, 212, 0.56) 0%, rgba(13, 110, 255, 0.28) 52%, transparent 100%)',
                  filter: 'blur(18px)',
                  opacity: launching ? 0.95 : 0.22 + upProgress * 0.72,
                  transform: `translate3d(${dragOffset.x * 0.35}px, ${Math.min(0, dragOffset.y * 0.35)}px, 0)`,
                }}
              />
            )}

            {showPhotoReadyCard && selectedFile ? (
              <div
                onPointerDown={(e) => beginCardDrag(e, false)}
                onPointerMove={handleCardPointerMove}
                onPointerUp={(e) => finishCardDrag(e, false)}
                onPointerCancel={(e) => finishCardDrag(e, true)}
                className="glass-elevated relative w-full select-none overflow-hidden rounded-[28px] p-3 will-change-transform"
                style={{
                  touchAction: 'none',
                  cursor: blockedReason !== null ? 'default' : isDragging ? 'grabbing' : 'grab',
                  transform: cardTransform,
                  opacity: launching ? 0 : 1,
                  transition: isDragging
                    ? 'none'
                    : launching
                      ? 'transform 420ms cubic-bezier(0.22, 1, 0.36, 1), opacity 320ms ease-out'
                      : 'transform 320ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 220ms ease',
                  border: blockedReason !== null ? '1px solid var(--border-default)' : '1px solid var(--border-brand)',
                  boxShadow: statusIsHighlight && readyToFlick
                    ? '0 22px 54px -10px rgba(0, 229, 212, 0.45), 0 0 0 1px rgba(0, 229, 212, 0.42)'
                    : '0 20px 46px -12px rgba(13, 110, 255, 0.28), var(--inner-glow)',
                }}
              >
                {/* 卡片顶部发光手把 */}
                <div className="mb-2.5 flex flex-col items-center gap-1">
                  <span
                    className="h-1 w-10 rounded-full"
                    style={{ background: statusIsHighlight && readyToFlick ? 'var(--brand-cyan)' : 'var(--border-strong)' }}
                  />
                  <span
                    className="text-[11px] font-semibold"
                    style={{
                      color:
                        blockedReason !== null
                          ? 'var(--status-warning)'
                          : readyToFlick
                            ? 'var(--text-brand)'
                            : 'var(--text-tertiary)',
                    }}
                  >
                    {readOnly
                      ? '只读模式不可发送'
                      : !connected
                        ? '等待重连后可甩出'
                        : readyToFlick
                          ? '松手发射'
                          : '按住向上猛地一甩'}
                  </span>
                </div>

                <div className="space-y-2.5">
                  {previewUrl ? (
                    <div className="relative aspect-[4/3] w-full overflow-hidden rounded-[20px]">
                      <img
                        src={previewUrl}
                        alt={selectedFile.name}
                        draggable={false}
                        className="h-full w-full object-cover"
                      />
                      <div
                        className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between px-3 pt-8 pb-2.5 text-white"
                        style={{
                          background:
                            'linear-gradient(to top, rgba(6, 14, 28, 0.72) 0%, transparent 100%)',
                        }}
                      >
                        <span className="truncate text-[12px] font-semibold">{selectedFile.name}</span>
                        <span className="font-mono-num ml-2 shrink-0 text-[11px] opacity-85">
                          {formatBytes(selectedFile.size)}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div
                      className="flex flex-col items-center justify-center rounded-[20px] px-4 py-10 text-center"
                      style={{ background: 'var(--bg-inset)' }}
                    >
                      <Sparkles className="h-8 w-8" style={{ color: 'var(--brand-cyan)' }} />
                      <p className="mt-2 max-w-full truncate text-[14px] font-semibold">
                        {selectedFile.name}
                      </p>
                      <p className="font-mono-num mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                        {formatBytes(selectedFile.size)}
                      </p>
                    </div>
                  )}
                </div>

                {/* 清空轻按钮 */}
                <button
                  type="button"
                  onClick={() => {
                    clearPreviewUrl();
                    setSelectedFile(null);
                  }}
                  aria-label="清空当前甩传内容"
                  className="pressable absolute top-2.5 right-2.5 flex h-7 w-7 items-center justify-center rounded-full"
                  style={{ background: 'var(--bg-inset)', color: 'var(--text-secondary)' }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : showNoteCard ? (
              /* 便签模式：始终内嵌可编辑、可滚动 <textarea>，永不在打第 1 个字时卸载或截断 */
              <>
                <div
                  onPointerDown={(e) => beginCardDrag(e, false)}
                  onPointerMove={handleCardPointerMove}
                  onPointerUp={(e) => finishCardDrag(e, false)}
                  onPointerCancel={(e) => finishCardDrag(e, true)}
                  className="glass-elevated relative w-full overflow-hidden rounded-[28px] p-4 will-change-transform"
                  style={{
                    transform: cardTransform,
                    opacity: launching ? 0 : 1,
                    transition: isDragging
                      ? 'none'
                      : launching
                        ? 'transform 420ms cubic-bezier(0.22, 1, 0.36, 1), opacity 320ms ease-out'
                        : 'transform 320ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 220ms ease',
                    border:
                      noteText.trim().length > 0 && blockedReason === null
                        ? '1px solid var(--border-brand)'
                        : '1px solid var(--border-default)',
                    boxShadow:
                      statusIsHighlight && readyToFlick
                        ? '0 22px 54px -10px rgba(0, 229, 212, 0.45), 0 0 0 1px rgba(0, 229, 212, 0.42)'
                        : noteText.trim().length > 0
                          ? '0 20px 46px -12px rgba(13, 110, 255, 0.24), var(--inner-glow)'
                          : undefined,
                  }}
                >
                  {/* 卡片顶缘上滑手把区（支持直接按住顶缘上甩） */}
                  <div
                    onPointerDown={(e) => {
                      if (!noteText.trim()) return;
                      e.stopPropagation();
                      beginCardDrag(e, true);
                    }}
                    onPointerMove={(e) => {
                      e.stopPropagation();
                      handleCardPointerMove(e);
                    }}
                    onPointerUp={(e) => {
                      e.stopPropagation();
                      finishCardDrag(e, false);
                    }}
                    onPointerCancel={(e) => {
                      e.stopPropagation();
                      finishCardDrag(e, true);
                    }}
                    className="mb-2.5 flex select-none flex-col items-center gap-1 pb-0.5"
                    style={{
                      touchAction: 'none',
                      cursor: noteText.trim() && blockedReason === null
                        ? isDragging
                          ? 'grabbing'
                          : 'grab'
                        : 'default',
                    }}
                  >
                    <span
                      className="h-1 w-10 rounded-full transition-colors"
                      style={{
                        background:
                          readyToFlick && blockedReason === null
                            ? 'var(--brand-cyan)'
                            : 'var(--border-strong)',
                      }}
                    />
                    <span
                      className="text-[11px] font-semibold"
                      style={{
                        color:
                          blockedReason !== null
                            ? 'var(--status-warning)'
                            : readyToFlick
                              ? 'var(--text-brand)'
                              : 'var(--text-tertiary)',
                      }}
                    >
                      {readOnly
                        ? '只读模式 · 仅查看'
                        : !connected
                          ? '连接已断开 · 重连后可甩出'
                          : noteText.trim()
                            ? readyToFlick
                              ? '松手发射'
                              : '悬浮便签 · 按住顶缘或下方手把上甩'
                            : '隔空甩传便签'}
                    </span>
                  </div>

                  {noteText.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setNoteText('')}
                      aria-label="清空便签内容"
                      className="pressable absolute top-3 right-3 flex h-7 w-7 items-center justify-center rounded-full"
                      style={{ background: 'var(--bg-inset)', color: 'var(--text-secondary)' }}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}

                  <textarea
                    value={noteText}
                    disabled={readOnly || launching}
                    onChange={(e) => setNoteText(e.target.value)}
                    placeholder={
                      readOnly
                        ? '当前房间为只读模式，无法编写便签'
                        : '写一句想甩给电脑的话、链接或灵感…'
                    }
                    rows={5}
                    autoFocus={!readOnly}
                    className="w-full resize-none overflow-y-auto rounded-[18px] px-3.5 py-3 text-[16px] leading-relaxed outline-none disabled:cursor-not-allowed disabled:opacity-55"
                    style={{
                      background: 'var(--bg-inset)',
                      color: 'var(--text-primary)',
                      border: '1px solid var(--border-subtle)',
                      minHeight: '132px',
                      maxHeight: 'min(36vh, 240px)',
                    }}
                  />

                  <div className="mt-2.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={readOnly || launching}
                        onClick={() => void handlePasteNote()}
                        className="pressable inline-flex items-center gap-1 rounded-full px-3 py-1 text-[11.5px] font-medium disabled:opacity-45"
                        style={{ background: 'var(--bg-inset)', color: 'var(--text-secondary)' }}
                      >
                        <ClipboardPaste className="h-3.5 w-3.5" />
                        粘贴
                      </button>
                      <button
                        type="button"
                        disabled={launching}
                        onClick={() => {
                          triggerHaptic(6);
                          setMode('photo');
                        }}
                        className="pressable inline-flex items-center gap-1 rounded-full px-3 py-1 text-[11.5px] font-medium disabled:opacity-45"
                        style={{ background: 'var(--bg-inset)', color: 'var(--text-tertiary)' }}
                      >
                        <ImagePlus className="h-3.5 w-3.5" />
                        改为选图
                      </button>
                    </div>
                    <span className="font-mono-num text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                      {noteText.length} 字
                    </span>
                  </div>
                </div>

                {/* 有文字时自然浮现的发光专属上滑手把 */}
                {noteText.trim().length > 0 && (
                  <div
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      beginCardDrag(e, true);
                    }}
                    onPointerMove={(e) => {
                      e.stopPropagation();
                      handleCardPointerMove(e);
                    }}
                    onPointerUp={(e) => {
                      e.stopPropagation();
                      finishCardDrag(e, false);
                    }}
                    onPointerCancel={(e) => {
                      e.stopPropagation();
                      finishCardDrag(e, true);
                    }}
                    role="button"
                    tabIndex={canLaunch ? 0 : -1}
                    aria-disabled={!canLaunch}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void fireLaunch(0);
                      }
                    }}
                    className="animate-fade-up mt-3.5 flex w-full select-none items-center justify-center gap-1.5 rounded-full py-2.5 text-[12.5px] font-semibold transition-colors"
                    style={{
                      touchAction: 'none',
                      cursor: blockedReason !== null ? 'not-allowed' : isDragging ? 'grabbing' : 'grab',
                      opacity: blockedReason !== null ? 0.55 : 1,
                      background:
                        readyToFlick && blockedReason === null
                          ? 'var(--brand-gradient)'
                          : 'var(--brand-gradient-soft)',
                      color:
                        readyToFlick && blockedReason === null
                          ? '#FFFFFF'
                          : 'var(--text-brand)',
                      border:
                        readyToFlick && blockedReason === null
                          ? '1px solid transparent'
                          : '1px solid var(--border-brand)',
                      boxShadow:
                        readyToFlick && blockedReason === null
                          ? 'var(--shadow-brand)'
                          : '0 8px 24px -10px rgba(0, 229, 212, 0.35)',
                    }}
                  >
                    <ArrowUp
                      className={`h-3.5 w-3.5 ${canLaunch && !isDragging && !launching ? 'animate-flick-cue' : ''}`}
                    />
                    <span>
                      {readOnly
                        ? '只读模式 · 无法甩出'
                        : !connected
                          ? '连接已断开 · 重连后可甩出'
                          : readyToFlick
                            ? '松手立刻飞向电脑'
                            : '按住此处向上甩给电脑'}
                    </span>
                  </div>
                )}
              </>
            ) : (
              /* 未选择内容时的轻盈引导卡 */
              <div className="glass-elevated w-full rounded-[28px] p-6 text-center">
                <div
                  className="mx-auto mb-3.5 flex h-14 w-14 items-center justify-center rounded-[20px]"
                  style={{
                    background: 'var(--brand-gradient-soft)',
                    color: 'var(--text-brand)',
                    border: '1px solid var(--border-brand)',
                  }}
                >
                  <Sparkles className="h-7 w-7" />
                </div>
                <h3 className="text-[17px] font-bold tracking-tight">隔空甩传台</h3>
                <p className="mt-1.5 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  选一张照片、拍一张照，或写一句便签，
                  <br />
                  手指按住卡片往上一甩直飞电脑。
                </p>

                <div className="mt-5 grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    disabled={readOnly || !connected}
                    onClick={() => {
                      if (!guardWritableAndConnected()) return;
                      triggerHaptic(8);
                      albumInputRef.current?.click();
                    }}
                    className="pressable flex flex-col items-center gap-1.5 rounded-[18px] py-3.5 text-[12px] font-medium disabled:opacity-45"
                    style={{
                      background: 'var(--brand-gradient-soft)',
                      color: 'var(--text-brand)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <ImagePlus className="h-5 w-5" />
                    <span>选图片</span>
                  </button>
                  <button
                    type="button"
                    disabled={readOnly || !connected}
                    onClick={() => {
                      if (!guardWritableAndConnected()) return;
                      triggerHaptic(8);
                      cameraInputRef.current?.click();
                    }}
                    className="pressable flex flex-col items-center gap-1.5 rounded-[18px] py-3.5 text-[12px] font-medium disabled:opacity-45"
                    style={{
                      background: 'var(--brand-gradient-soft)',
                      color: 'var(--text-brand)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <Camera className="h-5 w-5" />
                    <span>拍一张</span>
                  </button>
                  <button
                    type="button"
                    disabled={readOnly}
                    onClick={() => {
                      triggerHaptic(8);
                      setMode('note');
                    }}
                    className="pressable flex flex-col items-center gap-1.5 rounded-[18px] py-3.5 text-[12px] font-medium disabled:opacity-45"
                    style={{
                      background: 'var(--brand-gradient-soft)',
                      color: 'var(--text-brand)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <PenLine className="h-5 w-5" />
                    <span>写便签</span>
                  </button>
                </div>
              </div>
            )}

            {/* 底部操作条：切换来源 + 兜底「立刻发」按钮 */}
            {showBottomBar && (
              <>
                <div className="mt-5 flex w-full items-center justify-center gap-2.5">
                  <button
                    type="button"
                    disabled={readOnly || !connected || launching}
                    onClick={() => {
                      if (!guardWritableAndConnected()) return;
                      triggerHaptic(6);
                      albumInputRef.current?.click();
                    }}
                    className="pressable glass-pill inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[12px] font-medium disabled:opacity-45"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <ImagePlus className="h-3.5 w-3.5" />
                    图库
                  </button>
                  <button
                    type="button"
                    disabled={readOnly || !connected || launching}
                    onClick={() => {
                      if (!guardWritableAndConnected()) return;
                      triggerHaptic(6);
                      cameraInputRef.current?.click();
                    }}
                    className="pressable glass-pill inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[12px] font-medium disabled:opacity-45"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <Camera className="h-3.5 w-3.5" />
                    拍照
                  </button>
                  <button
                    type="button"
                    disabled={readOnly || launching}
                    onClick={() => {
                      triggerHaptic(6);
                      setMode('note');
                    }}
                    className="pressable glass-pill inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[12px] font-medium disabled:opacity-45"
                    style={{
                      color: mode === 'note' ? 'var(--text-brand)' : 'var(--text-secondary)',
                      borderColor: mode === 'note' ? 'var(--border-brand)' : 'var(--border-subtle)',
                    }}
                  >
                    <PenLine className="h-3.5 w-3.5" />
                    便签
                  </button>
                </div>

                <button
                  type="button"
                  disabled={!canLaunch}
                  onClick={() => void fireLaunch(0)}
                  className="pressable mt-4 inline-flex items-center gap-1.5 rounded-full px-6 py-2.5 text-[13.5px] font-semibold text-white disabled:opacity-50"
                  style={{
                    background: 'var(--brand-gradient)',
                    boxShadow: 'var(--shadow-brand)',
                  }}
                >
                  {sending || launching ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Send className="h-4 w-4" />
                  )}
                  立刻发
                </button>
              </>
            )}
          </div>
        )}
      </div>

      <div className="pb-safe h-5 shrink-0" />
    </div>
  );
}
