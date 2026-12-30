import type {
  ApiErrorBody,
  CollabDocState,
  ConnectedClient,
  PulseWavePayload,
  RoomItem,
  RoomSecurityConfig,
  RoomSnapshotPayload,
  TransferProgressEvent,
  WsClientEvent,
  WsServerEvent,
} from '@qdrop/shared-types';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getWsUrl } from '../lib/api';
import type { WsConnectionStatus } from '../types';

export interface RoomSocketHandlers {
  onSnapshot: (payload: RoomSnapshotPayload) => void;
  onItemAdded: (item: RoomItem) => void;
  onItemRemoved: (id: string, reason: string) => void;
  onRoomCleared: (keepCollab: boolean) => void;
  onCollabUpdated: (doc: CollabDocState) => void;
  onClientsUpdated: (clients: ConnectedClient[]) => void;
  onSecurityUpdated: (security: RoomSecurityConfig) => void;
  onTransferProgress?: (event: TransferProgressEvent) => void;
  onPulseWave?: (payload: PulseWavePayload) => void;
  onError?: (error: ApiErrorBody) => void;
}

export interface UseRoomSocketOptions {
  enabled: boolean;
  clientId: string;
  deviceName: string;
  handlers: RoomSocketHandlers;
}

const HEARTBEAT_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 15_000;
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 15_000;

/**
 * 房间级 WebSocket 长连接 Hook（含心跳保活、指数退避重连与前后台快照对齐）。
 *
 * 关键设计：
 * 1. 通过 `handlersRef` / `deviceNameRef` 隔离父组件重渲染，避免回调引用变化误断开长连接。
 * 2. 断线重连采用 `min(15s, 1s * 1.5^attempt) + 0~400ms` 随机抖动指数退避；离线时短路等待 `online` 事件。
 * 3. 页面切后台（`hidden`）时挂起 pong 超时定时器，避免移动端冻结 JS 后回前台集中误杀健康连接；
 *    切回前台若已断线立即归零退避重连，若仍连接则主动探活。
 * 4. 建连成功及调用 `requestSnapshot()` 时通过 `roomSnapshot` 事件做权威状态全量对齐。
 */
