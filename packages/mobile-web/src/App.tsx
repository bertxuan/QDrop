import type {
  CollabDocState,
  ConnectedClient,
  PulseWavePayload,
  RoomItem,
  RoomSecurityConfig,
  RoomSnapshotPayload,
  ToastLevel,
} from '@qdrop/shared-types';
import { RefreshCw, ShieldAlert } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BottomDock } from './components/BottomDock';
import { DesktopDropSidebar } from './components/DesktopDropSidebar';
import { DeviceNameSheet } from './components/DeviceNameSheet';
import { InAppBrowserBanner } from './components/InAppBrowserBanner';
import { LazyErrorBoundary } from './components/LazyErrorBoundary';
import { PinUnlockOverlay } from './components/PinUnlockOverlay';
import { RoomFeed } from './components/RoomFeed';
import { TabSwitcher } from './components/TabSwitcher';
import { ToastStack } from './components/ToastStack';
import { TopHeader } from './components/TopHeader';
import { UploadQueuePanel } from './components/UploadQueuePanel';
import { useRoomSocket } from './hooks/useRoomSocket';
import { useTheme } from './hooks/useTheme';
import { useUploadQueue } from './hooks/useUploadQueue';
import { useWakeLock } from './hooks/useWakeLock';
import {
  addTextItem,
  ApiRequestError,
  deleteRoomItem,
  fetchCollabDoc,
  fetchItems,
  fetchSession,
  submitPinAuth,
} from './lib/api';
import { extractClipboardFiles } from './lib/clipboard';
import { friendlyDeviceLabel, isLikelyCode, isLikelyUrl, triggerHaptic } from './lib/format';
import {
  markAudioNeedsResume,
  playAirPop,
  playConnectChord,
  playSoftChime,
  playTabTick,
  setSoundEnabled as applySoundEnabled,
  unlockAudioContext,
} from './lib/sound';
import {
  extractAndPersistUrlToken,
  getOrCreateClientId,
  getStoredDeviceName,
  getStoredSoundEnabled,
  setStoredDeviceName,
  setStoredPinSession,
  setStoredSoundEnabled,
} from './lib/storage';
import { clearTransfers, upsertTransfer } from './lib/transferStore';
import type { MainTab, ToastMessage } from './types';

const CollabEditor = lazy(() =>
  import('./components/CollabEditor').then((m) => ({ default: m.CollabEditor })),
);
const ImageLightbox = lazy(() =>
  import('./components/ImageLightbox').then((m) => ({ default: m.ImageLightbox })),
);
const TextComposerSheet = lazy(() =>
  import('./components/TextComposerSheet').then((m) => ({ default: m.TextComposerSheet })),
);

const EMPTY_COLLAB: CollabDocState = {
  content: '',
  version: 0,
  updatedAt: 0,
  updatedByClientId: '',
  updatedByDevice: '',
};

function mergeItem(list: RoomItem[], incoming: RoomItem): RoomItem[] {
  const idx = list.findIndex((i) => i.id === incoming.id);
  if (idx >= 0) {
    const next = list.slice();
    next[idx] = incoming;
    return next;
  }
  return [incoming, ...list].sort((a, b) => b.createdAt - a.createdAt);
}

