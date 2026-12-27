import type { ThemePreference } from '@qdrop/shared-types';
import { useCallback, useEffect, useState } from 'react';
import { getStoredTheme, setStoredTheme } from '../lib/storage';

type ResolvedTheme = 'dark' | 'light';

function resolveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === 'dark' || pref === 'light') return pref;
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

function applyTheme(resolved: ResolvedTheme): void {
  document.documentElement.setAttribute('data-theme', resolved);
  const meta = document.getElementById('theme-color-meta') ?? document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', resolved === 'light' ? '#F8FCFF' : '#091220');
  }
}

export function useTheme() {
  const [preference, setPreference] = useState<ThemePreference>(() => getStoredTheme());
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme(getStoredTheme()));

  useEffect(() => {
    const next = resolveTheme(preference);
    setResolved(next);
    applyTheme(next);
    setStoredTheme(preference);

    if (preference !== 'system' || typeof window === 'undefined') {
      return;
    }

    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = (event: MediaQueryListEvent) => {
      const updated: ResolvedTheme = event.matches ? 'light' : 'dark';
      setResolved(updated);
      applyTheme(updated);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [preference]);

  const cycleTheme = useCallback(() => {
    setPreference((prev) => {
      if (prev === 'system') return 'light';
      if (prev === 'light') return 'dark';
      return 'system';
    });
  }, []);

  const toggleDarkLight = useCallback(() => {
    setPreference((prev) => {
      const current = resolveTheme(prev);
      return current === 'dark' ? 'light' : 'dark';
    });
  }, []);

  return {
    preference,
    resolved,
    setPreference,
    cycleTheme,
    toggleDarkLight,
  };
}
