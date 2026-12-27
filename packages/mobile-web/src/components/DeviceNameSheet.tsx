import { Smartphone, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { triggerHaptic } from '../lib/format';

interface DeviceNameSheetProps {
  open: boolean;
  currentName: string;
  onClose: () => void;
  onSave: (name: string) => void;
}

export function DeviceNameSheet({
  open,
  currentName,
  onClose,
  onSave,
}: DeviceNameSheetProps) {
  const [name, setName] = useState(currentName);

  useEffect(() => {
    if (open) setName(currentName);
  }, [open, currentName]);

  if (!open) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    triggerHaptic(10);
    onSave(trimmed.slice(0, 32));
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4"
      style={{ background: 'var(--bg-overlay)', backdropFilter: 'blur(8px)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="修改设备展示名"
    >
      <form
        onSubmit={handleSubmit}
        className="glass-elevated pb-safe animate-sheet-up w-full max-w-[380px] rounded-t-[26px] p-5 sm:rounded-[26px]"
      >
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Smartphone className="h-4.5 w-4.5" style={{ color: 'var(--text-brand)' }} />
            <h3 className="text-[16px] font-semibold">设备展示名</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="pressable flex h-8 w-8 items-center justify-center rounded-full"
            style={{ background: 'var(--bg-inset)', color: 'var(--text-secondary)' }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <input
          type="text"
          value={name}
          maxLength={32}
          autoFocus
          onChange={(e) => setName(e.target.value)}
          placeholder="例如：iPhone 16 Pro"
          className="w-full rounded-[14px] px-3.5 py-2.5 text-[16px] outline-none"
          style={{
            background: 'var(--bg-inset)',
            color: 'var(--text-primary)',
            border: '1px solid var(--border-subtle)',
          }}
        />

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="pressable rounded-full px-4 py-2 text-[13px] font-medium"
            style={{ background: 'var(--bg-inset)', color: 'var(--text-secondary)' }}
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!name.trim()}
            className="pressable rounded-full px-5 py-2 text-[13px] font-semibold text-white disabled:opacity-40"
            style={{
              background: 'var(--brand-gradient)',
              boxShadow: 'var(--shadow-brand)',
            }}
          >
            保存
          </button>
        </div>
      </form>
    </div>
  );
}
