import type { TransferProgressEvent } from '@qdrop/shared-types';
import { useSyncExternalStore } from 'react';

/**
 * 实时传输进度 External Store（配合 `useSyncExternalStore`）。
 *
 * 将 WebSocket 高频 `transferProgress` 帧隔离在模块级 `Map` 中：
 * 只有订阅此 Store 的进度横幅组件会随帧重绘，彻底避免顶层 `App` / 房间卡片列表跟着抖动。
 */

/** 无活跃任务时复用的稳定空数组引用，确保快照引用相等时不触发无意义重渲染。 */
const EMPTY_TRANSFERS: TransferProgressEvent[] = [];

const transferMap = new Map<string, TransferProgressEvent>();
const listeners = new Set<() => void>();
let snapshot: TransferProgressEvent[] = EMPTY_TRANSFERS;

function rebuildSnapshot(): void {
  if (transferMap.size === 0) {
    snapshot = EMPTY_TRANSFERS;
    return;
  }
  // Map 保留首次插入顺序，原地更新已存在的 transferId 不再导致并发进度条闪换位置
  snapshot = Array.from(transferMap.values());
}

function emit(): void {
  rebuildSnapshot();
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): TransferProgressEvent[] {
  return snapshot;
}

function getServerSnapshot(): TransferProgressEvent[] {
  return EMPTY_TRANSFERS;
}

/** 写入或更新活跃传输任务；收到 `completed`/`failed`/`cancelled` 等终态时自动移出列表。 */
export function upsertTransfer(event: TransferProgressEvent): void {
  if (event.status === 'pending' || event.status === 'active') {
    transferMap.set(event.transferId, event);
    emit();
    return;
  }
  if (transferMap.delete(event.transferId)) {
    emit();
  }
}

export function removeTransfer(transferId: string): void {
  if (transferMap.delete(transferId)) {
    emit();
  }
}

export function clearTransfers(): void {
  if (transferMap.size === 0) return;
  transferMap.clear();
  emit();
}

/** 订阅当前进行中的传输任务列表（只读快照，适合放在叶子组件中隔离高频重绘）。 */
export function useActiveTransfers(): TransferProgressEvent[] {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
