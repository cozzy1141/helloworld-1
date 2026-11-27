/**
 * Compaction settings (Pi 1.6.1 compatible defaults + OneAgent toggles).
 *
 * Defaults mirror `DEFAULT_COMPACTION_SETTINGS` in
 * `packages/coding-agent/src/core/compaction/compaction.ts` at Pi v1.6.1:
 *   reserveTokens: 16384, keepRecentTokens: 20000, enabled: true.
 *
 * Phase 1 adds two independent switches (masking and LLM summarization), so a
 * deployment can run deterministic observation masking without paying for a
 * condenser call, or run both in the Pi order (mask first, summarize if still
 * over budget).
 */

export interface CompactionMaskSettings {
  /** Deterministically replace old tool observations. Costs zero LLM calls. */
  enabled: boolean;
  /** Keep this many most-recent tool results verbatim. */
  keepRecentToolResults: number;
  /** Only mask results whose text payload is at least this many bytes. */
  minBytes: number;
  /** Max characters of the first line kept as the deterministic summary. */
  previewChars: number;
}

export interface CompactionSummarySettings {
  /** Call the model to produce a structured Pi-format summary. */
  enabled: boolean;
}

/** Per-model token overrides. Keys are exact `provider/modelId` strings. */
export interface CompactionModelOverride {
  reserveTokens?: number;
  keepRecentTokens?: number;
}

export interface CompactionSettings {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
  mask: CompactionMaskSettings;
  summarize: CompactionSummarySettings;
  modelOverrides?: Record<string, CompactionModelOverride>;
}

export const DEFAULT_COMPACTION_MASK_SETTINGS: Readonly<CompactionMaskSettings> = Object.freeze({
  enabled: true,
  keepRecentToolResults: 3,
  minBytes: 2048,
  previewChars: 120,
});

export const DEFAULT_COMPACTION_SUMMARY_SETTINGS: Readonly<CompactionSummarySettings> = Object.freeze({
  enabled: true,
});

export const DEFAULT_COMPACTION_SETTINGS: Readonly<CompactionSettings> = Object.freeze({
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 20000,
  mask: DEFAULT_COMPACTION_MASK_SETTINGS,
  summarize: DEFAULT_COMPACTION_SUMMARY_SETTINGS,
});

export interface ResolvedCompactionSettings {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
  mask: CompactionMaskSettings;
  summarize: CompactionSummarySettings;
}

function assertTokenCount(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
}

function resolveToken(
  override: CompactionModelOverride | undefined,
  key: "reserveTokens" | "keepRecentTokens",
  base: number,
  modelKey: string | undefined,
): number {
  if (override && override[key] !== undefined) {
    assertTokenCount(override[key], `compaction.modelOverrides[${modelKey}].${key}`);
    return override[key];
  }
  assertTokenCount(base, `compaction.${key}`);
  return base;
}

/**
 * Resolve the effective settings for one model.
 *
 * Pi applies each token value independently: model override -> ordinary
 * setting -> built-in default. `enabled` stays global. Invalid values in the
 * ordinary settings always throw, even when the active model has an override;
 * invalid values inside the matching override throw when that override is used.
 */
export function resolveCompactionSettings(
  settings: CompactionSettings = DEFAULT_COMPACTION_SETTINGS as CompactionSettings,
  providerModelId?: string,
): ResolvedCompactionSettings {
  if (typeof settings !== "object" || settings === null) {
    throw new Error("compaction settings must be an object");
  }

  const override = providerModelId ? settings.modelOverrides?.[providerModelId] : undefined;
  if (providerModelId && settings.modelOverrides && providerModelId in settings.modelOverrides) {
    if (typeof override !== "object" || override === null || Array.isArray(override)) {
      throw new Error(`compaction.modelOverrides[${providerModelId}] must be an object`);
    }
  }

  // Ordinary values are validated even when an override supplies both fields,
  // matching Pi's "invalid ordinary token settings produce an error" rule.
  assertTokenCount(settings.reserveTokens, "compaction.reserveTokens");
  assertTokenCount(settings.keepRecentTokens, "compaction.keepRecentTokens");

  const mask = { ...DEFAULT_COMPACTION_MASK_SETTINGS, ...(settings.mask ?? {}) };
  if (!Number.isSafeInteger(mask.keepRecentToolResults) || mask.keepRecentToolResults < 0) {
    throw new Error("compaction.mask.keepRecentToolResults must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(mask.minBytes) || mask.minBytes < 0) {
    throw new Error("compaction.mask.minBytes must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(mask.previewChars) || mask.previewChars < 0) {
    throw new Error("compaction.mask.previewChars must be a non-negative safe integer");
  }

  return {
    enabled: settings.enabled !== false,
    reserveTokens: resolveToken(override, "reserveTokens", settings.reserveTokens, providerModelId),
    keepRecentTokens: resolveToken(override, "keepRecentTokens", settings.keepRecentTokens, providerModelId),
    mask,
    summarize: { ...DEFAULT_COMPACTION_SUMMARY_SETTINGS, ...(settings.summarize ?? {}) },
  };
}

/** Stable `provider/modelId` key used by `modelOverrides`. */
export function compactionModelKey(provider: string, modelId: string): string {
  return `${provider}/${modelId}`;
}

/** Deep-copy a settings object so callers can mutate their copy safely. */
export function cloneCompactionSettings(settings: CompactionSettings = DEFAULT_COMPACTION_SETTINGS as CompactionSettings): CompactionSettings {
  return {
    ...settings,
    mask: { ...DEFAULT_COMPACTION_MASK_SETTINGS, ...(settings.mask ?? {}) },
    summarize: { ...DEFAULT_COMPACTION_SUMMARY_SETTINGS, ...(settings.summarize ?? {}) },
    modelOverrides: settings.modelOverrides ? { ...settings.modelOverrides } : undefined,
  };
}