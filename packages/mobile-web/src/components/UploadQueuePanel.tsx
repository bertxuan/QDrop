import { AlertTriangle, CheckCircle2, Loader2, RotateCcw, X } from 'lucide-react';
import { formatBytes, formatEta, formatSpeed } from '../lib/format';
import type { UploadTask } from '../types';

interface UploadQueuePanelProps {
  tasks: UploadTask[];
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onRetryAllFailed: () => void;
  onDismiss: (id: string) => void;
  onClearFailed: () => void;
}

/**
 * 将真实上传速度（bytes/s）连续映射为波浪周期与柔和振幅：
 * 高速时轻快涌动，低速/启动时舒缓荡漾。
 */
function computeWaveDynamics(speedBytesPerSec: number, isQueued: boolean): {
  backDurationSec: number;
  frontDurationSec: number;
  amplitudePx: number;
  intensity: number;
} {
  if (isQueued || !Number.isFinite(speedBytesPerSec) || speedBytesPerSec <= 0) {
    return {
      backDurationSec: 5.4,
      frontDurationSec: 3.9,
      amplitudePx: 5,
      intensity: 0.12,
    };
  }
  const mbPerSec = speedBytesPerSec / (1024 * 1024);
  // 0.2 MB/s -> 0, 25 MB/s -> 1（对数平滑，避免局域网瞬时波动跳变）
  const normalized = Math.max(0, Math.min(1, Math.log1p(mbPerSec * 1.4) / Math.log1p(36)));
  return {
    backDurationSec: Number((4.8 - normalized * 2.55).toFixed(2)),
    frontDurationSec: Number((3.45 - normalized * 1.9).toFixed(2)),
    amplitudePx: Number((5 + normalized * 6.5).toFixed(1)),
    intensity: normalized,
  };
}

interface LiquidWaveLayerProps {
  percent: number;
  speedBytesPerSec: number;
  isQueued: boolean;
}

function LiquidWaveLayer({ percent, speedBytesPerSec, isQueued }: LiquidWaveLayerProps) {
  const level = isQueued ? 10 : Math.max(6, Math.min(100, percent));
  const wave = computeWaveDynamics(speedBytesPerSec, isQueued);
  const waveHeight = wave.amplitudePx * 2 + 2;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
    >
      {/* 随水位实时升高的双层半透明青蓝流体容器 */}
      <div
        className="absolute inset-x-0 bottom-0 transition-[height] duration-200 ease-out"
        style={{ height: `${level}%` }}
      >
        {/* 后层波浪（天蓝深层） */}
        <svg
          viewBox="0 0 1200 28"
          preserveAspectRatio="none"
          className="liquid-wave-track absolute left-0 w-[200%]"
          style={{
            top: `-${waveHeight - 1}px`,
            height: `${waveHeight}px`,
            animationDuration: `${wave.backDurationSec}s`,
            animationDirection: 'reverse',
            opacity: 0.42 + wave.intensity * 0.2,
          }}
        >
          <path
            d="M0,14 C100,2 200,26 300,14 C400,2 500,26 600,14 C700,2 800,26 900,14 C1000,2 1100,26 1200,14 L1200,28 L0,28 Z"
            fill="rgba(13, 110, 255, 0.38)"
          />
        </svg>

        {/* 前层波浪（青碧高光层） */}
        <svg
          viewBox="0 0 1200 28"
          preserveAspectRatio="none"
          className="liquid-wave-track absolute left-0 w-[200%]"
          style={{
            top: `-${Math.max(4, waveHeight - 3)}px`,
            height: `${waveHeight}px`,
            animationDuration: `${wave.frontDurationSec}s`,
            opacity: 0.65 + wave.intensity * 0.25,
          }}
        >
          <path
            d="M0,16 C120,28 180,2 300,16 C420,28 480,2 600,16 C720,28 780,2 900,16 C1020,28 1080,2 1200,16 L1200,28 L0,28 Z"
            fill="rgba(0, 229, 212, 0.34)"
          />
          <path
            d="M0,16 C120,28 180,2 300,16 C420,28 480,2 600,16 C720,28 780,2 900,16 C1020,28 1080,2 1200,16"
            fill="none"
            stroke="rgba(165, 243, 252, 0.65)"
            strokeWidth="1.5"
          />
        </svg>

        {/* 液体本体渐变填充 */}
        <div
          className="h-full w-full"
          style={{
            background:
              'linear-gradient(180deg, rgba(0, 229, 212, 0.24) 0%, rgba(13, 110, 255, 0.20) 100%)',
          }}
        />
      </div>

      {/* 底部极细流光边，确保 1%-5% 起步也有清晰反馈 */}
      <div
        className="absolute bottom-0 left-0 h-[2px] transition-[width] duration-150"
        style={{
          width: `${isQueued ? 8 : Math.max(4, percent)}%`,
          background: 'var(--brand-gradient)',
          opacity: 0.85,
        }}
      />
    </div>
  );
}

