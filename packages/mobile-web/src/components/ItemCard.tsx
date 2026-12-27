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
  Link2,
  Package,
  Trash2,
} from 'lucide-react';
import { memo, useState } from 'react';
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

interface ItemCardProps {
  item: RoomItem;
  readOnly: boolean;
  highlighted?: boolean;
  onDelete: (id: string) => void;
  onToast: (level: 'success' | 'error' | 'info' | 'warning', title: string) => void;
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
  onDelete,
  onToast,
  onOpenImage,
}: ItemCardProps) {
  const [copiedKey, setCopiedKey] = useState<'text' | 'sha' | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [imgFallback, setImgFallback] = useState(false);
  const highlightClass = highlighted ? 'pulse-wave-item-highlight' : '';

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

  // ========== 1. DevDrop 安装包专属卡片 ==========
  if (isPkg && item.fileMeta) {
    const pkgKind = getPackageKind(item);
    const meta = item.fileMeta.packageMeta;
    const badge = getPackageBadgeInfo(pkgKind, meta?.targetPlatform);
    const sha = item.fileMeta.sha256;
    const downloadUrl = getDownloadUrl(item);

    return (
      <article data-item-id={item.id} className={`glass-card-lite qdrop-list-item animate-fade-up rounded-[20px] p-3.5 ${highlightClass}`}>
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
              {meta?.versionName && (
                <span
                  className="font-mono-num rounded-full px-2 py-0.5 text-[10px] font-semibold"
                  style={{ background: 'var(--bg-inset)', color: 'var(--text-secondary)' }}
                >
                  v{meta.versionName}
                  {meta.versionCode ? ` (${meta.versionCode})` : ''}
                </span>
              )}
            </div>

            <h3 className="mt-1.5 truncate text-[14px] font-semibold">
              {meta?.appName || item.title || item.fileMeta.fileName}
            </h3>

            {meta?.packageName && (
              <p
                className="font-mono-num mt-0.5 truncate text-[11px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {meta.packageName}
              </p>
            )}

            <div
              className="font-mono-num mt-1 flex min-w-0 flex-nowrap items-center gap-1.5 text-[11px]"
              style={{ color: 'var(--text-tertiary)' }}
            >
              <span className="min-w-0 truncate" title={item.fileMeta.fileName}>
                {item.fileMeta.fileName}
              </span>
              <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                <span className="opacity-40">·</span>
                <span>{formatBytes(item.fileMeta.sizeBytes)}</span>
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
    const thumbSrc = imgFallback ? getPreviewUrl(item) : getThumbnailUrl(item, 480);
    const downloadUrl = getDownloadUrl(item);

    return (
      <article data-item-id={item.id} className={`glass-card-lite qdrop-list-item animate-fade-up overflow-hidden rounded-[20px] ${highlightClass}`}>
        <button
          type="button"
          onClick={() => onOpenImage?.(item)}
          className="block w-full text-left"
        >
          <div className="relative aspect-[16/10] w-full overflow-hidden" style={{ background: 'var(--bg-inset)' }}>
            <img
              src={thumbSrc}
              alt={item.fileMeta.fileName}
              loading="lazy"
              decoding="async"
              onError={() => setImgFallback(true)}
              className="h-full w-full object-cover transition-transform duration-300 hover:scale-[1.03]"
            />
          </div>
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
              原图
            </a>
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
      <article data-item-id={item.id} className={`glass-card-lite qdrop-list-item animate-fade-up overflow-hidden rounded-[20px] ${highlightClass}`}>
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
      <article data-item-id={item.id} className={`glass-card-lite qdrop-list-item animate-fade-up rounded-[20px] p-3.5 ${highlightClass}`}>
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
      <article data-item-id={item.id} className={`glass-card-lite qdrop-list-item animate-fade-up rounded-[20px] p-3.5 ${highlightClass}`}>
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
      <article data-item-id={item.id} className={`glass-card-lite qdrop-list-item animate-fade-up rounded-[20px] p-3.5 ${highlightClass}`}>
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
