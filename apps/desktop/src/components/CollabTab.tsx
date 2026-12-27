import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  RefreshCw,
  Save,
  Trash2,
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

  const isComposingRef = useRef(false);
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

  const handleExportMd = () => {
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'qdrop-note.md';
    a.click();
    URL.revokeObjectURL(url);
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
            onClick={handleExportMd}
            className="flex h-7 w-7 items-center justify-center rounded-full transition hover:bg-[var(--bg-inset)] active:scale-95"
            style={{ color: 'var(--text-secondary)' }}
            title="导出 Markdown"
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
    </div>
  );
}
