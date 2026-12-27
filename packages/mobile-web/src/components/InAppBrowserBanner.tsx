import { Compass, X } from 'lucide-react';
import { useState } from 'react';
import { detectInAppBrowser } from '../lib/format';
import { isInAppBannerDismissed, setInAppBannerDismissed } from '../lib/storage';

export function InAppBrowserBanner() {
  const [info] = useState(() => detectInAppBrowser());
  const [dismissed, setDismissed] = useState(() => isInAppBannerDismissed());

  if (!info.isInApp || dismissed) {
    return null;
  }

  const handleDismiss = () => {
    setInAppBannerDismissed();
    setDismissed(true);
  };

  return (
    <div
      className="animate-fade-up mx-auto mb-2.5 flex max-w-[680px] items-center gap-2.5 rounded-2xl px-3.5 py-2.5 text-[12px] leading-snug lg:max-w-[1080px]"
      style={{
        background: 'var(--status-warning-bg)',
        border: '1px solid rgba(245, 176, 65, 0.25)',
        color: 'var(--text-primary)',
      }}
      role="status"
    >
      <span
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
        style={{ background: 'rgba(245, 176, 65, 0.16)', color: 'var(--status-warning)' }}
      >
        <Compass className="h-3.5 w-3.5" />
      </span>
      <p className="min-w-0 flex-1">
        检测到 <strong>{info.appName}</strong> 内置浏览器，请点击右上角{' '}
        <span className="font-mono-num font-semibold">···</span>{' '}
        在<strong>默认浏览器</strong>中打开，以正常下载文件与安装包。
      </p>
      <button
        type="button"
        onClick={handleDismiss}
        aria-label="关闭提示"
        className="pressable flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
        style={{ color: 'var(--text-secondary)' }}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
