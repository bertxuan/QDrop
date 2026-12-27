import { useEffect, useRef } from 'react';

interface WakeLockSentinelLike {
  released: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: string, listener: () => void) => void;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request: (type: 'screen') => Promise<WakeLockSentinelLike>;
  };
}

/**
 * 上传活跃期间自动申请屏幕常亮锁（Wake Lock），防止手机传大视频锁屏中断；
 * 全部任务结束后自动释放，并在页面切回前台时自动补锁。
 */
export function useWakeLock(active: boolean): void {
  const sentinelRef = useRef<WakeLockSentinelLike | null>(null);
  const activeRef = useRef<boolean>(active);
  activeRef.current = active;

  useEffect(() => {
    const nav = navigator as unknown as NavigatorWithWakeLock;
    if (!nav.wakeLock || typeof nav.wakeLock.request !== 'function') {
      return;
    }

    let cancelled = false;

    const releaseLock = async () => {
      const current = sentinelRef.current;
      sentinelRef.current = null;
      if (current && !current.released) {
        try {
          await current.release();
        } catch {
          // ignore release errors
        }
      }
    };

    const requestLock = async () => {
      if (cancelled || !activeRef.current) return;
      if (document.visibilityState !== 'visible') return;
      if (sentinelRef.current && !sentinelRef.current.released) return;
      try {
        const sentinel = await nav.wakeLock!.request('screen');
        if (cancelled || !activeRef.current) {
          await sentinel.release().catch(() => {});
          return;
        }
        sentinelRef.current = sentinel;
        sentinel.addEventListener?.('release', () => {
          if (sentinelRef.current === sentinel) {
            sentinelRef.current = null;
          }
        });
      } catch {
        // Low battery or browser denied wake lock; ignore gracefully
      }
    };

    if (active) {
      void requestLock();
    } else {
      void releaseLock();
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && activeRef.current) {
        void requestLock();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (!activeRef.current) {
        void releaseLock();
      }
    };
  }, [active]);

  useEffect(() => {
    return () => {
      const current = sentinelRef.current;
      sentinelRef.current = null;
      if (current && !current.released) {
        void current.release().catch(() => {});
      }
    };
  }, []);
}
