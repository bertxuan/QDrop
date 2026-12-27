import { AlertCircle, CheckCircle2, Delete, Loader2, Lock } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { triggerHaptic } from '../lib/format';

interface PinUnlockOverlayProps {
  open: boolean;
  hostName: string;
  errorMessage: string | null;
  submitting: boolean;
  onSubmit: (pin: string) => Promise<void>;
}

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
const MAX_LEN = 6;
const MIN_LEN = 4;

export function PinUnlockOverlay({
  open,
  hostName,
  errorMessage,
  submitting,
  onSubmit,
}: PinUnlockOverlayProps) {
  const [pin, setPin] = useState('');
  const [shakeKey, setShakeKey] = useState(0);

  useEffect(() => {
    if (errorMessage) {
      setShakeKey((k) => k + 1);
      setPin('');
      triggerHaptic(35);
    }
  }, [errorMessage]);

  const appendDigit = useCallback(
    (digit: string) => {
      if (submitting) return;
      triggerHaptic(10);
      setPin((prev) => (prev.length >= MAX_LEN ? prev : prev + digit));
    },
    [submitting],
  );

  const backspace = useCallback(() => {
    if (submitting) return;
    triggerHaptic(8);
    setPin((prev) => prev.slice(0, -1));
  }, [submitting]);

  const handleConfirm = useCallback(() => {
    if (submitting || pin.length < MIN_LEN) return;
    triggerHaptic(14);
    void onSubmit(pin);
  }, [submitting, pin, onSubmit]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (/^\d$/.test(event.key)) {
        appendDigit(event.key);
      } else if (event.key === 'Backspace') {
        backspace();
      } else if (event.key === 'Enter' && pin.length >= MIN_LEN) {
        handleConfirm();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, appendDigit, backspace, handleConfirm, pin.length]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-5"
      style={{
        background: 'var(--bg-overlay)',
        backdropFilter: 'blur(18px) saturate(160%)',
        WebkitBackdropFilter: 'blur(18px) saturate(160%)',
      }}
      role="dialog"
      aria-modal="true"
      aria-label="输入 PIN 码解锁房间"
    >
      <div
        key={shakeKey}
        className={`glass-elevated w-full max-w-[340px] rounded-[28px] p-6 text-center ${
          errorMessage ? 'animate-shake' : 'animate-sheet-up'
        }`}
      >
        <div
          className="mx-auto mb-4 flex h-13 w-13 items-center justify-center rounded-[18px]"
          style={{
            background: 'var(--brand-gradient-soft)',
            border: '1px solid var(--border-brand)',
            color: 'var(--text-brand)',
          }}
        >
          <Lock className="h-6 w-6" />
        </div>

        <h2 className="text-[20px] font-bold tracking-tight">输入房间 PIN 码</h2>
        <p className="mt-1.5 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
          {hostName ? `访问「${hostName}」需验证 4~6 位数字密码` : '请输入 4~6 位数字密码以解锁房间内容'}
        </p>

        {/* PIN 指示槽 */}
        <div className="mt-5 mb-2 flex items-center justify-center gap-2.5">
          {Array.from({ length: MAX_LEN }).map((_, idx) => {
            const filled = idx < pin.length;
            const optional = idx >= MIN_LEN;
            return (
              <div
                key={idx}
                className="flex h-11 w-9 items-center justify-center rounded-[13px] transition-all duration-150"
                style={{
                  background: filled ? 'var(--brand-gradient-soft)' : 'var(--bg-inset)',
                  border: filled
                    ? '1.5px solid var(--brand-cyan)'
                    : optional
                      ? '1px dashed var(--border-default)'
                      : '1px solid var(--border-default)',
                }}
              >
                <span
                  className="h-2.5 w-2.5 rounded-full transition-transform duration-150"
                  style={{
                    background: filled ? 'var(--brand-gradient)' : 'transparent',
                    transform: filled ? 'scale(1)' : 'scale(0.3)',
                  }}
                />
              </div>
            );
          })}
        </div>

        <div className="flex min-h-[22px] items-center justify-center">
          {errorMessage ? (
            <span
              className="inline-flex items-center gap-1 text-[12px] font-medium"
              style={{ color: 'var(--status-danger)' }}
            >
              <AlertCircle className="h-3.5 w-3.5" />
              {errorMessage}
            </span>
          ) : (
            <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              输入 4~6 位后点击确认
            </span>
          )}
        </div>

        {/* 数字键盘 */}
        <div className="mt-4 grid grid-cols-3 gap-2.5">
          {KEYS.map((digit) => (
            <button
              key={digit}
              type="button"
              onClick={() => appendDigit(digit)}
              disabled={submitting}
              className="pressable font-mono-num flex h-13.5 items-center justify-center rounded-[16px] text-[20px] font-semibold"
              style={{
                background: 'var(--bg-inset)',
                color: 'var(--text-primary)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              {digit}
            </button>
          ))}

          <button
            type="button"
            onClick={backspace}
            disabled={submitting || pin.length === 0}
            aria-label="删除一位"
            className="pressable flex h-13.5 items-center justify-center rounded-[16px] disabled:opacity-35"
            style={{
              background: 'transparent',
              color: 'var(--text-secondary)',
            }}
          >
            <Delete className="h-5 w-5" />
          </button>

          <button
            type="button"
            onClick={() => appendDigit('0')}
            disabled={submitting}
            className="pressable font-mono-num flex h-13.5 items-center justify-center rounded-[16px] text-[20px] font-semibold"
            style={{
              background: 'var(--bg-inset)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            0
          </button>

          <button
            type="button"
            onClick={handleConfirm}
            disabled={submitting || pin.length < MIN_LEN}
            aria-label="确认解锁"
            className="pressable flex h-13.5 items-center justify-center rounded-[16px] text-white disabled:opacity-35"
            style={{
              background: pin.length >= MIN_LEN ? 'var(--brand-gradient)' : 'var(--bg-inset)',
              color: pin.length >= MIN_LEN ? '#FFFFFF' : 'var(--text-tertiary)',
              boxShadow: pin.length >= MIN_LEN ? 'var(--shadow-brand)' : 'none',
            }}
          >
            {submitting ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : (
              <CheckCircle2 className="h-5 w-5" />
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
