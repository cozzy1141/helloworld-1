/**
 * Wave 6 browser settings.
 *
 * Write-side contract (OA vault write-side, 2026-12-01): the non-secret fields
 * (provider / modelId / baseUrl) are persisted to localStorage; the gateway key
 * is NOT. It lives in React form state plus the session-scoped `SecretSink`
 * (`src/execution/secret-sink.ts`) and is deliberately absent from every
 * localStorage payload. A payload written by an older build is migrated on the
 * next `loadSettings()`: the plaintext moves into the sink and the stored JSON
 * is rewritten without it. This module never logs the key and never embeds one
 * in source. Model names and prices come from the committed models.dev
 * snapshot — there is no runtime fetch of models.dev and no price literal here.
 *
 * Contract: reports/oa-vault-write-contract-20261201.md
 *
 * Ownership: provider settings (Wave 6) / write side (2026-12-01).
 */

import { parseCatalog, parseMeta, type CatalogSnapshot, type CatalogMeta } from "./catalog.ts";
import catalogJson from "./models.dev.json" with { type: "json" };
import metaJson from "./_meta.json" with { type: "json" };
import {
  SETTINGS_CREDENTIAL_KEY,
  defaultSecretSink,
  payloadCarriesSecret,
  type SecretSink,
} from "../execution/secret-sink.ts";

export const SETTINGS_KEY = "oa-wave3-settings-v1";

/** Existing UI/live endpoint used by the shipped deepseek-flash gateway. */
export const DEFAULT_GATEWAY_BASE_URL = "https://jpn.cdn.moxuna.com/v1";
export const DEFAULT_PROVIDER = "deepseek";
export const DEFAULT_MODEL_ID = "deepseek-flash";

export interface AppSettings {
  provider: string;
  modelId: string;
  /** OpenAI-compatible base URL; requests are sent through same-origin /api/proxy. */
  baseUrl: string;
  /**
   * User-supplied key. Never logged, never written to localStorage and never
   * serialized; it lives in the session `SecretSink` only (contract W1).
   */
  apiKey: string;
}

export interface ModelOption {
  provider: string;
  id: string;
  name: string;
  label: string;
  costSource?: string;
  asOf?: string;
  vision?: boolean;
}

/**
 * The only settings shape allowed into localStorage: `apiKey` is absent by
 * construction, so no future refactor can re-introduce it by spreading.
 */
export interface PersistedAppSettings {
  provider: string;
  modelId: string;
  baseUrl: string;
}

export interface SettingsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function defaultSettings(): AppSettings {
  return {
    provider: DEFAULT_PROVIDER,
    modelId: DEFAULT_MODEL_ID,
    baseUrl: DEFAULT_GATEWAY_BASE_URL,
    apiKey: "",
  };
}

function browserStorage(): SettingsStorage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : (localStorage as SettingsStorage);
  } catch {
    return undefined;
  }
}

/** The committed snapshot is the only catalog source used at runtime. */
export function catalogSnapshot(): CatalogSnapshot {
  return parseCatalog(catalogJson);
}

export function catalogMeta(): CatalogMeta {
  return parseMeta(metaJson);
}

/** Options for the settings select, ordered with the default model first. */
export function modelOptions(snapshot: CatalogSnapshot = catalogSnapshot()): ModelOption[] {
  const options: ModelOption[] = [];
  for (const provider of Object.keys(snapshot.providers).sort()) {
    for (const model of Object.values(snapshot.providers[provider]?.models ?? {})) {
      options.push({
        provider,
        id: model.id,
        name: model.name,
        label: `${provider}/${model.id} · ${model.name}`,
        costSource: model.costSource,
        asOf: model.asOf,
        vision: model.vision,
      });
    }
  }
  options.sort((a, b) => {
    if (a.provider === DEFAULT_PROVIDER && a.id === DEFAULT_MODEL_ID) return -1;
    if (b.provider === DEFAULT_PROVIDER && b.id === DEFAULT_MODEL_ID) return 1;
    return a.label.localeCompare(b.label);
  });
  return options;
}

