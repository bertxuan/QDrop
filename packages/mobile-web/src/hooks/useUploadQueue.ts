import type { RoomItem } from '@qdrop/shared-types';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiRequestError, uploadFileWithXhr, type XhrUploadHandle } from '../lib/api';
import type { UploadTask } from '../types';

export interface UseUploadQueueOptions {
  clientId: string;
  deviceName: string;
  onItemsUploaded: (items: RoomItem[]) => void;
  onPinRequired: () => void;
  onToast: (level: 'success' | 'error' | 'warning' | 'info', title: string, description?: string) => void;
}

const SMALL_FILE_THRESHOLD_BYTES = 5 * 1024 * 1024;
const MAX_CONCURRENT_SMALL = 3;
const MAX_CONCURRENT_LARGE = 2;
const COMPLETED_AUTO_REMOVE_MS = 2800;
const MAX_FAILED_TASKS = 5;

function upsertFailedTask(
  prev: UploadTask[],
  taskId: string,
  errorMessage: string,
): UploadTask[] {
  const target = prev.find((t) => t.id === taskId);
  if (!target) return prev;

  const updated: UploadTask = {
    ...target,
    status: 'failed',
    speedBytesPerSec: 0,
    etaSecs: null,
    error: errorMessage,
  };

  // 将最新失败条置顶，并对同 fileName + sizeBytes 的旧 failed 历史去重，最多保留最近 MAX_FAILED_TASKS 条
  const next: UploadTask[] = [updated];
  let keptFailedCount = 1;

  for (const t of prev) {
    if (t.id === taskId) continue;
    if (t.status === 'failed') {
      if (t.fileName === updated.fileName && t.sizeBytes === updated.sizeBytes) {
        continue;
      }
      if (keptFailedCount >= MAX_FAILED_TASKS) {
        continue;
      }
      keptFailedCount += 1;
    }
    next.push(t);
  }

  return next;
}

