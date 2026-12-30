import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Download,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type { CollabDocState } from '@qdrop/shared-types';
import { formatRelativeTime, getFriendlyDeviceName } from '../utils/format';

interface CollabTabProps {
  collab: CollabDocState;
  deviceName: string;
  clientId: string;
  isActive?: boolean;
  onSaveCollab: (content: string, baseVersion: number) => Promise<{
    ok: boolean;
    conflict: boolean;
    doc: CollabDocState;
    error?: string;
  }>;
  onCopyText: (text: string, label?: string) => Promise<void>;
  onExportFile?: (fileName: string, content: string) => Promise<void>;
}

type SyncState = 'idle' | 'saving' | 'synced' | 'conflict' | 'error';
type ExportFormat = 'md' | 'txt';

const COLLAB_DEBOUNCE_MS = 200;
const EXPORT_INVALID_CHARS_RE = /[\\/:*?"<>|\u0000-\u001F\u007F]/;
const EXPORT_DOT_EDGE_RE = /^\.|\.$|\.\./;
const EXPORT_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const EXPORT_MAX_NAME_LENGTH = 64;
const EXPORT_FORMAT_ORDER: ExportFormat[] = ['md', 'txt'];
const EXPORT_FORMAT_META: Record<
  ExportFormat,
  { ext: string; title: string; mime: string }
> = {
  md: {
    ext: '.md',
    title: '导出 Markdown',
    mime: 'text/markdown;charset=utf-8',
  },
  txt: {
    ext: '.txt',
    title: '导出 TXT',
    mime: 'text/plain;charset=utf-8',
  },
};

function buildDefaultExportName(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** 校验协同文档导出文件名（禁止非法字符、边缘点号/`..`、Windows 保留设备名及超长名称），输出无冲突扩展名。 */
function validateExportFileName(
  raw: string,
  format: ExportFormat,
): {
  baseName: string;
  finalName: string;
  error: string | null;
} {
  const baseName = raw.trim().replace(/\.(md|txt)$/i, '').trim();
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
  const firstSegment = baseName.split('.')[0].trimEnd();
  if (
    EXPORT_RESERVED_NAME_RE.test(baseName) ||
    EXPORT_RESERVED_NAME_RE.test(firstSegment)
  ) {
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
  return { baseName, finalName: `${baseName}.${format}`, error: null };
}

/**
 * 实时协同文档编辑器（200ms 防抖乐观并发 + `.md` / `.txt` 双后缀导出）。
 * 状态机与避坑边界：
 * - 基于 `baseVersion` 乐观锁保存；收到远端新版本时若 `updatedByClientId === clientId` 则视为自身回环仅更新版本号；
 * - 中文 IME 组合输入期间（`isComposingRef`）暂停远端覆盖与自动保存，结束后立即同步；卸载/切 Tab 前自动 flush 脏草稿；
 * - 导出弹窗校验非法字符/保留字并区分点击后缀下拉外侧与点击遮罩（`justClosedFormatMenuRef`），
 *   桌面 Tauri 环境优先走原生原子落盘 `onExportFile`，预览环境回退 blob 下载。
 */
export function CollabTab({
  collab,
  clientId,
  isActive = true,
  onSaveCollab,
  onCopyText,
  onExportFile,
}: CollabTabProps) {
  const [content, setContent] = useState(collab.content);
  const [syncState, setSyncState] = useState<SyncState>('synced');
  const [conflictDoc, setConflictDoc] = useState<CollabDocState | null>(null);
  const [, setTimeTick] = useState(0);
  const [copied, setCopied] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportName, setExportName] = useState('');
  const [exportFormat, setExportFormat] = useState<ExportFormat>('md');
  const [exportFormatMenuOpen, setExportFormatMenuOpen] = useState(false);
  const [exportInputFocused, setExportInputFocused] = useState(false);
  const [exporting, setExporting] = useState(false);

  const isComposingRef = useRef(false);
  const exportComposingRef = useRef(false);
  const exportInputRef = useRef<HTMLInputElement | null>(null);
  const exportFormatRef = useRef<HTMLDivElement | null>(null);
  const exportFormatTriggerRef = useRef<HTMLButtonElement | null>(null);
  const exportFormatOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const exportFormatMenuOpenRef = useRef(exportFormatMenuOpen);
  exportFormatMenuOpenRef.current = exportFormatMenuOpen;
  const justClosedFormatMenuRef = useRef(false);
  const justClosedResetTimerRef = useRef<number | null>(null);
  const lastRemoteVersionRef = useRef(collab.version);
  const localDirtyRef = useRef(false);
  const savingRef = useRef(false);
  const pendingSaveRef = useRef<{
    content: string;
    baseVersion?: number;
    force?: boolean;
  } | null>(null);
  const pendingRemoteRef = useRef<CollabDocState | null>(null);
  const conflictDocRef = useRef<CollabDocState | null>(null);
  conflictDocRef.current = conflictDoc;
  const syncStateRef = useRef<SyncState>(syncState);
  syncStateRef.current = syncState;
  const debounceRef = useRef<number | null>(null);
  const clearTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const contentRef = useRef(content);
  contentRef.current = content;
  const onSaveCollabRef = useRef(onSaveCollab);
  onSaveCollabRef.current = onSaveCollab;

  // 防回环与乐观并发同步：远端更新且本地有未保存改动时保留旧基线并进入冲突态
  useEffect(() => {
    if (collab.updatedByClientId === clientId) {
      if (collab.version >= lastRemoteVersionRef.current) {
        lastRemoteVersionRef.current = collab.version;
      }
      if (
        !localDirtyRef.current &&
        !savingRef.current &&
        conflictDocRef.current === null
      ) {
        setSyncState('synced');
        syncStateRef.current = 'synced';
      }
      return;
    }

    if (collab.version <= lastRemoteVersionRef.current) return;

    // 正在中文输入法组词：缓存远端更新，不打断光标也不提前抬升基线
    if (isComposingRef.current) {
      pendingRemoteRef.current = collab;
      return;
    }

    if (!localDirtyRef.current) {
      lastRemoteVersionRef.current = collab.version;
      setContent(collab.content);
      contentRef.current = collab.content;
      setConflictDoc(null);
      conflictDocRef.current = null;
      setSyncState('synced');
      syncStateRef.current = 'synced';
      setErrorMsg(null);
      return;
    }

    // 本地脏态收到远端新版本：保留旧 lastRemoteVersionRef 基线，停止自动保存并进入冲突态
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    setConflictDoc(collab);
    conflictDocRef.current = collab;
    setSyncState('conflict');
    syncStateRef.current = 'conflict';
    setErrorMsg('远端有更新');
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
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      // 切 Tab 或卸载前仅在非冲突且非在途保存时 flush 未保存修改
      if (
        localDirtyRef.current &&
        conflictDocRef.current === null &&
        syncStateRef.current !== 'conflict' &&
        !savingRef.current
      ) {
        localDirtyRef.current = false;
        void onSaveCollabRef.current(
          contentRef.current,
          lastRemoteVersionRef.current,
        );
      }
    };
  }, []);

  const performSave = async (
    nextText: string,
    overrideBaseVersion?: number,
    force = false,
  ) => {
    if (isComposingRef.current && !force) return;
    if (savingRef.current) {
      if (force) {
        pendingSaveRef.current = {
          content: nextText,
          baseVersion: overrideBaseVersion,
          force: true,
        };
      } else if (!pendingSaveRef.current?.force) {
        pendingSaveRef.current = {
          content: nextText,
          baseVersion: overrideBaseVersion,
        };
      }
      return;
    }

    savingRef.current = true;
    setSyncState('saving');
    syncStateRef.current = 'saving';
    setErrorMsg(null);
    const baseVer =
      overrideBaseVersion !== undefined
        ? overrideBaseVersion
        : lastRemoteVersionRef.current;

    let savedOk = false;
    try {
      const res = await onSaveCollabRef.current(nextText, baseVer);
      if (res.ok) {
        savedOk = true;
        const activeConflict = conflictDocRef.current;
        if (activeConflict && activeConflict.version > res.doc.version) {
          // 已有更新的远端冲突先一步到达：保留冲突态与脏标记，仅对齐本地基线版本号
          if (res.doc.version > lastRemoteVersionRef.current) {
            lastRemoteVersionRef.current = res.doc.version;
          }
        } else {
          lastRemoteVersionRef.current = res.doc.version;
          setConflictDoc(null);
          conflictDocRef.current = null;
          if (contentRef.current !== nextText) {
            localDirtyRef.current = true;
            setSyncState('idle');
            syncStateRef.current = 'idle';
          } else {
            localDirtyRef.current = false;
            setSyncState('synced');
            syncStateRef.current = 'synced';
          }
        }
      } else if (res.conflict) {
        // 冲突分支绝不抬升 lastRemoteVersionRef 基线
        if (debounceRef.current !== null) {
          window.clearTimeout(debounceRef.current);
          debounceRef.current = null;
        }
        setConflictDoc(res.doc);
        conflictDocRef.current = res.doc;
        setSyncState('conflict');
        syncStateRef.current = 'conflict';
        setErrorMsg(res.error ?? '远端有更新');
      } else {
        setSyncState('error');
        syncStateRef.current = 'error';
        setErrorMsg(res.error ?? '保存失败');
      }
    } catch (err) {
      setSyncState('error');
      syncStateRef.current = 'error';
      setErrorMsg(String(err));
    } finally {
      savingRef.current = false;
      const pending = pendingSaveRef.current;
      pendingSaveRef.current = null;
      if (pending?.force) {
        void performSave(pending.content, pending.baseVersion, true);
      } else if (
        savedOk &&
        contentRef.current !== nextText &&
        conflictDocRef.current === null &&
        syncStateRef.current !== 'conflict'
      ) {
        if (debounceRef.current !== null) {
          window.clearTimeout(debounceRef.current);
        }
        debounceRef.current = window.setTimeout(() => {
          debounceRef.current = null;
          void performSave(contentRef.current);
        }, COLLAB_DEBOUNCE_MS);
      } else if (
        pending &&
        localDirtyRef.current &&
        conflictDocRef.current === null &&
        syncStateRef.current !== 'conflict'
      ) {
        if (debounceRef.current !== null) {
          window.clearTimeout(debounceRef.current);
        }
        debounceRef.current = window.setTimeout(() => {
          debounceRef.current = null;
          void performSave(contentRef.current);
        }, COLLAB_DEBOUNCE_MS);
      }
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
    if (conflictDocRef.current !== null || syncStateRef.current === 'conflict') {
      return;
    }
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
    }
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      void performSave(nextText);
    }, COLLAB_DEBOUNCE_MS);
  };

  const handleChange = (nextText: string) => {
    setContent(nextText);
    contentRef.current = nextText;
    localDirtyRef.current = true;
    if (isComposingRef.current) return;
    if (conflictDocRef.current !== null || syncStateRef.current === 'conflict') {
      return;
    }
    setSyncState('idle');
    syncStateRef.current = 'idle';
    scheduleSave(nextText);
  };

  const handleOverwriteRemote = () => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    const targetDoc = conflictDocRef.current ?? collab;
    void performSave(contentRef.current, targetDoc.version, true);
  };

  const handleAcceptRemote = () => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    pendingSaveRef.current = null;
    const targetDoc = conflictDocRef.current ?? collab;
    setContent(targetDoc.content);
    contentRef.current = targetDoc.content;
    lastRemoteVersionRef.current = targetDoc.version;
    localDirtyRef.current = false;
    setConflictDoc(null);
    conflictDocRef.current = null;
    setSyncState('synced');
    syncStateRef.current = 'synced';
    setErrorMsg(null);
  };

  const handleCopy = async () => {
    await onCopyText(content, '协同笔记已复制');
    setCopied(true);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copiedTimerRef.current = null;
    }, 1400);
  };

  const exportValidation = useMemo(
    () => validateExportFileName(exportName, exportFormat),
    [exportName, exportFormat],
  );
  const exportMeta = EXPORT_FORMAT_META[exportFormat];

  const clearJustClosedFormatMenu = useCallback(() => {
    justClosedFormatMenuRef.current = false;
    if (justClosedResetTimerRef.current !== null) {
      window.clearTimeout(justClosedResetTimerRef.current);
      justClosedResetTimerRef.current = null;
    }
  }, []);

  const closeExportModal = useCallback(() => {
    clearJustClosedFormatMenu();
    setExportOpen(false);
    setExportFormatMenuOpen(false);
    setExportInputFocused(false);
    exportComposingRef.current = false;
  }, [clearJustClosedFormatMenu]);

  useEffect(() => {
    if (!isActive && exportOpen) {
      closeExportModal();
    }
  }, [isActive, exportOpen, closeExportModal]);

  useEffect(() => {
    if (!exportOpen || !isActive) return;
    const input = exportInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (exportFormatMenuOpenRef.current) {
          setExportFormatMenuOpen(false);
          exportFormatTriggerRef.current?.focus();
          return;
        }
        closeExportModal();
      }
    };
    const scheduleReset = () => {
      if (!justClosedFormatMenuRef.current) return;
      if (justClosedResetTimerRef.current !== null) {
        window.clearTimeout(justClosedResetTimerRef.current);
      }
      justClosedResetTimerRef.current = window.setTimeout(() => {
        justClosedFormatMenuRef.current = false;
        justClosedResetTimerRef.current = null;
      }, 350);
    };
    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mouseup', scheduleReset);
    document.addEventListener('touchend', scheduleReset, { passive: true });
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mouseup', scheduleReset);
      document.removeEventListener('touchend', scheduleReset);
    };
  }, [exportOpen, isActive, closeExportModal]);

  useEffect(() => {
    if (!exportFormatMenuOpen) return;
    const activeIndex = EXPORT_FORMAT_ORDER.indexOf(exportFormat);
    exportFormatOptionRefs.current[activeIndex >= 0 ? activeIndex : 0]?.focus();
    const handleOutside = (e: Event) => {
      const target = e.target as Node | null;
      if (target && exportFormatRef.current && !exportFormatRef.current.contains(target)) {
        justClosedFormatMenuRef.current = true;
        setExportFormatMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
    };
  }, [exportFormatMenuOpen, exportFormat]);

  useEffect(() => {
    return () => {
      if (justClosedResetTimerRef.current !== null) {
        window.clearTimeout(justClosedResetTimerRef.current);
        justClosedResetTimerRef.current = null;
      }
    };
  }, []);

  const handleExportOverlayClick = () => {
    if (exportFormatMenuOpenRef.current || justClosedFormatMenuRef.current) {
      clearJustClosedFormatMenu();
      setExportFormatMenuOpen(false);
      return;
    }
    closeExportModal();
  };

  const handleOpenExport = () => {
    if (!content.trim()) return;
    setExportFormat('md');
    setExportFormatMenuOpen(false);
    setExportName(buildDefaultExportName());
    setExportOpen(true);
  };

  const handleSelectExportFormat = (fmt: ExportFormat) => {
    setExportFormat(fmt);
    setExportFormatMenuOpen(false);
    exportFormatTriggerRef.current?.focus();
  };

  const handleFormatMenuKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      const next =
        (index + delta + EXPORT_FORMAT_ORDER.length) % EXPORT_FORMAT_ORDER.length;
      exportFormatOptionRefs.current[next]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      exportFormatOptionRefs.current[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      exportFormatOptionRefs.current[EXPORT_FORMAT_ORDER.length - 1]?.focus();
    } else if (e.key === 'Tab') {
      setExportFormatMenuOpen(false);
    }
  };

  const handleConfirmExport = async () => {
    if (exporting) return;
    if (!content.trim()) {
      closeExportModal();
      return;
    }
    const checked = validateExportFileName(exportName, exportFormat);
    if (checked.error) {
      exportInputRef.current?.focus();
      return;
    }
    if (onExportFile) {
      setExporting(true);
      try {
        await onExportFile(checked.finalName, content);
        closeExportModal();
      } catch {
        // 错误已由父层 Toast 提示，保留弹窗方便用户改名重试或手动关闭
      } finally {
        setExporting(false);
      }
      return;
    }
    const blob = new Blob([content], { type: EXPORT_FORMAT_META[exportFormat].mime });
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

  useEffect(() => {
    if (collab.updatedAt <= 0) return;
    const tid = window.setInterval(() => {
      setTimeTick((n) => n + 1);
    }, 30_000);
    return () => window.clearInterval(tid);
  }, [collab.updatedAt]);

  const lineCount = content ? content.split('\n').length : 1;
  const charCount = content.length;
  const hasLastEdit = collab.updatedAt > 0;
  const lastEditor =
    hasLastEdit && collab.updatedByDevice.trim().length > 0
      ? getFriendlyDeviceName(collab.updatedByDevice, collab.updatedByClientId)
      : '';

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
            title={content.trim() ? '导出 Markdown / TXT' : '文档当前为空，暂无可导出内容'}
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
          {syncState === 'error' && (
            <button
              type="button"
              onClick={() => {
                if (debounceRef.current !== null) {
                  window.clearTimeout(debounceRef.current);
                  debounceRef.current = null;
                }
                const activeConflict = conflictDocRef.current;
                void performSave(
                  contentRef.current,
                  activeConflict ? activeConflict.version : undefined,
                  Boolean(activeConflict),
                );
              }}
              className="flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold transition hover:opacity-90 active:scale-95"
              style={{
                background: 'var(--bg-surface-solid)',
                color: 'var(--text-primary)',
                border: '1px solid var(--border-default)',
              }}
            >
              <RefreshCw className="h-3 w-3" />
              重试
            </button>
          )}
          {syncState === 'conflict' && (
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={handleOverwriteRemote}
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
                onClick={handleAcceptRemote}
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
            contentRef.current = val;
            localDirtyRef.current = true;
            const pendingRemote = pendingRemoteRef.current;
            pendingRemoteRef.current = null;
            if (
              pendingRemote &&
              pendingRemote.version > lastRemoteVersionRef.current
            ) {
              if (debounceRef.current !== null) {
                window.clearTimeout(debounceRef.current);
                debounceRef.current = null;
              }
              setConflictDoc(pendingRemote);
              conflictDocRef.current = pendingRemote;
              setSyncState('conflict');
              syncStateRef.current = 'conflict';
              setErrorMsg('远端有更新');
              return;
            }
            if (
              conflictDocRef.current !== null ||
              syncStateRef.current === 'conflict'
            ) {
              return;
            }
            setSyncState('idle');
            syncStateRef.current = 'idle';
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
            {hasLastEdit
              ? lastEditor
                ? `最后编辑：${lastEditor} · ${formatRelativeTime(collab.updatedAt)}`
                : `最后编辑：${formatRelativeTime(collab.updatedAt)}`
              : ''}
          </span>
          <span className="font-mono-tabular shrink-0">
            {lineCount} 行 · {charCount} 字
          </span>
        </div>
      </div>

      {/* 极简导出命名弹窗 */}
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
            onClick={handleExportOverlayClick}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="desktop-collab-export-dialog-title"
              className="animate-panel-in glass-elevated w-full max-w-[360px] rounded-[22px] p-5"
              style={{ border: '1px solid var(--border-default)' }}
              onClick={(e) => {
                clearJustClosedFormatMenu();
                e.stopPropagation();
              }}
            >
              <div className="mb-4 flex items-center justify-between gap-3">
                <h2
                  id="desktop-collab-export-dialog-title"
                  className="text-[15.5px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {exportMeta.title}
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
                className="flex items-center rounded-[14px] py-1.5 pl-3.5 pr-1.5 transition-colors"
                style={{
                  background: 'var(--bg-inset)',
                  border: `1px solid ${
                    exportValidation.error
                      ? 'var(--status-danger)'
                      : exportInputFocused || exportFormatMenuOpen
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
                      void handleConfirmExport();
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
                  className="min-w-0 flex-1 border-0 bg-transparent py-1 text-[14px] leading-snug outline-none placeholder:opacity-45"
                  style={{ color: 'var(--text-primary)' }}
                />

                <div ref={exportFormatRef} className="relative ml-2 shrink-0">
                  <button
                    ref={exportFormatTriggerRef}
                    type="button"
                    aria-haspopup="listbox"
                    aria-expanded={exportFormatMenuOpen}
                    aria-label={`选择导出格式，当前为 ${exportMeta.ext}`}
                    onClick={() => setExportFormatMenuOpen((prev) => !prev)}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                        e.preventDefault();
                        setExportFormatMenuOpen(true);
                      }
                    }}
                    className="font-mono-tabular inline-flex h-[30px] items-center gap-1 rounded-[9px] px-2.5 text-[12.5px] font-medium transition hover:opacity-92 active:scale-95"
                    style={{
                      background: exportFormatMenuOpen
                        ? 'var(--brand-gradient-soft)'
                        : 'var(--bg-surface-solid)',
                      color: exportFormatMenuOpen
                        ? 'var(--text-brand)'
                        : 'var(--text-primary)',
                      border: `1px solid ${
                        exportFormatMenuOpen
                          ? 'var(--border-brand)'
                          : 'var(--border-subtle)'
                      }`,
                    }}
                  >
                    <span>{exportMeta.ext}</span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 transition-transform duration-150 ${
                        exportFormatMenuOpen ? 'rotate-180' : ''
                      }`}
                      style={{
                        color: exportFormatMenuOpen
                          ? 'var(--text-brand)'
                          : 'var(--text-tertiary)',
                      }}
                    />
                  </button>

                  {exportFormatMenuOpen && (
                    <div
                      role="listbox"
                      aria-label="导出文件后缀"
                      className="animate-panel-in absolute right-0 top-[calc(100%+6px)] z-10 min-w-[92px] rounded-[12px] p-1"
                      style={{
                        background: 'var(--bg-surface-solid)',
                        border: '1px solid var(--border-default)',
                        boxShadow: 'var(--shadow-md)',
                      }}
                    >
                      {EXPORT_FORMAT_ORDER.map((fmt, idx) => {
                        const selected = fmt === exportFormat;
                        return (
                          <button
                            key={fmt}
                            ref={(el) => {
                              exportFormatOptionRefs.current[idx] = el;
                            }}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            onClick={() => handleSelectExportFormat(fmt)}
                            onKeyDown={(e) => handleFormatMenuKeyDown(e, idx)}
                            className="font-mono-tabular flex w-full items-center justify-between gap-2.5 rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors outline-none hover:bg-[var(--bg-inset)] focus-visible:ring-1 focus-visible:ring-[var(--border-brand)]"
                            style={{
                              background: selected
                                ? 'var(--brand-gradient-soft)'
                                : undefined,
                              color: selected
                                ? 'var(--text-brand)'
                                : 'var(--text-primary)',
                              fontWeight: selected ? 600 : 500,
                            }}
                          >
                            <span>{EXPORT_FORMAT_META[fmt].ext}</span>
                            {selected && (
                              <Check
                                className="h-3.5 w-3.5 shrink-0"
                                style={{ color: 'var(--text-brand)' }}
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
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
                  onClick={() => void handleConfirmExport()}
                  disabled={Boolean(exportValidation.error) || exporting}
                  className="rounded-full px-5 py-1.5 text-[13px] font-semibold text-white transition hover:opacity-92 active:scale-95 disabled:cursor-not-allowed disabled:opacity-45 disabled:active:scale-100"
                  style={{
                    background: 'var(--brand-gradient)',
                    boxShadow: exportValidation.error ? 'none' : 'var(--shadow-brand)',
                  }}
                >
                  {exporting ? '导出中…' : '导出'}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
