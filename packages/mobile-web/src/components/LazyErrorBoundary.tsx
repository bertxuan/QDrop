import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { Component, type ErrorInfo, type ReactNode } from 'react';

interface LazyErrorBoundaryProps {
  label: string;
  children: ReactNode;
  onClose?: () => void;
  variant?: 'modal' | 'inline';
}

interface LazyErrorBoundaryState {
  hasError: boolean;
}

export class LazyErrorBoundary extends Component<
  LazyErrorBoundaryProps,
  LazyErrorBoundaryState
> {
  state: LazyErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): LazyErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // 防止懒加载分包失败或渲染异常击穿整页
  }

  private handleReload = () => {
    this.setState({ hasError: false });
    window.location.reload();
  };

  private handleClose = () => {
    this.setState({ hasError: false });
    this.props.onClose?.();
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const { label, onClose, variant = 'modal' } = this.props;

    const card = (
      <div
        className="glass-elevated mx-auto w-full max-w-[360px] rounded-[24px] p-5 text-center"
        role="alert"
      >
        <div
          className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-[15px]"
          style={{
            background: 'var(--status-warning-bg)',
            color: 'var(--status-warning)',
          }}
        >
          <AlertTriangle className="h-5 w-5" />
        </div>
        <h2 className="text-[15px] font-bold">{label}加载失败</h2>
        <p
          className="mt-1.5 text-[12.5px] leading-relaxed"
          style={{ color: 'var(--text-secondary)' }}
        >
          可能是网络波动或版本已更新，重新加载页面即可恢复。
        </p>
        <div className="mt-4 flex items-center justify-center gap-2.5">
          {onClose && (
            <button
              type="button"
              onClick={this.handleClose}
              className="pressable inline-flex items-center gap-1 rounded-full px-4 py-2 text-[12.5px] font-medium"
              style={{
                background: 'var(--bg-inset)',
                color: 'var(--text-secondary)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <X className="h-3.5 w-3.5" />
              关闭
            </button>
          )}
          <button
            type="button"
            onClick={this.handleReload}
            className="pressable inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[12.5px] font-semibold text-white"
            style={{
              background: 'var(--brand-gradient)',
              boxShadow: 'var(--shadow-brand)',
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            重新加载
          </button>
        </div>
      </div>
    );

    if (variant === 'inline') {
      return (
        <div className="mx-auto flex w-full max-w-[680px] flex-1 items-center justify-center px-4 py-10">
          {card}
        </div>
      );
    }

    return (
      <div
        className="fixed inset-0 z-[70] flex items-center justify-center px-6"
        style={{
          background: 'var(--bg-overlay)',
          backdropFilter: 'blur(12px)',
          WebkitBackdropFilter: 'blur(12px)',
        }}
      >
        {card}
      </div>
    );
  }
}
