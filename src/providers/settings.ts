/**
 * Wave 6 browser settings.
 *
 * Persistence (2026-12-14, passphrase-storage removal): every field the composer needs
 * to send — gateway base URL, provider, model, thinking level and the API key —
 * is written to the browser's own site storage (`localStorage` under
 * `SETTINGS_KEY`). There is no passphrase, no unlock step and no second store:
 * fill the fields once, reload, and the values come back.
 *
 * The same key is also handed to the session `SecretSink`
 * (`src/execution/secret-sink.ts`) so transcript/session redaction keeps
 * working. This module never logs the key and never embeds one in source. Model
 * names and prices come from the committed models.dev snapshot — there is no
 * runtime fetch of models.dev and no price literal here.
 */

import { parseCatalog, parseMeta, type CatalogSnapshot, type CatalogMeta, type CatalogPrice } from "./catalog.ts";
import catalogJson from "./models.dev.json" with { type: "json" };
import metaJson from "./_meta.json" with { type: "json" };
import {
  SETTINGS_CREDENTIAL_KEY,
  defaultSecretSink,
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
  /** User-supplied key: persisted with the rest of the settings, never logged. */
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

/** The exact settings shape written to localStorage (including the API key). */
export interface PersistedAppSettings {
  provider: string;
  modelId: string;
  baseUrl: string;
  thinkingLevel: AppThinkingLevel;
  apiKey: string;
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

/** The exact bytes that are persisted: the full settings object. */
export function persistedSettings(settings: AppSettings): PersistedAppSettings {
  return {
    provider: settings.provider,
    modelId: settings.modelId,
    baseUrl: settings.baseUrl,
    thinkingLevel: normalizeThinkingLevel(settings.thinkingLevel),
    apiKey: typeof settings.apiKey === "string" ? settings.apiKey : "",
  };
}

/**
 * Read settings from site storage. Everything the composer needs — including
 * the API key — comes back after a reload; nothing has to be unlocked.
 * A payload written by an older build without `apiKey` simply yields `""`.
 * The key is also put into the session sink so redaction keeps covering it.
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
  if (!raw) return fallback;
  let parsed: Partial<AppSettings>;
  try {
    parsed = JSON.parse(raw) as Partial<AppSettings>;
  } catch {
    return fallback;
  }
  const provider = typeof parsed.provider === "string" && parsed.provider ? parsed.provider : fallback.provider;
  const modelId = typeof parsed.modelId === "string" && parsed.modelId ? parsed.modelId : fallback.modelId;
  const baseUrl = typeof parsed.baseUrl === "string" && parsed.baseUrl.trim() ? parsed.baseUrl.trim() : fallback.baseUrl;
  const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey : "";
  if (apiKey) secrets.put(SETTINGS_CREDENTIAL_KEY, apiKey);
  return {
    provider,
    modelId,
    baseUrl: baseUrl.replace(/\/$/, ""),
    thinkingLevel: normalizeThinkingLevel(parsed.thinkingLevel),
    apiKey,
  };
}

/**
 * Why a settings save did not reach storage. Stable machine codes so the UI can
 * render a specific, non-transient degradation notice (V12b) instead of
 * pretending the write succeeded.
 */
export type SettingsSaveCode = "STORAGE_UNAVAILABLE" | "STORAGE_WRITE_FAILED";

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
 * Persist settings — including the API key — to the browser's site storage.
 * The same key is put into the session sink so redaction keeps covering it.
 *
 * Fail-open is preserved (the turn must keep running on the in-memory value),
 * but a failure is *reported* to the caller so the UI can show it.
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
