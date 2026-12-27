import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import {
  FileText,
  FolderOpen,
  Layers,
  Radar,
  UploadCloud,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AdbHdcDevice,
  AddWatcherRequest,
  AppSettings,
  AppStateSnapshot,
  HistoryRecord,
  InstallResult,
  RoomItem,
  RoomSecurityConfig,
  ToastLevel,
  WatchedFolder,
} from '@qdrop/shared-types';
import {
  addLocalFiles,
  addTextItem,
  clearHistory,
  clearRoom,
  copyTextToClipboard,
  devAddWatcher,
  devInstallPackage,
  devListDevices,
  devListWatchers,
  devRemoveWatcher,
  devToggleWatcher,
  exportRoomZip,
  getHistory,
  hideWindow,
  isTauriEnv,
  isWindowAlwaysOnTop,
  listPeers,
  listenWsEvent,
  minimizeWindow,
  openExternalUrl,
  openFile,
  pickFiles,
  pickFolder,
  pushClipboardToRoom,
  removeItem,
  revealInExplorer,
  sendPulseWave,
  sendToPeer,
  setWindowAlwaysOnTop,
  subscribeFileDragDrop,
  switchNetwork,
  toggleShelf,
  updateCollabDoc,
  updateSecurity,
  updateSettings,
} from '../api/bridge';
import { TitleBar } from './TitleBar';
import { ConnectionBar } from './ConnectionBar';
import { RoomTab } from './RoomTab';
import type { ShelfEdge, ToolsSubTab } from './DevToolsTab';
import { DraggableTabBar } from './DraggableTabBar';
import type { ToastOptions } from './ToastStack';
import { playAirPop, playConnectChord, playSoftChime } from '../utils/sound';
import { formatBytes, getFriendlyDeviceName } from '../utils/format';

type MainTab = 'room' | 'collab' | 'radar' | 'tools';

const loadCollabTab = () =>
  import('./CollabTab').then((m) => ({ default: m.CollabTab }));
const loadRadarTab = () =>
  import('./RadarTab').then((m) => ({ default: m.RadarTab }));
const loadDevToolsTab = () =>
  import('./DevToolsTab').then((m) => ({ default: m.DevToolsTab }));

const CollabTab = lazy(loadCollabTab);
const RadarTab = lazy(loadRadarTab);
const DevToolsTab = lazy(loadDevToolsTab);

function preloadTab(tab: MainTab): void {
  if (tab === 'collab') {
    void loadCollabTab().catch(() => {});
  } else if (tab === 'radar') {
    void loadRadarTab().catch(() => {});
  } else if (tab === 'tools') {
    void loadDevToolsTab().catch(() => {});
  }
}

interface TabErrorBoundaryProps {
  resetKey: string;
  onRetry?: () => void;
  children: ReactNode;
}

interface TabErrorBoundaryState {
  hasError: boolean;
}

class TabErrorBoundary extends Component<
  TabErrorBoundaryProps,
  TabErrorBoundaryState
> {
  state: TabErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): TabErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // 已由回退界面柔和接管，避免分片异常击穿主窗口
  }

  componentDidUpdate(prevProps: TabErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  private handleRetry = (): void => {
    this.props.onRetry?.();
    this.setState({ hasError: false });
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 pb-8 text-center">
        <div className="glass-card flex max-w-[280px] flex-col items-center rounded-[22px] px-6 py-5">
          <p
            className="text-[13.5px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            页面模块暂时加载失败
          </p>
          <p
            className="mt-1.5 text-[12px] leading-relaxed"
            style={{ color: 'var(--text-tertiary)' }}
          >
            可能是应用刚完成更新或资源短暂抖动，请点击重试
          </p>
          <button
            type="button"
            onClick={this.handleRetry}
            className="mt-4 rounded-full px-4 py-1.5 text-[12px] font-semibold text-white transition active:scale-95"
            style={{
              background: 'var(--brand-gradient)',
              boxShadow: 'var(--shadow-brand)',
            }}
          >
            重新加载
          </button>
        </div>
      </div>
    );
  }
}

function TabSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 px-3.5 pb-3 pt-1">
      <div
        className="glass-card-lite h-24 w-full animate-pulse rounded-[20px]"
        style={{ opacity: 0.72 }}
      />
      <div
        className="glass-card-lite h-16 w-full animate-pulse rounded-[18px]"
        style={{ opacity: 0.54 }}
      />
      <div
        className="glass-card-lite h-16 w-full animate-pulse rounded-[18px]"
        style={{ opacity: 0.36 }}
      />
    </div>
  );
}

const LS_AUTO_COPY = 'qdrop.autoCopyClipboard';
const CLIENT_AURORA_COOLDOWN_MS = 5 * 60 * 1000;
const CLIPBOARD_UNDO_DURATION_MS = 5500;

function formatClipboardPreview(item: RoomItem): string {
  const raw = item.fileMeta?.fileName ?? item.textContent ?? item.title ?? '';
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return '已加入房间，可点击右侧撤回';
  return compact.length > 42 ? `${compact.slice(0, 42)}…` : compact;
}

