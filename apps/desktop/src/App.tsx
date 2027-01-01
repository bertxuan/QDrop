import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type SetStateAction,
} from 'react';
import type {
  AppStateSnapshot,
  ToastLevel,
  WsServerEvent,
} from '@qdrop/shared-types';
import {
  copyTextToClipboard,
  getAppState,
  isTauriEnv,
  listenHotkeyTriggered,
  listenShelfState,
  listenStateChanged,
  listenToast,
  listenWsEvent,
  openFile,
  removeItem,
} from './api/bridge';
import { playSoftChime } from './utils/sound';
import { DESKTOP_PLATFORM } from './utils/platform';
import {
  setTransfersSnapshot,
  upsertTransferProgress,
} from './utils/transferStore';
import { MainWindow } from './components/MainWindow';
import { DropShelf } from './components/DropShelf';
import {
  ToastStack,
  type ToastMessage,
  type ToastOptions,
} from './components/ToastStack';

const LS_CLIENT_ID = 'qdrop.desktopClientId';
const LS_AUTO_COPY = 'qdrop.autoCopyClipboard';
const MAX_CHIMED_IDS = 200;

function markCappedSet(set: Set<string>, id: string, max = MAX_CHIMED_IDS): void {
  if (set.has(id)) return;
  if (set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(id);
}

function getDesktopClientId(): string {
  const existing = window.sessionStorage.getItem(LS_CLIENT_ID);
  if (existing) return existing;
  const created = `host_ui_${Math.random().toString(36).slice(2, 10)}`;
  window.sessionStorage.setItem(LS_CLIENT_ID, created);
  return created;
}

export function App() {
  const [isShelf, setIsShelf] = useState<boolean>(
    () => window.location.hash === '#/shelf',
  );
  const [state, setState] = useState<AppStateSnapshot | null>(null);
  const [systemDark, setSystemDark] = useState<boolean>(() => {
    if (typeof window !== 'undefined' && window.matchMedia) {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    return false;
  });
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [clientId] = useState<string>(() => getDesktopClientId());
  const [autoCopyClipboard, setAutoCopyClipboard] = useState<boolean>(() => {
    const saved = window.localStorage.getItem(LS_AUTO_COPY);
    return saved !== '0';
  });
  const [lastIncomingItem, setLastIncomingItem] = useState<{
    id: string;
    seq: number;
  } | null>(null);
  const [bannerVisible, setBannerVisible] = useState(false);

  const autoCopyRef = useRef(autoCopyClipboard);
  autoCopyRef.current = autoCopyClipboard;

  const stateRef = useRef<AppStateSnapshot | null>(state);
  stateRef.current = state;

  const isShelfRef = useRef(isShelf);
  isShelfRef.current = isShelf;

  const autoOpenedIdsRef = useRef<Set<string>>(new Set());
  const chimedIdsRef = useRef<Set<string>>(new Set());
  const toastTimersRef = useRef<Map<string, number>>(new Map());
  const toastsRef = useRef<ToastMessage[]>([]);
  const recentHotkeyUndoIdsRef = useRef<Set<string>>(new Set());
  const suppressClipToastUntilRef = useRef<number>(0);
  const incomingSeqRef = useRef(0);

  const dismissToast = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    const next = toastsRef.current.filter((item) => item.id !== id);
    toastsRef.current = next;
    setToasts(next);
  }, []);

  const pushToast = useCallback(
    (
      level: ToastLevel,
      title: string,
      description?: string,
      options?: ToastOptions,
    ) => {
      const normalizedDesc = description ?? null;
      const durationMs = options?.durationMs ?? 2600;

      // 连续相同轻提示（无独立动作按钮）原地合并并刷新倒计时，避免连甩多卡叠满屏幕
      if (!options?.action) {
        const existing = toastsRef.current.find(
          (item) =>
            !item.action &&
            item.level === level &&
            item.title === title &&
            item.description === normalizedDesc,
        );
        if (existing) {
          const oldTimer = toastTimersRef.current.get(existing.id);
          if (oldTimer !== undefined) {
            window.clearTimeout(oldTimer);
          }
          const next = toastsRef.current.map((item) =>
            item.id === existing.id
              ? { ...item, count: (item.count ?? 1) + 1, durationMs }
              : item,
          );
          toastsRef.current = next;
          setToasts(next);
          const tid = window.setTimeout(() => {
            dismissToast(existing.id);
          }, durationMs);
          toastTimersRef.current.set(existing.id, tid);
          return existing.id;
        }
      }

      const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const prev = toastsRef.current;
      const dropped = prev.slice(0, Math.max(0, prev.length - 1));
      for (const old of dropped) {
        const oldTimer = toastTimersRef.current.get(old.id);
        if (oldTimer !== undefined) {
          window.clearTimeout(oldTimer);
          toastTimersRef.current.delete(old.id);
        }
      }
      const next: ToastMessage[] = [
        ...prev.slice(-1),
        {
          id,
          level,
          title,
          description: normalizedDesc,
          action: options?.action,
          durationMs,
          count: 1,
        },
      ];
      toastsRef.current = next;
      setToasts(next);
      const tid = window.setTimeout(() => {
        dismissToast(id);
      }, durationMs);
      toastTimersRef.current.set(id, tid);
      return id;
    },
    [dismissToast],
  );

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      timers.forEach((tid) => window.clearTimeout(tid));
      timers.clear();
    };
  }, []);

  // 路由与环境属性标记（确保 #/shelf 严格透明）
  useEffect(() => {
    const onHash = () => setIsShelf(window.location.hash === '#/shelf');
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.view = isShelf ? 'shelf' : 'main';
    document.documentElement.dataset.env = isTauriEnv() ? 'tauri' : 'browser';
    document.documentElement.dataset.platform = DESKTOP_PLATFORM;
  }, [isShelf]);

  // 屏蔽浏览器默认右键菜单（打印 / 另存为 HTML / 刷新）与误触页面快捷键
  useEffect(() => {
    const inTauri = isTauriEnv();

    const onContextMenu = (e: MouseEvent) => {
      // 悬浮舱 / 灵动岛窗口全区域禁右键，点击右键完全无反应
      if (isShelf) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // 主窗口在 Tauri 原生壳下仅保留可编辑输入框的原生复制/粘贴右键菜单
      if (!inTauri) return;
      const targetEl =
        e.target instanceof HTMLElement
          ? e.target
          : e.target instanceof Node
            ? e.target.parentElement
            : null;
      if (targetEl) {
        const editable = targetEl.closest(
          'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="button"]):not([type="submit"]), textarea, [contenteditable="true"], [contenteditable=""]',
        );
        if (editable) {
          return;
        }
      }
      e.preventDefault();
    };

    const onAuxClick = (e: MouseEvent) => {
      if (!isShelf) return;
      e.preventDefault();
      e.stopPropagation();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!inTauri) return;
      const key = e.key.toLowerCase();
      const hasPrimaryMod = e.ctrlKey || e.metaKey;
      if (
        e.key === 'F5' ||
        (hasPrimaryMod && !e.altKey && (key === 'r' || key === 'p' || key === 's'))
      ) {
        e.preventDefault();
      }
    };

    window.addEventListener('contextmenu', onContextMenu, { capture: true });
    window.addEventListener('auxclick', onAuxClick, { capture: true });
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      window.removeEventListener('contextmenu', onContextMenu, { capture: true });
      window.removeEventListener('auxclick', onAuxClick, { capture: true });
      window.removeEventListener('keydown', onKeyDown, { capture: true });
    };
  }, [isShelf]);

  // 主题跟随设置与系统偏好
  const effectiveTheme: 'light' | 'dark' = state
    ? state.settings.theme === 'light' || state.settings.theme === 'dark'
      ? state.settings.theme
      : systemDark
        ? 'dark'
        : 'light'
    : 'light';

  useEffect(() => {
    document.documentElement.dataset.theme = effectiveTheme;
  }, [effectiveTheme]);

  const themePref = state?.settings.theme;

  useEffect(() => {
    if (
      themePref !== 'system' ||
      typeof window === 'undefined' ||
      !window.matchMedia
    ) {
      return;
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemDark(mq.matches);
    const onChange = (ev: MediaQueryListEvent) => {
      setSystemDark(ev.matches);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [themePref]);

  // 初始状态加载与 5 个 TAURI_EVENTS 实时订阅
  useEffect(() => {
    let active = true;
    const unlisteners: Array<() => void> = [];

    const handleWsEvent = (event: WsServerEvent) => {
      if (event.type === 'itemAdded') {
        const current = stateRef.current;
        const alreadyExists =
          current?.items.some((i) => i.id === event.payload.id) ?? false;
        if (!alreadyExists && !event.payload.fromHost && !isShelfRef.current) {
          incomingSeqRef.current += 1;
          setLastIncomingItem({
            id: event.payload.id,
            seq: incomingSeqRef.current,
          });
          if (
            current?.settings.soundEnabled &&
            !chimedIdsRef.current.has(event.payload.id)
          ) {
            markCappedSet(chimedIdsRef.current, event.payload.id);
            playSoftChime();
          }
          if (
            (event.payload.kind === 'text' || event.payload.kind === 'link') &&
            event.payload.textContent &&
            autoCopyRef.current
          ) {
            void copyTextToClipboard(event.payload.textContent);
            pushToast('success', '已自动复制收到的文本');
          }
          const incomingPath = event.payload.fileMeta?.localPath;
          if (
            current?.settings.autoOpenReceived &&
            incomingPath &&
            !autoOpenedIdsRef.current.has(event.payload.id)
          ) {
            markCappedSet(autoOpenedIdsRef.current, event.payload.id);
            void openFile(incomingPath).catch((err) => {
              pushToast('warning', '自动打开文件失败', String(err));
            });
          }
        }
      } else if (event.type === 'transferProgress') {
        const current = stateRef.current;
        const trId = event.payload.transferId;
        const itemId = event.payload.itemId;
        const alreadyChimed =
          chimedIdsRef.current.has(trId) ||
          Boolean(itemId && chimedIdsRef.current.has(itemId));
        if (
          event.payload.status === 'completed' &&
          !isShelfRef.current &&
          current?.settings.soundEnabled &&
          !alreadyChimed
        ) {
          markCappedSet(chimedIdsRef.current, trId);
          if (itemId) {
            markCappedSet(chimedIdsRef.current, itemId);
          }
          playSoftChime();
        }
        // 高频进度事件仅更新轻量 external store，绝不触发根 App/MainWindow/列表重绘
        upsertTransferProgress(event.payload);
        return;
      } else if (event.type === 'roomCleared') {
        // 清房时同步清空残留僵尸活跃进度条
        setTransfersSnapshot([]);
      } else if (event.type === 'pulseWave') {
        return;
      } else if (event.type === 'error') {
        pushToast('error', event.payload.code, event.payload.message);
      }

      setState((prev) => {
        if (!prev) return prev;
        switch (event.type) {
          case 'roomSnapshot':
            return {
              ...prev,
              items: event.payload.items,
              collab: event.payload.collab,
              clients: event.payload.clients,
              security: event.payload.security,
              peers: event.payload.peers,
              updatedAt: event.payload.serverTime,
            };
          case 'itemAdded': {
            const exists = prev.items.some((i) => i.id === event.payload.id);
            return exists ? prev : { ...prev, items: [event.payload, ...prev.items] };
          }
          case 'itemRemoved':
            return {
              ...prev,
              items: prev.items.filter((i) => i.id !== event.payload.id),
            };
          case 'roomCleared':
            return {
              ...prev,
              items: [],
              collab: event.payload.keepCollab
                ? prev.collab
                : { ...prev.collab, content: '' },
            };
          case 'collabUpdated':
            if (event.payload.version < prev.collab.version) return prev;
            return { ...prev, collab: event.payload };
          case 'clientsUpdated':
            return { ...prev, clients: event.payload };
          case 'peerDiscovered': {
            const idx = prev.peers.findIndex((p) => p.id === event.payload.id);
            const nextPeers =
              idx >= 0
                ? prev.peers.map((p) =>
                    p.id === event.payload.id ? event.payload : p,
                  )
                : [...prev.peers, event.payload];
            return { ...prev, peers: nextPeers };
          }
          case 'securityUpdated':
            return { ...prev, security: event.payload };
          default:
            return prev;
        }
      });
    };

    void getAppState()
      .then((snap) => {
        if (!active) return;
        setTransfersSnapshot(snap.transfers);
        setState(snap);
      })
      .catch((err) => {
        pushToast('error', '初始化状态失败', String(err));
      });

    void Promise.all([
      listenStateChanged((snap) => {
        if (!active) return;
        setTransfersSnapshot(snap.transfers);
        setState((prev) =>
          prev ? { ...snap, transfers: prev.transfers } : snap,
        );
      }),
      listenWsEvent((ev) => {
        if (active) handleWsEvent(ev);
      }),
      listenShelfState((shelf) => {
        if (active) {
          setState((prev) => (prev ? { ...prev, shelf } : prev));
        }
      }),
      listenToast((t) => {
        if (!active) return;
        if (
          t.level === 'success' &&
          t.title === '剪贴板已推送到房间' &&
          Date.now() < suppressClipToastUntilRef.current
        ) {
          return;
        }
        pushToast(t.level, t.title, t.description ?? undefined);
      }),
      listenHotkeyTriggered((payload) => {
        if (!active || isShelfRef.current) return;
        if (
          payload.action !== 'push_clipboard' &&
          payload.action !== 'clipboard-push'
        ) {
          return;
        }
        const itemId = payload.itemId;
        if (!itemId) return;
        if (recentHotkeyUndoIdsRef.current.has(itemId)) return;
        markCappedSet(recentHotkeyUndoIdsRef.current, itemId, 60);
        suppressClipToastUntilRef.current = Date.now() + 2500;
        const preview = (payload.title ?? '').replace(/\s+/g, ' ').trim();
        const desc = preview
          ? preview.length > 42
            ? `${preview.slice(0, 42)}…`
            : preview
          : '已加入房间，可点击右侧撤回';
        let toastId = '';
        toastId = pushToast('success', '已发送剪贴板', desc, {
          durationMs: 5500,
          action: {
            label: '撤回',
            onClick: async () => {
              try {
                await removeItem(itemId);
                if (toastId) dismissToast(toastId);
                pushToast('info', '已撤回剪贴板投送');
              } catch (err) {
                pushToast('error', '撤回失败', String(err));
              }
            },
          },
        });
      }),
    ]).then((fns) => {
      if (!active) {
        fns.forEach((fn) => fn());
        return;
      }
      unlisteners.push(...fns);
    });

    return () => {
      active = false;
      unlisteners.forEach((fn) => fn());
    };
  }, [dismissToast, isShelf, pushToast]);

  const handleStateChange = useCallback(
    (next: SetStateAction<AppStateSnapshot>) => {
      setState((prev) => {
        if (typeof next === 'function') {
          return prev ? next(prev) : prev;
        }
        return next;
      });
    },
    [],
  );

  if (!state) {
    return (
      <div
        className="flex h-full w-full items-center justify-center"
        style={{ background: isShelf ? 'transparent' : 'var(--bg-canvas)' }}
      >
        <div
          className="h-6 w-6 animate-spin rounded-full border-2 border-t-transparent"
          style={{ borderColor: 'var(--brand-cyan)', borderTopColor: 'transparent' }}
        />
      </div>
    );
  }

  return (
    <>
      {isShelf ? (
        <DropShelf state={state} onToast={pushToast} />
      ) : (
        <MainWindow
          state={state}
          effectiveTheme={effectiveTheme}
          clientId={clientId}
          autoCopyClipboard={autoCopyClipboard}
          lastIncomingItem={lastIncomingItem}
          onStateChange={handleStateChange}
          onAutoCopyChange={setAutoCopyClipboard}
          onToast={pushToast}
          onDismissToast={dismissToast}
          onBannerVisibleChange={setBannerVisible}
        />
      )}

      {!isShelf && (
        <ToastStack
          toasts={toasts}
          onDismiss={dismissToast}
          offsetTop={bannerVisible ? 88 : 54}
        />
      )}
    </>
  );
}
