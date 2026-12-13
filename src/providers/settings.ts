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

import { parseCatalog, parseMeta, type CatalogSnapshot, type CatalogMeta, type CatalogPrice } from "./catalog.ts";
import catalogJson from "./models.dev.json" with { type: "json" };
import metaJson from "./_meta.json" with { type: "json" };
import {
  SETTINGS_CREDENTIAL_KEY,
  defaultSecretSink,
  payloadCarriesSecret,
  type SecretSink,
} from "../execution/secret-sink.ts";

export const SETTINGS_KEY = "oa-wave3-settings-v1";

/** No third-party gateway is shipped: users bring their own endpoint. */
export const DEFAULT_GATEWAY_BASE_URL = "";
export const DEFAULT_PROVIDER = "deepseek";
export const DEFAULT_MODEL_ID = "deepseek-flash";

/**
 * Thinking levels understood by the settings surface (OA-GAP-Q5). Mirrors
 * pi-ai's `MODEL_THINKING_LEVELS` order: `off` first, then increasing
 * effort. A level outside this set is never persisted — `loadSettings`
 * normalizes unknown/legacy values back to `"off"`.
 */
export const APP_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type AppThinkingLevel = (typeof APP_THINKING_LEVELS)[number];
export const DEFAULT_THINKING_LEVEL: AppThinkingLevel = "off";

export function isAppThinkingLevel(value: unknown): value is AppThinkingLevel {
  return typeof value === "string" && (APP_THINKING_LEVELS as readonly string[]).includes(value);
}

/** Any non-recognized value (missing/legacy/corrupt) degrades to `"off"`, loudly typed but never thrown. */
export function normalizeThinkingLevel(value: unknown): AppThinkingLevel {
  return isAppThinkingLevel(value) ? value : DEFAULT_THINKING_LEVEL;
}

/**
 * Levels offerable for a model, by catalog capability: a reasoning model
 * offers the full ladder; anything else offers only `"off"` (its turn will
 * clamp any stray non-off selection back to `"off"` and say so).
 */
export function thinkingLevelOptions(reasoning: boolean | undefined): AppThinkingLevel[] {
  return reasoning ? [...APP_THINKING_LEVELS] : ["off"];
}

export interface AppSettings {
  provider: string;
  modelId: string;
  /** OpenAI-compatible base URL; requests are sent through same-origin /api/proxy. */
  baseUrl: string;
  /** Persisted thinking level (OA-GAP-Q5). Non-secret; survives reload like provider/modelId. */
  thinkingLevel: AppThinkingLevel;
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
  /** Catalog `reasoning` capability (OA-GAP-Q5): drives which thinking levels the panel offers. */
  reasoning?: boolean;
  /** Short, visible price hint: USD per 1M input/output tokens. */
  price?: string;
}

/**
 * The only settings shape allowed into localStorage: `apiKey` is absent by
 * construction, so no future refactor can re-introduce it by spreading.
 */
