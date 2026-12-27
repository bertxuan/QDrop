import type { RoomItem, ToastLevel } from '@qdrop/shared-types';

export type MainTab = 'live' | 'collab';

export type FilterCategory = 'all' | 'image' | 'file' | 'package' | 'text';

export type WsConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'offline';

export type UploadTaskStatus = 'queued' | 'uploading' | 'completed' | 'failed' | 'cancelled';

export interface UploadTask {
  id: string;
  file: File;
  fileName: string;
  sizeBytes: number;
  status: UploadTaskStatus;
  loadedBytes: number;
  progressPercent: number;
  speedBytesPerSec: number;
  etaSecs: number | null;
  error: string | null;
  createdAt: number;
  completedAt: number | null;
  resultItems: RoomItem[];
}

export interface ToastMessage {
  id: string;
  level: ToastLevel;
  title: string;
  description?: string;
}

export interface InAppBrowserInfo {
  isInApp: boolean;
  appName: string;
}
