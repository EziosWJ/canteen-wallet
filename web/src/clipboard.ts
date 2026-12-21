/** Copy text from a click handler.
 *
 * The Clipboard API is only exposed in secure contexts. The staff phones open
 * this page over plain HTTP on the canteen LAN, often inside WeChat's webview,
 * where navigator.clipboard is absent. There the hidden-textarea
 * `document.execCommand('copy')` fallback is the only option, and it must run
 * synchronously inside the click: WebKit and WeChat discard the user gesture
 * as soon as the handler awaits. Callers therefore receive either an immediate
 * boolean or a promise, and must handle both. */
export function copyText(text: string): boolean | Promise<boolean> {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (typeof window !== 'undefined' && window.isSecureContext && clipboard?.writeText) {
    try {
      return clipboard.writeText(text).then(() => true, () => copyWithTextarea(text));
    } catch {
      return copyWithTextarea(text);
    }
  }
  return copyWithTextarea(text);
}

function copyWithTextarea(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  // Keep it on screen but invisible: some webviews refuse to copy from an
  // element that is display:none or detached.
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.padding = '0';
  textarea.style.border = '0';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    active?.focus({ preventScroll: true });
  }
}
