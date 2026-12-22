/**
 * Clipboard writes with an honest result.
 *
 * `navigator.clipboard` is optional (insecure origins, older browsers) and
 * `writeText` can reject (permission denied, document not focused). Callers
 * must only show "copied" feedback when the write actually resolved.
 */
export async function copyText(text: string): Promise<boolean> {
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (!clipboard?.writeText) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