/** Public projection: the exact bytes that may be persisted (no `apiKey`). */
export function persistedSettings(settings: AppSettings): PersistedAppSettings {
  return { provider: settings.provider, modelId: settings.modelId, baseUrl: settings.baseUrl };
}

/**
 * Read settings. The key comes from the session sink; a legacy plaintext
 * `apiKey` found in storage is migrated into the sink and scrubbed in place.
 * After a reload the sink is empty, so `apiKey` is `""` and the UI asks again.
 */
export function loadSettings(
  storage: SettingsStorage | undefined = browserStorage(),
  secrets: SecretSink = defaultSecretSink(),
): AppSettings {
  const fallback = defaultSettings();
  let raw: string | null = null;
  try {
    raw = storage?.getItem(SETTINGS_KEY) ?? null;
  } catch {
    raw = null;
  }
  if (!raw) return { ...fallback, apiKey: secrets.get(SETTINGS_CREDENTIAL_KEY) ?? "" };
  let parsed: Partial<AppSettings>;
  try {
    parsed = JSON.parse(raw) as Partial<AppSettings>;
  } catch {
    return { ...fallback, apiKey: secrets.get(SETTINGS_CREDENTIAL_KEY) ?? "" };
  }
  const provider = typeof parsed.provider === "string" && parsed.provider ? parsed.provider : fallback.provider;
  const modelId = typeof parsed.modelId === "string" && parsed.modelId ? parsed.modelId : fallback.modelId;
  const baseUrl = typeof parsed.baseUrl === "string" && parsed.baseUrl.trim() ? parsed.baseUrl.trim() : fallback.baseUrl;
  const settings: AppSettings = {
    provider,
    modelId,
    baseUrl: baseUrl.replace(/\/$/, ""),
    apiKey: secrets.get(SETTINGS_CREDENTIAL_KEY) ?? "",
  };

  // Legacy migration (write-side contract §6): a pre-contract payload carries
  // the plaintext key. Move it into the sink, then rewrite the same key without
  // it. Failures are silent here — storage may be unavailable, and the turn
  // must still run with the in-memory value.
  const legacyApiKey = typeof parsed.apiKey === "string" ? parsed.apiKey : "";
  const hasApiKeyField = Object.prototype.hasOwnProperty.call(parsed, "apiKey");
  if (hasApiKeyField) {
    if (legacyApiKey && !settings.apiKey) {
      secrets.put(SETTINGS_CREDENTIAL_KEY, legacyApiKey);
      settings.apiKey = legacyApiKey;
    }
    const scrubbed = JSON.stringify(persistedSettings(settings));
    if (!payloadCarriesSecret(scrubbed, settings.apiKey)) {
      try {
        storage?.setItem(SETTINGS_KEY, scrubbed);
      } catch {
        // Private-mode storage failures must not break the turn.
      }
    }
  }
  return settings;
}

/**
 * Persist settings. The key is written to the session sink; localStorage gets
 * only the public projection. If the projection somehow still contained the key
 * the write is refused rather than leaking it.
 */
export function saveSettings(
  settings: AppSettings,
  storage: SettingsStorage | undefined = browserStorage(),
  secrets: SecretSink = defaultSecretSink(),
): void {
  const apiKey = typeof settings.apiKey === "string" ? settings.apiKey : "";
  if (apiKey) secrets.put(SETTINGS_CREDENTIAL_KEY, apiKey);
  else secrets.remove(SETTINGS_CREDENTIAL_KEY);
  const payload = JSON.stringify(persistedSettings(settings));
  if (payloadCarriesSecret(payload, apiKey)) return;
  try {
    storage?.setItem(SETTINGS_KEY, payload);
  } catch {
    // Private-mode storage failures must not break the turn.
  }
}

/** Safe for logs/evidence: key material is replaced, never echoed. */
export function redactedSettings(settings: AppSettings): Omit<AppSettings, "apiKey"> & { apiKey: string } {
  return { ...settings, apiKey: settings.apiKey ? "[redacted]" : "" };
}
