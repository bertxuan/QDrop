import {
  Code2,
  FolderOpen,
  ImagePlus,
  Link2,
  Loader2,
  Lock,
  Send,
  Type,
  UploadCloud,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { extractClipboardFiles } from '../lib/clipboard';
import { isLikelyCode, isLikelyUrl, triggerHaptic } from '../lib/format';
import { isMobileBrowser } from '../lib/saveImage';

interface DesktopDropSidebarProps {
  disabled: boolean;
  readOnly: boolean;
  sendingText: boolean;
  onUploadFiles: (files: FileList | File[]) => void;
  onSendText: (payload: {
    content: string;
    title: string | null;
    mimeType: string | null;
    ttlSecs: number | null;
  }) => Promise<boolean>;
  onToast: (level: 'success' | 'error' | 'info' | 'warning', title: string) => void;
}

type KindOption = 'auto' | 'text' | 'link' | 'code';

function hasExternalFileDrag(
  dataTransfer: DataTransfer | null | undefined,
  internalDrag: boolean,
): boolean {
  if (internalDrag || !dataTransfer || !dataTransfer.types) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

export function DesktopDropSidebar({
  disabled,
  readOnly,
  sendingText,
  onUploadFiles,
  onSendText,
  onToast,
}: DesktopDropSidebarProps) {
  const [dragging, setDragging] = useState(false);
  const [content, setContent] = useState('');
  const [mode, setMode] = useState<KindOption>('auto');
  const [pasteHint, setPasteHint] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mediaInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pasteHintTimerRef = useRef<number | null>(null);
  const internalDragRef = useRef(false);
  const dragResetTimerRef = useRef<number | null>(null);

  const isLocked = disabled || readOnly;
  const isMobile = useMemo(() => isMobileBrowser(), []);

  // 屏蔽页面内元素自拖拽（如误拖房间图片），仅响应外部本地文件拖入
  useEffect(() => {
    if (isMobile) return;

    const clearPendingReset = () => {
      if (dragResetTimerRef.current !== null) {
        window.clearTimeout(dragResetTimerRef.current);
        dragResetTimerRef.current = null;
      }
    };

    const handlePointerDown = () => {
      clearPendingReset();
      internalDragRef.current = false;
    };

    const handleWindowDragStart = (e: DragEvent) => {
      // 已被组件 cancel（如 ImageLightbox 的 onDragStart preventDefault）时不会触发 dragend，绝不可置为 true
      if (e.defaultPrevented) return;
      clearPendingReset();
      internalDragRef.current = true;
    };

    const handlePointerMove = (e: PointerEvent) => {
      if (internalDragRef.current && e.buttons === 0) {
        clearPendingReset();
        internalDragRef.current = false;
      }
    };

    const handleWindowDragEnd = () => {
      clearPendingReset();
      internalDragRef.current = false;
    };

    const handleWindowDrop = () => {
      clearPendingReset();
      dragResetTimerRef.current = window.setTimeout(() => {
        dragResetTimerRef.current = null;
        internalDragRef.current = false;
      }, 0);
    };

    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('pointermove', handlePointerMove, true);
    window.addEventListener('dragstart', handleWindowDragStart);
    window.addEventListener('dragend', handleWindowDragEnd, true);
    window.addEventListener('drop', handleWindowDrop, true);

    return () => {
      clearPendingReset();
      internalDragRef.current = false;
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('pointermove', handlePointerMove, true);
      window.removeEventListener('dragstart', handleWindowDragStart);
      window.removeEventListener('dragend', handleWindowDragEnd, true);
      window.removeEventListener('drop', handleWindowDrop, true);
    };
  }, [isMobile]);

  // 文本域随输入/粘贴自动舒展高度
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(240, Math.max(108, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [content]);

  useEffect(() => {
    return () => {
      if (pasteHintTimerRef.current !== null) {
        window.clearTimeout(pasteHintTimerRef.current);
      }
    };
  }, []);

  const flashPasteHint = (message: string) => {
    setPasteHint(message);
    if (pasteHintTimerRef.current !== null) {
      window.clearTimeout(pasteHintTimerRef.current);
    }
    pasteHintTimerRef.current = window.setTimeout(() => {
      setPasteHint(null);
      pasteHintTimerRef.current = null;
    }, 2800);
  };

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0 && !isLocked) {
      onUploadFiles(files);
    }
    e.target.value = '';
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (isMobile || isLocked) return;
    if (!hasExternalFileDrag(e.dataTransfer, internalDragRef.current)) {
      if (dragging) setDragging(false);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (!dragging) setDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (isMobile) return;
    const related = e.relatedTarget as Node | null;
    if (related && e.currentTarget.contains(related)) return;
    setDragging(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (isMobile) return;
    const wasInternal = internalDragRef.current;
    internalDragRef.current = false;
    setDragging(false);
    if (isLocked || !hasExternalFileDrag(e.dataTransfer, wasInternal)) {
      if (wasInternal) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      triggerHaptic(10);
      onUploadFiles(e.dataTransfer.files);
    }
  };

  const submitQuickText = async () => {
    const trimmed = content.trim();
    if (!trimmed || sendingText || isLocked) return;
    triggerHaptic(10);

    let mimeType: string | null = 'text/plain';
    if (mode === 'code' || (mode === 'auto' && isLikelyCode(trimmed, null))) {
      mimeType = 'text/x-code';
    } else if (mode === 'link' || (mode === 'auto' && isLikelyUrl(trimmed))) {
      mimeType = 'text/uri-list';
    }

    const ok = await onSendText({
      content,
      title: null,
      mimeType,
      ttlSecs: null,
    });
    if (ok) {
      setContent('');
      setMode('auto');
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractClipboardFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      if (isLocked) {
        onToast('warning', '当前房间为只读模式，无法上传文件');
        return;
      }
      onUploadFiles(files);
      const hint = `已粘贴并开始上传 ${files.length} 个文件`;
      flashPasteHint(hint);
      onToast('info', hint);
      return;
    }
    // 纯文本保持浏览器自然粘贴，onChange 会自动同步状态与高度
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submitQuickText();
    }
  };

  return (
    <aside
      className="hidden lg:sticky lg:top-[88px] lg:flex lg:flex-col lg:gap-3.5"
      aria-label="桌面投送工作台"
    >
      {/* 隐藏原生文件选择器 */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={handleFileInput}
        className="hidden"
      />
      <input
        ref={mediaInputRef}
        type="file"
        accept="image/*,video/*"
        multiple
        onChange={handleFileInput}
        className="hidden"
      />

      {/* 1. 轻盈拖拽文件投送区 */}
      <div className="glass-card rounded-[24px] p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="shrink-0 whitespace-nowrap text-[14px] font-semibold tracking-tight">快速投送</h2>
          {readOnly && (
            <span
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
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

        <div
          role="button"
          tabIndex={isLocked ? -1 : 0}
          aria-disabled={isLocked}
          onClick={() => {
            if (!isLocked) fileInputRef.current?.click();
          }}
          onKeyDown={(e) => {
            if (!isLocked && (e.key === 'Enter' || e.key === ' ')) {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          onDragOver={isMobile ? undefined : handleDragOver}
          onDragLeave={isMobile ? undefined : handleDragLeave}
          onDrop={isMobile ? undefined : handleDrop}
          className={`flex flex-col items-center justify-center rounded-[18px] border border-dashed px-4 py-7 text-center transition-all duration-200 ${
            isLocked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:opacity-95'
          }`}
          style={{
            borderColor: dragging ? 'var(--brand-cyan)' : 'var(--border-strong)',
            background: dragging ? 'var(--brand-gradient-soft)' : 'var(--bg-inset)',
            boxShadow: dragging ? '0 0 0 3px rgba(0, 229, 212, 0.14)' : 'none',
          }}
        >
          <div
            className="mb-3 flex h-12 w-12 items-center justify-center rounded-[16px] transition-transform duration-200"
            style={{
              background: 'var(--brand-gradient-soft)',
              color: 'var(--text-brand)',
              transform: dragging ? 'scale(1.08) translateY(-2px)' : 'scale(1)',
            }}
          >
            <UploadCloud className="h-6 w-6" />
          </div>
          <p className="text-[13.5px] font-semibold">
            {dragging ? '松开即可上传到房间' : isLocked ? '当前房间为只读模式' : '拖拽文件到这里投送'}
          </p>
          <p className="mt-1 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
            {isLocked ? '仅支持预览与下载房间内容' : '点击也可选择 · 图片、视频、安装包、文档'}
          </p>
        </div>

        {/* 双入口按钮（PC 端去掉无意义的拍照入口） */}
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={isLocked}
            onClick={() => fileInputRef.current?.click()}
            className="pressable inline-flex h-10 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[14px] text-[12.5px] font-semibold disabled:pointer-events-none disabled:opacity-45"
            style={{
              background: 'var(--brand-gradient-soft)',
              color: 'var(--text-brand)',
              border: '1px solid var(--border-brand)',
            }}
          >
            <FolderOpen className="h-4 w-4 shrink-0" />
            选择文件
          </button>

          <button
            type="button"
            disabled={isLocked}
            onClick={() => mediaInputRef.current?.click()}
            className="pressable inline-flex h-10 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[14px] text-[12.5px] font-semibold disabled:pointer-events-none disabled:opacity-45"
            style={{
              background: 'var(--bg-inset)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <ImagePlus className="h-4 w-4 shrink-0" />
            选择图片
          </button>
        </div>
      </div>

      {/* 2. 快捷文字 / 链接 / 代码发送框 */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submitQuickText();
        }}
        className="glass-card rounded-[24px] p-4"
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="shrink-0 whitespace-nowrap text-[13.5px] font-semibold tracking-tight">
            发送文字 / 链接
          </span>
        </div>

        <div className="no-scrollbar mb-2.5 flex items-center gap-1.5 overflow-x-auto pb-0.5">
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
                disabled={isLocked}
                onClick={() => setMode(opt.k)}
                className="pressable inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium disabled:opacity-45"
                style={{
                  background: active ? 'var(--brand-gradient-soft)' : 'var(--bg-inset)',
                  color: active ? 'var(--text-brand)' : 'var(--text-secondary)',
                  border: active ? '1px solid var(--border-brand)' : '1px solid transparent',
                }}
              >
                {Icon && <Icon className="h-3 w-3 shrink-0" />}
                {opt.label}
              </button>
            );
          })}
        </div>

        <textarea
          ref={textareaRef}
          value={content}
          disabled={isLocked}
          onChange={(e) => setContent(e.target.value)}
          onPaste={handlePaste}
          onKeyDown={handleKeyDown}
          placeholder={
            isLocked
              ? '当前为只读模式'
              : '输入文字、URL 或代码…\n按 Ctrl+V 可直接贴图或文件上传'
          }
          rows={4}
          className={`w-full resize-none overflow-y-auto rounded-[16px] px-3 py-2.5 text-[13.5px] leading-relaxed outline-none disabled:cursor-not-allowed disabled:opacity-55 ${
            mode === 'code' ? 'font-mono-num' : ''
          }`}
          style={{
            background: 'var(--bg-inset)',
            color: 'var(--text-primary)',
            border: '1px solid var(--border-subtle)',
            minHeight: '108px',
            maxHeight: '240px',
          }}
        />

        {pasteHint && (
          <div
            className="animate-fade-up mt-2 rounded-[12px] px-2.5 py-1.5 text-[11.5px] font-medium"
            style={{
              background: 'var(--status-info-bg)',
              color: 'var(--status-info)',
            }}
          >
            {pasteHint}
          </div>
        )}

        <div className="mt-2.5 flex items-center justify-between gap-2">
          <span className="text-[11px] leading-tight" style={{ color: 'var(--text-tertiary)' }}>
            Enter 发送 · Shift+Enter 换行
          </span>
          <button
            type="submit"
            disabled={!content.trim() || sendingText || isLocked}
            className="pressable inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-4 py-1.5 text-[12.5px] font-semibold text-white disabled:opacity-40"
            style={{
              background: 'var(--brand-gradient)',
              boxShadow: 'var(--shadow-brand)',
            }}
          >
            {sendingText ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5 shrink-0" />
            )}
            发送
          </button>
        </div>
      </form>
    </aside>
  );
}