interface MainWindowProps {
  state: AppStateSnapshot;
  effectiveTheme: 'light' | 'dark';
  clientId: string;
  autoCopyClipboard: boolean;
  lastIncomingItem?: { id: string; seq: number } | null;
  onStateChange: (next: AppStateSnapshot) => void;
  onAutoCopyChange: (enabled: boolean) => void;
  onToast: (
    level: ToastLevel,
    title: string,
    description?: string,
    options?: ToastOptions,
  ) => string | void;
  onDismissToast: (id: string) => void;
}

const TAB_ITEMS: { key: MainTab; label: string; icon: React.ReactNode }[] = [
  { key: 'room', label: '房间', icon: <Layers className="h-3.5 w-3.5" /> },
  { key: 'collab', label: '协同', icon: <FileText className="h-3.5 w-3.5" /> },
  { key: 'radar', label: '雷达', icon: <Radar className="h-3.5 w-3.5" /> },
  { key: 'tools', label: '工具箱', icon: <Wrench className="h-3.5 w-3.5" /> },
];

export function MainWindow({
  state,
  effectiveTheme,
  clientId,
  autoCopyClipboard,
  lastIncomingItem = null,
  onStateChange,
  onAutoCopyChange,
  onToast,
  onDismissToast,
}: MainWindowProps) {
  const [activeTab, setActiveTab] = useState<MainTab>('room');
  const [toolsSubTab, setToolsSubTab] = useState<ToolsSubTab>('devdrop');
  const [qrOpen, setQrOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [lightbox, setLightbox] = useState<{ url: string; title: string } | null>(null);
  const [lightboxFailed, setLightboxFailed] = useState(false);

  const [devices, setDevices] = useState<AdbHdcDevice[]>([]);
  const [watchers, setWatchers] = useState<WatchedFolder[]>(state.watchers);
  const [history, setHistory] = useState<HistoryRecord[]>([]);
  const [installLog, setInstallLog] = useState<string[]>([]);
  const [installing, setInstalling] = useState(false);
  const [exportingZip, setExportingZip] = useState(false);
  const [preselectInstallId, setPreselectInstallId] = useState<string | null>(null);
  const [auroraActive, setAuroraActive] = useState(false);
  const [auroraBanner, setAuroraBanner] = useState<{ id: number; text: string } | null>(null);
  const [bottomCatchActive, setBottomCatchActive] = useState(false);
  const [recentRemoteIds, setRecentRemoteIds] = useState<Set<string>>(() => new Set());
  const [tabRetryNonce, setTabRetryNonce] = useState(0);

  const retryTabLoad = useCallback(() => {
    setTabRetryNonce((n) => n + 1);
  }, []);

  const ActiveCollabTab = useMemo(
    () => (tabRetryNonce === 0 ? CollabTab : lazy(loadCollabTab)),
    [tabRetryNonce],
  );
  const ActiveRadarTab = useMemo(
    () => (tabRetryNonce === 0 ? RadarTab : lazy(loadRadarTab)),
    [tabRetryNonce],
  );
  const ActiveDevToolsTab = useMemo(
    () => (tabRetryNonce === 0 ? DevToolsTab : lazy(loadDevToolsTab)),
    [tabRetryNonce],
  );

  const shelfEdge: ShelfEdge = state.settings.shelfEdge === 'left' ? 'left' : 'right';

  const inTauri = isTauriEnv();
  const stateRef = useRef(state);
  stateRef.current = state;
  const activeTabRef = useRef<MainTab>(activeTab);
  activeTabRef.current = activeTab;
  const toolsSubTabRef = useRef<ToolsSubTab>(toolsSubTab);
  toolsSubTabRef.current = toolsSubTab;
  const historyQueryRef = useRef<string>('');
  const historyRefreshTimerRef = useRef<number | null>(null);
  const historyReqSeqRef = useRef(0);
  const prevClientIdsRef = useRef<Set<string> | null>(null);
  const clientAuroraCooldownRef = useRef<Map<string, number>>(new Map());
  const auroraTimerRef = useRef<number | null>(null);
  const auroraBannerTimerRef = useRef<number | null>(null);
  const bottomCatchTimerRef = useRef<number | null>(null);
  const remoteItemTimersRef = useRef<number[]>([]);

  useEffect(() => {
    setWatchers(state.watchers);
  }, [state.watchers]);

  /* 卸载时统一清理动效定时器 */
  useEffect(() => {
    return () => {
      if (auroraTimerRef.current !== null) window.clearTimeout(auroraTimerRef.current);
      if (auroraBannerTimerRef.current !== null) window.clearTimeout(auroraBannerTimerRef.current);
      if (bottomCatchTimerRef.current !== null) window.clearTimeout(bottomCatchTimerRef.current);
      remoteItemTimersRef.current.forEach((id) => window.clearTimeout(id));
      remoteItemTimersRef.current = [];
    };
  }, []);

  /* #3 NameDrop 同款「连接极光脉冲」：检测新扫码设备接入（同设备 5 分钟冷却防息屏重连轰炸） */
  useEffect(() => {
    const now = Date.now();
    const currentIds = new Set(state.clients.map((cli) => cli.clientId));
    if (prevClientIdsRef.current === null) {
      prevClientIdsRef.current = currentIds;
      for (const id of currentIds) {
        clientAuroraCooldownRef.current.set(id, now);
      }
      return;
    }

    const newlyJoined = state.clients.filter(
      (cli) => !prevClientIdsRef.current!.has(cli.clientId),
    );
    prevClientIdsRef.current = currentIds;

    const eligible = newlyJoined.filter((cli) => {
      const last = clientAuroraCooldownRef.current.get(cli.clientId) ?? 0;
      return now - last >= CLIENT_AURORA_COOLDOWN_MS;
    });

    for (const cli of eligible) {
      clientAuroraCooldownRef.current.set(cli.clientId, now);
    }

    if (eligible.length > 0) {
      const latest = eligible[eligible.length - 1];
      const friendly = getFriendlyDeviceName(
        latest.deviceName,
        latest.clientId,
        latest.platform,
      );

      setAuroraActive(false);
      // 下一帧重启动画，确保连续扫码时极光脉冲每次都丝滑重播
      window.requestAnimationFrame(() => {
        setAuroraActive(true);
      });
      if (auroraTimerRef.current !== null) window.clearTimeout(auroraTimerRef.current);
      auroraTimerRef.current = window.setTimeout(() => {
        setAuroraActive(false);
        auroraTimerRef.current = null;
      }, 1220);

      setAuroraBanner({ id: Date.now(), text: `✨ ${friendly} 已接通光桥` });
      if (auroraBannerTimerRef.current !== null) {
        window.clearTimeout(auroraBannerTimerRef.current);
      }
      auroraBannerTimerRef.current = window.setTimeout(() => {
        setAuroraBanner(null);
        auroraBannerTimerRef.current = null;
      }, 2450);

      if (stateRef.current.settings.soundEnabled) {
        playConnectChord();
      }
    }
  }, [state.clients]);

  /* #2 桌面端承接「隔空飞入」动效：仅响应来自 App 的实时单条 itemAdded 事件（杜绝重连快照集体飞入） */
  useEffect(() => {
    if (!lastIncomingItem) return;
    const itemId = lastIncomingItem.id;

    setRecentRemoteIds((prev) => {
      const next = new Set(prev);
      next.add(itemId);
      return next;
    });

    const tid = window.setTimeout(() => {
      remoteItemTimersRef.current = remoteItemTimersRef.current.filter((t) => t !== tid);
      setRecentRemoteIds((prev) => {
        if (!prev.has(itemId)) return prev;
        const next = new Set(prev);
        next.delete(itemId);
        return next;
      });
    }, 1280);
    remoteItemTimersRef.current.push(tid);

    setBottomCatchActive(false);
    window.requestAnimationFrame(() => {
      setBottomCatchActive(true);
    });
    if (bottomCatchTimerRef.current !== null) {
      window.clearTimeout(bottomCatchTimerRef.current);
    }
    bottomCatchTimerRef.current = window.setTimeout(() => {
      setBottomCatchActive(false);
      bottomCatchTimerRef.current = null;
    }, 980);
  }, [lastIncomingItem]);

  useEffect(() => {
    void isWindowAlwaysOnTop()
      .then((val) => setPinned(val))
      .catch(() => {});
  }, []);

  const refreshDevices = useCallback(async () => {
    try {
      const list = await devListDevices();
      setDevices(list);
    } catch (err) {
      onToast('error', '探测真机失败', String(err));
    }
  }, [onToast]);

  const refreshHistory = useCallback(
    async (query?: string) => {
      const effectiveQuery =
        query !== undefined ? query : historyQueryRef.current;
      if (query !== undefined) {
        historyQueryRef.current = query;
      }
      const seq = ++historyReqSeqRef.current;
      try {
        const list = await getHistory(80, 0, effectiveQuery);
        // 丢弃过期竞态响应，确保快速搜索结果始终对应最新输入
        if (seq !== historyReqSeqRef.current) return;
        setHistory(list);
      } catch (err) {
        if (seq !== historyReqSeqRef.current) return;
        onToast('error', '读取历史失败', String(err));
      }
    },
    [onToast],
  );

  const refreshWatchers = useCallback(async () => {
    try {
      const list = await devListWatchers();
      setWatchers(list);
    } catch {
      // 静默忽略
    }
  }, []);

  useEffect(() => {
    void refreshDevices();
    void refreshHistory();
    void refreshWatchers();
  }, [refreshDevices, refreshHistory, refreshWatchers]);

  /* 停留在历史记录子页时，收到新 itemAdded 自动节流刷新历史 */
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listenWsEvent((ev) => {
      if (ev.type !== 'itemAdded') return;
      if (activeTabRef.current !== 'tools' || toolsSubTabRef.current !== 'history') {
        return;
      }
      if (historyRefreshTimerRef.current !== null) return;
      historyRefreshTimerRef.current = window.setTimeout(() => {
        historyRefreshTimerRef.current = null;
        void refreshHistory(historyQueryRef.current);
      }, 600);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
      if (historyRefreshTimerRef.current !== null) {
        window.clearTimeout(historyRefreshTimerRef.current);
        historyRefreshTimerRef.current = null;
      }
    };
  }, [refreshHistory]);

  /* 整窗拖拽文件投递 */
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void subscribeFileDragDrop({
      onDragState: (active) => setDragging(active),
      onDropPaths: (paths) => {
        void (async () => {
          try {
            const added = await addLocalFiles(paths);
            if (added.length === 0) {
              onToast('warning', '所选目录暂无可添加文件');
              return;
            }
            onToast('success', `已加入 ${added.length} 个文件到房间`);
            setActiveTab('room');
            void refreshHistory();
          } catch (err) {
            onToast('error', '添加文件失败', String(err));
          }
        })();
      },
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [onToast, refreshHistory]);

  const notifyClipboardSent = useCallback(
    (item: RoomItem) => {
      let toastId = '';
      const maybeId = onToast(
        'success',
        '已发送剪贴板',
        formatClipboardPreview(item),
        {
          durationMs: CLIPBOARD_UNDO_DURATION_MS,
          action: {
            label: '撤回',
            onClick: async () => {
              try {
                if (stateRef.current.settings.soundEnabled) {
                  playAirPop();
                }
                await removeItem(item.id);
                if (toastId) onDismissToast(toastId);
                onToast('info', '已撤回剪贴板投送');
                void refreshHistory();
              } catch (err) {
                onToast('error', '撤回失败', String(err));
              }
            },
          },
        },
      );
      if (typeof maybeId === 'string') {
        toastId = maybeId;
      }
    },
    [onDismissToast, onToast, refreshHistory],
  );

  /* 无感粘贴即发送（Paste-to-Send）：全局 Ctrl+V 监听（放过普通输入框，保护协同页编辑） */
  useEffect(() => {
    const pushFromClipboard = (hasFiles: boolean) => {
      void pushClipboardToRoom()
        .then((item) => {
          notifyClipboardSent(item);
          if (activeTabRef.current !== 'collab') {
            setActiveTab('room');
          }
          void refreshHistory();
        })
        .catch((err) => {
          const msg = String(err);
          if (hasFiles || !msg.includes('没有可用')) {
            onToast('error', '粘贴投送失败', msg);
          }
        });
    };

    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      // 放过所有普通 <input>（设备名、历史搜索、PIN 输入框等），不再误触发投送或强跳房间
      if (target && target.tagName === 'INPUT') {
        return;
      }
      const isEditable = Boolean(
        target &&
          (target.tagName === 'TEXTAREA' || target.isContentEditable),
      );
      const clipItems = Array.from(e.clipboardData?.items ?? []);
      const clipFiles = Array.from(e.clipboardData?.files ?? []);
      const hasFiles = clipFiles.length > 0 || clipItems.some((it) => it.kind === 'file');
      const hasNonImageFile =
        clipFiles.some((f) => !f.type.startsWith('image/')) ||
        clipItems.some((it) => it.kind === 'file' && !it.type.startsWith('image/'));
      const text = e.clipboardData?.getData('text/plain') ?? '';

      if (isEditable) {
        // 含真实非图片文件，或纯图片/空文本（Tauri 原生剪贴板文件/截图）时触发直推
        if (hasNonImageFile || (text.trim().length === 0 && (hasFiles || inTauri))) {
          e.preventDefault();
          pushFromClipboard(hasFiles);
        }
        return;
      }

      if (hasNonImageFile || (text.trim().length === 0 && (hasFiles || inTauri))) {
        e.preventDefault();
        pushFromClipboard(hasFiles);
        return;
      }
      if (text.trim()) {
        e.preventDefault();
        void addTextItem(text.trim(), 'text/plain', '粘贴速传')
          .then((item) => {
            notifyClipboardSent(item);
            if (activeTabRef.current !== 'collab') {
              setActiveTab('room');
            }
            void refreshHistory();
          })
          .catch((err) => onToast('error', '文本发送失败', String(err)));
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [notifyClipboardSent, onToast, inTauri, refreshHistory]);

  const handleToggleTheme = async () => {
    const nextTheme = effectiveTheme === 'light' ? 'dark' : 'light';
    try {
      const updated = await updateSettings({ ...state.settings, theme: nextTheme });
      onStateChange({ ...state, settings: updated });
    } catch (err) {
      onToast('error', '切换主题失败', String(err));
    }
  };

  const handleToggleDevMode = async () => {
    const nextVal = !state.settings.devMode;
    try {
      const updated = await updateSettings({ ...state.settings, devMode: nextVal });
      onStateChange({ ...state, settings: updated });
      onToast(
        'info',
        nextVal ? 'DevDrop 已开启' : 'DevDrop 已关闭',
        nextVal ? '已就绪 adb / hdc 真机推装与构建监听' : undefined,
      );
    } catch (err) {
      onToast('error', '更新设置失败', String(err));
    }
  };

  const handleToggleShelf = async () => {
    try {
      const visible = await toggleShelf();
      onStateChange({ ...state, shelf: { ...state.shelf, visible } });
      onToast('info', visible ? 'QDrop 悬浮舱已唤出' : 'QDrop 悬浮舱已隐藏');
    } catch (err) {
      onToast('error', '切换悬浮胶囊失败', String(err));
    }
  };

  const handleTogglePin = async () => {
    const next = !pinned;
    try {
      await setWindowAlwaysOnTop(next);
      setPinned(next);
      onToast('info', next ? '窗口已置顶' : '已取消置顶');
    } catch (err) {
      onToast('error', '切换置顶失败', String(err));
    }
  };

  const handleSwitchNetwork = async (interfaceName: string) => {
    try {
      const snap = await switchNetwork(interfaceName);
      onStateChange(snap);
      onToast('success', '已切换监听网卡', snap.serverUrl);
    } catch (err) {
      onToast('error', '切换网卡失败', String(err));
    }
  };

  const handleCopyText = useCallback(
    async (text: string, label = '已复制到剪贴板') => {
      try {
        await copyTextToClipboard(text);
        onToast('success', label);
      } catch (err) {
        onToast('error', '复制失败', String(err));
      }
    },
    [onToast],
  );

  const handleOpenFile = useCallback(
    async (path: string) => {
      try {
        await openFile(path);
      } catch (err) {
        onToast('error', '打开失败', String(err));
      }
    },
    [onToast],
  );

  const handleOpenUrl = useCallback(
    async (url: string) => {
      try {
        await openExternalUrl(url);
      } catch (err) {
        onToast('error', '打开链接失败', String(err));
      }
    },
    [onToast],
  );

  const handleRevealFile = useCallback(
    async (path: string) => {
      try {
        await revealInExplorer(path);
      } catch (err) {
        onToast('error', '打开失败', String(err));
      }
    },
    [onToast],
  );

  const handleRemoveItem = useCallback(
    async (id: string) => {
      if (stateRef.current.settings.soundEnabled) {
        playAirPop();
      }
      await removeItem(id);
      onToast('info', '已从房间移除');
    },
    [onToast],
  );

  const handlePreviewImage = useCallback((url: string, title: string) => {
    setLightboxFailed(false);
    setLightbox({ url, title });
  }, []);

  const handleUpdateSecurity = async (config: RoomSecurityConfig) => {
    try {
      const updated = await updateSecurity(config);
      onStateChange({
        ...state,
        security: updated,
        qrUrl: updated.tokenEnabled
          ? `${state.serverUrl}/?t=${encodeURIComponent(updated.token)}`
          : `${state.serverUrl}/`,
      });
      onToast('success', '安全设置已更新');
    } catch (err) {
      onToast('error', '更新安全设置失败', String(err));
    }
  };

  const handleInstallPackage = async (
    device: AdbHdcDevice,
    filePath: string,
    itemId?: string,
  ): Promise<InstallResult | null> => {
    setInstalling(true);
    const fileName = filePath.split(/[/\\]/).pop() || filePath;
    setInstallLog((prev) => [
      ...prev,
      `> 开始通过 ${device.kind} 推装 ${fileName} → ${device.name}`,
    ]);
    try {
      const res = await devInstallPackage(device.id, device.kind, filePath, itemId);
      const lines = [
        res.stdout?.trim(),
        res.stderr?.trim(),
        res.ok
          ? `✓ 推装成功 (${res.durationMs} ms)`
          : `✗ 推装失败: ${res.error || '未知错误'}`,
      ].filter(Boolean) as string[];
      setInstallLog((prev) => [...prev, ...lines]);
      onToast(
        res.ok ? 'success' : 'error',
        res.ok ? '安装包推装成功' : '安装包推装失败',
        `${device.name} · ${fileName}`,
      );
      void refreshHistory();
      return res;
    } catch (err) {
      setInstallLog((prev) => [...prev, `✗ 异常: ${String(err)}`]);
      onToast('error', '推装执行失败', String(err));
      return null;
    } finally {
      setInstalling(false);
    }
  };

  const handleQuickInstall = useCallback(
    (item: RoomItem) => {
      setPreselectInstallId(item.id);
      setActiveTab('tools');
      setToolsSubTab('devdrop');
      void refreshDevices();
    },
    [refreshDevices],
  );

  const handleAddWatcher = async (req: AddWatcherRequest) => {
    try {
      const created = await devAddWatcher(req);
      setWatchers((prev) => [created, ...prev]);
      onToast('success', '已添加构建监听目录', created.label);
    } catch (err) {
      onToast('error', '添加监听失败', String(err));
    }
  };

  const handleToggleWatcher = async (id: string, enabled: boolean) => {
    try {
      const updated = await devToggleWatcher(id, enabled);
      setWatchers((prev) => prev.map((w) => (w.id === id ? updated : w)));
    } catch (err) {
      onToast('error', '切换监听状态失败', String(err));
    }
  };

  const handleRemoveWatcher = async (id: string) => {
    try {
      await devRemoveWatcher(id);
      setWatchers((prev) => prev.filter((w) => w.id !== id));
      onToast('info', '已移除监听目录');
    } catch (err) {
      onToast('error', '移除监听失败', String(err));
    }
  };

  const handleUpdateSettings = async (next: AppSettings) => {
    try {
      const updated = await updateSettings(next);
      onStateChange({ ...state, settings: updated });
      onToast('success', '偏好设置已保存');
    } catch (err) {
      onToast('error', '保存设置失败', String(err));
    }
  };

  const handleShelfEdgeChange = async (edge: ShelfEdge) => {
    try {
      const updated = await updateSettings({ ...state.settings, shelfEdge: edge });
      onStateChange({ ...state, settings: updated });
      onToast('info', `悬浮胶囊已停靠屏幕${edge === 'left' ? '左侧' : '右侧'}`);
    } catch (err) {
      onToast('error', '切换停靠边失败', String(err));
    }
  };

  const handleAutoCopyChange = (enabled: boolean) => {
    onAutoCopyChange(enabled);
    window.localStorage.setItem(LS_AUTO_COPY, enabled ? '1' : '0');
    onToast('info', enabled ? '已开启来信自动写入剪贴板' : '已关闭自动写入剪贴板');
  };

  const handleExportZip = async () => {
    if (exportingZip) return;
    setExportingZip(true);
    try {
      const res = await exportRoomZip();
      if (stateRef.current.settings.soundEnabled) {
        playSoftChime();
      }
      onToast(
        'success',
        `已打包 ${res.fileCount} 个文件`,
        `${res.fileName} · ${formatBytes(res.sizeBytes)}`,
        {
          durationMs: 6500,
          action: {
            label: '打开文件夹',
            busyLabel: '打开中…',
            icon: <FolderOpen className="h-3 w-3 shrink-0" />,
            onClick: async () => {
              try {
                await revealInExplorer(res.localPath);
              } catch (err) {
                onToast('error', '打开文件夹失败', String(err));
              }
            },
          },
        },
      );
    } catch (err) {
      onToast('error', '打包 ZIP 失败', String(err));
    } finally {
      setExportingZip(false);
    }
  };

  return (
    <div
      className={`flex h-full w-full items-center justify-center ${
        inTauri ? '' : 'p-4'
      }`}
    >
      <div
        className={`qdrop-shell-bg relative flex flex-col overflow-hidden ${
          inTauri
            ? 'h-full w-full rounded-[8px]'
            : 'h-[800px] max-h-[calc(100vh-32px)] w-[680px] max-w-[calc(100vw-32px)] rounded-[28px]'
        }`}
        style={
          inTauri
            ? { border: 'none', boxShadow: 'none' }
            : {
                border: '1px solid var(--border-default)',
                boxShadow: 'var(--shadow-lg)',
              }
        }
      >
        {/* 窗口顶缘流体极光脉冲光带（#3 新设备接入触发） */}
        {auroraActive && (
          <div
            aria-hidden="true"
            className="animate-aurora-sweep pointer-events-none absolute inset-x-0 top-0 z-40 h-20"
            style={{
              background:
                'radial-gradient(68% 95% at 50% 0%, rgba(0, 229, 212, 0.34) 0%, rgba(56, 189, 248, 0.22) 48%, rgba(13, 110, 255, 0.0) 100%)',
            }}
          />
        )}

        {/* 顶缘弹性连接提示胶囊 */}
        {auroraBanner && (
          <div
            key={auroraBanner.id}
            role="status"
            aria-live="polite"
            className="animate-connect-pill pointer-events-none absolute top-11 left-1/2 z-50 flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-semibold whitespace-nowrap text-white"
            style={{
              background: 'linear-gradient(135deg, #00D8C8 0%, #0D6EFF 100%)',
              boxShadow:
                '0 10px 28px rgba(13, 110, 255, 0.32), 0 0 16px rgba(0, 229, 212, 0.4)',
            }}
          >
            <span>{auroraBanner.text}</span>
          </div>
        )}

        {/* 窗口底缘「隔空接住」青蓝光弧（#2 手机甩入新条目瞬间闪现） */}
        {bottomCatchActive && (
          <div
            aria-hidden="true"
            className="animate-bottom-catch-arc pointer-events-none absolute inset-x-6 bottom-0 z-40 h-14 rounded-t-full"
            style={{
              background:
                'radial-gradient(65% 100% at 50% 100%, rgba(0, 229, 212, 0.36) 0%, rgba(56, 189, 248, 0.16) 52%, transparent 100%)',
            }}
          />
        )}

        {/* 无边框自绘标题栏 */}
        <TitleBar
          devMode={state.settings.devMode}
          shelfVisible={state.shelf.visible}
          effectiveTheme={effectiveTheme}
          pinned={pinned}
          serverRunning={state.serverRunning}
          onToggleDevMode={() => void handleToggleDevMode()}
          onToggleShelf={() => void handleToggleShelf()}
          onToggleTheme={() => void handleToggleTheme()}
          onTogglePin={() => void handleTogglePin()}
          onMinimize={() => void minimizeWindow()}
          onHideToTray={() => {
            if (inTauri) {
              void hideWindow();
            } else {
              onToast('info', '预览模式：在桌面端将收起至系统托盘');
            }
          }}
        />

        {/* 连接与安全顶栏 */}
        <ConnectionBar
          qrUrl={state.qrUrl}
          serverUrl={state.serverUrl}
          interfaces={state.interfaces}
          clients={state.clients}
          security={state.security}
          qrOpen={qrOpen}
          auroraActive={auroraActive}
          onToggleQr={() => setQrOpen((v) => !v)}
          onSwitchNetwork={(name) => void handleSwitchNetwork(name)}
          onCopyLink={() => void handleCopyText(state.qrUrl, '房间链接已复制')}
          onUpdateSecurity={(cfg) => void handleUpdateSecurity(cfg)}
          onWarning={(title, desc) => onToast('warning', title, desc)}
        />

        {/* 4 大清爽页签（支持拖动切换与阈值吸附液态胶囊） */}
        <nav className="shrink-0 px-3.5 pb-2.5">
          <DraggableTabBar
            items={TAB_ITEMS}
            activeKey={activeTab}
            ariaLabel="主功能切换"
            variant="main"
            soundEnabled={state.settings.soundEnabled}
            onHoverKey={preloadTab}
            onChange={(tab) => {
              setActiveTab(tab);
              setQrOpen(false);
            }}
          />
        </nav>

        {/* 主内容视图 */}
        <main className="flex min-h-0 flex-1 flex-col">
          {activeTab === 'room' && (
            <RoomTab
              items={state.items}
              serverUrl={state.serverUrl}
              token={state.security.token}
              tokenEnabled={state.security.tokenEnabled}
              hostPinSession={state.hostPinSession}
              devMode={state.settings.devMode}
              recentRemoteIds={recentRemoteIds}
              exportingZip={exportingZip}
              onSendText={async (text) => {
                await addTextItem(text);
                onToast('success', '已发送到房间');
                void refreshHistory();
              }}
              onPickFiles={async () => {
                const paths = await pickFiles(true);
                if (paths.length === 0) return;
                const added = await addLocalFiles(paths);
                if (added.length === 0) {
                  onToast('warning', '所选位置暂无可添加文件');
                  return;
                }
                onToast('success', `已添加 ${added.length} 个文件`);
                void refreshHistory();
              }}
              onPickFolder={async () => {
                const folder = await pickFolder();
                if (!folder) return;
                const added = await addLocalFiles([folder]);
                if (added.length === 0) {
                  onToast('warning', '所选目录暂无可添加文件', folder);
                  return;
                }
                onToast('success', `已添加 ${added.length} 个文件到房间`, folder);
                void refreshHistory();
              }}
              onPushClipboard={async () => {
                try {
                  const item = await pushClipboardToRoom();
                  notifyClipboardSent(item);
                  void refreshHistory();
                } catch (err) {
                  const msg = String(err);
                  if (msg.includes('没有可用')) {
                    onToast('warning', '剪贴板暂无可投送内容', msg);
                  } else {
                    onToast('error', '推送剪贴板失败', msg);
                  }
                }
              }}
              onCopyText={handleCopyText}
              onOpenFile={handleOpenFile}
              onOpenUrl={handleOpenUrl}
              onRevealFile={handleRevealFile}
              onRemoveItem={handleRemoveItem}
              onClearRoom={async () => {
                if (stateRef.current.settings.soundEnabled) {
                  playAirPop();
                }
                await clearRoom(true);
                onToast('info', '房间已清空（协作笔记已保留）');
              }}
              onExportZip={handleExportZip}
              onPreviewImage={handlePreviewImage}
              onQuickInstall={handleQuickInstall}
            />
          )}

          {activeTab === 'collab' && (
            <TabErrorBoundary resetKey={activeTab} onRetry={retryTabLoad}>
              <Suspense fallback={<TabSkeleton />}>
                <ActiveCollabTab
                  collab={state.collab}
                  deviceName={state.settings.deviceName}
                  clientId={clientId}
                  onSaveCollab={async (content, baseVersion) => {
                    const res = await updateCollabDoc(stateRef.current, {
                      content,
                      baseVersion,
                      clientId,
                      deviceName: stateRef.current.settings.deviceName,
                    });
                    if (res.ok) {
                      onStateChange({ ...stateRef.current, collab: res.doc });
                    } else if (res.conflict) {
                      onStateChange({ ...stateRef.current, collab: res.doc });
                    }
                    return res;
                  }}
                  onCopyText={handleCopyText}
                />
              </Suspense>
            </TabErrorBoundary>
          )}

          {activeTab === 'radar' && (
            <TabErrorBoundary resetKey={activeTab} onRetry={retryTabLoad}>
              <Suspense fallback={<TabSkeleton />}>
                <ActiveRadarTab
                  peers={state.peers}
                  clients={state.clients}
                  hostName={state.settings.deviceName}
                  soundEnabled={state.settings.soundEnabled}
                  items={state.items}
                  onToast={onToast}
                  onRefreshPeers={async () => {
                    const peers = await listPeers();
                    onStateChange({ ...stateRef.current, peers });
                  }}
                  onSendPulseWave={async (clientId, itemId) => {
                    try {
                      await sendPulseWave(clientId, itemId ?? null);
                    } catch (err) {
                      onToast('error', '发送光波失败', String(err));
                    }
                  }}
                  onSendToPeer={async (peerId, itemIds) => {
                    try {
                      const events = await sendToPeer(peerId, itemIds);
                      const failed = events.filter((ev) => ev.status === 'failed');
                      if (failed.length > 0) {
                        const reason = failed
                          .map((ev) => ev.error || ev.fileName)
                          .join('；');
                        onToast(
                          'error',
                          `直传失败（${failed.length}/${events.length} 项）`,
                          reason,
                        );
                      } else if (events.length > 0) {
                        onToast('success', `已直传 ${events.length} 项到对方设备`);
                      }
                      void refreshHistory();
                    } catch (err) {
                      onToast('error', '直传失败', String(err));
                    }
                  }}
                />
              </Suspense>
            </TabErrorBoundary>
          )}

          {activeTab === 'tools' && (
            <TabErrorBoundary resetKey={activeTab} onRetry={retryTabLoad}>
              <Suspense fallback={<TabSkeleton />}>
                <ActiveDevToolsTab
                  subTab={toolsSubTab}
                  onSubTabChange={(sub) => {
                    setToolsSubTab(sub);
                    if (sub === 'history') void refreshHistory(historyQueryRef.current);
                    if (sub === 'devdrop') {
                      void refreshDevices();
                      void refreshWatchers();
                    }
                  }}
                  items={state.items}
                  devices={devices}
                  watchers={watchers}
                  history={history}
                  settings={state.settings}
                  shelfEdge={shelfEdge}
                  autoCopyClipboard={autoCopyClipboard}
                  preselectedInstallItemId={preselectInstallId}
                  installLog={installLog}
                  installing={installing}
                  onRefreshDevices={refreshDevices}
                  onInstallPackage={handleInstallPackage}
                  onClearInstallLog={() => setInstallLog([])}
                  onPickLocalPackage={async () => {
                    const paths = await pickFiles(false);
                    return paths[0] ?? null;
                  }}
                  onAddWatcher={handleAddWatcher}
                  onToggleWatcher={handleToggleWatcher}
                  onRemoveWatcher={handleRemoveWatcher}
                  onPickFolder={pickFolder}
                  initialHistoryQuery={historyQueryRef.current}
                  onQueryHistory={refreshHistory}
                  onClearHistory={async () => {
                    await clearHistory();
                    setHistory([]);
                    onToast('info', '历史记录已清空');
                  }}
                  onOpenFile={handleOpenFile}
                  onRevealFile={handleRevealFile}
                  onUpdateSettings={handleUpdateSettings}
                  onChangeShelfEdge={(edge) => void handleShelfEdgeChange(edge)}
                  onChangeAutoCopyClipboard={handleAutoCopyChange}
                />
              </Suspense>
            </TabErrorBoundary>
          )}
        </main>

        {/* 全窗拖入文件高亮磁性遮罩 */}
        {dragging && (
          <div
            className={`animate-drop-glow pointer-events-none absolute inset-0 z-40 flex flex-col items-center justify-center backdrop-blur-md ${
              inTauri ? 'rounded-[8px]' : 'rounded-[24px]'
            }`}
            style={{ background: 'var(--brand-gradient-soft)' }}
          >
            <div
              className="mb-3 flex h-14 w-14 items-center justify-center rounded-3xl text-white"
              style={{
                background: 'var(--brand-gradient)',
                boxShadow: 'var(--shadow-brand)',
              }}
            >
              <UploadCloud className="h-7 w-7" />
            </div>
            <p
              className="text-[15px] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              松开以轻盈投送至 QDrop
            </p>
            <p
              className="mt-1 text-[12px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              支持多文件、图片与 .apk / .hap 安装包
            </p>
          </div>
        )}

        {/* 图片灯箱预览 */}
        {lightbox && (
          <div
            className="fixed inset-0 z-50 flex flex-col items-center justify-center p-5 backdrop-blur-md"
            style={{ background: 'var(--bg-overlay)' }}
            onClick={() => setLightbox(null)}
          >
            <button
              type="button"
              onClick={() => setLightbox(null)}
              className="absolute top-4 right-4 flex h-8 w-8 items-center justify-center rounded-full bg-white/90 text-slate-700 shadow-md transition hover:scale-105"
              aria-label="关闭预览"
            >
              <X className="h-4 w-4" />
            </button>
            {lightboxFailed ? (
              <div
                className="flex h-48 w-64 flex-col items-center justify-center rounded-2xl bg-slate-900/90 px-4 text-center text-slate-300 shadow-2xl"
                onClick={(e) => e.stopPropagation()}
              >
                <p className="text-[13px] font-medium">图片预览加载失败</p>
                <p className="mt-1 text-[11px] text-slate-400">
                  文件可能已被移除或暂无访问权限
                </p>
              </div>
            ) : (
              <img
                src={lightbox.url}
                alt={lightbox.title}
                className="max-h-[78%] max-w-full rounded-2xl object-contain shadow-2xl"
                onClick={(e) => e.stopPropagation()}
                onError={() => setLightboxFailed(true)}
              />
            )}
            <p className="mt-3 max-w-[85%] truncate rounded-full bg-black/50 px-3 py-1 text-[12px] text-white">
              {lightbox.title}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
