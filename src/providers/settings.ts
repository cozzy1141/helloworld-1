/**
 * Wave 6 browser settings.
 *
 * The user's gateway key lives ONLY in localStorage (or in an injected test
 * storage); this module never logs it and never embeds a key in source. Model
 * names and prices come from the committed models.dev snapshot — there is no
 * runtime fetch of models.dev and no price literal here.
 *
 * Ownership: provider settings (Wave 6).
 */

import { parseCatalog, parseMeta, type CatalogSnapshot, type CatalogMeta } from "./catalog.ts";
import catalogJson from "./models.dev.json" with { type: "json" };
import metaJson from "./_meta.json" with { type: "json" };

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
  /** User-supplied key. Never logged, never written outside localStorage. */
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

export function loadSettings(storage: SettingsStorage | undefined = browserStorage()): AppSettings {
  const fallback = defaultSettings();
  let raw: string | null = null;
  try {
    raw = storage?.getItem(SETTINGS_KEY) ?? null;
  } catch {
    raw = null;
  }
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    const provider = typeof parsed.provider === "string" && parsed.provider ? parsed.provider : fallback.provider;
    const modelId = typeof parsed.modelId === "string" && parsed.modelId ? parsed.modelId : fallback.modelId;
    const baseUrl = typeof parsed.baseUrl === "string" && parsed.baseUrl.trim() ? parsed.baseUrl.trim() : fallback.baseUrl;
    const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey : "";
    return { provider, modelId, baseUrl: baseUrl.replace(/\/$/, ""), apiKey };
  } catch {
    return fallback;
  }
}

export function saveSettings(settings: AppSettings, storage: SettingsStorage | undefined = browserStorage()): void {
  try {
    storage?.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Private-mode storage failures must not break the turn.
  }
}

/** Safe for logs/evidence: key material is replaced, never echoed. */
export function redactedSettings(settings: AppSettings): Omit<AppSettings, "apiKey"> & { apiKey: string } {
  return { ...settings, apiKey: settings.apiKey ? "[redacted]" : "" };
}
