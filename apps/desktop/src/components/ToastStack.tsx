import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, Undo2, X, XCircle } from 'lucide-react';
import type { ToastLevel } from '@qdrop/shared-types';

export interface ToastAction {
  label: string;
  busyLabel?: string;
  icon?: React.ReactNode;
  onClick: () => void | Promise<void>;
}

export interface ToastOptions {
  durationMs?: number;
  action?: ToastAction;
}

export interface ToastMessage {
  id: string;
  level: ToastLevel;
  title: string;
  description: string | null;
  action?: ToastAction;
  durationMs?: number;
  count?: number;
}

interface ToastStackProps {
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
  offsetTop?: number;
}

function ToastIcon({ level }: { level: ToastLevel }) {
  switch (level) {
    case 'success':
      return <CheckCircle2 className="h-4 w-4 shrink-0" style={{ color: 'var(--status-success)' }} />;
    case 'warning':
      return <AlertTriangle className="h-4 w-4 shrink-0" style={{ color: 'var(--status-warning)' }} />;
    case 'error':
      return <XCircle className="h-4 w-4 shrink-0" style={{ color: 'var(--status-danger)' }} />;
    default:
      return <Info className="h-4 w-4 shrink-0" style={{ color: 'var(--brand-blue)' }} />;
  }
}

export function ToastStack({ toasts, onDismiss, offsetTop = 54 }: ToastStackProps) {
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});

  if (toasts.length === 0) return null;

  const handleActionClick = async (toast: ToastMessage) => {
    const action = toast.action;
    if (!action || busyIds[toast.id]) return;
    setBusyIds((prev) => ({ ...prev, [toast.id]: true }));
    try {
      await action.onClick();
    } finally {
      setBusyIds((prev) => {
        if (!prev[toast.id]) return prev;
        const next = { ...prev };
        delete next[toast.id];
        return next;
      });
    }
  };

  return (
    <div
      className="pointer-events-none fixed inset-x-3 z-50 flex flex-col items-center gap-1.5 transition-[top] duration-200"
      style={{ top: offsetTop }}
      aria-live="polite"
    >
      {toasts.map((toast) => {
        const busy = Boolean(busyIds[toast.id]);
        const isCompact = !toast.description && !toast.action;
        return (
          <div
            key={toast.id}
            className={`animate-panel-in pointer-events-auto flex items-center gap-2 backdrop-blur-xl ${
              isCompact
                ? 'max-w-[340px] rounded-full px-3.5 py-2'
                : 'w-full max-w-[376px] rounded-2xl px-3.5 py-2.5'
            }`}
            style={{
              background: 'var(--bg-surface-solid)',
              border: '1px solid var(--border-default)',
              boxShadow: 'var(--shadow-md), var(--inner-glow)',
            }}
          >
            <ToastIcon level={toast.level} />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <p
                  className={`truncate font-medium ${isCompact ? 'text-[12.5px]' : 'text-[13px]'}`}
                  style={{ color: 'var(--text-primary)' }}
                >
                  {toast.title}
                </p>
                {toast.count && toast.count > 1 && (
                  <span
                    className="font-mono-tabular shrink-0 rounded-full px-1.5 py-[1px] text-[10px] font-semibold"
                    style={{
                      background: 'var(--brand-gradient-soft)',
                      color: 'var(--text-brand)',
                    }}
                  >
                    ×{toast.count}
                  </span>
                )}
              </div>
              {toast.description && (
                <p className="mt-0.5 truncate text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  {toast.description}
                </p>
              )}
            </div>
            {toast.action && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleActionClick(toast)}
                className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-[11.5px] font-semibold transition-all duration-150 hover:opacity-90 active:scale-95 disabled:cursor-not-allowed disabled:opacity-55"
                style={{
                  background: 'var(--brand-gradient-soft)',
                  color: 'var(--text-brand)',
                  border: '1px solid var(--border-brand)',
                }}
              >
                {toast.action.icon ?? <Undo2 className="h-3 w-3 shrink-0" />}
                <span>
                  {busy
                    ? (toast.action.busyLabel ?? (toast.action.icon ? '处理中…' : '撤回中'))
                    : toast.action.label}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              className="shrink-0 rounded-full p-0.5 transition hover:bg-[var(--bg-inset)]"
              style={{ color: 'var(--text-tertiary)' }}
              aria-label="关闭提示"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