export function UploadQueuePanel({
  tasks,
  onCancel,
  onRetry,
  onRetryAllFailed,
  onDismiss,
  onClearFailed,
}: UploadQueuePanelProps) {
  if (tasks.length === 0) return null;

  const failedTasks = tasks.filter((t) => t.status === 'failed');
  const activeOrDone = tasks.filter((t) => t.status !== 'failed');

  return (
    <section
      className="mx-auto mb-3 w-full min-w-0 max-w-[680px] space-y-2 px-4 lg:mx-0 lg:max-w-none lg:px-0"
      aria-label="上传队列"
    >
      {/* 失败任务常驻队列顶部红条（绝不自动刷新抹掉结果） */}
      {failedTasks.length > 0 && (
        <div
          className="animate-fade-up sticky top-[76px] z-20 overflow-hidden rounded-[18px]"
          style={{
            background: 'var(--bg-surface-solid)',
            border: '1px solid rgba(251, 97, 127, 0.34)',
            boxShadow: '0 8px 24px -8px rgba(223, 43, 86, 0.25)',
          }}
        >
          <div
            className="flex items-center justify-between gap-2 px-3.5 py-2.5"
            style={{ background: 'var(--status-danger-bg)' }}
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertTriangle
                className="h-4 w-4 shrink-0"
                style={{ color: 'var(--status-danger)' }}
              />
              <span
                className="truncate text-[13px] font-semibold"
                style={{ color: 'var(--status-danger)' }}
              >
                {failedTasks.length} 个文件上传失败
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {failedTasks.length > 1 && (
                <button
                  type="button"
                  onClick={onRetryAllFailed}
                  className="pressable inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[11px] font-semibold text-white"
                  style={{ background: 'var(--status-danger)' }}
                >
                  <RotateCcw className="h-3 w-3 shrink-0" />
                  全部重试
                </button>
              )}
              <button
                type="button"
                onClick={onClearFailed}
                aria-label={failedTasks.length > 1 ? '清除全部失败提示' : '关闭失败提示'}
                className={`pressable inline-flex h-7 shrink-0 items-center justify-center whitespace-nowrap rounded-full text-[11px] font-semibold ${
                  failedTasks.length > 1 ? 'gap-1 px-2.5' : 'w-7'
                }`}
                style={{
                  background: 'var(--bg-surface)',
                  color: 'var(--text-secondary)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <X className="h-3.5 w-3.5 shrink-0" />
                {failedTasks.length > 1 && <span>清除</span>}
              </button>
            </div>
          </div>

          <div
            className="max-h-[42vh] divide-y overflow-y-auto overscroll-contain"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            {failedTasks.map((task) => (
              <div
                key={task.id}
                className="flex items-center gap-2.5 px-3.5 py-2.5"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium">
                    {task.fileName}
                  </div>
                  <div
                    className="mt-0.5 truncate text-[11px]"
                    style={{ color: 'var(--status-danger)' }}
                  >
                    {task.error || '上传失败，请检查网络'} · {formatBytes(task.sizeBytes)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onRetry(task.id)}
                  className="pressable inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[11px] font-semibold"
                  style={{
                    background: 'var(--status-danger-bg)',
                    color: 'var(--status-danger)',
                  }}
                >
                  <RotateCcw className="h-3 w-3 shrink-0" />
                  重试
                </button>
                <button
                  type="button"
                  onClick={() => onDismiss(task.id)}
                  aria-label={`移除 ${task.fileName}`}
                  className="pressable flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
                  style={{
                    background: 'var(--bg-inset)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 活跃 / 排队 / 刚完成 / 已取消（上传中升级为双层液态波浪背景填充） */}
      {activeOrDone.map((task) => {
        const isUploading = task.status === 'uploading';
        const isQueued = task.status === 'queued';
        const isDone = task.status === 'completed';
        const isCancelled = task.status === 'cancelled';

        return (
          <div
            key={task.id}
            className="glass-card animate-fade-up relative overflow-hidden rounded-[18px] px-3.5 py-3.5"
            style={{
              borderColor: isUploading
                ? 'var(--border-brand)'
                : isDone
                  ? 'rgba(34, 197, 158, 0.34)'
                  : 'var(--border-subtle)',
            }}
          >
            {(isUploading || isQueued) && (
              <LiquidWaveLayer
                percent={task.progressPercent}
                speedBytesPerSec={task.speedBytesPerSec}
                isQueued={isQueued}
              />
            )}

            <div className="relative z-10 flex items-center gap-2.5">
              <div
                className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-[12px] backdrop-blur-sm"
                style={{
                  background: isDone
                    ? 'var(--status-success-bg)'
                    : isCancelled
                      ? 'var(--bg-inset)'
                      : 'var(--brand-gradient-soft)',
                  color: isDone
                    ? 'var(--status-success)'
                    : isCancelled
                      ? 'var(--text-tertiary)'
                      : 'var(--text-brand)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                {isDone ? (
                  <CheckCircle2 className="h-4 w-4" />
                ) : isUploading ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : isQueued ? (
                  <span
                    className="animate-breathe h-2 w-2 rounded-full"
                    style={{ background: 'var(--brand-cyan)' }}
                  />
                ) : (
                  <X className="h-4 w-4" />
                )}
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[13px] font-semibold">
                    {task.fileName}
                  </span>
                  <span
                    className="font-mono-num shrink-0 text-[12px] font-bold"
                    style={{ color: isDone ? 'var(--status-success)' : 'var(--text-brand)' }}
                  >
                    {isDone
                      ? '已完成'
                      : isCancelled
                        ? '已取消'
                        : isQueued
                          ? '排队中'
                          : `${task.progressPercent}%`}
                  </span>
                </div>

                <div
                  className="font-mono-num mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span>
                    {formatBytes(isDone ? task.sizeBytes : task.loadedBytes)} /{' '}
                    {formatBytes(task.sizeBytes)}
                  </span>
                  {isUploading && (
                    <>
                      <span className="opacity-40">·</span>
                      <span style={{ color: 'var(--text-brand)' }}>
                        {formatSpeed(task.speedBytesPerSec)}
                      </span>
                      <span className="opacity-40">·</span>
                      <span>剩余 {formatEta(task.etaSecs)}</span>
                    </>
                  )}
                </div>
              </div>

              {(isUploading || isQueued) && (
                <button
                  type="button"
                  onClick={() => onCancel(task.id)}
                  aria-label={`取消上传 ${task.fileName}`}
                  className="pressable flex h-7 w-7 shrink-0 items-center justify-center rounded-full backdrop-blur-sm"
                  style={{
                    background: 'var(--bg-inset)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}

              {isCancelled && (
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onRetry(task.id)}
                    className="pressable rounded-full px-2 py-1 text-[11px] font-medium"
                    style={{
                      background: 'var(--brand-gradient-soft)',
                      color: 'var(--text-brand)',
                    }}
                  >
                    重传
                  </button>
                  <button
                    type="button"
                    onClick={() => onDismiss(task.id)}
                    aria-label="关闭"
                    className="pressable flex h-7 w-7 items-center justify-center rounded-full"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}
