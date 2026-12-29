import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  RefreshCw,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import type { CollabDocState } from '@qdrop/shared-types';
import { formatRelativeTime, getFriendlyDeviceName } from '../utils/format';

interface CollabTabProps {
  collab: CollabDocState;
  deviceName: string;
  clientId: string;
  onSaveCollab: (content: string, baseVersion: number) => Promise<{
    ok: boolean;
    conflict: boolean;
    doc: CollabDocState;
    error?: string;
  }>;
  onCopyText: (text: string, label?: string) => Promise<void>;
}

type SyncState = 'idle' | 'saving' | 'synced' | 'conflict' | 'error';

const EXPORT_INVALID_CHARS_RE = /[\\/:*?"<>|\u0000-\u001F\u007F]/;
const EXPORT_DOT_EDGE_RE = /^\.|\.$|\.\./;
const EXPORT_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const EXPORT_MAX_NAME_LENGTH = 64;

function buildDefaultExportName(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function validateExportFileName(raw: string): {
  baseName: string;
  finalName: string;
  error: string | null;
} {
  const baseName = raw.trim().replace(/\.md$/i, '').trim();
  if (!baseName) {
    return { baseName: '', finalName: '', error: '请输入文件名' };
  }
  if (EXPORT_INVALID_CHARS_RE.test(baseName)) {
    return {
      baseName,
      finalName: '',
      error: '不能包含 \\ / : * ? " < > | 等特殊字符',
    };
  }
  if (EXPORT_DOT_EDGE_RE.test(baseName)) {
    return {
      baseName,
      finalName: '',
      error: '不能以小数点开头/结尾或包含 ..',
    };
  }
  if (EXPORT_RESERVED_NAME_RE.test(baseName)) {
    return {
      baseName,
      finalName: '',
      error: '该名称为系统保留字，请换一个',
    };
  }
  if (baseName.length > EXPORT_MAX_NAME_LENGTH) {
    return {
      baseName,
      finalName: '',
      error: `文件名不能超过 ${EXPORT_MAX_NAME_LENGTH} 个字符`,
    };
  }
  return { baseName, finalName: `${baseName}.md`, error: null };
}

export function CollabTab({
  collab,
  deviceName,
  clientId,
  onSaveCollab,
  onCopyText,
}: CollabTabProps) {
  const [content, setContent] = useState(collab.content);
  const [syncState, setSyncState] = useState<SyncState>('synced');
  const [copied, setCopied] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportName, setExportName] = useState('');
  const [exportInputFocused, setExportInputFocused] = useState(false);

  const isComposingRef = useRef(false);
  const exportComposingRef = useRef(false);
  const exportInputRef = useRef<HTMLInputElement | null>(null);
  const lastRemoteVersionRef = useRef(collab.version);
  const localDirtyRef = useRef(false);
  const debounceRef = useRef<number | null>(null);
  const clearTimerRef = useRef<number | null>(null);
  const contentRef = useRef(content);
  contentRef.current = content;
  const onSaveCollabRef = useRef(onSaveCollab);
  onSaveCollabRef.current = onSaveCollab;

  // 防回环同步：仅当收到来自远端设备的新版本且未在中文 IME 输入中时更新
  useEffect(() => {
    if (collab.version <= lastRemoteVersionRef.current) return;
    lastRemoteVersionRef.current = collab.version;
    if (collab.updatedByClientId === clientId) {
      localDirtyRef.current = false;
      setSyncState('synced');
      return;
    }
    if (!isComposingRef.current && !localDirtyRef.current) {
      setContent(collab.content);
      setSyncState('synced');
      setErrorMsg(null);
    }
  }, [collab, clientId]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
      // 切 Tab 或卸载前若存在未保存修改，立即触发一次保存防止丢字
      if (localDirtyRef.current) {
        localDirtyRef.current = false;
        void onSaveCollabRef.current(
          contentRef.current,
          lastRemoteVersionRef.current,
        );
      }
    };
  }, []);

  const performSave = async (nextText: string, overrideBaseVersion?: number) => {
    if (isComposingRef.current) return;
    setSyncState('saving');
    setErrorMsg(null);
    const baseVer =
      overrideBaseVersion !== undefined
        ? overrideBaseVersion
        : lastRemoteVersionRef.current;
    const res = await onSaveCollab(nextText, baseVer);
    if (res.ok) {
      lastRemoteVersionRef.current = res.doc.version;
      localDirtyRef.current = false;
      setSyncState('synced');
    } else if (res.conflict) {
      lastRemoteVersionRef.current = res.doc.version;
      setSyncState('conflict');
      setErrorMsg(res.error ?? '远端有更新');
    } else {
      setSyncState('error');
      setErrorMsg(res.error ?? '保存失败');
    }
  };

  const handleClearClick = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
      }
      clearTimerRef.current = window.setTimeout(() => {
        setConfirmClear(false);
        clearTimerRef.current = null;
      }, 3000);
      return;
    }
    if (clearTimerRef.current !== null) {
      window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
    setConfirmClear(false);
    handleChange('');
  };

  const scheduleSave = (nextText: string) => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
    }
    debounceRef.current = window.setTimeout(() => {
      void performSave(nextText);
    }, 650);
  };

  const handleChange = (nextText: string) => {
    setContent(nextText);
    localDirtyRef.current = true;
    if (!isComposingRef.current) {
      setSyncState('idle');
      scheduleSave(nextText);
    }
  };

  const handleCopy = async () => {
    await onCopyText(content, '协同笔记已复制');
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  const exportValidation = useMemo(
    () => validateExportFileName(exportName),
    [exportName],
  );

  const closeExportModal = useCallback(() => {
    setExportOpen(false);
    setExportInputFocused(false);
    exportComposingRef.current = false;
  }, []);

  useEffect(() => {
    if (!exportOpen) return;
    const input = exportInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeExportModal();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [exportOpen, closeExportModal]);

  const handleOpenExport = () => {
    if (!content.trim()) return;
    setExportName(buildDefaultExportName());
    setExportOpen(true);
  };

  const handleConfirmExport = () => {
    if (!content.trim()) {
      closeExportModal();
      return;
    }
    const checked = validateExportFileName(exportName);
    if (checked.error) {
      exportInputRef.current?.focus();
      return;
    }
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = checked.finalName;
    a.style.position = 'fixed';
    a.style.left = '-9999px';
    a.style.top = '-9999px';
    a.style.opacity = '0';
    a.style.pointerEvents = 'none';
    document.body.appendChild(a);
    a.click();
    window.setTimeout(() => {
      a.remove();
    }, 1500);
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 60_000);
    closeExportModal();
  };

  const lineCount = content ? content.split('\n').length : 1;
  const charCount = content.length;
  const lastEditor = getFriendlyDeviceName(
    collab.updatedByDevice || deviceName,
    collab.updatedByClientId,
  );

  const statusColor =
    syncState === 'synced'
      ? 'var(--brand-cyan)'
      : syncState === 'saving'
        ? 'var(--brand-blue)'
        : syncState === 'conflict'
          ? 'var(--status-warning)'
          : syncState === 'error'
            ? 'var(--status-danger)'
            : 'var(--text-tertiary)';

  const statusText =
    syncState === 'synced'
      ? '已同步'
      : syncState === 'saving'
        ? '同步中…'
        : syncState === 'conflict'
          ? '远端有更新'
          : syncState === 'error'
            ? '同步失败'
            : '待保存';

  return (
    <div className="flex min-h-0 flex-1 flex-col px-3.5 pb-3">
      {/* 顶栏状态条 */}
      <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="relative flex h-2 w-2 items-center justify-center">
            {syncState === 'synced' && (
              <span
                className="animate-ripple absolute inline-flex h-2 w-2 rounded-full"
                style={{ backgroundColor: statusColor }}
              />
            )}
            <span
              className="relative inline-flex h-2 w-2 rounded-full"
              style={{ backgroundColor: statusColor }}
            />
          </span>
          <span
            className="text-[12px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            {statusText}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void performSave(content)}
            className="flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition hover:bg-[var(--bg-inset)] active:scale-95"
            style={{ color: 'var(--text-secondary)' }}
            title="立即保存同步"
          >
            <Save className="h-3 w-3" />
            <span>同步</span>
          </button>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="flex h-7 w-7 items-center justify-center rounded-full transition hover:bg-[var(--bg-inset)] active:scale-95"
            style={{
              color: copied ? 'var(--status-success)' : 'var(--text-secondary)',
            }}
            title="复制全文"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={handleOpenExport}
            disabled={!content.trim()}
            className="flex h-7 w-7 items-center justify-center rounded-full transition hover:bg-[var(--bg-inset)] active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:active:scale-100"
            style={{ color: 'var(--text-secondary)' }}
            title={content.trim() ? '导出 Markdown' : '文档当前为空，暂无可导出内容'}
          >
            <Download className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={handleClearClick}
            className="flex h-7 items-center justify-center gap-1 rounded-full px-2 text-[11px] font-medium transition active:scale-95"
            style={{
              background: confirmClear ? 'var(--status-danger-bg)' : 'transparent',
              color: confirmClear ? 'var(--status-danger)' : 'var(--text-tertiary)',
            }}
            title={confirmClear ? '再次点击确认清空笔记' : '清空笔记'}
          >
            <Trash2 className="h-3.5 w-3.5" />
            {confirmClear && <span>再次点击确认清空</span>}
          </button>
        </div>
      </div>

      {/* 冲突提示横幅 */}
      {(syncState === 'conflict' || syncState === 'error') && errorMsg && (
        <div
          className="mb-2 flex items-center justify-between gap-2 rounded-2xl px-3 py-2 text-[11.5px]"
          style={{
            background:
              syncState === 'conflict'
                ? 'var(--status-warning-bg)'
                : 'var(--status-danger-bg)',
            color:
              syncState === 'conflict'
                ? 'var(--status-warning)'
                : 'var(--status-danger)',
          }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{errorMsg}</span>
          </div>
          {syncState === 'conflict' && (
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => void performSave(content, collab.version)}
                className="flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold transition hover:opacity-90 active:scale-95"
                style={{
                  background: 'var(--bg-surface-solid)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-default)',
                }}
              >
                用我的覆盖
              </button>
              <button
                type="button"
                onClick={() => {
                  setContent(collab.content);
                  localDirtyRef.current = false;
                  setSyncState('synced');
                  setErrorMsg(null);
                }}
                className="flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition hover:opacity-90 active:scale-95"
                style={{
                  background: 'var(--bg-surface-solid)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-default)',
                }}
              >
                <RefreshCw className="h-3 w-3" />
                采用远端
              </button>
            </div>
          )}
        </div>
      )}

      {/* 轻盈玻璃编辑区 */}
      <div className="glass-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-[20px]">
        <textarea
          value={content}
          onChange={(e) => handleChange(e.target.value)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            isComposingRef.current = false;
            const val = e.currentTarget.value;
            setContent(val);
            localDirtyRef.current = true;
            scheduleSave(val);
          }}
          placeholder="在此写下速记、代码片段或待办清单，所有已连手机将实时同步…"
          className="qdrop-scroll min-h-0 flex-1 resize-none bg-transparent p-3.5 text-[13px] leading-[1.72] outline-none placeholder:text-[var(--text-tertiary)]"
          style={{ color: 'var(--text-primary)' }}
          spellCheck={false}
        />

        <div
          className="flex shrink-0 items-center justify-between border-t px-3.5 py-2 text-[10.5px]"
          style={{
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-tertiary)',
          }}
        >
          <span className="truncate">
            最后编辑：{lastEditor} · {formatRelativeTime(collab.updatedAt)}
          </span>
          <span className="font-mono-tabular shrink-0">
            {lineCount} 行 · {charCount} 字
          </span>
        </div>
      </div>

      {/* 极简导出 Markdown 命名弹窗 */}
      {exportOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center p-4"
            style={{
              background: 'var(--bg-overlay)',
              backdropFilter: 'blur(6px)',
              WebkitBackdropFilter: 'blur(6px)',
            }}
            onClick={closeExportModal}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="desktop-collab-export-dialog-title"
              className="animate-panel-in glass-elevated w-full max-w-[360px] rounded-[22px] p-5"
              style={{ border: '1px solid var(--border-default)' }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="mb-4 flex items-center justify-between gap-3">
                <h2
                  id="desktop-collab-export-dialog-title"
                  className="text-[15.5px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  导出 Markdown
                </h2>
                <button
                  type="button"
                  onClick={closeExportModal}
                  aria-label="关闭"
                  className="flex h-7 w-7 items-center justify-center rounded-full transition hover:opacity-85 active:scale-95"
                  style={{
                    background: 'var(--bg-inset)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div
                className="flex items-center rounded-[14px] px-3.5 py-2.5 transition-colors"
                style={{
                  background: 'var(--bg-inset)',
                  border: `1px solid ${
                    exportValidation.error
                      ? 'var(--status-danger)'
                      : exportInputFocused
                        ? 'var(--border-brand)'
                        : 'var(--border-default)'
                  }`,
                }}
              >
                <input
                  ref={exportInputRef}
                  type="text"
                  value={exportName}
                  onChange={(e) => setExportName(e.target.value)}
                  onFocus={() => setExportInputFocused(true)}
                  onBlur={() => setExportInputFocused(false)}
                  onCompositionStart={() => {
                    exportComposingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    exportComposingRef.current = false;
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      if (e.nativeEvent.isComposing || exportComposingRef.current) {
                        return;
                      }
                      e.preventDefault();
                      handleConfirmExport();
                    }
                  }}
                  placeholder="输入文件名"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="done"
                  aria-label="导出文件名"
                  aria-invalid={Boolean(exportValidation.error)}
                  className="min-w-0 flex-1 border-0 bg-transparent text-[14px] leading-snug outline-none placeholder:opacity-45"
                  style={{ color: 'var(--text-primary)' }}
                />
                <span
                  className="font-mono-tabular ml-1.5 shrink-0 select-none text-[13px] font-medium"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  .md
                </span>
              </div>

              {exportValidation.error && (
                <p
                  role="alert"
                  className="mt-2 px-1 text-[12px] leading-snug"
                  style={{ color: 'var(--status-danger)' }}
                >
                  {exportValidation.error}
                </p>
              )}

              <div className="mt-5 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={closeExportModal}
                  className="rounded-full px-4 py-1.5 text-[13px] font-medium transition hover:opacity-85 active:scale-95"
                  style={{
                    background: 'var(--bg-inset)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={handleConfirmExport}
                  disabled={Boolean(exportValidation.error)}
                  className="rounded-full px-5 py-1.5 text-[13px] font-semibold text-white transition hover:opacity-92 active:scale-95 disabled:cursor-not-allowed disabled:opacity-45 disabled:active:scale-100"
                  style={{
                    background: 'var(--brand-gradient)',
                    boxShadow: exportValidation.error ? 'none' : 'var(--shadow-brand)',
                  }}
                >
                  导出
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
