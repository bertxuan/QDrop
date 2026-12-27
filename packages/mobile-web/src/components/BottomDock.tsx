import { Camera, FolderOpen, ImagePlus, MessageSquarePlus, Send } from 'lucide-react';
import { useRef } from 'react';
import { triggerHaptic } from '../lib/format';

interface BottomDockProps {
  disabled: boolean;
  onSelectFiles: (files: FileList) => void;
  onOpenTextComposer: () => void;
  onOpenFlickStage?: () => void;
}

export function BottomDock({
  disabled,
  onSelectFiles,
  onOpenTextComposer,
  onOpenFlickStage,
}: BottomDockProps) {
  const albumInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      onSelectFiles(files);
    }
    e.target.value = '';
  };

  const handleTrigger = (ref: React.RefObject<HTMLInputElement | null>) => {
    if (disabled) return;
    triggerHaptic(10);
    ref.current?.click();
  };

  return (
    <nav
      className="pb-safe fixed inset-x-0 bottom-0 z-30 pointer-events-none lg:hidden"
      style={{ background: 'var(--dock-fade)' }}
      aria-label="快捷投送操作栏"
    >
      {/* 隐藏原生文件选择器 */}
      <input
        ref={albumInputRef}
        type="file"
        accept="image/*,video/*"
        multiple
        onChange={handleInputChange}
        className="hidden"
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handleInputChange}
        className="hidden"
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={handleInputChange}
        className="hidden"
      />

      <div className="mx-auto max-w-[680px] px-4 pb-3 pt-4">
        {/* 精致「隔空甩传」飞翼入口胶囊 */}
        {!disabled && onOpenFlickStage && (
          <div className="mb-2 flex justify-center">
            <button
              type="button"
              onClick={() => {
                triggerHaptic(10);
                onOpenFlickStage();
              }}
              className="pressable pointer-events-auto inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11.5px] font-semibold backdrop-blur-xl"
              style={{
                background: 'var(--bg-dock)',
                color: 'var(--text-brand)',
                border: '1px solid var(--border-brand)',
                boxShadow: 'var(--shadow-md), var(--inner-glow)',
                WebkitBackdropFilter: 'blur(20px) saturate(165%)',
              }}
            >
              <Send className="h-3.5 w-3.5 -rotate-45" />
              <span>隔空甩传</span>
            </button>
          </div>
        )}

        <div
          className="pointer-events-auto grid grid-cols-4 gap-1.5 rounded-[26px] p-2 backdrop-blur-xl"
          style={{
            background: 'var(--bg-dock)',
            border: '1px solid var(--border-subtle)',
            boxShadow: 'var(--dock-shadow), var(--inner-glow)',
            WebkitBackdropFilter: 'blur(24px) saturate(165%)',
            opacity: disabled ? 0.55 : 1,
          }}
        >
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleTrigger(albumInputRef)}
            className="pressable flex min-h-[54px] flex-col items-center justify-center gap-1 rounded-[18px] text-[11px] font-medium disabled:pointer-events-none"
            style={{ color: 'var(--text-primary)' }}
          >
            <span
              className="flex h-8 w-8 items-center justify-center rounded-full"
              style={{ background: 'var(--brand-gradient-soft)', color: 'var(--text-brand)' }}
            >
              <ImagePlus className="h-4.5 w-4.5" />
            </span>
            <span>相册</span>
          </button>

          <button
            type="button"
            disabled={disabled}
            onClick={() => handleTrigger(cameraInputRef)}
            className="pressable flex min-h-[54px] flex-col items-center justify-center gap-1 rounded-[18px] text-[11px] font-medium disabled:pointer-events-none"
            style={{ color: 'var(--text-primary)' }}
          >
            <span
              className="flex h-8 w-8 items-center justify-center rounded-full"
              style={{ background: 'var(--brand-gradient-soft)', color: 'var(--text-brand)' }}
            >
              <Camera className="h-4.5 w-4.5" />
            </span>
            <span>拍照</span>
          </button>

          <button
            type="button"
            disabled={disabled}
            onClick={() => handleTrigger(fileInputRef)}
            className="pressable flex min-h-[54px] flex-col items-center justify-center gap-1 rounded-[18px] text-[11px] font-medium disabled:pointer-events-none"
            style={{ color: 'var(--text-primary)' }}
          >
            <span
              className="flex h-8 w-8 items-center justify-center rounded-full"
              style={{ background: 'var(--brand-gradient-soft)', color: 'var(--text-brand)' }}
            >
              <FolderOpen className="h-4.5 w-4.5" />
            </span>
            <span>文件</span>
          </button>

          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              if (disabled) return;
              triggerHaptic(10);
              onOpenTextComposer();
            }}
            className="pressable flex min-h-[54px] flex-col items-center justify-center gap-1 rounded-[18px] text-[11px] font-semibold text-white disabled:pointer-events-none"
            style={{
              background: 'var(--brand-gradient)',
              boxShadow: 'var(--shadow-brand)',
            }}
          >
            <MessageSquarePlus className="h-5 w-5" />
            <span>发文字</span>
          </button>
        </div>
      </div>
    </nav>
  );
}
