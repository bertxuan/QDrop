import type { CollabDocState } from '@qdrop/shared-types';
import {
  AlertTriangle,
  Check,
  Cloud,
  CloudOff,
  Copy,
  Download,
  Loader2,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CollabConflictError, updateCollabDoc } from '../lib/api';
import { copyText, extractClipboardFiles } from '../lib/clipboard';
import { formatRelativeTime, triggerHaptic } from '../lib/format';
import { isAndroid, isIOS } from '../lib/saveImage';

interface CollabEditorProps {
  doc: CollabDocState;
  clientId: string;
  deviceName: string;
  readOnly: boolean;
  onDocSynced: (doc: CollabDocState) => void;
  onFilesPaste: (files: File[]) => void;
  onPinRequired: () => void;
  onToast: (level: 'success' | 'error' | 'warning' | 'info', title: string, description?: string) => void;
}

type SyncState = 'synced' | 'dirty' | 'saving' | 'conflict' | 'error';

const DEBOUNCE_MS = 380;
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

export function CollabEditor({
  doc,
  clientId,
  deviceName,
  readOnly,
  onDocSynced,
  onFilesPaste,
  onPinRequired,
  onToast,
}: CollabEditorProps) {
  const [text, setText] = useState(doc.content);
  const [baseVersion, setBaseVersion] = useState(doc.version);
  const [syncState, setSyncState] = useState<SyncState>('synced');
  const [conflictDoc, setConflictDoc] = useState<CollabDocState | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportName, setExportName] = useState('');
  const [exportInputFocused, setExportInputFocused] = useState(false);

  const isComposingRef = useRef(false);
  const exportComposingRef = useRef(false);
  const exportInputRef = useRef<HTMLInputElement | null>(null);
  const dirtyRef = useRef(false);
  const textRef = useRef(text);
  const baseVersionRef = useRef(baseVersion);
  const timerRef = useRef<number | null>(null);
  const pendingRemoteRef = useRef<CollabDocState | null>(null);
  const savingRef = useRef(false);

  textRef.current = text;
  baseVersionRef.current = baseVersion;

  const pushChanges = useCallback(
    async (contentToSave: string, versionToUse: number) => {
      if (readOnly || isComposingRef.current || savingRef.current) return;
      savingRef.current = true;
      setSyncState('saving');

      try {
        const saved = await updateCollabDoc({
          content: contentToSave,
          baseVersion: versionToUse,
          clientId,
          deviceName,
        });
        savingRef.current = false;
        setBaseVersion(saved.version);
        baseVersionRef.current = saved.version;
        setConflictDoc(null);
        onDocSynced(saved);

        // If user kept typing while saving, schedule another save
        if (textRef.current !== contentToSave) {
          dirtyRef.current = true;
          setSyncState('dirty');
          if (timerRef.current !== null) window.clearTimeout(timerRef.current);
          timerRef.current = window.setTimeout(() => {
            void pushChanges(textRef.current, baseVersionRef.current);
          }, DEBOUNCE_MS);
        } else {
          dirtyRef.current = false;
          setSyncState('synced');
        }
      } catch (err: unknown) {
        savingRef.current = false;
        if (err instanceof CollabConflictError) {
          setConflictDoc(err.latest);
          setSyncState('conflict');
          return;
        }
        const maybeCode = (err as { code?: string })?.code;
        if (maybeCode === 'PIN_REQUIRED') {
          onPinRequired();
        }
        setSyncState('error');
        onToast('error', '协作保存失败', err instanceof Error ? err.message : undefined);
      }
    },
    [readOnly, clientId, deviceName, onDocSynced, onPinRequired, onToast],
  );

  // 处理来自 WebSocket / 快照的远端文档更新
  useEffect(() => {
    // 自己刚推上去的变更：只静默对齐版本号
    if (doc.updatedByClientId === clientId) {
      if (doc.version >= baseVersionRef.current) {
        setBaseVersion(doc.version);
        baseVersionRef.current = doc.version;
      }
      return;
    }

    // 远端版本没更新，忽略
    if (doc.version === baseVersionRef.current && doc.content === textRef.current) {
      return;
    }

    // 正在中文输入法组词：缓存远端更新，绝不打断光标！
    if (isComposingRef.current) {
      pendingRemoteRef.current = doc;
      return;
    }

    // 如果本地无未保存改动，直接平滑更新
    if (!dirtyRef.current) {
      setText(doc.content);
      textRef.current = doc.content;
      setBaseVersion(doc.version);
      baseVersionRef.current = doc.version;
      setConflictDoc(null);
      setSyncState('synced');
      return;
    }

    // 本地也有未保存修改 -> 进入冲突提示态
    if (doc.version > baseVersionRef.current && doc.content !== textRef.current) {
      setConflictDoc(doc);
      setSyncState('conflict');
    }
  }, [doc, clientId]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const scheduleSave = useCallback(
    (nextText: string) => {
      if (readOnly) return;
      dirtyRef.current = true;
      if (conflictDoc) return; // Pause auto-push while conflict banner is open
      setSyncState('dirty');
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        void pushChanges(nextText, baseVersionRef.current);
      }, DEBOUNCE_MS);
    },
    [readOnly, conflictDoc, pushChanges],
  );

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setText(val);
    textRef.current = val;
    if (!isComposingRef.current) {
      scheduleSave(val);
    } else {
      dirtyRef.current = true;
      setSyncState('dirty');
    }
  };

  const handleCompositionStart = () => {
    isComposingRef.current = true;
  };

  const handleCompositionEnd = (e: React.CompositionEvent<HTMLTextAreaElement>) => {
    isComposingRef.current = false;
    const val = e.currentTarget.value;
    setText(val);
    textRef.current = val;

    const pending = pendingRemoteRef.current;
    pendingRemoteRef.current = null;
    if (pending && pending.version > baseVersionRef.current && pending.content !== val) {
      setConflictDoc(pending);
      setSyncState('conflict');
      return;
    }
    scheduleSave(val);
  };

  const handleAcceptRemote = () => {
    if (!conflictDoc) return;
    triggerHaptic(10);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    setText(conflictDoc.content);
    textRef.current = conflictDoc.content;
    setBaseVersion(conflictDoc.version);
    baseVersionRef.current = conflictDoc.version;
    dirtyRef.current = false;
    onDocSynced(conflictDoc);
    setConflictDoc(null);
    setSyncState('synced');
    onToast('info', '已采用最新远端内容');
  };

  const handleOverwriteRemote = () => {
    if (!conflictDoc) return;
    triggerHaptic(14);
    const latestVer = conflictDoc.version;
    setBaseVersion(latestVer);
    baseVersionRef.current = latestVer;
    setConflictDoc(null);
    void pushChanges(textRef.current, latestVer);
  };

  const handleCopyAll = async () => {
    if (!text) {
      onToast('info', '文档当前为空');
      return;
    }
    const ok = await copyText(text);
    if (ok) {
      triggerHaptic(12);
      setCopied(true);
      onToast('success', '已复制协作全文');
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      onToast('error', '复制失败，请长按手动选择');
    }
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
    if (!text.trim()) {
      onToast('info', '文档当前为空，暂无可导出内容');
      return;
    }
    triggerHaptic(8);
    setExportName(buildDefaultExportName());
    setExportOpen(true);
  };

  const handleConfirmExport = () => {
    if (!text.trim()) {
      closeExportModal();
      onToast('info', '文档当前为空，暂无可导出内容');
      return;
    }
    const checked = validateExportFileName(exportName);
    if (checked.error) {
      exportInputRef.current?.focus();
      return;
    }
    const finalName = checked.finalName;
    triggerHaptic(10);
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = finalName;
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
    if (isIOS()) {
      // Safari 会弹出原生下载确认框，JS 无法得知用户点击下载还是取消，交由系统自身反馈
      return;
    }
    if (isAndroid()) {
      onToast('info', `已开始下载 ${finalName}`, '可在手机「文件管理 → Download / 下载」查看');
      return;
    }
    onToast('info', `已开始下载 ${finalName}`, '请查看浏览器默认下载目录');
  };

  const handleClear = () => {
    if (readOnly) return;
    if (!confirmClear) {
      triggerHaptic(8);
      setConfirmClear(true);
      window.setTimeout(() => setConfirmClear(false), 2800);
      return;
    }
    triggerHaptic(16);
    setConfirmClear(false);
    setText('');
    textRef.current = '';
    setConflictDoc(null);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    void pushChanges('', baseVersionRef.current);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractClipboardFiles(e.clipboardData);
    if (files.length === 0) {
      return;
    }
    e.preventDefault();
    if (readOnly) {
      onToast('warning', '当前房间为只读模式，无法上传文件');
      return;
    }
    onFilesPaste(files);
    onToast('info', `已粘贴并开始上传 ${files.length} 个文件`);
  };

  const lineCount = text ? text.split('\n').length : 0;

  return (
    <section className="mx-auto flex w-full min-w-0 max-w-[680px] flex-1 flex-col px-4 pb-28 lg:mx-0 lg:max-w-none lg:px-0 lg:pb-8">
      {/* 409 版本冲突平滑提示条 */}
      {conflictDoc && (
        <div
          className="animate-fade-up mb-3 flex flex-col gap-2.5 rounded-[18px] p-3.5"
          style={{
            background: 'var(--status-warning-bg)',
            border: '1px solid rgba(245, 176, 65, 0.34)',
          }}
        >
          <div className="flex items-start gap-2">
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0"
              style={{ color: 'var(--status-warning)' }}
            />
            <div className="min-w-0 flex-1 text-[12.5px] leading-snug">
              <strong style={{ color: 'var(--status-warning)' }}>检测到版本冲突</strong>
              <p className="mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                {conflictDoc.updatedByDevice || '其他设备'} 已更新内容（{formatRelativeTime(conflictDoc.updatedAt)}），请选择保留方式：
              </p>
            </div>
          </div>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={handleAcceptRemote}
              className="pressable rounded-full px-3 py-1.5 text-[12px] font-semibold"
              style={{
                background: 'var(--bg-surface-solid)',
                color: 'var(--text-primary)',
                border: '1px solid var(--border-default)',
              }}
            >
              采用最新
            </button>
            <button
              type="button"
              onClick={handleOverwriteRemote}
              className="pressable rounded-full px-3 py-1.5 text-[12px] font-semibold text-white"
              style={{ background: 'var(--brand-gradient)' }}
            >
              用我的覆盖
            </button>
          </div>
        </div>
      )}

      {/* 协作卡片容器 */}
      <div className="glass-card flex min-h-[380px] flex-1 flex-col overflow-hidden rounded-[22px] lg:min-h-[520px]">
        {/* 顶工具栏 */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 text-[12px]">
            {syncState === 'saving' ? (
              <span className="inline-flex items-center gap-1" style={{ color: 'var(--text-brand)' }}>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                同步中
              </span>
            ) : syncState === 'synced' ? (
              <span className="inline-flex items-center gap-1" style={{ color: 'var(--status-success)' }}>
                <Cloud className="h-3.5 w-3.5" />
                已同步
              </span>
            ) : syncState === 'conflict' ? (
              <span className="inline-flex items-center gap-1" style={{ color: 'var(--status-warning)' }}>
                <RefreshCw className="h-3.5 w-3.5" />
                待处理冲突
              </span>
            ) : syncState === 'error' ? (
              <span className="inline-flex items-center gap-1" style={{ color: 'var(--status-danger)' }}>
                <CloudOff className="h-3.5 w-3.5" />
                保存异常
              </span>
            ) : (
              <span className="inline-flex items-center gap-1" style={{ color: 'var(--text-secondary)' }}>
                <span className="h-2 w-2 rounded-full" style={{ background: 'var(--status-warning)' }} />
                输入中
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleCopyAll}
              className="pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-semibold"
              style={{
                background: copied ? 'var(--status-success-bg)' : 'var(--brand-gradient-soft)',
                color: copied ? 'var(--status-success)' : 'var(--text-brand)',
              }}
            >
              {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
              {copied ? '已复制' : '复制全文'}
            </button>

            <button
              type="button"
              onClick={handleOpenExport}
              className="pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium"
              style={{ background: 'var(--bg-inset)', color: 'var(--text-secondary)' }}
            >
              <Download className="h-3 w-3" />
              导出
            </button>

            {!readOnly && (
              <button
                type="button"
                onClick={handleClear}
                className="pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                style={{
                  background: confirmClear ? 'var(--status-danger-bg)' : 'var(--bg-inset)',
                  color: confirmClear ? 'var(--status-danger)' : 'var(--text-secondary)',
                }}
              >
                <Trash2 className="h-3 w-3" />
                {confirmClear ? '确认?' : '清空'}
              </button>
            )}
          </div>
        </div>

        {/* 核心编辑区：字号严格 >= 16px 防 iOS Safari 聚焦自动缩放 */}
        <textarea
          value={text}
          readOnly={readOnly}
          onChange={handleChange}
          onPaste={handlePaste}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          placeholder={
            readOnly
              ? '当前为只读模式，仅可查看与复制实时协作内容…'
              : '在这里输入或粘贴共享笔记、命令、临时文本…\n所有已连接设备将毫秒级双向同步。'
          }
          spellCheck={false}
          className="w-full flex-1 resize-none border-0 bg-transparent px-4 py-3.5 text-[16px] leading-relaxed outline-none placeholder:opacity-50"
          style={{
            minHeight: '300px',
            color: 'var(--text-primary)',
          }}
        />

        {/* 底状态栏 */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2 text-[11px]"
          style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
        >
          <span className="font-mono-num">
            {text.length} 字 · {lineCount} 行
          </span>
          <span className="truncate">
            {doc.updatedAt > 0
              ? `最近更新：${doc.updatedByDevice || '设备'} · ${formatRelativeTime(doc.updatedAt)}`
              : '尚未产生协作记录'}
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
              aria-labelledby="collab-export-dialog-title"
              className="animate-fade-up glass-elevated w-full max-w-[360px] rounded-[22px] p-5"
              style={{ border: '1px solid var(--border-default)' }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="mb-4 flex items-center justify-between gap-3">
                <h2
                  id="collab-export-dialog-title"
                  className="text-[15.5px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  导出 Markdown
                </h2>
                <button
                  type="button"
                  onClick={closeExportModal}
                  aria-label="关闭"
                  className="pressable flex h-7 w-7 items-center justify-center rounded-full"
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
                  className="min-w-0 flex-1 border-0 bg-transparent text-[16px] leading-snug outline-none placeholder:opacity-45"
                  style={{ color: 'var(--text-primary)' }}
                />
                <span
                  className="font-mono-num ml-1.5 shrink-0 select-none text-[13.5px] font-medium"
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
                  className="pressable rounded-full px-4 py-2 text-[13px] font-medium"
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
                  className="pressable rounded-full px-5 py-2 text-[13px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-45"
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
    </section>
  );
}
