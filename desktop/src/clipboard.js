const COPY_ERROR = "클립보드에 복사하지 못했습니다. 다시 시도해 주세요.";

export async function copyText(value, desktopApi = globalThis.window?.whisperDesktop) {
  if (typeof value !== "string") throw new TypeError("복사할 내용은 문자열이어야 합니다.");

  if (typeof desktopApi?.writeClipboardText === "function") {
    await desktopApi.writeClipboardText(value);
    return;
  }

  if (globalThis.navigator?.clipboard?.writeText) {
    try {
      await globalThis.navigator.clipboard.writeText(value);
      return;
    } catch {
      // The API can exist while writes are denied by permissions or focus.
    }
  }

  const document = globalThis.document;
  if (!document?.body) throw new Error(COPY_ERROR);
  const previousFocus = document.activeElement;
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    if (!document.execCommand?.("copy")) throw new Error(COPY_ERROR);
  } finally {
    textarea.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}
