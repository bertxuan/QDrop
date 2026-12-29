import type { RoomItem } from '@qdrop/shared-types';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  File,
  FileArchive,
  FileAudio,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Flame,
  ImageDown,
  Link2,
  Loader2,
  Package,
  Trash2,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getDownloadUrl, getPreviewUrl, getThumbnailUrl } from '../lib/api';
import { copyText } from '../lib/clipboard';
import {
  formatBytes,
  formatDuration,
  formatExpiryRemaining,
  formatRelativeTime,
  friendlyDeviceLabel,
  getPackageBadgeInfo,
  getPackageKind,
  isLikelyCode,
  isLikelyUrl,
  isPackageItem,
  shortSha256,
  triggerHaptic,
} from '../lib/format';
import {
  isAndroid,
  isInAppBrowser,
  isIOS,
  isMobileBrowser,
  isSecureShareCapable,
  isSvgItem,
  markImageDownloaded,
  resolveImageMime,
  resolveListImageSrc,
  resolveNormalizedImageFileName,
  saveImageToPhotos,
} from '../lib/saveImage';

interface ItemCardProps {
  item: RoomItem;
  readOnly: boolean;
  highlighted?: boolean;
  totalImageCount?: number;
  onDelete: (id: string) => void;
  onToast: (
    level: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string,
  ) => void;
  onOpenImage?: (item: RoomItem) => void;
}

function getFileIcon(mimeType: string, extension: string | null) {
  const ext = (extension || '').toLowerCase().replace(/^\./, '');
  if (mimeType.startsWith('video/') || ['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(ext)) {
    return FileVideo;
  }
  if (mimeType.startsWith('audio/') || ['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac'].includes(ext)) {
    return FileAudio;
  }
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2'].includes(ext)) {
    return FileArchive;
  }
  if (['xls', 'xlsx', 'csv'].includes(ext)) {
    return FileSpreadsheet;
  }
  if (['json', 'js', 'ts', 'tsx', 'jsx', 'rs', 'py', 'kt', 'ets', 'java', 'xml', 'yaml', 'yml', 'md', 'html', 'css'].includes(ext)) {
    return FileCode2;
  }
  if (mimeType.startsWith('text/') || ['txt', 'pdf', 'doc', 'docx'].includes(ext)) {
    return FileText;
  }
  return File;
}

