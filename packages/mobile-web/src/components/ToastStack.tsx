import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import { createPortal } from 'react-dom';
import type { ToastMessage } from '../types';

interface ToastStackProps {
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
}

const COLOR_MAP = {
  success: { icon: CheckCircle2, color: 'var(--status-success)' },
  error: { icon: AlertCircle, color: 'var(--status-danger)' },
  warning: { icon: AlertCircle, color: 'var(--status-warning)' },
  info: { icon: Info, color: 'var(--text-brand)' },
} as const;

export function ToastStack({ toasts, onDismiss }: ToastStackProps) {
  if (toasts.length === 0) return null;

  const node = (
    <div
      className="pointer-events-none fixed inset-x-0 z-[90] flex flex-col items-center gap-2 px-4"
      style={{ top: 'calc(env(safe-area-inset-top, 0px) + 68px)' }}
    >
      {toasts.map((toast) => {
        const meta = COLOR_MAP[toast.level];
        const Icon = meta.icon;
        return (
          <div
            key={toast.id}
            className="glass-elevated animate-fade-up pointer-events-auto flex w-full max-w-[400px] items-center gap-2.5 rounded-full px-3.5 py-2"
            role="status"
          >
            <Icon className="h-4 w-4 shrink-0" style={{ color: meta.color }} />
            <div className="min-w-0 flex-1 text-[12.5px]">
              <span className="font-medium">{toast.title}</span>
              {toast.description && (
                <span className="ml-1.5 opacity-85" style={{ color: 'var(--text-secondary)' }}>
                  {toast.description}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              aria-label="关闭提示"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full opacity-70 hover:opacity-100"
              style={{ color: 'var(--text-secondary)' }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(node, document.body) : node;
}
