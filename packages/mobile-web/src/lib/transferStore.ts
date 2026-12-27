import type { TransferProgressEvent } from '@qdrop/shared-types';
import { useSyncExternalStore } from 'react';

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

export function useActiveTransfers(): TransferProgressEvent[] {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
