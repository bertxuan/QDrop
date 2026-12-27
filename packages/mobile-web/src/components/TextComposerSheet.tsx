import { ArrowUp, ClipboardPaste, Code2, Link2, Loader2, Lock, Send, Type, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { extractClipboardFiles } from '../lib/clipboard';
import { isLikelyCode, isLikelyUrl, triggerHaptic } from '../lib/format';
import { playFlickLaunch } from '../lib/sound';

interface TextComposerSheetProps {
  open: boolean;
  sending: boolean;
  readOnly?: boolean;
  onClose: () => void;
  onSend: (payload: { content: string; title: string | null; mimeType: string | null; ttlSecs: number | null }) => Promise<boolean>;
  onUploadFiles: (files: File[]) => void;
  onToast: (level: 'warning' | 'info' | 'error' | 'success', title: string) => void;
}

type KindOption = 'auto' | 'text' | 'link' | 'code';

interface FlickSample {
  y: number;
  t: number;
}

const FLICK_DISTANCE_PX = -68;
const FLICK_VELOCITY_PX_PER_MS = -0.45;
const VELOCITY_WINDOW_MS = 95;

const TTL_OPTIONS: Array<{ label: string; value: number | null }> = [
  { label: '默认', value: null },
  { label: '10 分钟', value: 600 },
  { label: '1 小时', value: 3600 },
  { label: '24 小时', value: 86400 },
];

function computeVelocityY(samples: FlickSample[]): number {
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

export function TextComposerSheet({
  open,
  sending,
  readOnly = false,
  onClose,
  onSend,
  onUploadFiles,
  onToast,
}: TextComposerSheetProps) {
  const [content, setContent] = useState('');
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<KindOption>('auto');
  const [ttlSecs, setTtlSecs] = useState<number | null>(null);
  const [pasteHint, setPasteHint] = useState<string | null>(null);

  // 隔空上滑甩传交互状态
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isFlickDragging, setIsFlickDragging] = useState(false);
  const [flickLaunching, setFlickLaunching] = useState(false);
  const [cometKey, setCometKey] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const hintTimerRef = useRef<number | null>(null);
  const launchTimerRef = useRef<number | null>(null);
  const launchResolveRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  const openSessionRef = useRef(0);
  const sendSeqRef = useRef(0);
  const flickStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    samples: FlickSample[];
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    openSessionRef.current += 1;
    if (!open) {
      if (launchTimerRef.current !== null) {
        window.clearTimeout(launchTimerRef.current);
        launchTimerRef.current = null;
      }
      if (launchResolveRef.current) {
        const resolve = launchResolveRef.current;
        launchResolveRef.current = null;
        resolve();
      }
      setPasteHint(null);
      setDragOffset({ x: 0, y: 0 });
      setIsFlickDragging(false);
      setFlickLaunching(false);
      flickStateRef.current = null;
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !flickLaunching) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, flickLaunching, onClose]);

  useEffect(() => {
    if (!open) return;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(280, Math.max(132, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [content, open]);

  useEffect(() => {
    return () => {
      if (hintTimerRef.current !== null) {
        window.clearTimeout(hintTimerRef.current);
      }
      if (launchTimerRef.current !== null) {
        window.clearTimeout(launchTimerRef.current);
        launchTimerRef.current = null;
      }
      if (launchResolveRef.current) {
        const resolve = launchResolveRef.current;
        launchResolveRef.current = null;
        resolve();
      }
    };
  }, []);

  if (!open) return null;

  const canFlick = Boolean(content.trim()) && !sending && !readOnly && !flickLaunching;

  const flashPasteHint = (message: string) => {
    setPasteHint(message);
    if (hintTimerRef.current !== null) {
      window.clearTimeout(hintTimerRef.current);
    }
    hintTimerRef.current = window.setTimeout(() => {
      setPasteHint(null);
      hintTimerRef.current = null;
    }, 3000);
  };

  const handleFieldPaste = (e: React.ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const files = extractClipboardFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      if (readOnly) {
        onToast('warning', '当前房间为只读模式，无法上传文件');
        return;
      }
      onUploadFiles(files);
      const msg = `已粘贴并开始上传 ${files.length} 个文件`;
      flashPasteHint(msg);
      onToast('info', msg);
    }
  };

  const handlePaste = async () => {
    if (readOnly) {
      onToast('warning', '当前房间为只读模式，无法粘贴发送');
      return;
    }
    if (
      typeof navigator === 'undefined' ||
      !navigator.clipboard ||
      typeof navigator.clipboard.readText !== 'function'
    ) {
      onToast('info', '请长按输入框手动粘贴');
      return;
    }
    try {
      const clip = await navigator.clipboard.readText();
      if (clip) {
        triggerHaptic(8);
        setContent((prev) => (prev ? `${prev}\n${clip}` : clip));
      } else {
        onToast('info', '剪贴板为空');
      }
    } catch {
      onToast('info', '当前环境不支持读取剪贴板，请长按粘贴');
    }
  };

  const submitContent = async (viaFlick: boolean = false, driftX: number = 0) => {
    const trimmed = content.trim();
    if (!trimmed || sending || readOnly) return;

    let mimeType: string | null = 'text/plain';
    if (mode === 'code' || (mode === 'auto' && isLikelyCode(trimmed, null))) {
      mimeType = 'text/x-code';
    } else if (mode === 'link' || (mode === 'auto' && isLikelyUrl(trimmed))) {
      mimeType = 'text/uri-list';
    }

    const session = openSessionRef.current;
    const seq = ++sendSeqRef.current;

    if (viaFlick) {
      const reduced = prefersReducedMotion();
      setFlickLaunching(true);
      setIsFlickDragging(false);
      setDragOffset({ x: driftX * 0.5, y: 0 });
      setCometKey((k) => k + 1);
      triggerHaptic([12, 20, 14]);
      playFlickLaunch();

      if (!reduced) {
        await new Promise<void>((resolve) => {
          launchResolveRef.current = resolve;
          launchTimerRef.current = window.setTimeout(() => {
            launchTimerRef.current = null;
            launchResolveRef.current = null;
            resolve();
          }, 190);
        });
      }
      // 发射动画期间若抽屉已关闭或切换会话，不再继续提交
      if (!mountedRef.current || openSessionRef.current !== session || sendSeqRef.current !== seq) {
        return;
      }
    } else {
      triggerHaptic(12);
    }

    const ok = await onSend({
      content: content,
      title: title.trim() || null,
      mimeType,
      ttlSecs,
    });
    // 慢请求返回时若组件已卸载、抽屉已重开或已有更新请求，绝不误清用户新草稿
    if (!mountedRef.current || openSessionRef.current !== session || sendSeqRef.current !== seq) {
      return;
    }
    if (ok) {
      setContent('');
      setTitle('');
      setMode('auto');
      setTtlSecs(null);
      setPasteHint(null);
      setDragOffset({ x: 0, y: 0 });
      setFlickLaunching(false);
    } else if (viaFlick) {
      // 发送失败则弹簧回落，确保用户内容不丢失
      setFlickLaunching(false);
      setDragOffset({ x: 0, y: 0 });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitContent(false, 0);
  };

  const beginFlickDrag = (e: React.PointerEvent<HTMLElement>, allowFromAnyTarget: boolean) => {
    if (!canFlick || e.button !== 0) return;
    if (!allowFromAnyTarget) {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'TEXTAREA' ||
          target.tagName === 'INPUT' ||
          target.tagName === 'BUTTON' ||
          target.closest('button'))
      ) {
        return;
      }
    }

    flickStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      samples: [{ y: e.clientY, t: e.timeStamp }],
    };
    setIsFlickDragging(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const moveFlickDrag = (e: React.PointerEvent<HTMLElement>) => {
    const state = flickStateRef.current;
    if (!state || state.pointerId !== e.pointerId) return;

    const rawDx = e.clientX - state.startX;
    const rawDy = e.clientY - state.startY;
    const dy = rawDy > 0 ? rawDy * 0.2 : rawDy;
    const dx = Math.max(-56, Math.min(56, rawDx * 0.5));

    state.samples.push({ y: e.clientY, t: e.timeStamp });
    const cutoff = e.timeStamp - VELOCITY_WINDOW_MS * 2;
    while (state.samples.length > 2 && state.samples[0].t < cutoff) {
      state.samples.shift();
    }

    setDragOffset({ x: dx, y: dy });
  };

  const endFlickDrag = (e: React.PointerEvent<HTMLElement>, cancelled: boolean) => {
    const state = flickStateRef.current;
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
    flickStateRef.current = null;
    setIsFlickDragging(false);

    if (!cancelled && (dy <= FLICK_DISTANCE_PX || vy <= FLICK_VELOCITY_PX_PER_MS)) {
      void submitContent(true, dx);
      return;
    }

    setDragOffset({ x: 0, y: 0 });
  };

  const upProgress = Math.max(0, Math.min(1, -dragOffset.y / 110));
  const readyToFlick = dragOffset.y <= FLICK_DISTANCE_PX;
  const tiltDeg = Math.max(-9, Math.min(9, dragOffset.x * 0.11));

  const sheetTransform = flickLaunching
    ? `translate3d(${dragOffset.x}px, -110vh, 0) scale(0.74) rotate(${tiltDeg * 0.7}deg)`
    : isFlickDragging || dragOffset.y !== 0
      ? `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0) scale(${1 - upProgress * 0.06}) rotate(${tiltDeg}deg)`
      : undefined;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center overflow-hidden sm:items-center sm:p-4"
      style={{ background: 'var(--bg-overlay)', backdropFilter: 'blur(8px)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !sending && !flickLaunching) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="发送文字或代码"
    >
      {/* 飞出瞬间的青蓝彗星尾迹 */}
      {cometKey > 0 && (
        <div
          key={`composer-comet-${cometKey}`}
          aria-hidden="true"
          className="animate-comet-streak pointer-events-none fixed bottom-20 left-1/2 z-40 h-[260px] w-[140px] -translate-x-1/2 rounded-full"
          style={{
            background:
              'linear-gradient(to top, transparent 0%, rgba(13, 110, 255, 0.34) 40%, rgba(0, 229, 212, 0.72) 82%, rgba(255, 255, 255, 0.9) 100%)',
            filter: 'blur(14px)',
          }}
        />
      )}

      <form
        onSubmit={handleSubmit}
        onPointerDown={(e) => beginFlickDrag(e, false)}
        onPointerMove={moveFlickDrag}
        onPointerUp={(e) => endFlickDrag(e, false)}
        onPointerCancel={(e) => endFlickDrag(e, true)}
        className={`glass-elevated pb-safe relative w-full max-w-[560px] rounded-t-[28px] p-5 will-change-transform sm:rounded-[28px] ${
          !isFlickDragging && !flickLaunching && dragOffset.y === 0 ? 'animate-sheet-up' : ''
        }`}
        style={{
          transform: sheetTransform,
          opacity: flickLaunching ? 0 : 1,
          transition: isFlickDragging
            ? 'none'
            : flickLaunching
              ? 'transform 400ms cubic-bezier(0.22, 1, 0.36, 1), opacity 300ms ease-out'
              : 'transform 280ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 200ms ease',
          boxShadow:
            readyToFlick || flickLaunching
              ? '0 22px 54px -10px rgba(0, 229, 212, 0.44), 0 0 0 1px rgba(0, 229, 212, 0.38)'
              : undefined,
        }}
      >
        {/* 拖动时的青蓝流光尾光 */}
        {upProgress > 0.05 && !flickLaunching && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -bottom-16 left-1/2 -z-10 h-24 w-[70%] -translate-x-1/2 rounded-full"
            style={{
              background:
                'linear-gradient(to bottom, rgba(0, 229, 212, 0.48), rgba(13, 110, 255, 0.2), transparent)',
              filter: 'blur(16px)',
              opacity: upProgress * 0.9,
            }}
          />
        )}

        {/* 顶部甩传提示手把与非输入头部（阻止触屏下拉刷新抢手势） */}
        <div style={{ touchAction: 'none' }}>
          <div className="mb-2 flex justify-center">
            <span
              className="h-1 w-10 rounded-full transition-colors"
              style={{
                background: readyToFlick ? 'var(--brand-cyan)' : 'var(--border-strong)',
              }}
            />
          </div>

          <div className="mb-3.5 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <h3 className="truncate text-[17px] font-semibold tracking-tight">发送文字 / 链接 / 代码</h3>
              {readOnly && (
                <span
                  className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
                  style={{
                    background: 'var(--status-warning-bg)',
                    color: 'var(--status-warning)',
                  }}
                >
                  <Lock className="h-3 w-3" />
                  只读
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="pressable flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
              style={{ background: 'var(--bg-inset)', color: 'var(--text-secondary)' }}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 类型切换 */}
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {(
              [
                { k: 'auto', label: '自动', icon: null },
                { k: 'text', label: '文本', icon: Type },
                { k: 'link', label: '链接', icon: Link2 },
                { k: 'code', label: '代码', icon: Code2 },
              ] as const
            ).map((opt) => {
              const Icon = opt.icon;
              const active = mode === opt.k;
              return (
                <button
                  key={opt.k}
                  type="button"
                  disabled={readOnly}
                  onClick={() => setMode(opt.k)}
                  className="pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium disabled:opacity-45"
                  style={{
                    background: active ? 'var(--brand-gradient-soft)' : 'var(--bg-inset)',
                    color: active ? 'var(--text-brand)' : 'var(--text-secondary)',
                    border: active ? '1px solid var(--border-brand)' : '1px solid transparent',
                  }}
                >
                  {Icon && <Icon className="h-3 w-3" />}
                  {opt.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            disabled={readOnly}
            onClick={handlePaste}
            className="pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium disabled:opacity-45"
            style={{ background: 'var(--bg-inset)', color: 'var(--text-secondary)' }}
          >
            <ClipboardPaste className="h-3.5 w-3.5" />
            粘贴
          </button>
        </div>

        <input
          type="text"
          value={title}
          disabled={readOnly}
          onChange={(e) => setTitle(e.target.value)}
          onPaste={handleFieldPaste}
          placeholder="可选标题（留空自动生成）"
          className="mb-2.5 w-full rounded-[14px] px-3.5 py-2.5 text-[16px] outline-none disabled:cursor-not-allowed disabled:opacity-55"
          style={{
            background: 'var(--bg-inset)',
            color: 'var(--text-primary)',
            border: '1px solid var(--border-subtle)',
          }}
        />

        <textarea
          ref={textareaRef}
          value={content}
          disabled={readOnly}
          onChange={(e) => setContent(e.target.value)}
          onPaste={handleFieldPaste}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submitContent(false, 0);
            }
          }}
          placeholder={
            readOnly
              ? '当前房间为只读模式，无法发送文字或贴图'
              : '输入要发送到房间的文字、URL 或代码片段（Ctrl+V 可直接贴图上传）…'
          }
          rows={5}
          autoFocus={!readOnly}
          className={`w-full resize-none overflow-y-auto rounded-[16px] px-3.5 py-3 text-[16px] leading-relaxed outline-none disabled:cursor-not-allowed disabled:opacity-55 ${
            mode === 'code' ? 'font-mono-num' : ''
          }`}
          style={{
            background: 'var(--bg-inset)',
            color: 'var(--text-primary)',
            border: '1px solid var(--border-subtle)',
            minHeight: '132px',
            maxHeight: '280px',
          }}
        />

        {pasteHint && (
          <div
            className="animate-fade-up mt-2 rounded-[12px] px-3 py-1.5 text-[12px] font-medium"
            style={{
              background: 'var(--status-info-bg)',
              color: 'var(--status-info)',
            }}
          >
            {pasteHint}
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            {TTL_OPTIONS.map((opt) => {
              const active = ttlSecs === opt.value;
              return (
                <button
                  key={opt.label}
                  type="button"
                  disabled={readOnly}
                  onClick={() => setTtlSecs(opt.value)}
                  className="pressable rounded-full px-2.5 py-1 text-[11px] font-medium disabled:opacity-45"
                  style={{
                    background: active ? 'var(--brand-gradient-soft)' : 'transparent',
                    color: active ? 'var(--text-brand)' : 'var(--text-tertiary)',
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <button
            type="submit"
            disabled={!content.trim() || sending || readOnly || flickLaunching}
            className="pressable inline-flex items-center gap-1.5 rounded-full px-5 py-2.5 text-[13.5px] font-semibold text-white disabled:opacity-40"
            style={{
              background: 'var(--brand-gradient)',
              boxShadow: 'var(--shadow-brand)',
            }}
          >
            {sending || flickLaunching ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
            发送到房间
          </button>
        </div>

        {/* 底部专用「上滑隔空甩传」手把 */}
        {content.trim() && !readOnly && (
          <div
            onPointerDown={(e) => {
              e.stopPropagation();
              beginFlickDrag(e, true);
            }}
            onPointerMove={(e) => {
              e.stopPropagation();
              moveFlickDrag(e);
            }}
            onPointerUp={(e) => {
              e.stopPropagation();
              endFlickDrag(e, false);
            }}
            onPointerCancel={(e) => {
              e.stopPropagation();
              endFlickDrag(e, true);
            }}
            className="mt-3 flex w-full select-none items-center justify-center gap-1.5 rounded-full py-2 text-[12px] font-semibold transition-colors"
            style={{
              touchAction: 'none',
              cursor: isFlickDragging ? 'grabbing' : 'grab',
              background: readyToFlick ? 'var(--brand-gradient)' : 'var(--brand-gradient-soft)',
              color: readyToFlick ? '#FFFFFF' : 'var(--text-brand)',
              border: readyToFlick ? '1px solid transparent' : '1px solid var(--border-brand)',
            }}
          >
            <ArrowUp className={`h-3.5 w-3.5 ${!isFlickDragging && !flickLaunching ? 'animate-flick-cue' : ''}`} />
            <span>{readyToFlick ? '松手隔空飞向电脑' : '按住此处向上一甩 · 隔空发送'}</span>
          </div>
        )}
      </form>
    </div>
  );
}
