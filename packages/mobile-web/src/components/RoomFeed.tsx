import type { RoomItem, TransferDirection } from '@qdrop/shared-types';
import {
  Download,
  File,
  FileText,
  Hand,
  Image as ImageIcon,
  ImageDown,
  Layers,
  Loader2,
  Package,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getPreviewUrl, getThumbnailUrl } from '../lib/api';
import {
  formatBytes,
  formatSpeed,
  isPackageItem,
  triggerHaptic,
} from '../lib/format';
import {
  BATCH_DOWNLOAD_INTERVAL_MS,
  isIOS,
  isMobileBrowser,
  isSvgItem,
  resolveBatchSaveStrategy,
  resolveListImageSrc,
  shareBatchImagesToPhotos,
  triggerFileDownload,
} from '../lib/saveImage';
import { useActiveTransfers } from '../lib/transferStore';
import type { FilterCategory } from '../types';
import { ItemCard } from './ItemCard';

interface RoomFeedProps {
  items: RoomItem[];
  readOnly: boolean;
  loading: boolean;
  highlightedItemId?: string | null;
  onDelete: (id: string) => void;
  onOpenImage: (images: RoomItem[], index: number) => void;
  onFilesDrop: (files: FileList) => void;
  onToast: (
    level: 'success' | 'error' | 'info' | 'warning',
    title: string,
    description?: string,
  ) => void;
}

const FILTERS: Array<{ key: FilterCategory; label: string; icon: typeof Layers }> = [
  { key: 'all', label: '全部', icon: Layers },
  { key: 'image', label: '图片', icon: ImageIcon },
  { key: 'file', label: '文件', icon: File },
  { key: 'package', label: '安装包', icon: Package },
  { key: 'text', label: '文本', icon: FileText },
];

function matchesFilter(item: RoomItem, filter: FilterCategory): boolean {
  if (filter === 'all') return true;
  if (filter === 'image') return item.kind === 'image';
  if (filter === 'package') return isPackageItem(item);
  if (filter === 'text') return item.kind === 'text' || item.kind === 'link';
  if (filter === 'file') {
    return (
      !isPackageItem(item) &&
      (item.kind === 'file' || item.kind === 'video' || item.kind === 'audio')
    );
  }
  return true;
}

const GALLERY_PAGE_SIZE = 36;
const LIST_PAGE_SIZE = 40;

/**
 * 判断拖拽事件是否来自操作系统外部文件。
 * 屏蔽页面内自拖拽（`internalDrag === true`，如误拖房间图片），防止桌面端误弹上传遮罩。
 */
