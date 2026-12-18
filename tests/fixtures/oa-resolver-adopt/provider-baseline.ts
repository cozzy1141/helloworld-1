/**
 * Byte-semantics baseline of the provider call site BEFORE resolver adoption.
 *
 * Source: src/app/wave3-app.tsx @ main 1d81a8ccfb24025b77bf0f036c3ef3672b1b038c,
 * `onSend` lines 378-396 and 464-478 plus `safeError` lines 287-291. The only
 * key read is `settings.apiKey` (localStorage `oa-wave3-settings-v1`); there is
 * no `process.env` provider key read and no local secret store. Preserved as a
 * pure fixture so the adoption test can compare old/new results directly.
 */

export interface BaselineProviderSettings {
  provider: string;
  modelId: string;
  baseUrl: string;
  apiKey: string;
}

/** Pre-change call site: the settings key is used as-is, even when empty. */
export function baselineApiKey(settings: BaselineProviderSettings): string {
  return settings.apiKey;
}

/** Pre-change "missing key" branch: empty/whitespace is silent, never thrown. */
export function baselineCanSend(settings: BaselineProviderSettings): boolean {
  return Boolean(settings.apiKey.trim());
}

/** Pre-change base URL normalization (unchanged by this slice). */
export function baselineBaseUrl(settings: BaselineProviderSettings): string {
  return settings.baseUrl.replace(/\/$/, "");
}

/** Pre-change error redaction used by the call site; no new copy or strategy. */
export function baselineSafeError(error: unknown, apiKey: string): string {
  let message = error instanceof Error ? error.message : String(error);
  if (apiKey) message = message.split(apiKey).join("[redacted]");
  return message.slice(0, 300) || "未知错误";
}