export interface PersistedAppSettings {
  provider: string;
  modelId: string;
  baseUrl: string;
  thinkingLevel: AppThinkingLevel;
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
    thinkingLevel: DEFAULT_THINKING_LEVEL,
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
        reasoning: model.reasoning,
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

function priceLabel(cost: CatalogPrice | undefined): string {
  if (!cost) return "价格未知";
  const usd = (value: number) => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
  return `入 ${usd(cost.input)} / 出 ${usd(cost.output)}`;
}

/**
 * Chat-capable models only. The raw 391-model catalog also contains embedding,
 * TTS and image models; those must never appear in the composer picker.
 */
export function chatModelOptions(snapshot: CatalogSnapshot = catalogSnapshot()): ModelOption[] {
  const options: ModelOption[] = [];
  for (const provider of Object.keys(snapshot.providers).sort()) {
    for (const model of Object.values(snapshot.providers[provider]?.models ?? {})) {
      if (!model.toolCall) continue;
      if (/embed|tts|image|audio|speech|whisper|dall|imagen|transcribe/i.test(model.id)) continue;
      options.push({
        provider,
        id: model.id,
        name: model.name,
        label: `${provider}/${model.id} · ${model.name}`,
        costSource: model.costSource,
        asOf: model.asOf,
        vision: model.vision,
        reasoning: model.reasoning,
        price: priceLabel(model.cost),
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
  return {
    provider: settings.provider,
    modelId: settings.modelId,
    baseUrl: settings.baseUrl,
    thinkingLevel: normalizeThinkingLevel(settings.thinkingLevel),
  };
}

/**
 * Visible outcome of the legacy-plaintext migration performed by
 * `loadSettings`. Mirrors `SettingsSaveResult`'s code vocabulary so the caller
 * renders the same "fail-open but loud" notice (A4 R-a).
 */
export interface SettingsMigrationResult {
  ok: boolean;
  code?: SettingsSaveCode;
}

/**
 * Sink for the migration outcome. Deliberately an out-parameter instead of a
 * field on the returned `AppSettings`: `loadSettings` keeps its exact return
 * shape (existing callers and the A4 R-a lock-in case are untouched), while the
 * caller that can show a notice gets the failure on the same call.
 */
export interface SettingsMigrationObserver {
  onMigration?: (result: SettingsMigrationResult) => void;
}

/**
 * Read settings. The key comes from the session sink; a legacy plaintext
 * `apiKey` found in storage is migrated into the sink and scrubbed in place.
 * After a reload the sink is empty, so `apiKey` is `""` and the UI asks again.
 */
export function loadSettings(
  storage: SettingsStorage | undefined = browserStorage(),
  secrets: SecretSink = defaultSecretSink(),
  observer: SettingsMigrationObserver = {},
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
    thinkingLevel: normalizeThinkingLevel(parsed.thinkingLevel),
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
    // A4 R-a: the migration write used to fail silently (the sibling
    // `saveSettings` path already reports STORAGE_WRITE_FAILED). The return
    // shape stays `AppSettings`, so the outcome goes to `observer.onMigration`:
    // the turn still runs on the in-memory value (fail-open), but a caller with
    // a notice surface can tell the operator the plaintext rewrite did not land.
    const scrubbed = JSON.stringify(persistedSettings(settings));
    if (payloadCarriesSecret(scrubbed, settings.apiKey)) {
      observer.onMigration?.({ ok: false, code: "SECRET_BLOCKED" });
    } else if (!storage) {
      observer.onMigration?.({ ok: false, code: "STORAGE_UNAVAILABLE" });
    } else {
      try {
        storage.setItem(SETTINGS_KEY, scrubbed);
        observer.onMigration?.({ ok: true });
      } catch {
        // Private-mode storage failures must not break the turn — but they are
        // now reported instead of swallowed.
        observer.onMigration?.({ ok: false, code: "STORAGE_WRITE_FAILED" });
      }
    }
  }
  return settings;
}

/**
 * Why a settings save did not reach storage. Stable machine codes so the UI can
 * render a specific, non-transient degradation notice (V12b) instead of
 * pretending the write succeeded.
 */
export type SettingsSaveCode =
  | "STORAGE_UNAVAILABLE"
  | "STORAGE_WRITE_FAILED"
  | "SECRET_BLOCKED"
  | "VAULT_KEY_WRITE_FAILED";

export interface SettingsSaveResult {
  ok: boolean;
  code?: SettingsSaveCode;
  /** User-facing wording for a failed write; never contains key material. */
  message?: string;
}

/** Shown in the UI when a write fails; matches the contract's visible-degrade set. */
export const SETTINGS_SAVE_FAILED_MESSAGE =
  "保存失败：浏览器本地存储不可写（配额已满或隐私模式）。本次修改仅在当前会话内存中生效，刷新后会丢失。";

/**
 * Shown when the vault-mode write of the provider key did not land (locked
 * vault, no `put` seam, or a storage failure). The non-secret fields still
 * applied; the key did NOT. In vault mode the provider call site resolves the
 * credential from the vault entry *only*, so there is no "it still works from
 * memory" happy path here (OA-VAULT-FLOW, 2026-12-14: the old wording claimed
 * the opposite and sent users straight into VAULT_LOCKED). Never contains key
 * material.
 */
export const VAULT_KEY_WRITE_FAILED_MESSAGE =
  "API key 未保存：金库未解锁。解锁金库后重新保存，否则发送会失败。";

/**
 * Structural seam for the vault-mode key write: exactly the `put` face of
 * `CredentialResolver` (host-credentials.ts) that vault initialization uses
 * for the verifier entry, narrowed so this module needs no concrete import.
 */
export interface VaultKeyWriteResolver {
  readonly source: string;
  readonly locked: boolean;
  put?(key: string, plaintext: string): Promise<void>;
}

/**
 * Vault-mode write path for the provider key (OA-VAULT-KEYFIX, 2026-12-06).
 *
 * `saveSettings` above is synchronous and therefore only ever reaches the
 * session sink; in vault mode the provider call site reads *only* the vault
 * entry under the credential key, so a key saved that way resolved as
 * `UNKNOWN_KEY` until now (3558 OBS-1 preparation). This async companion is
 * the missing write half: it puts the same in-memory value through the same
 * `resolver.put` face as the initialization verifier, so a lock/unlock cycle
 * reads the key back from the vault.
 *
 * Semantics:
 *   - No resolver, or `source !== "vault"` (explicit `env` rollback): no-op
 *     success — the sink/localStorage behaviour of `saveSettings` is the
 *     whole contract there and is unchanged (G0: env fallback retained).
 *   - Vault mode but locked, or the resolver has no `put` seam: fail-visible
 *     (`VAULT_KEY_WRITE_FAILED`), nothing is written and no env downgrade
 *     happens. The caller keeps running on the in-memory value (fail-open
 *     for the turn, loud for the operator), matching `saveSettings`.
 *   - Vault mode unlocked: `put(credentialKey, apiKey)` — including the
 *     empty string when the operator cleared the field, which overwrites any
 *     previous entry with an empty plaintext that resolves as UNKNOWN_KEY
 *     rather than silently resurrecting the old key.
 *
 * The plaintext is handed to the resolver's memory only; it is never logged,
 * serialized, or embedded in the result.
 */
export async function persistSettingsKeyToVault(
  settings: AppSettings,
  resolver: VaultKeyWriteResolver | null | undefined,
  credentialKey: string = SETTINGS_CREDENTIAL_KEY,
): Promise<SettingsSaveResult> {
  if (!resolver || resolver.source !== "vault") return { ok: true };
  if (typeof resolver.put !== "function" || resolver.locked) {
    return { ok: false, code: "VAULT_KEY_WRITE_FAILED", message: VAULT_KEY_WRITE_FAILED_MESSAGE };
  }
  const apiKey = typeof settings.apiKey === "string" ? settings.apiKey : "";
  const key = typeof credentialKey === "string" && credentialKey ? credentialKey : SETTINGS_CREDENTIAL_KEY;
  try {
    await resolver.put(key, apiKey);
    return { ok: true };
  } catch {
    return { ok: false, code: "VAULT_KEY_WRITE_FAILED", message: VAULT_KEY_WRITE_FAILED_MESSAGE };
  }
}

/**
 * Persist settings. The key is written to the session sink; localStorage gets
 * only the public projection. If the projection somehow still contained the key
 * the write is refused rather than leaking it. In vault mode this synchronous
 * path is only half of the save: the app additionally calls
 * `persistSettingsKeyToVault` so the same value lands in the vault entry the
 * provider call site reads (OA-VAULT-KEYFIX, 2026-12-06).
 *
 * Fail-open is preserved (the turn must keep running on the in-memory value),
 * but a failure is *reported* to the caller so the UI can show it — silently
 * swallowing the error was FAIL V12b of the 2026-12-01 verification.
 */
export function saveSettings(
  settings: AppSettings,
  storage: SettingsStorage | undefined = browserStorage(),
  secrets: SecretSink = defaultSecretSink(),
): SettingsSaveResult {
  const apiKey = typeof settings.apiKey === "string" ? settings.apiKey : "";
  if (apiKey) secrets.put(SETTINGS_CREDENTIAL_KEY, apiKey);
  else secrets.remove(SETTINGS_CREDENTIAL_KEY);
  const payload = JSON.stringify(persistedSettings(settings));
  if (payloadCarriesSecret(payload, apiKey)) {
    // Fail-closed on the secret, fail-visible to the user: never fall back to
    // writing the plaintext payload.
    return {
      ok: false,
      code: "SECRET_BLOCKED",
      message: "保存失败：本地存储载荷含未脱敏的秘密，已拒绝写入。本次修改仅在当前会话内存中生效。",
    };
  }
  if (!storage) {
    return { ok: false, code: "STORAGE_UNAVAILABLE", message: SETTINGS_SAVE_FAILED_MESSAGE };
  }
  try {
    storage.setItem(SETTINGS_KEY, payload);
    return { ok: true };
  } catch {
    // Private-mode / quota failures must not break the turn, but they must be
    // visible: the caller renders SETTINGS_SAVE_FAILED_MESSAGE.
    return { ok: false, code: "STORAGE_WRITE_FAILED", message: SETTINGS_SAVE_FAILED_MESSAGE };
  }
}

/** Safe for logs/evidence: key material is replaced, never echoed. */
export function redactedSettings(settings: AppSettings): Omit<AppSettings, "apiKey"> & { apiKey: string } {
  return { ...settings, apiKey: settings.apiKey ? "[redacted]" : "" };
}