export function useRoomSocket({ enabled, clientId, deviceName, handlers }: UseRoomSocketOptions) {
  const [status, setStatus] = useState<WsConnectionStatus>('offline');
  const wsRef = useRef<WebSocket | null>(null);
  const handlersRef = useRef<RoomSocketHandlers>(handlers);
  const deviceNameRef = useRef<string>(deviceName);
  const retryAttemptRef = useRef<number>(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const heartbeatTimerRef = useRef<number | null>(null);
  const pongTimeoutRef = useRef<number | null>(null);
  const pingSentAtRef = useRef<number>(0);
  const lastMessageAtRef = useRef<number>(0);
  const hasConnectedOnceRef = useRef<boolean>(false);

  handlersRef.current = handlers;
  deviceNameRef.current = deviceName;

  const sendEvent = useCallback((event: WsClientEvent): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      ws.send(JSON.stringify(event));
      return true;
    } catch {
      return false;
    }
  }, []);

  const requestSnapshot = useCallback(() => {
    return sendEvent({ type: 'requestSnapshot', payload: {} });
  }, [sendEvent]);

  const sendDeviceName = useCallback(
    (name: string) => {
      return sendEvent({ type: 'updateDeviceName', payload: { deviceName: name } });
    },
    [sendEvent],
  );

  useEffect(() => {
    if (!enabled) {
      setStatus('offline');
      return;
    }

    let disposed = false;

    const clearPongTimeout = () => {
      if (pongTimeoutRef.current !== null) {
        window.clearTimeout(pongTimeoutRef.current);
        pongTimeoutRef.current = null;
      }
    };

    const clearTimers = () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (heartbeatTimerRef.current !== null) {
        window.clearInterval(heartbeatTimerRef.current);
        heartbeatTimerRef.current = null;
      }
      clearPongTimeout();
    };

    const closeSocket = () => {
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          // ignore
        }
      }
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      if (!navigator.onLine) {
        setStatus('offline');
        return;
      }
      setStatus('reconnecting');
      const attempt = retryAttemptRef.current;
      retryAttemptRef.current += 1;
      // 指数退避（1s 起步、1.5x 递增、15s 封顶）叠加随机抖动，防止多台设备同时重连产生惊群
      const base = Math.min(MAX_RETRY_MS, INITIAL_RETRY_MS * Math.pow(1.5, attempt));
      const jitter = Math.round(Math.random() * 400);
      reconnectTimerRef.current = window.setTimeout(() => {
        connect();
      }, base + jitter);
    };

    const sendPingProbe = (socket: WebSocket) => {
      if (disposed || wsRef.current !== socket || socket.readyState !== WebSocket.OPEN) {
        return;
      }
      const now = Date.now();
      const sent = sendEvent({ type: 'ping', payload: { ts: now } });
      if (!sent) return;
      pingSentAtRef.current = now;
      clearPongTimeout();
      // 后台或息屏时不启动 pong 超时定时器，避免切回前台后浏览器集中触发过期定时器误杀健康连接
      if (document.visibilityState === 'hidden') {
        return;
      }
      pongTimeoutRef.current = window.setTimeout(() => {
        pongTimeoutRef.current = null;
        if (disposed || wsRef.current !== socket) return;
        if (
          document.visibilityState === 'visible' &&
          lastMessageAtRef.current < pingSentAtRef.current &&
          Date.now() - pingSentAtRef.current >= PONG_TIMEOUT_MS
        ) {
          try {
            socket.close();
          } catch {
            // ignore
          }
        }
      }, PONG_TIMEOUT_MS);
    };

    const startHeartbeat = (socket: WebSocket) => {
      if (heartbeatTimerRef.current !== null) {
        window.clearInterval(heartbeatTimerRef.current);
      }
      clearPongTimeout();
      heartbeatTimerRef.current = window.setInterval(() => {
        sendPingProbe(socket);
      }, HEARTBEAT_INTERVAL_MS);
    };

    const connect = () => {
      if (disposed) return;
      clearTimers();
      closeSocket();

      if (!navigator.onLine) {
        setStatus('offline');
        return;
      }

      setStatus(hasConnectedOnceRef.current ? 'reconnecting' : 'connecting');

      let ws: WebSocket;
      try {
        ws = new WebSocket(getWsUrl(clientId, deviceNameRef.current));
      } catch {
        scheduleReconnect();
        return;
      }

      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed) {
          ws.close();
          return;
        }
        hasConnectedOnceRef.current = true;
        retryAttemptRef.current = 0;
        pingSentAtRef.current = 0;
        lastMessageAtRef.current = Date.now();
        setStatus('connected');
        startHeartbeat(ws);
      };

      ws.onmessage = (event: MessageEvent<string>) => {
        if (disposed || typeof event.data !== 'string') return;
        let parsed: WsServerEvent;
        try {
          parsed = JSON.parse(event.data) as WsServerEvent;
        } catch {
          return;
        }
        lastMessageAtRef.current = Date.now();
        clearPongTimeout();
        const h = handlersRef.current;
        switch (parsed.type) {
          case 'roomSnapshot':
            h.onSnapshot(parsed.payload);
            break;
          case 'itemAdded':
            h.onItemAdded(parsed.payload);
            break;
          case 'itemRemoved':
            h.onItemRemoved(parsed.payload.id, parsed.payload.reason);
            break;
          case 'roomCleared':
            h.onRoomCleared(parsed.payload.keepCollab);
            break;
          case 'collabUpdated':
            h.onCollabUpdated(parsed.payload);
            break;
          case 'clientsUpdated':
            h.onClientsUpdated(parsed.payload);
            break;
          case 'securityUpdated':
            h.onSecurityUpdated(parsed.payload);
            break;
          case 'transferProgress':
            h.onTransferProgress?.(parsed.payload);
            break;
          case 'pulseWave':
            h.onPulseWave?.(parsed.payload);
            break;
          case 'ping':
            sendEvent({ type: 'pong', payload: { ts: parsed.payload.ts } });
            break;
          case 'pong':
            break;
          case 'error':
            h.onError?.(parsed.payload);
            break;
          case 'peerDiscovered':
            break;
        }
      };

      ws.onerror = () => {
        // onclose will handle reconnection
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (heartbeatTimerRef.current !== null) {
          window.clearInterval(heartbeatTimerRef.current);
          heartbeatTimerRef.current = null;
        }
        clearPongTimeout();
        if (!disposed) {
          scheduleReconnect();
        }
      };
    };

    const onOnline = () => {
      retryAttemptRef.current = 0;
      connect();
    };

    const onOffline = () => {
      clearTimers();
      closeSocket();
      setStatus('offline');
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        clearPongTimeout();
        return;
      }
      if (document.visibilityState === 'visible') {
        clearPongTimeout();
        const ws = wsRef.current;
        if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          retryAttemptRef.current = 0;
          connect();
        } else if (ws.readyState === WebSocket.OPEN) {
          sendPingProbe(ws);
        }
      }
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibilityChange);

    connect();

    return () => {
      disposed = true;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearTimers();
      closeSocket();
    };
  }, [enabled, clientId, sendEvent]);

  return {
    status,
    sendEvent,
    requestSnapshot,
    sendDeviceName,
  };
}
