/**
 * 传输进度外部状态源（基于 `useSyncExternalStore`）。
 * 将后端每 80ms 推送的高频进度事件与主窗口/悬浮舱/雷达组件树彻底隔离，
 * 只有订阅传输切片的叶子组件会重绘；内容未变化时通过 `sameTransferList` 跳过通知。
 */
import { useSyncExternalStore } from 'react';
import type { TransferProgressEvent } from '@qdrop/shared-types';

type Listener = () => void;

const listeners = new Set<Listener>();

let transfersSnapshot: TransferProgressEvent[] = [];
let activeTransfersSnapshot: TransferProgressEvent[] = [];
let primaryActiveTransferSnapshot: TransferProgressEvent | null = null;
let hasActiveTransferSnapshot = false;

const EMPTY_LIST: TransferProgressEvent[] = [];

function isActiveStatus(status: TransferProgressEvent['status']): boolean {
  return status === 'active' || status === 'pending';
}

function sameTransferItem(
  a: TransferProgressEvent,
  b: TransferProgressEvent,
): boolean {
  return (
    a.transferId === b.transferId &&
    a.status === b.status &&
    a.bytesTransferred === b.bytesTransferred &&
    a.totalBytes === b.totalBytes &&
    a.progressPercent === b.progressPercent &&
    a.speedBytesPerSec === b.speedBytesPerSec &&
    a.etaSecs === b.etaSecs &&
    a.fileName === b.fileName &&
    a.direction === b.direction &&
    a.itemId === b.itemId &&
    a.clientId === b.clientId &&
    a.deviceName === b.deviceName &&
    a.error === b.error
  );
}

/** 深度比较传输任务列表，避免相同进度快照触发多余渲染。 */
function sameTransferList(
  a: TransferProgressEvent[],
  b: TransferProgressEvent[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameTransferItem(a[i], b[i])) return false;
  }
  return true;
}

function emit(): void {
  listeners.forEach((listener) => {
    listener();
  });
}

function commit(next: TransferProgressEvent[]): void {
  if (sameTransferList(transfersSnapshot, next)) return;
  transfersSnapshot = next;
  const nextActive = next.filter((t) => isActiveStatus(t.status));
  activeTransfersSnapshot = nextActive.length === 0 ? EMPTY_LIST : nextActive;
  primaryActiveTransferSnapshot =
    activeTransfersSnapshot.find((t) => t.status === 'active') ??
    activeTransfersSnapshot[0] ??
    null;
  hasActiveTransferSnapshot = activeTransfersSnapshot.length > 0;
  emit();
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 从完整快照同步当前传输任务列表（内容无变化时跳过通知） */
export function setTransfersSnapshot(list: TransferProgressEvent[]): void {
  commit(list.filter((t) => isActiveStatus(t.status)));
}

/** 增量合并单条 80ms 高频进度事件，原地更新保持稳定顺序，避免多并发进度条闪跳 */
export function upsertTransferProgress(ev: TransferProgressEvent): void {
  const idx = transfersSnapshot.findIndex(
    (t) => t.transferId === ev.transferId,
  );
  if (!isActiveStatus(ev.status)) {
    if (idx === -1) return;
    const next = transfersSnapshot.filter(
      (t) => t.transferId !== ev.transferId,
    );
    commit(next);
    return;
  }
  if (idx === -1) {
    commit([...transfersSnapshot, ev]);
    return;
  }
  const next = transfersSnapshot.slice();
  next[idx] = ev;
  commit(next);
}

export function getTransfersSnapshot(): TransferProgressEvent[] {
  return transfersSnapshot;
}

export function getActiveTransfersSnapshot(): TransferProgressEvent[] {
  return activeTransfersSnapshot;
}

export function getPrimaryActiveTransferSnapshot(): TransferProgressEvent | null {
  return primaryActiveTransferSnapshot;
}

export function getHasActiveTransferSnapshot(): boolean {
  return hasActiveTransferSnapshot;
}

export function useTransfers(): TransferProgressEvent[] {
  return useSyncExternalStore(
    subscribe,
    getTransfersSnapshot,
    getTransfersSnapshot,
  );
}

export function useActiveTransfers(): TransferProgressEvent[] {
  return useSyncExternalStore(
    subscribe,
    getActiveTransfersSnapshot,
    getActiveTransfersSnapshot,
  );
}

export function usePrimaryActiveTransfer(): TransferProgressEvent | null {
  return useSyncExternalStore(
    subscribe,
    getPrimaryActiveTransferSnapshot,
    getPrimaryActiveTransferSnapshot,
  );
}

/** 仅在「是否存在活跃传输」布尔值翻转时触发重渲染，适合父布局微调 */
export function useHasActiveTransfer(): boolean {
  return useSyncExternalStore(
    subscribe,
    getHasActiveTransferSnapshot,
    getHasActiveTransferSnapshot,
  );
}
