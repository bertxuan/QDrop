/**
 * 从粘贴事件的 DataTransfer 中提取所有图片/文件。
 * 兼容 Chromium/Edge/Firefox 截图与文件管理器复制场景（同时检查 files 与 items）。
 */
export function extractClipboardFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];

  const result: File[] = [];

  const normalizeFile = (file: File | null, index: number): File | null => {
    if (!file) return null;
    if (!file.name) {
      const ext = file.type.split('/')[1]?.split('+')[0]?.replace(/[^a-z0-9]/gi, '') || 'bin';
      return new File([file], `pasted-${Date.now()}-${index + 1}.${ext}`, {
        type: file.type || 'application/octet-stream',
      });
    }
    return file;
  };

  if (data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i += 1) {
      const normalized = normalizeFile(data.files[i], i);
      if (normalized) result.push(normalized);
    }
    return result;
  }

  if (data.items && data.items.length > 0) {
    for (let i = 0; i < data.items.length; i += 1) {
      const item = data.items[i];
      if (item.kind === 'file') {
        const normalized = normalizeFile(item.getAsFile(), i);
        if (normalized) result.push(normalized);
      }
    }
  }

  return result;
}

/**
 * 剪贴板复制工具：优先使用 navigator.clipboard，
 * 失败或处于局域网 HTTP 非安全上下文时自动回落 textarea + execCommand('copy')。
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;

  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function' &&
    window.isSecureContext
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    textarea.style.fontSize = '16px';
    document.body.appendChild(textarea);

    const selection = document.getSelection();
    const prevRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);

    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);

    if (prevRange && selection) {
      selection.removeAllRanges();
      selection.addRange(prevRange);
    }
    return ok;
  } catch {
    return false;
  }
}