function hasExternalFileDrag(
  dataTransfer: DataTransfer | null | undefined,
  internalDrag: boolean,
): boolean {
  if (internalDrag || !dataTransfer || !dataTransfer.types) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

const DIRECTION_LABELS: Record<TransferDirection, string> = {
  upload: '接收中',
  download: '下载中',
  install: '安装中',
  peerSend: '直发中',
  peerReceive: '接收中',
};

/** 叶子节点独立订阅 `transferStore`，高频进度帧仅重绘本横幅而不波及下方列表卡片。 */
const ActiveTransfersBanner = memo(function ActiveTransfersBanner() {
  const transfers = useActiveTransfers();
  if (transfers.length === 0) return null;

  return (
    <div
      className="mb-3 space-y-2"
      aria-label="实时传输进度"
    >
      {transfers.map((tr) => {
        const pct = Math.max(0, Math.min(100, Math.round(tr.progressPercent)));
        const label = DIRECTION_LABELS[tr.direction] || '传输中';
        return (
          <div
            key={tr.transferId}
            className="glass-card-lite animate-fade-up rounded-[18px] px-3.5 py-2.5"
            style={{ borderColor: 'var(--border-brand)' }}
          >
            <div className="flex items-center gap-2.5">
              <div
                className="flex h-7.5 w-7.5 shrink-0 items-center justify-center rounded-[10px]"
                style={{
                  background: 'var(--brand-gradient-soft)',
                  color: 'var(--text-brand)',
                }}
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[12.5px] font-semibold">
                    {tr.fileName}
                  </span>
                  <span
                    className="font-mono-num shrink-0 text-[11.5px] font-bold"
                    style={{ color: 'var(--text-brand)' }}
                  >
                    {pct}%
                  </span>
                </div>
                <div
                  className="font-mono-num mt-0.5 flex flex-wrap items-center gap-x-2 text-[10.5px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span>{label}</span>
                  {tr.totalBytes > 0 && (
                    <>
                      <span className="opacity-40">·</span>
                      <span>
                        {formatBytes(tr.bytesTransferred)} / {formatBytes(tr.totalBytes)}
                      </span>
                    </>
                  )}
                  {tr.speedBytesPerSec > 0 && (
                    <>
                      <span className="opacity-40">·</span>
                      <span style={{ color: 'var(--text-brand)' }}>
                        {formatSpeed(tr.speedBytesPerSec)}
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>
            <div
              className="mt-2 h-1 w-full overflow-hidden rounded-full"
              style={{ background: 'var(--bg-inset)' }}
            >
              <div
                className="h-full rounded-full transition-[width] duration-150"
                style={{
                  width: `${Math.max(4, pct)}%`,
                  background: 'var(--brand-gradient)',
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
});

interface LoadMoreSentinelProps {
  shown: number;
  total: number;
  onLoadMore: () => void;
}

function LoadMoreSentinel({ shown, total, onLoadMore }: LoadMoreSentinelProps) {
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;

  useEffect(() => {
    const node = sentinelRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            onLoadMoreRef.current();
            break;
          }
        }
      },
      { rootMargin: '260px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [shown, total]);

  return (
    <div ref={sentinelRef} className="flex justify-center pt-1 pb-2">
      <button
        type="button"
        onClick={() => {
          triggerHaptic(6);
          onLoadMore();
        }}
        className="pressable font-mono-num rounded-full px-3.5 py-1.5 text-[11.5px] font-medium"
        style={{
          background: 'var(--bg-inset)',
          color: 'var(--text-secondary)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        已展示 {shown} / {total}，上滑加载更多
      </button>
    </div>
  );
}

interface GalleryThumbProps {
  item: RoomItem;
  totalImageCount: number;
  readOnly: boolean;
  highlighted?: boolean;
  onOpenImage: (item: RoomItem) => void;
  onDelete: (id: string) => void;
}

/**
 * 房间画廊缩略图卡片。
 *
 * 图片源选型阈值（由 `resolveListImageSrc` 统一判定）：
 * - 小房间（总图数 <= 20）：原生位图（jpg/png/webp/gif）<= 12MB 且 <= 25MP 时直出原图，保留锐利观感与长按存原图体验；
 * - 大房间（总图数 > 20）：收紧至 <= 4MB 且 <= 12MP 以防内存峰值飙升；
 * - 缺宽高元数据时上限收紧至 3MB；其余格式（如 HEIC/AVIF/SVG 等）回退 `w=720` 高清缩略图。
 * 加载失败时在 `previewUrl` 与 `thumbnailUrl(720)` 之间单次互切兜底。
 */
const GalleryThumb = memo(function GalleryThumb({
  item,
  totalImageCount,
  readOnly,
  highlighted = false,
  onOpenImage,
  onDelete,
}: GalleryThumbProps) {
  const [fallback, setFallback] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const primarySrc = resolveListImageSrc(item, totalImageCount, 720);
  const previewSrc = getPreviewUrl(item);
  const src = fallback
    ? primarySrc === previewSrc
      ? getThumbnailUrl(item, 720)
      : previewSrc
    : primarySrc;

  useEffect(() => {
    setFallback(false);
  }, [item.id]);

  return (
    <div
      data-item-id={item.id}
      className={`glass-card-lite qdrop-list-item animate-fade-up group relative aspect-square overflow-hidden rounded-[18px] lg:aspect-[4/3] ${
        highlighted ? 'pulse-wave-item-highlight' : ''
      }`}
    >
      <button
        type="button"
        onClick={() => onOpenImage(item)}
        className="block h-full w-full"
        aria-label={`预览 ${item.fileMeta?.fileName || '图片'}`}
      >
        <img
          src={src}
          alt={item.fileMeta?.fileName || '图片'}
          decoding="async"
          onError={() => {
            if (!fallback) setFallback(true);
          }}
          style={{ WebkitTouchCallout: 'default', WebkitUserSelect: 'auto', userSelect: 'auto' }}
          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.04]"
        />
        <div
          className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between px-2.5 pt-6 pb-2 text-white"
          style={{
            background: 'linear-gradient(to top, rgba(6, 12, 24, 0.62) 0%, transparent 100%)',
          }}
        >
          <span className="truncate text-[10.5px] font-medium">
            {item.fileMeta ? formatBytes(item.fileMeta.sizeBytes) : ''}
          </span>
        </div>
      </button>

      {!readOnly && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (!confirmDel) {
              triggerHaptic(8);
              setConfirmDel(true);
              window.setTimeout(() => setConfirmDel(false), 2600);
              return;
            }
            triggerHaptic(16);
            onDelete(item.id);
          }}
          aria-label="删除图片"
          className="pressable absolute top-2 right-2 flex h-7 items-center gap-0.5 rounded-full px-2 text-white backdrop-blur-md"
          style={{
            background: confirmDel ? 'rgba(223, 43, 86, 0.88)' : 'rgba(9, 18, 32, 0.48)',
          }}
        >
          <Trash2 className="h-3 w-3" />
          {confirmDel && <span className="text-[10px] font-semibold">删</span>}
        </button>
      )}
    </div>
  );
});

export function RoomFeed({
  items,
  readOnly,
  loading,
  highlightedItemId = null,
  onDelete,
  onOpenImage,
  onFilesDrop,
  onToast,
}: RoomFeedProps) {
  const [filter, setFilter] = useState<FilterCategory>('all');
  const [galleryLimit, setGalleryLimit] = useState(GALLERY_PAGE_SIZE);
  const [listLimit, setListLimit] = useState(LIST_PAGE_SIZE);
  const [dragging, setDragging] = useState(false);
  const [batchSaveProgress, setBatchSaveProgress] = useState<{
    mode: 'download' | 'share';
    current: number;
    total: number;
  } | null>(null);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const internalDragRef = useRef(false);
  const dragResetTimerRef = useRef<number | null>(null);
  const batchTimerRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);

  const isIosDevice = useMemo(() => isIOS(), []);
  const isMobile = useMemo(() => isMobileBrowser(), []);

  // 桌面端屏蔽页面内元素自拖拽（如误拖房间图片）；移动端本就不挂载拖放上传监听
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
      // 防御拖拽源节点被卸载导致漏发 dragend：按键已松开且鼠标移动时必然不再处于内部拖拽中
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
      // 延迟到当前事件分发结束后再复位，确保组件 onDrop 同步读取到 internalDragRef
      dragResetTimerRef.current = window.setTimeout(() => {
        dragResetTimerRef.current = null;
        internalDragRef.current = false;
      }, 0);
    };

    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('pointermove', handlePointerMove, true);
    // dragstart 使用冒泡阶段，以便准确识别 React onDragStart 的 e.defaultPrevented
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

  // 切换筛选时重置窗口化数量
  useEffect(() => {
    setGalleryLimit(GALLERY_PAGE_SIZE);
    setListLimit(LIST_PAGE_SIZE);
  }, [filter]);

  // 清空房间时重置窗口化数量回初始上限
  useEffect(() => {
    if (items.length === 0) {
      setGalleryLimit(GALLERY_PAGE_SIZE);
      setListLimit(LIST_PAGE_SIZE);
    }
  }, [items.length]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (batchTimerRef.current !== null) {
        window.clearTimeout(batchTimerRef.current);
        batchTimerRef.current = null;
      }
    };
  }, []);

  const counts = useMemo(() => {
    const map: Record<FilterCategory, number> = {
      all: items.length,
      image: 0,
      file: 0,
      package: 0,
      text: 0,
    };
    for (const item of items) {
      if (item.kind === 'image') map.image += 1;
      else if (isPackageItem(item)) map.package += 1;
      else if (item.kind === 'text' || item.kind === 'link') map.text += 1;
      else map.file += 1;
    }
    return map;
  }, [items]);

  const filteredItems = useMemo(
    () => items.filter((item) => matchesFilter(item, filter)),
    [items, filter],
  );

  const allImages = useMemo(
    () => items.filter((item) => item.kind === 'image' && Boolean(item.fileMeta)),
    [items],
  );
  const allImagesRef = useRef<RoomItem[]>(allImages);
  allImagesRef.current = allImages;

  const handleOpenGalleryImage = useCallback(
    (target: RoomItem) => {
      const list = allImagesRef.current;
      const idx = list.findIndex((a) => a.id === target.id);
      onOpenImage(list, Math.max(0, idx));
    },
    [onOpenImage],
  );

  const handleLoadMoreGallery = useCallback(() => {
    setGalleryLimit((prev) => prev + GALLERY_PAGE_SIZE);
  }, []);

  const handleLoadMoreList = useCallback(() => {
    setListLimit((prev) => prev + LIST_PAGE_SIZE);
  }, []);

  const nonImageItems = useMemo(
    () => filteredItems.filter((item) => !(item.kind === 'image' && Boolean(item.fileMeta))),
    [filteredItems],
  );

  const filteredImages = useMemo(
    () => filteredItems.filter((item) => item.kind === 'image' && Boolean(item.fileMeta)),
    [filteredItems],
  );

  const batchStrategy = useMemo(
    () => resolveBatchSaveStrategy(filteredImages),
    [filteredImages],
  );

  const showGallerySection =
    (filter === 'image' && filteredImages.length > 0) ||
    (filter === 'all' && filteredImages.length >= 2);

  const visibleGalleryImages = useMemo(
    () => filteredImages.slice(0, galleryLimit),
    [filteredImages, galleryLimit],
  );

  const visibleNonImageItems = useMemo(
    () => (filter === 'all' ? nonImageItems.slice(0, listLimit) : []),
    [filter, nonImageItems, listLimit],
  );

  const visibleFlatItems = useMemo(
    () => filteredItems.slice(0, listLimit),
    [filteredItems, listLimit],
  );

  useEffect(() => {
    if (!highlightedItemId) return;
    const existsInItems = items.some((item) => item.id === highlightedItemId);
    if (!existsInItems) return;

    const existsInFiltered = filteredItems.some((item) => item.id === highlightedItemId);
    if (!existsInFiltered && filter !== 'all') {
      setFilter('all');
      return;
    }

    // 若目标条目在窗口之外，自动扩容窗口以便高亮并滚动定位
    if (showGallerySection) {
      const imgIdx = filteredImages.findIndex((item) => item.id === highlightedItemId);
      if (imgIdx >= galleryLimit) {
        setGalleryLimit(imgIdx + GALLERY_PAGE_SIZE);
        return;
      }
      if (filter === 'all') {
        const nonImgIdx = nonImageItems.findIndex((item) => item.id === highlightedItemId);
        if (nonImgIdx >= listLimit) {
          setListLimit(nonImgIdx + LIST_PAGE_SIZE);
          return;
        }
      }
    } else {
      const flatIdx = filteredItems.findIndex((item) => item.id === highlightedItemId);
      if (flatIdx >= listLimit) {
        setListLimit(flatIdx + LIST_PAGE_SIZE);
        return;
      }
    }

    const timer = window.setTimeout(() => {
      const container = feedRef.current;
      if (!container) return;
      const nodes = container.querySelectorAll<HTMLElement>('[data-item-id]');
      for (const node of nodes) {
        if (node.getAttribute('data-item-id') === highlightedItemId) {
          node.scrollIntoView({ behavior: 'smooth', block: 'center' });
          break;
        }
      }
    }, 60);

    return () => window.clearTimeout(timer);
  }, [
    highlightedItemId,
    items,
    filteredItems,
    filteredImages,
    nonImageItems,
    showGallerySection,
    galleryLimit,
    listLimit,
    filter,
  ]);

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (isMobile || readOnly) return;
    if (!hasExternalFileDrag(e.dataTransfer, internalDragRef.current)) {
      if (dragging) setDragging(false);
      return;
    }
    e.preventDefault();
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
    if (readOnly || !hasExternalFileDrag(e.dataTransfer, wasInternal)) {
      if (wasInternal) e.preventDefault();
      return;
    }
    e.preventDefault();
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onFilesDrop(e.dataTransfer.files);
    }
  };

  /**
   * 桌面端批量下载按 `BATCH_DOWNLOAD_INTERVAL_MS`（320ms）节流逐张触发，
   * 降低浏览器同时拦截多个连续下载提示的概率；组件卸载时通过 `unmountedRef` 立即中止后续排队。
   */
  const runThrottledBatchDownload = useCallback(
    (targets: RoomItem[]) => {
      if (targets.length === 0) return;
      const total = targets.length;
      if (total > 1) {
        onToast(
          'info',
          `正在依次保存 ${total} 张原图…`,
          '请保持当前页面打开',
        );
      }

      let index = 0;
      const runNext = () => {
        if (unmountedRef.current) return;
        try {
          const item = targets[index];
          setBatchSaveProgress({ mode: 'download', current: index + 1, total });
          triggerFileDownload(item);
          index += 1;

          if (index < total) {
            batchTimerRef.current = window.setTimeout(runNext, BATCH_DOWNLOAD_INTERVAL_MS);
          } else {
            batchTimerRef.current = window.setTimeout(() => {
              batchTimerRef.current = null;
              if (!unmountedRef.current) {
                setBatchSaveProgress(null);
                triggerHaptic(12);
                onToast('info', `已发起保存 ${total} 张`);
              }
            }, BATCH_DOWNLOAD_INTERVAL_MS);
          }
        } catch {
          batchTimerRef.current = null;
          if (!unmountedRef.current) {
            setBatchSaveProgress(null);
            onToast('error', '批量保存中断，请重试');
          }
        }
      };

      runNext();
    },
    [onToast],
  );

  const openLightboxGuide = useCallback(
    (targets: RoomItem[]) => {
      const list = allImagesRef.current;
      const firstTarget = targets.find((item) => !isSvgItem(item)) || targets[0];
      const idx = list.findIndex((a) => a.id === firstTarget.id);
      onOpenImage(list, Math.max(0, idx));
      onToast(
        'info',
        isIosDevice
          ? '左右滑动并长按图片，选「存储到“照片”」'
          : '左右滑动并长按图片，选「下载图片」即可存入相册',
      );
    },
    [isIosDevice, onOpenImage, onToast],
  );

  const handleSaveAllImages = useCallback(async () => {
    if (batchSaveProgress !== null) return;
    const targets = filteredImages.slice();
    if (targets.length === 0) return;

    triggerHaptic(10);
    const strategy = resolveBatchSaveStrategy(targets);

    if (strategy === 'open-lightbox-guide') {
      openLightboxGuide(targets);
      return;
    }

    if (strategy === 'native-share') {
      const rasterTargets = targets.filter((item) => !isSvgItem(item));
      setBatchSaveProgress({ mode: 'share', current: 1, total: rasterTargets.length });
      let res: Awaited<ReturnType<typeof shareBatchImagesToPhotos>>;
      try {
        res = await shareBatchImagesToPhotos(rasterTargets, (current, total) => {
          if (!unmountedRef.current) {
            setBatchSaveProgress({ mode: 'share', current, total });
          }
        });
      } catch {
        res = { action: 'fallback-guide' };
      } finally {
        if (!unmountedRef.current) {
          setBatchSaveProgress(null);
        }
      }
      if (unmountedRef.current) return;

      if (res.action === 'shared') {
        triggerHaptic(12);
        onToast('success', `已完成 ${rasterTargets.length} 张图片的保存或分享`);
      } else if (res.action === 'fallback-guide') {
        openLightboxGuide(rasterTargets.length > 0 ? rasterTargets : targets);
      }
      return;
    }

    runThrottledBatchDownload(targets);
  }, [batchSaveProgress, filteredImages, onToast, openLightboxGuide, runThrottledBatchDownload]);

  return (
    <div
      ref={feedRef}
      className="mx-auto flex w-full min-w-0 max-w-[680px] flex-1 flex-col overflow-x-clip px-4 pb-[calc(6.5rem+env(safe-area-inset-bottom,0px))] lg:mx-0 lg:min-h-[calc(100dvh-176px)] lg:max-w-none lg:overflow-x-visible lg:px-0 lg:pb-8"
      onDragOver={isMobile ? undefined : handleDragOver}
      onDragLeave={isMobile ? undefined : handleDragLeave}
      onDrop={isMobile ? undefined : handleDrop}
    >
      {/* 拖拽投送微光提示（仅桌面端浏览器访问时启用，移动端完全屏蔽） */}
      {!isMobile && dragging && !readOnly && (
        <div
          className="pointer-events-none fixed inset-4 z-40 flex flex-col items-center justify-center rounded-[28px] border-2 border-dashed text-center"
          style={{
            borderColor: 'var(--brand-cyan)',
            background: 'var(--bg-surface-hover)',
            backdropFilter: 'blur(18px)',
          }}
        >
          <UploadCloud className="h-10 w-10" style={{ color: 'var(--brand-cyan)' }} />
          <p className="mt-2 text-[16px] font-semibold">松开即可轻快投送到房间</p>
        </div>
      )}

      {/* 分类筛选芯片 */}
      <div className="mb-3 flex min-w-0 items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <div
            className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto py-0.5 pr-3 sm:gap-1.5 sm:pr-5"
            style={{
              maskImage: 'linear-gradient(to right, #000 0%, #000 calc(100% - 14px), transparent 100%)',
              WebkitMaskImage: 'linear-gradient(to right, #000 0%, #000 calc(100% - 14px), transparent 100%)',
            }}
          >
            {FILTERS.map((f) => {
              const Icon = f.icon;
              const active = filter === f.key;
              const count = counts[f.key];
              return (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => {
                    triggerHaptic(6);
                    setFilter(f.key);
                  }}
                  className="pressable inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1.5 text-[11.5px] font-medium sm:px-3 sm:text-[12px]"
                  style={{
                    background: active ? 'var(--brand-gradient-soft)' : 'var(--bg-surface)',
                    color: active ? 'var(--text-brand)' : 'var(--text-secondary)',
                    border: active ? '1px solid var(--border-brand)' : '1px solid var(--border-subtle)',
                  }}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{f.label}</span>
                  {count > 0 && (
                    <span className="font-mono-num text-[10.5px] opacity-75">{count}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 独立订阅 WS 高频传输进度横幅，不触发 RoomFeed 与卡片重绘 */}
      <ActiveTransfersBanner />

      {/* 加载态 */}
      {loading && items.length === 0 ? (
        <div className="space-y-3 pt-2">
          {[1, 2, 3].map((k) => (
            <div
              key={k}
              className="glass-card h-24 animate-pulse rounded-[20px]"
            />
          ))}
        </div>
      ) : filteredItems.length === 0 ? (
        /* 轻盈空状态 */
        <div className="glass-card animate-fade-up mt-4 flex flex-col items-center justify-center rounded-[26px] px-6 py-12 text-center">
          <div
            className="mb-4 flex h-14 w-14 items-center justify-center rounded-[20px]"
            style={{
              background: 'var(--brand-gradient-soft)',
              color: 'var(--text-brand)',
            }}
          >
            <UploadCloud className="h-7 w-7" />
          </div>
          <h3 className="text-[17px] font-semibold tracking-tight">
            {filter === 'all' ? '房间还是空的，轻轻拖点内容进来' : '当前分类暂无内容'}
          </h3>
          <p
            className="mt-1.5 max-w-[300px] text-[13px] leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            {readOnly ? (
              '当前房间为只读模式，等待电脑端投送文件或文字。'
            ) : (
              <>
                <span className="lg:hidden">点击下方「相册 / 拍照 / 文件 / 发文字」即可实时同步到电脑。</span>
                <span className="hidden lg:inline">拖拽文件到左侧投送区，或直接按 Ctrl+V 粘贴图片、文件与文字。</span>
              </>
            )}
          </p>
        </div>
      ) : showGallerySection ? (
        <div className="flex flex-col gap-3">
          {/* 多图画廊宫格直看 */}
          <section className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
              <span className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
                <ImageIcon className="h-3.5 w-3.5" style={{ color: 'var(--text-brand)' }} />
                图片画廊 · {filteredImages.length} 张（轻触大图预览）
              </span>
              {filteredImages.length > 1 && (
                <button
                  type="button"
                  onClick={() => void handleSaveAllImages()}
                  disabled={batchSaveProgress !== null}
                  className="pressable inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold disabled:opacity-70"
                  style={{
                    color: 'var(--text-brand)',
                    background: 'var(--brand-gradient-soft)',
                    border: '1px solid var(--border-brand)',
                  }}
                >
                  {batchSaveProgress !== null ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin" />
                      <span>
                        {batchSaveProgress.mode === 'share' ? '准备中' : '保存中'}{' '}
                        {batchSaveProgress.current}/{batchSaveProgress.total}
                      </span>
                    </>
                  ) : batchStrategy === 'native-share' ? (
                    <>
                      <ImageDown className="h-3 w-3" />
                      <span>存全部到相册</span>
                    </>
                  ) : batchStrategy === 'open-lightbox-guide' ? (
                    <>
                      <Hand className="h-3 w-3" />
                      <span>长按存相册</span>
                    </>
                  ) : (
                    <>
                      <Download className="h-3 w-3" />
                      <span>存全部原图</span>
                    </>
                  )}
                </button>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-2 lg:gap-3">
              {visibleGalleryImages.map((img) => (
                <GalleryThumb
                  key={img.id}
                  item={img}
                  totalImageCount={allImages.length}
                  readOnly={readOnly}
                  highlighted={highlightedItemId === img.id}
                  onDelete={onDelete}
                  onOpenImage={handleOpenGalleryImage}
                />
              ))}
            </div>

            {visibleGalleryImages.length < filteredImages.length && (
              <LoadMoreSentinel
                shown={visibleGalleryImages.length}
                total={filteredImages.length}
                onLoadMore={handleLoadMoreGallery}
              />
            )}
          </section>

          {/* 其余条目流 */}
          {filter === 'all' &&
            visibleNonImageItems.map((item) => (
              <ItemCard
                key={item.id}
                item={item}
                readOnly={readOnly}
                highlighted={highlightedItemId === item.id}
                totalImageCount={allImages.length}
                onDelete={onDelete}
                onToast={onToast}
              />
            ))}

          {filter === 'all' && visibleNonImageItems.length < nonImageItems.length && (
            <LoadMoreSentinel
              shown={visibleNonImageItems.length}
              total={nonImageItems.length}
              onLoadMore={handleLoadMoreList}
            />
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {visibleFlatItems.map((item) => (
            <ItemCard
              key={item.id}
              item={item}
              readOnly={readOnly}
              highlighted={highlightedItemId === item.id}
              totalImageCount={allImages.length}
              onDelete={onDelete}
              onToast={onToast}
              onOpenImage={item.kind === 'image' ? handleOpenGalleryImage : undefined}
            />
          ))}

          {visibleFlatItems.length < filteredItems.length && (
            <LoadMoreSentinel
              shown={visibleFlatItems.length}
              total={filteredItems.length}
              onLoadMore={handleLoadMoreList}
            />
          )}
        </div>
      )}
    </div>
  );
}