export const ItemCard = memo(function ItemCard({
  item,
  readOnly,
  highlighted = false,
  totalImageCount = 1,
  onDelete,
  onToast,
  onOpenImage,
}: ItemCardProps) {
  const [copiedKey, setCopiedKey] = useState<'text' | 'sha' | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [imgFallback, setImgFallback] = useState(false);
  const [savingImage, setSavingImage] = useState(false);
  const [justSavedImage, setJustSavedImage] = useState(false);
  const [downloadEpoch, setDownloadEpoch] = useState(0);
  const savingImageRef = useRef(false);
  const savedImageTimerRef = useRef<number | null>(null);
  const downloadEpochTimerRef = useRef<number | null>(null);
  const singleUseTriggeredRef = useRef(false);
  const unmountedRef = useRef(false);
  const envFlags = useMemo(() => {
    const mobile = isMobileBrowser();
    const ios = isIOS();
    const android = isAndroid();
    const inApp = isInAppBrowser();
    const secureShare = isSecureShareCapable();
    return {
      mobile,
      ios,
      android,
      inApp,
      secureShare,
    };
  }, []);
  const highlightClass = highlighted ? 'pulse-wave-item-highlight' : '';

  const clearSavedImageTimer = useCallback(() => {
    if (savedImageTimerRef.current !== null) {
      window.clearTimeout(savedImageTimerRef.current);
      savedImageTimerRef.current = null;
    }
  }, []);

  const clearDownloadEpochTimer = useCallback(() => {
    if (downloadEpochTimerRef.current !== null) {
      window.clearTimeout(downloadEpochTimerRef.current);
      downloadEpochTimerRef.current = null;
    }
  }, []);

  const flashJustSavedImage = useCallback(() => {
    clearSavedImageTimer();
    setJustSavedImage(true);
    savedImageTimerRef.current = window.setTimeout(() => {
      savedImageTimerRef.current = null;
      if (!unmountedRef.current) {
        setJustSavedImage(false);
      }
    }, 1200);
  }, [clearSavedImageTimer]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearSavedImageTimer();
      clearDownloadEpochTimer();
    };
  }, [clearSavedImageTimer, clearDownloadEpochTimer]);

  useEffect(() => {
    setImgFallback(false);
    singleUseTriggeredRef.current = false;
    clearSavedImageTimer();
    clearDownloadEpochTimer();
    setJustSavedImage(false);
  }, [item.id, clearSavedImageTimer, clearDownloadEpochTimer]);

  const hasFileMeta = Boolean(item.fileMeta);
  const itemDownloadBaseUrl = item.fileMeta?.downloadUrl;
  const freshDownloadUrl = useMemo(() => {
    if (!hasFileMeta) return '';
    void downloadEpoch;
    void itemDownloadBaseUrl;
    return getDownloadUrl(item, { fresh: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasFileMeta, item.id, itemDownloadBaseUrl, downloadEpoch]);

  const handleSaveImageClick = async () => {
    if (savingImageRef.current) return;
    if (item.singleUse && singleUseTriggeredRef.current) {
      onToast('warning', '阅后即焚文件已触发保存，完成后将自动销毁');
      return;
    }
    triggerHaptic(10);

    savingImageRef.current = true;
    setSavingImage(true);
    try {
      const result = await saveImageToPhotos(item, { skipAsyncShareFetch: true });
      if (unmountedRef.current) return;
      if (result.action === 'shared') {
        flashJustSavedImage();
        onToast('success', '已完成保存或分享');
      } else if (result.action === 'open-lightbox-hint') {
        onOpenImage?.(item);
        onToast(
          'info',
          result.reason === 'share-fallback' && envFlags.ios
            ? '已打开大图并准备原图，可长按或点「存相册」'
            : envFlags.ios
              ? '长按图片即可存储到“照片”'
              : '长按图片 → 选择「下载图片」即可存入相册',
        );
      } else if (result.action === 'downloaded-file') {
        flashJustSavedImage();
        if (item.singleUse) {
          singleUseTriggeredRef.current = true;
          onToast('info', '阅后即焚文件已开始保存（完成后将自动销毁）');
        } else {
          onToast('info', '已开始下载原图文件');
        }
      }
    } finally {
      savingImageRef.current = false;
      if (!unmountedRef.current) {
        setSavingImage(false);
      }
    }
  };

  const handleCopy = async (content: string, key: 'text' | 'sha', successText: string) => {
    const ok = await copyText(content);
    if (ok) {
      triggerHaptic(12);
      setCopiedKey(key);
      onToast('success', successText);
      window.setTimeout(() => setCopiedKey(null), 1600);
    } else {
      onToast('error', '复制失败，请长按手动选择');
    }
  };

  const handleDeleteClick = () => {
    if (!confirmDelete) {
      triggerHaptic(8);
      setConfirmDelete(true);
      window.setTimeout(() => setConfirmDelete(false), 3000);
      return;
    }
    triggerHaptic(18);
    setConfirmDelete(false);
    onDelete(item.id);
  };

  const isPkg = isPackageItem(item);
  const isImage = item.kind === 'image' && Boolean(item.fileMeta);
  const isVideo = item.kind === 'video' && Boolean(item.fileMeta);
  const isAudio = item.kind === 'audio' && Boolean(item.fileMeta);
  const isTextOrLink = item.kind === 'text' || item.kind === 'link' || (!item.fileMeta && item.textContent !== null);

  const expiryText = formatExpiryRemaining(item.expiresAt);

  const renderMetaFooter = () => (
    <div
      className="mt-2.5 flex items-center justify-between gap-2 border-t pt-2 text-[11px]"
      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-tertiary)' }}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="max-w-[115px] truncate font-medium" style={{ color: 'var(--text-secondary)' }}>
          {item.fromHost ? '电脑端' : friendlyDeviceLabel(item.senderDevice, item.senderClientId)}
        </span>
        <span className="opacity-40">·</span>
        <span className="tabular-nums">{formatRelativeTime(item.createdAt)}</span>
        {item.downloadCount > 0 && (
          <>
            <span className="opacity-40">·</span>
            <span className="tabular-nums inline-flex items-center gap-0.5">
              <Download className="h-2.5 w-2.5" />
              {item.downloadCount}
            </span>
          </>
        )}
        {item.singleUse && (
          <span
            className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
            style={{ background: 'var(--status-warning-bg)', color: 'var(--status-warning)' }}
          >
            <Flame className="h-2.5 w-2.5" />
            阅后即焚
          </span>
        )}
        {expiryText && (
          <span
            className="rounded-full px-1.5 py-0.5 text-[10px]"
            style={{ background: 'var(--bg-inset)', color: 'var(--text-tertiary)' }}
          >
            {expiryText}
          </span>
        )}
      </div>

      {!readOnly && (
        <button
          type="button"
          onClick={handleDeleteClick}
          className="pressable inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium"
          style={{
            background: confirmDelete ? 'var(--status-danger-bg)' : 'transparent',
            color: confirmDelete ? 'var(--status-danger)' : 'var(--text-tertiary)',
          }}
          aria-label={confirmDelete ? '再次点击确认删除' : '删除此条目'}
        >
          <Trash2 className="h-3.5 w-3.5" />
          {confirmDelete && <span>确认?</span>}
        </button>
      )}
    </div>
  );

  // ========== 1. 安装包卡片（按文件扩展名简洁呈现） ==========
  if (isPkg && item.fileMeta) {
    const pkgKind = getPackageKind(item);
    const badge = getPackageBadgeInfo(pkgKind);
    const sha = item.fileMeta.sha256;
    const downloadUrl = getDownloadUrl(item);
    const displayTitle = item.title || item.fileMeta.fileName;
    const showFileName = displayTitle !== item.fileMeta.fileName;

    return (
      <article data-item-id={item.id} className={`glass-card-lite qdrop-list-item animate-fade-up shrink-0 rounded-[20px] p-3.5 ${highlightClass}`}>
        <div className="flex items-start gap-3">
          <div
            className="flex h-12 w-12 shrink-0 flex-col items-center justify-center rounded-[15px]"
            style={{
              background: badge.bgSoft,
              color: badge.colorVar,
              border: `1px solid ${badge.bgSoft}`,
            }}
          >
            <Package className="h-5 w-5" />
            <span className="font-mono-num mt-0.5 text-[9px] font-bold leading-none">
              {badge.label.replace('.', '')}
            </span>
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-bold tracking-wide"
                style={{ background: badge.bgSoft, color: badge.colorVar }}
              >
                {badge.platformText} · {badge.label}
              </span>
            </div>

            <h3 className="mt-1.5 truncate text-[14px] font-semibold">
              {displayTitle}
            </h3>

            <div
              className="font-mono-num mt-1 flex min-w-0 flex-nowrap items-center gap-1.5 text-[11px]"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {showFileName && (
                <>
                  <span className="min-w-0 truncate" title={item.fileMeta.fileName}>
                    {item.fileMeta.fileName}
                  </span>
                  <span className="opacity-40">·</span>
                </>
              )}
              <span className="inline-flex shrink-0 items-center whitespace-nowrap">
                {formatBytes(item.fileMeta.sizeBytes)}
              </span>
            </div>
          </div>
        </div>

        {/* SHA-256 简码 + 下载 */}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {sha && (
            <button
              type="button"
              onClick={() => handleCopy(sha, 'sha', '已复制完整 SHA-256')}
              className="pressable font-mono-num inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-[11px]"
              style={{
                background: 'var(--bg-inset)',
                color: copiedKey === 'sha' ? 'var(--status-success)' : 'var(--text-secondary)',
              }}
              title="点击复制完整 SHA-256"
            >
              {copiedKey === 'sha' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
              <span>SHA {shortSha256(sha)}</span>
            </button>
          )}

          <a
            href={downloadUrl}
            download={item.fileMeta.fileName}
            onClick={() => triggerHaptic(12)}
            className="pressable ml-auto inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[12px] font-semibold text-white"
            style={{
              background: 'var(--brand-gradient)',
              boxShadow: 'var(--shadow-brand)',
            }}
          >
            <Download className="h-3.5 w-3.5" />
            下载安装
          </a>
        </div>

        <p
          className="mt-2.5 rounded-[12px] px-2.5 py-1.5 text-[11px] leading-relaxed"
          style={{ background: 'var(--bg-inset)', color: 'var(--text-secondary)' }}
        >
          {badge.hint}
        </p>

        {renderMetaFooter()}
      </article>
    );
  }

  // ========== 2. 单张图片卡片（独立列表态用） ==========
  if (isImage && item.fileMeta) {
    const primarySrc = resolveListImageSrc(item, totalImageCount, 1024);
    const previewSrc = getPreviewUrl(item);
    const thumbSrc = imgFallback
      ? primarySrc === previewSrc
        ? getThumbnailUrl(item, 1024)
        : previewSrc
      : primarySrc;
    const normalizedDownloadName = resolveNormalizedImageFileName(item, resolveImageMime(item));
    const useNativeSharePhotoSave =
      envFlags.mobile && envFlags.secureShare && !envFlags.inApp && !isSvgItem(item);
    const isUltraWide =
      item.fileMeta.width !== null &&
      item.fileMeta.height !== null &&
      item.fileMeta.height > 0 &&
      item.fileMeta.width / item.fileMeta.height >= 2.2;

    return (
      <article data-item-id={item.id} className={`glass-card-lite qdrop-list-item animate-fade-up shrink-0 overflow-hidden rounded-[20px] ${highlightClass}`}>
        <button
          type="button"
          onClick={() => onOpenImage?.(item)}
          className="block w-full text-left"
        >
          {isUltraWide ? (
            <div
              className="relative flex min-h-[112px] w-full items-center justify-center overflow-hidden p-2"
              style={{ background: 'var(--bg-inset)' }}
            >
              <img
                src={thumbSrc}
                alt={item.fileMeta.fileName}
                decoding="async"
                onError={() => {
                  if (!imgFallback) setImgFallback(true);
                }}
                style={{ WebkitTouchCallout: 'default', WebkitUserSelect: 'auto', userSelect: 'auto' }}
                className="max-h-64 w-full rounded-[10px] object-contain"
              />
            </div>
          ) : (
            <div className="relative aspect-[16/10] w-full overflow-hidden" style={{ background: 'var(--bg-inset)' }}>
              <img
                src={thumbSrc}
                alt={item.fileMeta.fileName}
                decoding="async"
                onError={() => {
                  if (!imgFallback) setImgFallback(true);
                }}
                style={{ WebkitTouchCallout: 'default', WebkitUserSelect: 'auto', userSelect: 'auto' }}
                className="h-full w-full object-cover transition-transform duration-300 hover:scale-[1.03]"
              />
            </div>
          )}
        </button>

        <div className="px-3.5 pt-2.5 pb-3">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate text-[13px] font-medium">{item.fileMeta.fileName}</div>
              <div className="font-mono-num text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                {formatBytes(item.fileMeta.sizeBytes)}
                {item.fileMeta.width && item.fileMeta.height
                  ? ` · ${item.fileMeta.width}×${item.fileMeta.height}`
                  : ''}
              </div>
            </div>
            {useNativeSharePhotoSave ? (
              <button
                type="button"
                onClick={() => void handleSaveImageClick()}
                disabled={savingImage}
                className="pressable inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-[12px] font-semibold disabled:opacity-70"
                style={{
                  background: 'var(--brand-gradient-soft)',
                  color: 'var(--text-brand)',
                }}
              >
                {savingImage ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>处理中</span>
                  </>
                ) : justSavedImage ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    <span>已保存</span>
                  </>
                ) : (
                  <>
                    <ImageDown className="h-3.5 w-3.5" />
                    <span>存相册</span>
                  </>
                )}
              </button>
            ) : (
              <a
                href={freshDownloadUrl}
                download={normalizedDownloadName}
                onClick={(e) => {
                  if (item.singleUse && singleUseTriggeredRef.current) {
                    e.preventDefault();
                    onToast('warning', '阅后即焚文件已触发保存，完成后将自动销毁');
                    return;
                  }
                  const isSingleUse = item.singleUse;
                  let alreadyDownloaded = false;
                  if (isSingleUse) {
                    singleUseTriggeredRef.current = true;
                  } else if (envFlags.android) {
                    alreadyDownloaded = markImageDownloaded(item.id);
                  }
                  triggerHaptic(10);
                  clearDownloadEpochTimer();
                  downloadEpochTimerRef.current = window.setTimeout(() => {
                    downloadEpochTimerRef.current = null;
                    if (unmountedRef.current) return;
                    setDownloadEpoch((n) => n + 1);
                    if (isSingleUse) {
                      onToast('info', '阅后即焚文件已触发下载，完成后将自动销毁');
                    } else if (alreadyDownloaded) {
                      onToast('info', '这张图片已下载过，可在相册中查看', '若想另存一份可长按大图保存');
                    } else if (envFlags.android) {
                      onToast('success', '已开始下载图片，可在相册中查看');
                    } else if (envFlags.ios) {
                      // Safari 会弹出原生下载确认框，无法得知用户是否点 × 取消，交由系统反馈
                    } else {
                      onToast('success', '已开始下载原图');
                    }
                  }, 350);
                }}
                className="pressable inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-[12px] font-semibold"
                style={{
                  background: 'var(--brand-gradient-soft)',
                  color: 'var(--text-brand)',
                }}
              >
                <Download className="h-3.5 w-3.5" />
                <span>{envFlags.mobile ? '下载文件' : '原图'}</span>
              </a>
            )}
          </div>
          {renderMetaFooter()}
        </div>
      </article>
    );
  }

  // ========== 3. 视频内联 Range 播放卡片 ==========
  if (isVideo && item.fileMeta) {
    const streamUrl = getPreviewUrl(item);
    const downloadUrl = getDownloadUrl(item);
    const posterUrl = item.fileMeta.hasThumbnail ? getThumbnailUrl(item, 640) : undefined;

    return (
      <article data-item-id={item.id} className={`glass-card-lite qdrop-list-item animate-fade-up shrink-0 overflow-hidden rounded-[20px] ${highlightClass}`}>
        <div className="relative bg-black/80">
          <video
            controls
            playsInline
            preload="metadata"
            poster={posterUrl}
            src={streamUrl}
            className="max-h-[300px] w-full object-contain"
          />
        </div>
        <div className="px-3.5 pt-2.5 pb-3">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-semibold">{item.fileMeta.fileName}</div>
              <div className="font-mono-num mt-0.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                {formatBytes(item.fileMeta.sizeBytes)}
                {item.fileMeta.durationSecs ? ` · ${formatDuration(item.fileMeta.durationSecs)}` : ''}
                {item.fileMeta.width && item.fileMeta.height
                  ? ` · ${item.fileMeta.width}×${item.fileMeta.height}`
                  : ''}
              </div>
            </div>
            <a
              href={downloadUrl}
              download={item.fileMeta.fileName}
              onClick={() => triggerHaptic(10)}
              className="pressable inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-[12px] font-semibold"
              style={{
                background: 'var(--brand-gradient-soft)',
                color: 'var(--text-brand)',
              }}
            >
              <Download className="h-3.5 w-3.5" />
              下载
            </a>
          </div>
          {renderMetaFooter()}
        </div>
      </article>
    );
  }

  // ========== 4. 音频内联 Range 播放卡片 ==========
  if (isAudio && item.fileMeta) {
    const streamUrl = getPreviewUrl(item);
    const downloadUrl = getDownloadUrl(item);

    return (
      <article data-item-id={item.id} className={`glass-card-lite qdrop-list-item animate-fade-up shrink-0 rounded-[20px] p-3.5 ${highlightClass}`}>
        <div className="flex items-center gap-3">
          <div
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[13px]"
            style={{ background: 'var(--brand-gradient-soft)', color: 'var(--text-brand)' }}
          >
            <FileAudio className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold">{item.fileMeta.fileName}</div>
            <div className="font-mono-num text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              {formatBytes(item.fileMeta.sizeBytes)}
              {item.fileMeta.durationSecs ? ` · ${formatDuration(item.fileMeta.durationSecs)}` : ''}
            </div>
          </div>
          <a
            href={downloadUrl}
            download={item.fileMeta.fileName}
            onClick={() => triggerHaptic(10)}
            className="pressable flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-full"
            style={{ background: 'var(--brand-gradient-soft)', color: 'var(--text-brand)' }}
            aria-label="下载音频"
          >
            <Download className="h-4 w-4" />
          </a>
        </div>
        <audio controls preload="metadata" src={streamUrl} className="mt-3 h-10 w-full" />
        {renderMetaFooter()}
      </article>
    );
  }

  // ========== 5. 文本 / 链接 / 代码卡片 ==========
  if (isTextOrLink) {
    const text = item.textContent ?? item.title ?? '';
    const isUrl = item.kind === 'link' || isLikelyUrl(text);
    const isCode = !isUrl && isLikelyCode(text, item.textMimeType);
    const isLong = text.length > 260 || text.split('\n').length > 6;

    return (
      <article data-item-id={item.id} className={`glass-card-lite qdrop-list-item animate-fade-up shrink-0 rounded-[20px] p-3.5 ${highlightClass}`}>
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
              style={{
                background: 'var(--brand-gradient-soft)',
                color: 'var(--text-brand)',
              }}
            >
              {isUrl ? <Link2 className="h-3.5 w-3.5" /> : isCode ? <FileCode2 className="h-3.5 w-3.5" /> : <FileText className="h-3.5 w-3.5" />}
            </span>
            <span className="truncate text-[12px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
              {item.title && item.title !== text.slice(0, item.title.length)
                ? item.title
                : isUrl
                  ? '链接'
                  : isCode
                    ? '代码 / 片段'
                    : '文本'}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isUrl && (
              <a
                href={text.trim()}
                target="_blank"
                rel="noopener noreferrer"
                className="pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold"
                style={{ background: 'var(--bg-inset)', color: 'var(--text-secondary)' }}
              >
                <ExternalLink className="h-3 w-3" />
                打开
              </a>
            )}
            <button
              type="button"
              onClick={() => handleCopy(text, 'text', '已复制到剪贴板')}
              className="pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold"
              style={{
                background: copiedKey === 'text' ? 'var(--status-success-bg)' : 'var(--brand-gradient-soft)',
                color: copiedKey === 'text' ? 'var(--status-success)' : 'var(--text-brand)',
              }}
            >
              {copiedKey === 'text' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
              {copiedKey === 'text' ? '已复制' : '复制'}
            </button>
          </div>
        </div>

        <div
          className={`min-w-0 max-w-full overflow-x-auto rounded-[14px] px-3 py-2.5 leading-relaxed whitespace-pre-wrap select-text ${
            isUrl ? 'break-all text-[13.5px]' : isCode ? 'break-words font-mono-num text-[12.5px]' : 'break-words text-[14px]'
          } ${isLong && !expanded ? 'line-clamp-6' : ''}`}
          style={{
            background: 'var(--bg-inset)',
            color: isUrl ? 'var(--text-brand)' : 'var(--text-primary)',
          }}
        >
          {text}
        </div>

        {isLong && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="pressable mt-1.5 inline-flex items-center gap-0.5 text-[11px] font-medium"
            style={{ color: 'var(--text-brand)' }}
          >
            {expanded ? (
              <>
                收起 <ChevronUp className="h-3.5 w-3.5" />
              </>
            ) : (
              <>
                展开全文 <ChevronDown className="h-3.5 w-3.5" />
              </>
            )}
          </button>
        )}

        {renderMetaFooter()}
      </article>
    );
  }

  // ========== 6. 通用文件卡片 ==========
  if (item.fileMeta) {
    const Icon = getFileIcon(item.fileMeta.mimeType, item.fileMeta.extension);
    const downloadUrl = getDownloadUrl(item);
    const extLabel = (item.fileMeta.extension || item.fileMeta.fileName.split('.').pop() || 'FILE')
      .toUpperCase()
      .replace(/^\./, '')
      .slice(0, 6);

    return (
      <article data-item-id={item.id} className={`glass-card-lite qdrop-list-item animate-fade-up shrink-0 rounded-[20px] p-3.5 ${highlightClass}`}>
        <div className="flex items-center gap-3">
          <div
            className="flex h-11 w-11 shrink-0 flex-col items-center justify-center rounded-[14px]"
            style={{
              background: 'var(--brand-gradient-soft)',
              color: 'var(--text-brand)',
            }}
          >
            <Icon className="h-5 w-5" />
            <span className="font-mono-num mt-0.5 text-[8px] font-bold leading-none opacity-80">
              {extLabel}
            </span>
          </div>

          <div className="min-w-0 flex-1">
            <h3 className="truncate text-[14px] font-medium">{item.fileMeta.fileName}</h3>
            <div className="font-mono-num mt-0.5 flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              <span>{formatBytes(item.fileMeta.sizeBytes)}</span>
              {item.fileMeta.sha256 && (
                <>
                  <span className="opacity-40">·</span>
                  <span>{shortSha256(item.fileMeta.sha256)}</span>
                </>
              )}
            </div>
          </div>

          <a
            href={downloadUrl}
            download={item.fileMeta.fileName}
            onClick={() => triggerHaptic(10)}
            className="pressable inline-flex shrink-0 items-center gap-1 rounded-full px-3.5 py-2 text-[12px] font-semibold text-white"
            style={{
              background: 'var(--brand-gradient)',
              boxShadow: 'var(--shadow-brand)',
            }}
          >
            <Download className="h-3.5 w-3.5" />
            下载
          </a>
        </div>

        {renderMetaFooter()}
      </article>
    );
  }

  return null;
});
