import { Loader2, Lock, Send, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { extractClipboardFiles } from '../lib/clipboard';
import { isLikelyCode, isLikelyUrl, triggerHaptic } from '../lib/format';

interface TextComposerSheetProps {
  open: boolean;
  sending: boolean;
  readOnly?: boolean;
  onClose: () => void;
  onSend: (payload: { content: string; title: string | null; mimeType: string | null; ttlSecs: number | null }) => Promise<boolean>;
  onUploadFiles: (files: File[]) => void;
  onToast: (level: 'warning' | 'info' | 'error' | 'success', title: string) => void;
}

/**
 * 底部滑出「发文字」抽屉组件。
 *
 * 兼容与防竞态要点：
 * - `openSessionRef`（仅随 `open` 切换递增）与 `sendSeqRef` 双重守卫，避免慢请求返回时误清
 *   已卸载、已关闭重开或用户重新输入的新草稿。
 * - 支持直接粘贴剪贴板文件/截图转上传，并按只读状态拦截。
 * - 输入框字号严格 `16px`，防止 iOS Safari 聚焦时自动放大视口。
 */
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
  const [pasteHint, setPasteHint] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const hintTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const openSessionRef = useRef(0);
  const sendSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 会话版本号仅随 open 切换递增，避免父组件内联 onClose 变更导致发送途中误判取消
  useEffect(() => {
    openSessionRef.current += 1;
    if (!open) {
      setPasteHint(null);
      if (hintTimerRef.current !== null) {
        window.clearTimeout(hintTimerRef.current);
        hintTimerRef.current = null;
      }
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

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
    };
  }, []);

  if (!open) return null;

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

  const handleFieldPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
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

  const submitContent = async () => {
    const trimmed = content.trim();
    if (!trimmed || sending || readOnly) return;

    let mimeType = 'text/plain';
    if (isLikelyCode(trimmed, null)) {
      mimeType = 'text/x-code';
    } else if (isLikelyUrl(trimmed)) {
      mimeType = 'text/uri-list';
    }

    const session = openSessionRef.current;
    const seq = ++sendSeqRef.current;
    triggerHaptic(12);

    const ok = await onSend({
      content,
      title: null,
      mimeType,
      ttlSecs: null,
    });
    // 慢请求返回时若组件已卸载、抽屉已重开或已有更新请求，绝不误清用户新草稿
    if (!mountedRef.current || openSessionRef.current !== session || sendSeqRef.current !== seq) {
      return;
    }
    if (ok) {
      setContent('');
      setPasteHint(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitContent();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center overflow-hidden sm:items-center sm:p-4"
      style={{ background: 'var(--bg-overlay)', backdropFilter: 'blur(8px)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !sending) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="发文字"
    >
      <form
        onSubmit={handleSubmit}
        className="glass-elevated animate-sheet-up relative w-full max-w-[520px] rounded-t-[28px] p-5 sm:rounded-[28px]"
        style={{ paddingBottom: 'calc(1.25rem + env(safe-area-inset-bottom, 0px))' }}
      >
        <div className="mb-3.5 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="truncate text-[17px] font-semibold tracking-tight">发文字</h3>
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

        <textarea
          ref={textareaRef}
          value={content}
          disabled={readOnly}
          onChange={(e) => setContent(e.target.value)}
          onPaste={handleFieldPaste}
          onKeyDown={(e) => {
            // 校验 !isComposing，避免中文输入法回车确认候选词时误触发发送
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submitContent();
            }
          }}
          placeholder={
            readOnly
              ? '当前房间为只读模式，无法发送文字或贴图'
              : '输入文字、链接、验证码或代码…'
          }
          rows={5}
          autoFocus={!readOnly}
          className="w-full resize-none overflow-y-auto rounded-[16px] px-3.5 py-3 text-[16px] leading-relaxed outline-none disabled:cursor-not-allowed disabled:opacity-55"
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

        <div className="mt-3.5 flex items-center justify-between gap-3">
          <span
            className="font-mono-num text-[11.5px]"
            style={{ color: 'var(--text-tertiary)' }}
          >
            {content.length > 0 ? `${content.length} 字` : ''}
          </span>

          <button
            type="submit"
            disabled={!content.trim() || sending || readOnly}
            className="pressable inline-flex items-center gap-1.5 rounded-full px-5 py-2.5 text-[13.5px] font-semibold text-white disabled:opacity-40"
            style={{
              background: 'var(--brand-gradient)',
              boxShadow: 'var(--shadow-brand)',
            }}
          >
            {sending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
            发送到房间
          </button>
        </div>
      </form>
    </div>
  );
}