function makeTaskId(): string {
  return `upl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function useUploadQueue({
  clientId,
  deviceName,
  onItemsUploaded,
  onPinRequired,
  onToast,
}: UseUploadQueueOptions) {
  const [tasks, setTasks] = useState<UploadTask[]>([]);
  const handlesRef = useRef<Map<string, XhrUploadHandle>>(new Map());
  const tasksRef = useRef<UploadTask[]>([]);
  const runningRef = useRef<Set<string>>(new Set());
  const deviceNameRef = useRef<string>(deviceName);
  const callbacksRef = useRef({ onItemsUploaded, onPinRequired, onToast });
  const removeTimersRef = useRef<Map<string, number>>(new Map());
  const pumpQueueRef = useRef<() => void>(() => {});
  const pumpTimerRef = useRef<number | null>(null);
  const disposedRef = useRef<boolean>(false);

  deviceNameRef.current = deviceName;
  callbacksRef.current = { onItemsUploaded, onPinRequired, onToast };

  const applyTasks = useCallback((updater: (prev: UploadTask[]) => UploadTask[]) => {
    const next = updater(tasksRef.current);
    if (next === tasksRef.current) return;
    tasksRef.current = next;
    setTasks(next);
  }, []);

  const schedulePump = useCallback(() => {
    if (pumpTimerRef.current !== null) return;
    pumpTimerRef.current = window.setTimeout(() => {
      pumpTimerRef.current = null;
      if (!disposedRef.current) {
        pumpQueueRef.current();
      }
    }, 0);
  }, []);

  const scheduleAutoClear = useCallback((taskId: string) => {
    const existing = removeTimersRef.current.get(taskId);
    if (existing !== undefined) {
      window.clearTimeout(existing);
    }
    const timer = window.setTimeout(() => {
      removeTimersRef.current.delete(taskId);
      applyTasks((prev) => prev.filter((t) => !(t.id === taskId && t.status === 'completed')));
    }, COMPLETED_AUTO_REMOVE_MS);
    removeTimersRef.current.set(taskId, timer);
  }, [applyTasks]);

  const startTask = useCallback(
    (task: UploadTask) => {
      if (runningRef.current.has(task.id)) return;
      runningRef.current.add(task.id);

      applyTasks((prev) =>
        prev.map((t) =>
          t.id === task.id
            ? {
                ...t,
                status: 'uploading',
                error: null,
                loadedBytes: 0,
                progressPercent: 0,
                speedBytesPerSec: 0,
                etaSecs: null,
              }
            : t,
        ),
      );

      let lastUiTick = 0;
      const handle = uploadFileWithXhr(task.file, clientId, deviceNameRef.current, {
        onProgress: (loaded, total, speed, eta) => {
          const now = performance.now();
          if (now - lastUiTick < 80 && loaded < total) return;
          lastUiTick = now;
          const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
          applyTasks((prev) =>
            prev.map((t) =>
              t.id === task.id && t.status === 'uploading'
                ? {
                    ...t,
                    loadedBytes: loaded,
                    progressPercent: pct,
                    speedBytesPerSec: speed,
                    etaSecs: eta,
                  }
                : t,
            ),
          );
        },
      });

      handlesRef.current.set(task.id, handle);

      handle.promise
        .then((items) => {
          handlesRef.current.delete(task.id);
          runningRef.current.delete(task.id);
          applyTasks((prev) =>
            prev.map((t) =>
              t.id === task.id
                ? {
                    ...t,
                    status: 'completed',
                    loadedBytes: t.sizeBytes,
                    progressPercent: 100,
                    speedBytesPerSec: 0,
                    etaSecs: 0,
                    completedAt: Date.now(),
                    resultItems: items,
                  }
                : t,
            ),
          );
          try {
            callbacksRef.current.onItemsUploaded(items);
          } catch (callbackErr) {
            console.error('[QDrop] onItemsUploaded 回调异常:', callbackErr);
          }
          scheduleAutoClear(task.id);
        })
        .catch((err: unknown) => {
          handlesRef.current.delete(task.id);
          runningRef.current.delete(task.id);

          if (err instanceof ApiRequestError && err.code === 'ABORTED') {
            applyTasks((prev) =>
              prev.map((t) =>
                t.id === task.id
                  ? {
                      ...t,
                      status: 'cancelled',
                      speedBytesPerSec: 0,
                      etaSecs: null,
                      error: '已取消',
                    }
                  : t,
              ),
            );
            return;
          }

          if (err instanceof ApiRequestError && err.code === 'PIN_REQUIRED') {
            callbacksRef.current.onPinRequired();
          }

          const message =
            err instanceof Error ? err.message : '上传失败，请重试';

          applyTasks((prev) => upsertFailedTask(prev, task.id, message));
          callbacksRef.current.onToast('error', `上传失败：${task.fileName}`, message);
        })
        .finally(() => {
          schedulePump();
        });
    },
    [clientId, applyTasks, scheduleAutoClear, schedulePump],
  );

  const pumpQueue = useCallback(() => {
    const running = runningRef.current;
    let runningTotal = running.size;
    if (runningTotal >= MAX_CONCURRENT_SMALL) return;

    let runningLarge = 0;
    const allTasks = tasksRef.current;
    for (const task of allTasks) {
      if (running.has(task.id) && task.sizeBytes >= SMALL_FILE_THRESHOLD_BYTES) {
        runningLarge += 1;
      }
    }

    const toStart: UploadTask[] = [];
    for (const task of allTasks) {
      if (runningTotal >= MAX_CONCURRENT_SMALL) break;
      if (task.status !== 'queued' || running.has(task.id)) continue;

      const isLarge = task.sizeBytes >= SMALL_FILE_THRESHOLD_BYTES;
      if (isLarge && runningLarge >= MAX_CONCURRENT_LARGE) {
        continue;
      }

      toStart.push(task);
      runningTotal += 1;
      if (isLarge) runningLarge += 1;
    }

    for (const task of toStart) {
      startTask(task);
    }
  }, [startTask]);

  pumpQueueRef.current = pumpQueue;

  useEffect(() => {
    disposedRef.current = false;
    const handles = handlesRef.current;
    const running = runningRef.current;
    const timers = removeTimersRef.current;
    return () => {
      disposedRef.current = true;
      if (pumpTimerRef.current !== null) {
        window.clearTimeout(pumpTimerRef.current);
        pumpTimerRef.current = null;
      }
      for (const h of handles.values()) {
        h.abort();
      }
      handles.clear();
      running.clear();
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const enqueueFiles = useCallback((files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;

    const newTasks: UploadTask[] = list.map((file) => ({
      id: makeTaskId(),
      file,
      fileName: file.name || `upload-${Date.now()}`,
      sizeBytes: file.size,
      status: 'queued',
      loadedBytes: 0,
      progressPercent: 0,
      speedBytesPerSec: 0,
      etaSecs: null,
      error: null,
      createdAt: Date.now(),
      completedAt: null,
      resultItems: [],
    }));

    applyTasks((prev) => [...newTasks, ...prev]);
    pumpQueue();
  }, [applyTasks, pumpQueue]);

  const cancelTask = useCallback((taskId: string) => {
    const handle = handlesRef.current.get(taskId);
    if (handle) {
      handle.abort();
      return;
    }
    applyTasks((prev) =>
      prev.map((t) =>
        t.id === taskId && t.status === 'queued'
          ? { ...t, status: 'cancelled', error: '已取消' }
          : t,
      ),
    );
    pumpQueue();
  }, [applyTasks, pumpQueue]);

  const retryTask = useCallback((taskId: string) => {
    applyTasks((prev) =>
      prev.map((t) =>
        t.id === taskId && (t.status === 'failed' || t.status === 'cancelled')
          ? {
              ...t,
              status: 'queued',
              loadedBytes: 0,
              progressPercent: 0,
              speedBytesPerSec: 0,
              etaSecs: null,
              error: null,
            }
          : t,
      ),
    );
    pumpQueue();
  }, [applyTasks, pumpQueue]);

  const retryAllFailed = useCallback(() => {
    applyTasks((prev) =>
      prev.map((t) =>
        t.status === 'failed'
          ? {
              ...t,
              status: 'queued',
              loadedBytes: 0,
              progressPercent: 0,
              speedBytesPerSec: 0,
              etaSecs: null,
              error: null,
            }
          : t,
      ),
    );
    pumpQueue();
  }, [applyTasks, pumpQueue]);

  const dismissTask = useCallback((taskId: string) => {
    const timer = removeTimersRef.current.get(taskId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      removeTimersRef.current.delete(taskId);
    }
    applyTasks((prev) => prev.filter((t) => t.id !== taskId));
  }, [applyTasks]);

  const clearFailed = useCallback(() => {
    applyTasks((prev) => prev.filter((t) => t.status !== 'failed'));
  }, [applyTasks]);

  const activeCount = useMemo(
    () => tasks.filter((t) => t.status === 'uploading' || t.status === 'queued').length,
    [tasks],
  );
  const failedTasks = useMemo(
    () => tasks.filter((t) => t.status === 'failed'),
    [tasks],
  );

  return {
    tasks,
    activeCount,
    failedTasks,
    hasActiveUploads: activeCount > 0,
    enqueueFiles,
    cancelTask,
    retryTask,
    retryAllFailed,
    dismissTask,
    clearFailed,
  };
}