export function App() {
  // 初始化 URL Token 与设备标识
  const [clientId] = useState<string>(() => getOrCreateClientId());
  const [deviceName, setDeviceName] = useState<string>(() => getStoredDeviceName());
  const { preference: themePreference, resolved: resolvedTheme, cycleTheme } = useTheme();
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => {
    const initial = getStoredSoundEnabled();
    applySoundEnabled(initial);
    return initial;
  });

  // 会话与鉴权状态
  const [bootLoading, setBootLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [roomId, setRoomId] = useState('');
  const [hostName, setHostName] = useState('QDrop');
  const [accessMode, setAccessMode] = useState<'readWrite' | 'readOnly'>('readWrite');
  const [pinRequired, setPinRequired] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinSubmitting, setPinSubmitting] = useState(false);
  const [sessionReady, setSessionReady] = useState(false);

  // 业务状态
  const [activeTab, setActiveTab] = useState<MainTab>('live');
  const [items, setItems] = useState<RoomItem[]>([]);
  const [collab, setCollab] = useState<CollabDocState>(EMPTY_COLLAB);
  const [collabHasUnread, setCollabHasUnread] = useState(false);
  const [clients, setClients] = useState<ConnectedClient[]>([]);
  const [clientCountHint, setClientCountHint] = useState(1);

  // 交互浮层
  const [textComposerOpen, setTextComposerOpen] = useState(false);
  const [hasOpenedTextComposer, setHasOpenedTextComposer] = useState(false);
  const [textSending, setTextSending] = useState(false);
  const [deviceSheetOpen, setDeviceSheetOpen] = useState(false);
  const [lightboxState, setLightboxState] = useState<{ images: RoomItem[]; index: number } | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  // NameDrop 极光连接脉冲、新条目微光呼应与星轨光波状态
  const [auroraPulseKey, setAuroraPulseKey] = useState(0);
  const [echoPulseKey, setEchoPulseKey] = useState(0);
  const [pulseWaveKey, setPulseWaveKey] = useState(0);
  const [pulseWaveActive, setPulseWaveActive] = useState(false);
  const [highlightedItemId, setHighlightedItemId] = useState<string | null>(null);
  const prevWsStatusRef = useRef<string>('connecting');
  const hasPlayedConnectAuroraRef = useRef(false);
  const pulseWaveTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pulseWaveTimerRef.current !== null) {
        window.clearTimeout(pulseWaveTimerRef.current);
      }
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const activeTabRef = useRef<MainTab>(activeTab);
  activeTabRef.current = activeTab;

  // 用户交互捕获阶段自动解锁 Web AudioContext（兼容 Android Chrome / iOS Safari autoplay 与后台中断恢复）
  useEffect(() => {
    const onGestureUnlock = () => unlockAudioContext();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        markAudioNeedsResume();
      }
    };
    window.addEventListener('touchstart', onGestureUnlock, { capture: true, passive: true });
    window.addEventListener('touchend', onGestureUnlock, { capture: true, passive: true });
    window.addEventListener('pointerdown', onGestureUnlock, { capture: true, passive: true });
    window.addEventListener('click', onGestureUnlock, { capture: true, passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('touchstart', onGestureUnlock, { capture: true });
      window.removeEventListener('touchend', onGestureUnlock, { capture: true });
      window.removeEventListener('pointerdown', onGestureUnlock, { capture: true });
      window.removeEventListener('click', onGestureUnlock, { capture: true });
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const pushToast = useCallback((level: ToastLevel, title: string, description?: string) => {
    const id = `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-2), { id, level, title, description }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3200);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const lockForPin = useCallback(() => {
    clearTransfers();
    setStoredPinSession(null);
    setItems([]);
    setLightboxState(null);
    setPinError(null);
    setPinRequired(true);
    setSessionReady(false);
  }, []);

  const loadAuthorizedData = useCallback(async (options?: { skipItems?: boolean }) => {
    const skipItems = options?.skipItems === true;
    try {
      const collabPromise = fetchCollabDoc().catch((err: unknown) => {
        if (
          err instanceof ApiRequestError &&
          (err.code === 'PIN_REQUIRED' || err.code === 'UNAUTHORIZED')
        ) {
          throw err;
        }
        return EMPTY_COLLAB;
      });

      if (skipItems) {
        const fetchedCollab = await collabPromise;
        setCollab(fetchedCollab);
      } else {
        const [fetchedItems, fetchedCollab] = await Promise.all([
          fetchItems(),
          collabPromise,
        ]);
        setItems(fetchedItems);
        setCollab(fetchedCollab);
      }

      setSessionReady(true);
      setPinRequired(false);
      setAuthError(null);
    } catch (err: unknown) {
      if (err instanceof ApiRequestError && err.code === 'PIN_REQUIRED') {
        lockForPin();
        return;
      }
      if (err instanceof ApiRequestError && err.code === 'UNAUTHORIZED') {
        clearTransfers();
        setStoredPinSession(null);
        setSessionReady(false);
        setAuthError(err.message || '访问令牌无效或已过期，请重新扫码进入。');
        return;
      }
      setAuthError(err instanceof Error ? err.message : '加载房间数据失败');
    }
  }, [lockForPin]);

  const bootstrapSession = useCallback(async () => {
    setBootLoading(true);
    setAuthError(null);
    extractAndPersistUrlToken();

    try {
      const session = await fetchSession();
      setRoomId(session.roomId);
      setHostName(session.hostName ? friendlyDeviceLabel(session.hostName, session.roomId) : 'QDrop 房间');
      setAccessMode(session.accessMode);
      setClientCountHint(Math.max(1, session.clientCount));

      if (session.requirePin && !session.pinVerified) {
        lockForPin();
        setBootLoading(false);
        return;
      }

      const hasSessionItems =
        Array.isArray(session.roomItems) &&
        (session.roomItems.length > 0 || session.itemCount === 0);
      if (hasSessionItems) {
        setItems(session.roomItems);
      }

      setPinRequired(false);
      await loadAuthorizedData({ skipItems: hasSessionItems });
    } catch (err: unknown) {
      if (err instanceof ApiRequestError && err.code === 'PIN_REQUIRED') {
        lockForPin();
      } else if (err instanceof ApiRequestError && err.code === 'UNAUTHORIZED') {
        clearTransfers();
        setStoredPinSession(null);
        setSessionReady(false);
        setAuthError(err.message || '需要有效的访问令牌，请重新扫描电脑端二维码。');
      } else {
        setAuthError(err instanceof Error ? err.message : '无法连接 QDrop 房间服务');
      }
    } finally {
      setBootLoading(false);
    }
  }, [loadAuthorizedData, lockForPin]);

  useEffect(() => {
    void bootstrapSession();
  }, [bootstrapSession]);

  // sessionReady 后空闲预加载 CollabEditor 分片，避免首次切 Tab 延迟与高度塌陷
  useEffect(() => {
    if (!sessionReady) return;
    let idleId: number | null = null;
    let timerId: number | null = null;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const preload = () => {
      void import('./components/CollabEditor').catch(() => {});
    };
    if (typeof win.requestIdleCallback === 'function') {
      idleId = win.requestIdleCallback(preload, { timeout: 1500 });
    } else {
      timerId = window.setTimeout(preload, 300);
    }
    return () => {
      if (idleId !== null && typeof win.cancelIdleCallback === 'function') {
        win.cancelIdleCallback(idleId);
      }
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [sessionReady]);

  // WebSocket 实时事件
  const handleSnapshot = useCallback((payload: RoomSnapshotPayload) => {
    clearTransfers();
    setItems(payload.items);
    setCollab(payload.collab);
    setClients(payload.clients);
    setClientCountHint(Math.max(1, payload.clients.length));
    setAccessMode(payload.security.accessMode);
  }, []);

  const handleItemAdded = useCallback((item: RoomItem) => {
    setItems((prev) => mergeItem(prev, item));
    if (item.fromHost) {
      setEchoPulseKey((k) => k + 1);
      playSoftChime();
    }
  }, []);

  const handleItemRemoved = useCallback((id: string) => {
    setItems((prev) => prev.filter((i) => i.id !== id));
    setLightboxState((prev) => {
      if (!prev) return null;
      const removedIdx = prev.images.findIndex((i) => i.id === id);
      if (removedIdx === -1) return prev;
      const nextImages = prev.images.filter((i) => i.id !== id);
      if (nextImages.length === 0) return null;
      const rawIndex = removedIdx < prev.index ? prev.index - 1 : prev.index;
      const nextIndex = Math.max(0, Math.min(rawIndex, nextImages.length - 1));
      return { images: nextImages, index: nextIndex };
    });
  }, []);

  const handleRoomCleared = useCallback((keepCollab: boolean) => {
    clearTransfers();
    setItems([]);
    setLightboxState(null);
    if (!keepCollab) {
      setCollab(EMPTY_COLLAB);
    }
    pushToast('info', '房间已清空');
  }, [pushToast]);

  const handleCollabUpdated = useCallback(
    (doc: CollabDocState) => {
      setCollab(doc);
      if (doc.updatedByClientId !== clientId && activeTabRef.current !== 'collab') {
        setCollabHasUnread(true);
      }
    },
    [clientId],
  );

  const handleClientsUpdated = useCallback((list: ConnectedClient[]) => {
    setClients(list);
    setClientCountHint(Math.max(1, list.length));
  }, []);

  const handleSecurityUpdated = useCallback((security: RoomSecurityConfig) => {
    setAccessMode(security.accessMode);
    if (security.requirePin) {
      void fetchSession()
        .then((session) => {
          setAccessMode(session.accessMode);
          if (session.requirePin && !session.pinVerified) {
            lockForPin();
          }
        })
        .catch((err: unknown) => {
          if (err instanceof ApiRequestError && err.code === 'PIN_REQUIRED') {
            lockForPin();
          } else if (err instanceof ApiRequestError && err.code === 'UNAUTHORIZED') {
            clearTransfers();
            setStoredPinSession(null);
            setPinRequired(false);
            setSessionReady(false);
            setAuthError(err.message || '访问令牌无效或已过期，请重新扫码进入。');
          }
        });
    }
  }, [lockForPin]);

  const handleWsError = useCallback(
    (error: { code: string; message: string }) => {
      if (error.code === 'PIN_REQUIRED') {
        lockForPin();
        return;
      }
      if (error.code === 'UNAUTHORIZED') {
        clearTransfers();
        setStoredPinSession(null);
        setPinRequired(false);
        setSessionReady(false);
        setAuthError(error.message || '访问令牌无效或已过期，请重新扫码进入。');
        return;
      }
      pushToast('warning', error.message || '连接发生异常');
    },
    [lockForPin, pushToast],
  );

  const handlePulseWave = useCallback(
    (payload: PulseWavePayload) => {
      if (payload.targetClientId && payload.targetClientId !== clientId) {
        return;
      }

      // 绽放 1.3s 全屏青蓝「星轨光波涟漪」
      setPulseWaveKey((k) => k + 1);
      setPulseWaveActive(true);
      if (pulseWaveTimerRef.current !== null) {
        window.clearTimeout(pulseWaveTimerRef.current);
      }
      pulseWaveTimerRef.current = window.setTimeout(() => {
        setPulseWaveActive(false);
        pulseWaveTimerRef.current = null;
      }, 1320);

      triggerHaptic([14, 24, 18]);
      playConnectChord();

      const sender = payload.senderName || '电脑端';
      if (payload.itemTitle) {
        pushToast('info', `✨ ${sender} 提醒查看：${payload.itemTitle}`);
      } else {
        pushToast('info', `✨ 收到来自 ${sender} 的星轨光波`);
      }

      if (payload.itemId) {
        setActiveTab('live');
        setHighlightedItemId(payload.itemId);
        if (highlightTimerRef.current !== null) {
          window.clearTimeout(highlightTimerRef.current);
        }
        highlightTimerRef.current = window.setTimeout(() => {
          setHighlightedItemId(null);
          highlightTimerRef.current = null;
        }, 2400);
      }
    },
    [clientId, pushToast],
  );

  const { status: wsStatus, sendDeviceName } = useRoomSocket({
    enabled: sessionReady && !pinRequired,
    clientId,
    deviceName,
    handlers: {
      onSnapshot: handleSnapshot,
      onItemAdded: handleItemAdded,
      onItemRemoved: handleItemRemoved,
      onRoomCleared: handleRoomCleared,
      onCollabUpdated: handleCollabUpdated,
      onClientsUpdated: handleClientsUpdated,
      onSecurityUpdated: handleSecurityUpdated,
      onTransferProgress: upsertTransfer,
      onPulseWave: handlePulseWave,
      onError: handleWsError,
    },
  });

  // WS 断开时清理残留传输进度（活跃传输会在下一帧自动重建）；从非连接跃迁为 connected 时绽放 NameDrop 连接极光脉冲
  useEffect(() => {
    const prev = prevWsStatusRef.current;
    prevWsStatusRef.current = wsStatus;
    if (wsStatus !== 'connected') {
      clearTransfers();
      return;
    }
    if (prev !== 'connected') {
      if (!hasPlayedConnectAuroraRef.current) {
        hasPlayedConnectAuroraRef.current = true;
        setAuroraPulseKey((k) => k + 1);
        triggerHaptic([10, 22, 16]);
        playConnectChord();
      } else {
        setEchoPulseKey((k) => k + 1);
      }
    }
  }, [wsStatus]);

  // 上传队列 + 屏幕常亮 Wake Lock
  const handleItemsUploaded = useCallback(
    (uploaded: RoomItem[]) => {
      setItems((prev) => {
        let next = prev;
        for (const item of uploaded) {
          next = mergeItem(next, item);
        }
        return next;
      });
      triggerHaptic(14);
      playSoftChime();
      if (uploaded.length === 1) {
        pushToast('success', '发送成功', uploaded[0].fileMeta?.fileName || uploaded[0].title);
      } else if (uploaded.length > 1) {
        pushToast('success', `已发送 ${uploaded.length} 个文件`);
      }
    },
    [pushToast],
  );

  const uploadQueue = useUploadQueue({
    clientId,
    deviceName,
    onItemsUploaded: handleItemsUploaded,
    onPinRequired: lockForPin,
    onToast: pushToast,
  });

  useWakeLock(uploadQueue.hasActiveUploads);

  const readOnly = accessMode === 'readOnly';

  // PIN 提交
  const handlePinSubmit = useCallback(
    async (pin: string) => {
      setPinSubmitting(true);
      setPinError(null);
      try {
        const res = await submitPinAuth({ pin, deviceName });
        if (res.verified) {
          if (res.sessionToken) {
            setStoredPinSession(res.sessionToken);
          }
          setAccessMode(res.accessMode);
          setPinRequired(false);
          setPinError(null);
          pushToast('success', '解锁成功，已进入房间');
          await loadAuthorizedData();
        } else {
          setStoredPinSession(null);
          setPinError('PIN 码不正确，请重试');
        }
      } catch (err: unknown) {
        setPinError(err instanceof Error ? err.message : 'PIN 码验证失败');
      } finally {
        setPinSubmitting(false);
      }
    },
    [deviceName, loadAuthorizedData, pushToast],
  );

  // 发送文本 / 链接 / 代码
  const handleSendText = useCallback(
    async (payload: {
      content: string;
      title: string | null;
      mimeType: string | null;
      ttlSecs: number | null;
    }): Promise<boolean> => {
      setTextSending(true);
      try {
        const created = await addTextItem({
          content: payload.content,
          title: payload.title,
          mimeType: payload.mimeType,
          deviceName,
          ttlSecs: payload.ttlSecs,
        });
        setItems((prev) => mergeItem(prev, created));
        setTextComposerOpen(false);
        setActiveTab('live');
        pushToast('success', '文字已发送');
        return true;
      } catch (err: unknown) {
        if (err instanceof ApiRequestError && err.code === 'PIN_REQUIRED') {
          lockForPin();
        } else {
          pushToast('error', '发送失败', err instanceof Error ? err.message : undefined);
        }
        return false;
      } finally {
        setTextSending(false);
      }
    },
    [deviceName, lockForPin, pushToast],
  );

  // 删除条目
  const handleDeleteItem = useCallback(
    async (id: string) => {
      try {
        await deleteRoomItem(id);
        setItems((prev) => prev.filter((i) => i.id !== id));
        playAirPop();
        pushToast('info', '已删除');
      } catch (err: unknown) {
        if (err instanceof ApiRequestError && err.code === 'PIN_REQUIRED') {
          lockForPin();
        } else {
          pushToast('error', '删除失败', err instanceof Error ? err.message : undefined);
        }
      }
    },
    [lockForPin, pushToast],
  );

  // 全局 Paste-to-Send（无感粘贴即发送，不抢输入法焦点）
  useEffect(() => {
    if (
      !sessionReady ||
      pinRequired ||
      readOnly ||
      textComposerOpen ||
      deviceSheetOpen ||
      lightboxState !== null
    ) {
      return;
    }

    const onPaste = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }

      const data = event.clipboardData;
      if (!data) return;

      const files = extractClipboardFiles(data);
      if (files.length > 0) {
        event.preventDefault();
        uploadQueue.enqueueFiles(files);
        setActiveTab('live');
        pushToast('info', `已粘贴并开始上传 ${files.length} 个文件`);
        return;
      }

      const text = data.getData('text/plain');
      if (text && text.trim()) {
        event.preventDefault();
        const trimmed = text.trim();
        const mimeType = isLikelyUrl(trimmed)
          ? 'text/uri-list'
          : isLikelyCode(trimmed, null)
            ? 'text/x-code'
            : 'text/plain';
        void handleSendText({ content: text, title: null, mimeType, ttlSecs: null });
      }
    };

    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [
    sessionReady,
    pinRequired,
    readOnly,
    textComposerOpen,
    deviceSheetOpen,
    lightboxState,
    uploadQueue,
    handleSendText,
    pushToast,
  ]);

  const handleToggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      applySoundEnabled(next);
      setStoredSoundEnabled(next);
      triggerHaptic(6);
      if (next) {
        unlockAudioContext();
        playTabTick();
      }
      return next;
    });
  }, []);

  const handleSaveDeviceName = useCallback(
    (name: string) => {
      setDeviceName(name);
      setStoredDeviceName(name);
      sendDeviceName(name);
      pushToast('success', '设备名已更新', name);
    },
    [sendDeviceName, pushToast],
  );

  const onlineCount = useMemo(
    () => (clients.length > 0 ? clients.length : clientCountHint),
    [clients.length, clientCountHint],
  );

  const handleTabChange = (tab: MainTab) => {
    setActiveTab(tab);
    if (tab === 'collab') {
      setCollabHasUnread(false);
    }
  };

  const handleOpenTextComposer = useCallback(() => {
    setHasOpenedTextComposer(true);
    setTextComposerOpen(true);
  }, []);

  const handleFeedDelete = useCallback(
    (id: string) => {
      void handleDeleteItem(id);
    },
    [handleDeleteItem],
  );

  const handleFeedOpenImage = useCallback((imgs: RoomItem[], idx: number) => {
    setLightboxState({ images: imgs, index: idx });
  }, []);

  const handleFeedFilesDrop = useCallback(
    (files: FileList) => {
      uploadQueue.enqueueFiles(files);
      setActiveTab('live');
    },
    [uploadQueue.enqueueFiles],
  );

  return (
    <div className="flex min-h-[100dvh] w-full max-w-full flex-col overflow-x-clip">
      <TopHeader
        roomId={roomId}
        hostName={hostName}
        wsStatus={wsStatus}
        clientCount={onlineCount}
        deviceName={deviceName}
        readOnly={readOnly}
        themePreference={themePreference}
        resolvedTheme={resolvedTheme}
        soundEnabled={soundEnabled}
        auroraPulseKey={auroraPulseKey}
        echoPulseKey={echoPulseKey}
        onToggleTheme={cycleTheme}
        onToggleSound={handleToggleSound}
        onEditDeviceName={() => setDeviceSheetOpen(true)}
      />

      <div className="mx-auto w-full max-w-[680px] px-4 lg:max-w-[1080px] lg:px-6">
        <InAppBrowserBanner />
      </div>

      {/* 鉴权/网络致命错误屏 */}
      {authError && !pinRequired ? (
        <main className="mx-auto flex flex-1 max-w-[420px] flex-col items-center justify-center px-6 py-12 text-center">
          <div className="glass-elevated w-full rounded-[28px] p-6">
            <div
              className="mx-auto mb-4 flex h-13 w-13 items-center justify-center rounded-[18px]"
              style={{
                background: 'var(--status-danger-bg)',
                color: 'var(--status-danger)',
              }}
            >
              <ShieldAlert className="h-6 w-6" />
            </div>
            <h1 className="text-[18px] font-bold">无法进入房间</h1>
            <p
              className="mt-2 text-[13px] leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              {authError}
            </p>
            <button
              type="button"
              onClick={() => void bootstrapSession()}
              className="pressable mt-5 inline-flex items-center gap-1.5 rounded-full px-5 py-2.5 text-[13px] font-semibold text-white"
              style={{
                background: 'var(--brand-gradient)',
                boxShadow: 'var(--shadow-brand)',
              }}
            >
              <RefreshCw className="h-4 w-4" />
              重新连接
            </button>
          </div>
        </main>
      ) : (
        <main className="mx-auto flex w-full min-w-0 flex-1 flex-col lg:grid lg:max-w-[1080px] lg:grid-cols-[332px_minmax(0,1fr)] lg:items-start lg:gap-6 lg:px-6 lg:pt-1 lg:pb-8">
          {/* 桌面宽屏左侧粘性投送工作台（< 1024px 自动隐藏） */}
          <DesktopDropSidebar
            disabled={bootLoading || !sessionReady}
            readOnly={readOnly}
            sendingText={textSending}
            onUploadFiles={(files) => {
              uploadQueue.enqueueFiles(files);
              setActiveTab('live');
            }}
            onSendText={handleSendText}
            onToast={pushToast}
          />

          {/* 右侧主栏（手机端为全宽单列） */}
          <div className="flex w-full min-w-0 flex-1 flex-col">
            <TabSwitcher
              activeTab={activeTab}
              itemCount={items.length}
              collabHasUnread={collabHasUnread}
              onChange={handleTabChange}
            />

            {/* 上传队列（失败任务常驻顶部红条） */}
            <UploadQueuePanel
              tasks={uploadQueue.tasks}
              onCancel={uploadQueue.cancelTask}
              onRetry={uploadQueue.retryTask}
              onRetryAllFailed={uploadQueue.retryAllFailed}
              onDismiss={uploadQueue.dismissTask}
              onClearFailed={uploadQueue.clearFailed}
            />

            <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col lg:block">
              {activeTab === 'live' ? (
                <RoomFeed
                  items={items}
                  readOnly={readOnly}
                  loading={bootLoading}
                  highlightedItemId={highlightedItemId}
                  onDelete={handleFeedDelete}
                  onOpenImage={handleFeedOpenImage}
                  onFilesDrop={handleFeedFilesDrop}
                  onToast={pushToast}
                />
              ) : (
                <LazyErrorBoundary
                  label="实时协作"
                  variant="inline"
                  onClose={() => setActiveTab('live')}
                >
                  <Suspense
                    fallback={
                      <section
                        aria-busy="true"
                        className="mx-auto flex min-h-0 w-full min-w-0 max-w-[680px] flex-1 flex-col px-4 pb-[calc(6.5rem+env(safe-area-inset-bottom,0px))] max-lg:[@media(max-height:500px)]:pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] lg:mx-0 lg:h-[calc(100dvh-176px)] lg:min-h-[520px] lg:max-h-[760px] lg:max-w-none lg:px-0 lg:pb-8"
                      >
                        <div className="glass-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-[22px]">
                          <div
                            className="flex shrink-0 items-center justify-between border-b px-3.5 py-2.5"
                            style={{ borderColor: 'var(--border-subtle)' }}
                          >
                            <div
                              className="h-4 w-16 animate-pulse rounded-full"
                              style={{ background: 'var(--bg-inset)' }}
                            />
                            <div
                              className="h-6 w-28 animate-pulse rounded-full"
                              style={{ background: 'var(--bg-inset)' }}
                            />
                          </div>
                          <div className="flex-1 p-4">
                            <div
                              className="h-full w-full animate-pulse rounded-[14px]"
                              style={{ background: 'var(--bg-inset)', opacity: 0.45 }}
                            />
                          </div>
                        </div>
                      </section>
                    }
                  >
                    <CollabEditor
                      doc={collab}
                      clientId={clientId}
                      deviceName={deviceName}
                      readOnly={readOnly}
                      onDocSynced={setCollab}
                      onFilesPaste={(files) => uploadQueue.enqueueFiles(files)}
                      onPinRequired={lockForPin}
                      onToast={pushToast}
                    />
                  </Suspense>
                </LazyErrorBoundary>
              )}
            </div>
          </div>
        </main>
      )}

      {/* 底部拇指热区 4 入口 Dock（矮视口横屏/软键盘态协作页自动隐去，避免压住编辑器） */}
      {sessionReady && !pinRequired && !authError && (
        <BottomDock
          disabled={readOnly}
          hideOnShortHeight={activeTab === 'collab'}
          onSelectFiles={(files) => {
            uploadQueue.enqueueFiles(files);
            setActiveTab('live');
          }}
          onOpenTextComposer={handleOpenTextComposer}
        />
      )}

      {/* 全屏大图画廊 Lightbox */}
      {lightboxState !== null && (
        <LazyErrorBoundary
          label="图片预览"
          onClose={() => setLightboxState(null)}
        >
          <Suspense fallback={null}>
            <ImageLightbox
              images={lightboxState.images}
              activeIndex={lightboxState.index}
              onChangeIndex={(index) =>
                setLightboxState((prev) => (prev ? { ...prev, index } : null))
              }
              onClose={() => setLightboxState(null)}
              onToast={pushToast}
            />
          </Suspense>
        </LazyErrorBoundary>
      )}

      {/* PIN 解锁毛玻璃浮层 */}
      <PinUnlockOverlay
        open={pinRequired}
        hostName={hostName}
        errorMessage={pinError}
        submitting={pinSubmitting}
        onSubmit={handlePinSubmit}
      />

      {/* 快捷发文字抽屉 */}
      {hasOpenedTextComposer && (
        <LazyErrorBoundary
          label="文字编辑"
          onClose={() => {
            setTextComposerOpen(false);
            setHasOpenedTextComposer(false);
          }}
        >
          <Suspense fallback={null}>
            <TextComposerSheet
              open={textComposerOpen}
              sending={textSending}
              readOnly={readOnly}
              onClose={() => setTextComposerOpen(false)}
              onSend={handleSendText}
              onUploadFiles={(files) => {
                uploadQueue.enqueueFiles(files);
                setActiveTab('live');
              }}
              onToast={pushToast}
            />
          </Suspense>
        </LazyErrorBoundary>
      )}

      {/* 设备昵称修改抽屉 */}
      <DeviceNameSheet
        open={deviceSheetOpen}
        currentName={deviceName}
        onClose={() => setDeviceSheetOpen(false)}
        onSave={handleSaveDeviceName}
      />

      {/* 跨端「星轨光波涟漪」全屏光晕（1.3s，不拦截任何手势） */}
      {pulseWaveActive && (
        <div
          key={`pulse-wave-${pulseWaveKey}`}
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-[55] overflow-hidden"
        >
          <div className="pulse-wave-edge-frame absolute inset-0" />
          <div className="pulse-wave-top-arc absolute inset-x-0 top-0 h-32" />
          <div className="pulse-wave-top-rim absolute inset-x-0 top-0 h-[3px]" />
          <div className="pulse-wave-ripple-ring" />
        </div>
      )}

      {/* 轻提示堆栈 */}
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
