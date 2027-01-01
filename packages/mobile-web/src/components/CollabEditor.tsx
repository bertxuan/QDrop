import type { CollabDocState } from '@qdrop/shared-types';
import {
  AlertTriangle,
  Check,
  ChevronDown,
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
type ExportFormat = 'md' | 'txt';

const DEBOUNCE_MS = 200;
const EXPORT_INVALID_CHARS_RE = /[\\/:*?"<>|\u0000-\u001F\u007F]/;
const EXPORT_DOT_EDGE_RE = /^\.|\.$|\.\./;
/** Windows 保留设备名黑名单，避免导出文件在跨平台保存时被系统拒绝或异常映射。 */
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
 * 实时协同文档编辑器（200ms 防抖乐观并发 + IME 保护 + 安全导出）。
 *
 * 关键机制：
 * - **乐观并发控制**：每次 PUT 携带 `baseVersionRef`，服务端若检测到版本漂移返回 HTTP 409
 *   （`CollabConflictError`），前端暂停自动推送并展示「采用最新 / 用我的覆盖」双选横幅。
 * - **中文 IME 组词保护**：`isComposingRef` 期间缓存远端更新至 `pendingRemoteRef`，绝不强刷 `textarea`
 *   打断候选词与光标；待 `compositionend` 结束时再统一对齐或转入冲突提示。
 * - **iOS 诚实导出**：Safari 触发 `<a download>` 后会弹出原生下载确认框，JS 无法获知用户点了「下载」还是取消，
 *   因此不在 iOS 侧弹虚假成功 toast。
 */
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
  const [, setTimeTick] = useState(0);
  const [conflictDoc, setConflictDoc] = useState<CollabDocState | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportName, setExportName] = useState('');
  const [exportFormat, setExportFormat] = useState<ExportFormat>('md');
  const [exportFormatMenuOpen, setExportFormatMenuOpen] = useState(false);
  const [exportInputFocused, setExportInputFocused] = useState(false);

  const isComposingRef = useRef(false);
  const exportComposingRef = useRef(false);
  const exportInputRef = useRef<HTMLInputElement | null>(null);
  const exportFormatRef = useRef<HTMLDivElement | null>(null);
  const exportFormatTriggerRef = useRef<HTMLButtonElement | null>(null);
  const exportFormatOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const exportFormatMenuOpenRef = useRef(exportFormatMenuOpen);
  exportFormatMenuOpenRef.current = exportFormatMenuOpen;
  /**
   * 标记「刚刚通过点击外部收起格式下拉菜单」，用于吸收紧随其后的遮罩 click（尤其移动端
   * touchstart -> mousedown -> click 事件链），防止用户本意只关下拉菜单却连带关掉整个导出弹窗。
   */
  const justClosedFormatMenuRef = useRef(false);
  const justClosedResetTimerRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const textRef = useRef(text);
  const baseVersionRef = useRef(baseVersion);
  const timerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const clearTimerRef = useRef<number | null>(null);
  const pendingRemoteRef = useRef<CollabDocState | null>(null);
  const pendingForceSaveRef = useRef<{ content: string; version: number } | null>(null);
  const conflictDocRef = useRef<CollabDocState | null>(null);
  const readOnlyRef = useRef(readOnly);
  const savingRef = useRef(false);

  textRef.current = text;
  baseVersionRef.current = baseVersion;
  conflictDocRef.current = conflictDoc;
  readOnlyRef.current = readOnly;

  const pushChanges = useCallback(
    async (contentToSave: string, versionToUse: number, force = false) => {
      if (readOnly || (isComposingRef.current && !force)) return;
      if (savingRef.current) {
        if (force) {
          pendingForceSaveRef.current = {
            content: contentToSave,
            version: versionToUse,
          };
        }
        return;
      }
      savingRef.current = true;
      setSyncState('saving');

      let savedOk = false;
      try {
        const saved = await updateCollabDoc({
          content: contentToSave,
          baseVersion: versionToUse,
          clientId,
          deviceName,
        });
        savedOk = true;
        const activeConflict = conflictDocRef.current;
        if (activeConflict && activeConflict.version > saved.version) {
          // 已有更新的远端冲突先一步到达：保留冲突横幅与脏标记，仅对齐本地基线版本号
          if (saved.version > baseVersionRef.current) {
            setBaseVersion(saved.version);
            baseVersionRef.current = saved.version;
          }
        } else {
          setBaseVersion(saved.version);
          baseVersionRef.current = saved.version;
          setConflictDoc(null);
          conflictDocRef.current = null;
          onDocSynced(saved);

          if (textRef.current !== contentToSave) {
            dirtyRef.current = true;
            setSyncState('dirty');
          } else {
            dirtyRef.current = false;
            setSyncState('synced');
          }
        }
      } catch (err: unknown) {
        if (err instanceof CollabConflictError) {
          if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          setConflictDoc(err.latest);
          conflictDocRef.current = err.latest;
          setSyncState('conflict');
        } else {
          const maybeCode = (err as { code?: string })?.code;
          if (maybeCode === 'PIN_REQUIRED') {
            onPinRequired();
          }
          setSyncState('error');
          onToast('error', '协作保存失败', err instanceof Error ? err.message : undefined);
        }
      } finally {
        savingRef.current = false;
        const pendingForce = pendingForceSaveRef.current;
        pendingForceSaveRef.current = null;
        if (pendingForce) {
          void pushChanges(pendingForce.content, pendingForce.version, true);
        } else if (
          savedOk &&
          textRef.current !== contentToSave &&
          conflictDocRef.current === null
        ) {
          // If user kept typing while saving, schedule another save
          if (timerRef.current !== null) window.clearTimeout(timerRef.current);
          timerRef.current = window.setTimeout(() => {
            timerRef.current = null;
            void pushChanges(textRef.current, baseVersionRef.current);
          }, DEBOUNCE_MS);
        }
      }
    },
    [readOnly, clientId, deviceName, onDocSynced, onPinRequired, onToast],
  );
  const pushChangesRef = useRef(pushChanges);
  pushChangesRef.current = pushChanges;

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

    // 忽略旧版本或已对齐的远端快照，绝不用滞后快照回退本地正文与基线版本号
    if (doc.version <= baseVersionRef.current) {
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
      conflictDocRef.current = null;
      setSyncState('synced');
      return;
    }

    // 本地也有未保存修改 -> 停止自动保存并进入冲突提示态
    if (doc.version > baseVersionRef.current && doc.content !== textRef.current) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setConflictDoc(doc);
      conflictDocRef.current = doc;
      setSyncState('conflict');
    }
  }, [doc, clientId]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
      // 切回「实时」卸载前补发未保存草稿（非只读、非在途、非 IME 组词且无冲突）
      if (
        !readOnlyRef.current &&
        dirtyRef.current &&
        !savingRef.current &&
        !isComposingRef.current &&
        !conflictDocRef.current
      ) {
        dirtyRef.current = false;
        void pushChangesRef.current(textRef.current, baseVersionRef.current);
      }
    };
  }, []);

  const scheduleSave = useCallback(
    (nextText: string) => {
      if (readOnly) return;
      dirtyRef.current = true;
      if (conflictDocRef.current !== null) return; // Pause auto-push while conflict banner is open
      setSyncState('dirty');
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void pushChanges(nextText, baseVersionRef.current);
      }, DEBOUNCE_MS);
    },
    [readOnly, pushChanges],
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
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setConflictDoc(pending);
      conflictDocRef.current = pending;
      setSyncState('conflict');
      return;
    }
    scheduleSave(val);
  };

  const handleAcceptRemote = () => {
    const currentConflict = conflictDocRef.current;
    if (!currentConflict) return;
    triggerHaptic(10);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingForceSaveRef.current = null;
    setText(currentConflict.content);
    textRef.current = currentConflict.content;
    setBaseVersion(currentConflict.version);
    baseVersionRef.current = currentConflict.version;
    dirtyRef.current = false;
    onDocSynced(currentConflict);
    setConflictDoc(null);
    conflictDocRef.current = null;
    setSyncState('synced');
    onToast('info', '已采用最新远端内容');
  };

  const handleOverwriteRemote = () => {
    const currentConflict = conflictDocRef.current;
    if (!currentConflict) return;
    triggerHaptic(14);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const latestVer = currentConflict.version;
    void pushChanges(textRef.current, latestVer, true);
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
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copiedTimerRef.current = null;
      }, 1600);
    } else {
      onToast('error', '复制失败，请长按手动选择');
    }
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
    if (!exportOpen) return;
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
  }, [exportOpen, closeExportModal]);

  useEffect(() => {
    if (!exportFormatMenuOpen) return;
    const isCoarsePointer =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(pointer: coarse)').matches);
    if (!isCoarsePointer) {
      const activeIndex = EXPORT_FORMAT_ORDER.indexOf(exportFormat);
      exportFormatOptionRefs.current[activeIndex >= 0 ? activeIndex : 0]?.focus();
    }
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
    if (!text.trim()) {
      onToast('info', '文档当前为空，暂无可导出内容');
      return;
    }
    triggerHaptic(8);
    setExportFormat('md');
    setExportFormatMenuOpen(false);
    setExportName(buildDefaultExportName());
    setExportOpen(true);
  };

  const handleSelectExportFormat = (fmt: ExportFormat) => {
    triggerHaptic(6);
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

  const handleConfirmExport = () => {
    if (!text.trim()) {
      closeExportModal();
      onToast('info', '文档当前为空，暂无可导出内容');
      return;
    }
    const checked = validateExportFileName(exportName, exportFormat);
    if (checked.error) {
      exportInputRef.current?.focus();
      return;
    }
    const finalName = checked.finalName;
    triggerHaptic(10);
    const blob = new Blob([text], { type: EXPORT_FORMAT_META[exportFormat].mime });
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
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
      }
      clearTimerRef.current = window.setTimeout(() => {
        setConfirmClear(false);
        clearTimerRef.current = null;
      }, 2800);
      return;
    }
    if (clearTimerRef.current !== null) {
      window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
    triggerHaptic(16);
    setConfirmClear(false);
    const targetVersion = conflictDocRef.current?.version ?? baseVersionRef.current;
    setText('');
    textRef.current = '';
    dirtyRef.current = true;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    void pushChanges('', targetVersion, true);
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

  useEffect(() => {
    if (doc.updatedAt <= 0) return;
    const tid = window.setInterval(() => {
      setTimeTick((n) => n + 1);
    }, 30_000);
    return () => window.clearInterval(tid);
  }, [doc.updatedAt]);

  const lineCount = text ? text.split('\n').length : 0;

  return (
    <section className="mx-auto flex min-h-0 w-full min-w-0 max-w-[680px] flex-1 flex-col px-4 pb-[calc(6.5rem+env(safe-area-inset-bottom,0px))] max-lg:[@media(max-height:500px)]:pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] lg:mx-0 lg:h-[calc(100dvh-176px)] lg:min-h-[520px] lg:max-h-[760px] lg:max-w-none lg:px-0 lg:pb-8">
      {/* 409 版本冲突平滑提示条 */}
      {conflictDoc && (
        <div
          className="animate-fade-up mb-3 flex shrink-0 flex-col gap-2.5 rounded-[18px] p-3.5 max-lg:[@media(max-height:500px)]:mb-2 max-lg:[@media(max-height:500px)]:gap-1.5 max-lg:[@media(max-height:500px)]:p-2.5"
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
      <div className="glass-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-[22px]">
        {/* 顶工具栏 */}
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5"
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
              <span className="inline-flex items-center gap-1.5" style={{ color: 'var(--status-danger)' }}>
                <CloudOff className="h-3.5 w-3.5" />
                <span>保存异常</span>
                {!readOnly && (
                  <button
                    type="button"
                    onClick={() => {
                      if (timerRef.current !== null) {
                        window.clearTimeout(timerRef.current);
                        timerRef.current = null;
                      }
                      const activeConflict = conflictDocRef.current;
                      void pushChanges(
                        textRef.current,
                        activeConflict ? activeConflict.version : baseVersionRef.current,
                        Boolean(activeConflict),
                      );
                    }}
                    className="pressable inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                    style={{
                      background: 'var(--status-danger-bg)',
                      color: 'var(--status-danger)',
                      border: '1px solid var(--border-default)',
                    }}
                  >
                    <RefreshCw className="h-2.5 w-2.5" />
                    重试
                  </button>
                )}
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
          className="min-h-0 w-full flex-1 resize-none overflow-y-auto border-0 bg-transparent px-4 py-3.5 text-[16px] leading-relaxed outline-none placeholder:opacity-50"
          style={{
            color: 'var(--text-primary)',
          }}
        />

        {/* 底状态栏 */}
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-4 py-2 text-[11px]"
          style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
        >
          <span className="font-mono-num">
            {text.length} 字 · {lineCount} 行
          </span>
          {doc.updatedAt > 0 && (
            <span className="truncate">
              {doc.updatedByDevice.trim()
                ? `最后编辑：${doc.updatedByDevice.trim()} · ${formatRelativeTime(doc.updatedAt)}`
                : `最后编辑：${formatRelativeTime(doc.updatedAt)}`}
            </span>
          )}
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
              aria-labelledby="collab-export-dialog-title"
              className="animate-fade-up glass-elevated w-full max-w-[360px] rounded-[22px] p-5"
              style={{ border: '1px solid var(--border-default)' }}
              onClick={(e) => {
                clearJustClosedFormatMenu();
                e.stopPropagation();
              }}
            >
              <div className="mb-4 flex items-center justify-between gap-3">
                <h2
                  id="collab-export-dialog-title"
                  className="text-[15.5px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {exportMeta.title}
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
                  className="min-w-0 flex-1 border-0 bg-transparent py-1 text-[16px] leading-snug outline-none placeholder:opacity-45"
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
                    className="pressable font-mono-num inline-flex h-[34px] items-center gap-1 rounded-[10px] px-2.5 text-[13.5px] font-medium transition-colors"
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
                      className="animate-fade-up absolute right-0 top-[calc(100%+6px)] z-10 min-w-[96px] rounded-[13px] p-1"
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
                            className="font-mono-num flex w-full items-center justify-between gap-2.5 rounded-[9px] px-2.5 py-2 text-left text-[13.5px] transition-colors outline-none hover:bg-[var(--bg-inset)] focus-visible:ring-1 focus-visible:ring-[var(--border-brand)]"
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
