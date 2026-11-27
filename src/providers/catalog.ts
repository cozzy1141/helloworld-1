/**
 * models.dev catalog (blueprint Phase 6).
 *
 * The vendored snapshot is produced at build time by
 * `scripts/vendor-models-dev.mjs` into `src/providers/models.dev.json` plus a
 * `_meta.json` sidecar (source URL, fetch date, model count guard, sha256).
 *
 * Pricing policy:
 *   - models.dev is the source of truth for prices. Nothing here hardcodes a
 *     price *as fact*.
 *   - A local fallback table is allowed only when every entry carries a
 *     `costSource` + `asOf` stamp (`CatalogPrice`), so the UI can say where a
 *     number came from and when it was true.
 *   - Cost of 0 for both input and output marks coding-plan/free placeholders;
 *     the vendoring script drops those so they never look like "free" pricing.
 *
 * Cost units are USD per 1,000,000 tokens (models.dev convention).
 */

export const MODELS_DEV_SOURCE_URL = "https://models.dev/api.json";
export const SNAPSHOT_FILE = "models.dev.json";
export const META_FILE = "_meta.json";

/** Snapshot older than this warns in the catalog panel. */
export const STALE_AFTER_DAYS = 14;

/** Default sanity bounds for the vendored model count. */
export const MODEL_COUNT_GUARD = { min: 100, max: 4000 } as const;

export const PRICE_UNIT_TOKENS = 1_000_000;

export interface CatalogPrice {
  /** USD per 1M tokens. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** A price plus provenance. Required for anything that is not fresh models.dev data. */
export interface StampedPrice extends CatalogPrice {
  costSource: string;
  asOf: string;
}

export interface CatalogModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  toolCall: boolean;
  reasoning: boolean;
  vision: boolean;
  /** Absent when the upstream entry has no usable price. */
  cost?: CatalogPrice;
  costSource: string;
  asOf: string;
}

export interface CatalogProvider {
  id: string;
  name: string;
  models: Record<string, CatalogModel>;
}

export interface CatalogSnapshot {
  schemaVersion: 1;
  source: string;
  fetchedAt: string;
  providers: Record<string, CatalogProvider>;
}

export interface CatalogMeta {
  schemaVersion: 1;
  sourceUrl: string;
  fetchedAt: string;
  /** YYYY-MM-DD (UTC). */
  fetchDate: string;
  providerCount: number;
  modelCount: number;
  excludedZeroCost: number;
  guard: { min: number; max: number };
  sha256: string;
}

export interface CatalogStatus {
  fetchedAt: string;
  fetchDate: string;
  ageDays: number;
  stale: boolean;
  modelCount: number;
  providerCount: number;
  warning?: string;
}

export interface CatalogStatusOptions {
  now?: number | Date;
  staleDays?: number;
}

export interface LoadCatalogDeps {
  /** Resolves a JSON document; the browser passes `fetch(...).then(r => r.json())`. */
  fetchJson: (url: string) => Promise<unknown>;
  /** Base URL used to resolve the two snapshot files. */
  baseUrl?: string;
}

export interface VendoredCatalog {
  snapshot: CatalogSnapshot;
  meta: CatalogMeta;
}

export class CatalogError extends Error {
  readonly code = "CATALOG_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "CatalogError";
  }
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** Parse and validate a vendored snapshot (`models.dev.json`). */
export function parseCatalog(raw: unknown): CatalogSnapshot {
  const doc = raw as Partial<CatalogSnapshot> | null;
  if (!doc || typeof doc !== "object" || !doc.providers || typeof doc.providers !== "object") {
    throw new CatalogError("snapshot 缺少 providers 字段");
  }
  const providers: Record<string, CatalogProvider> = {};
  for (const [pid, value] of Object.entries(doc.providers as Record<string, unknown>)) {
    const p = value as Partial<CatalogProvider> | null;
    if (!p || typeof p !== "object" || !p.models || typeof p.models !== "object") {
      throw new CatalogError(`provider ${pid} 缺少 models`);
    }
    const models: Record<string, CatalogModel> = {};
    for (const [mid, m] of Object.entries(p.models as Record<string, unknown>)) {
      const entry = m as Partial<CatalogModel> | null;
      if (!entry || typeof entry !== "object") throw new CatalogError(`model ${pid}/${mid} 非法`);
      models[mid] = {
        id: asString(entry.id, mid),
        name: asString(entry.name, mid),
        contextWindow: asNumber(entry.contextWindow),
        maxTokens: asNumber(entry.maxTokens),
        toolCall: entry.toolCall === true,
        reasoning: entry.reasoning === true,
        vision: entry.vision === true,
        ...(entry.cost
          ? {
              cost: {
                input: asNumber((entry.cost as CatalogPrice).input),
                output: asNumber((entry.cost as CatalogPrice).output),
                cacheRead: asNumber((entry.cost as CatalogPrice).cacheRead),
                cacheWrite: asNumber((entry.cost as CatalogPrice).cacheWrite),
              },
            }
          : {}),
        costSource: asString(entry.costSource, "models.dev"),
        asOf: asString(entry.asOf, "unknown"),
      };
    }
    providers[pid] = { id: asString(p.id, pid), name: asString(p.name, pid), models };
  }
  return {
    schemaVersion: 1,
    source: asString(doc.source, MODELS_DEV_SOURCE_URL),
    fetchedAt: asString(doc.fetchedAt, "unknown"),
    providers,
  };
}

/** Parse and validate `_meta.json`. */
export function parseMeta(raw: unknown): CatalogMeta {
  const doc = raw as Partial<CatalogMeta> | null;
  if (!doc || typeof doc !== "object" || typeof doc.modelCount !== "number") {
    throw new CatalogError("_meta.json 缺少 modelCount");
  }
  const guard = doc.guard ?? { min: MODEL_COUNT_GUARD.min, max: MODEL_COUNT_GUARD.max };
  if (doc.modelCount < guard.min || doc.modelCount > guard.max) {
    throw new CatalogError(
      `模型数量守卫失败: ${doc.modelCount} 不在 [${guard.min}, ${guard.max}]`,
    );
  }
  return {
    schemaVersion: 1,
    sourceUrl: asString(doc.sourceUrl, MODELS_DEV_SOURCE_URL),
    fetchedAt: asString(doc.fetchedAt, "unknown"),
    fetchDate: asString(doc.fetchDate, ""),
    providerCount: asNumber(doc.providerCount),
    modelCount: doc.modelCount,
    excludedZeroCost: asNumber(doc.excludedZeroCost),
    guard: { min: asNumber(guard.min, MODEL_COUNT_GUARD.min), max: asNumber(guard.max, MODEL_COUNT_GUARD.max) },
    sha256: asString(doc.sha256, ""),
  };
}

function resolveSnapshotUrl(baseUrl: string | undefined, file: string): string {
  if (!baseUrl) return file;
  return baseUrl.endsWith("/") ? `${baseUrl}${file}` : `${baseUrl}/${file}`;
}

/** Load the vendored snapshot + meta through an injected JSON fetcher. */
export async function loadVendoredCatalog(deps: LoadCatalogDeps): Promise<VendoredCatalog> {
  const snapshotRaw = await deps.fetchJson(resolveSnapshotUrl(deps.baseUrl, SNAPSHOT_FILE));
  const metaRaw = await deps.fetchJson(resolveSnapshotUrl(deps.baseUrl, META_FILE));
  const snapshot = parseCatalog(snapshotRaw);
  const meta = parseMeta(metaRaw);

  const counted = countModels(snapshot);
  if (counted !== meta.modelCount) {
    throw new CatalogError(`快照模型数与 _meta 不一致: snapshot=${counted} meta=${meta.modelCount}`);
  }
  return { snapshot, meta };
}

export function countModels(snapshot: CatalogSnapshot): number {
  let n = 0;
  for (const provider of Object.values(snapshot.providers)) n += Object.keys(provider.models).length;
  return n;
}

/** Exact lookup first, then case-insensitive id (models.dev ids are lower-case in practice). */
export function lookupModel(
  snapshot: CatalogSnapshot,
  provider: string,
  modelId: string,
): CatalogModel | undefined {
  const p = snapshot.providers[provider];
  if (!p) return undefined;
  if (p.models[modelId]) return p.models[modelId];
  const lower = modelId.toLowerCase();
  for (const [id, model] of Object.entries(p.models)) {
    if (id.toLowerCase() === lower || model.id.toLowerCase() === lower) return model;
  }
  return undefined;
}

/** USD estimate for one call from per-1M pricing. Missing cache prices price at 0. */
export function estimateCost(
  price: CatalogPrice | undefined,
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number },
): number {
  if (!price) return 0;
  const total =
    tokens.input * price.input +
    tokens.output * price.output +
    tokens.cacheRead * price.cacheRead +
    tokens.cacheWrite * price.cacheWrite;
  return total / PRICE_UNIT_TOKENS;
}

/**
 * Resolve a price for a model: catalog hit wins; otherwise a stamped fallback
 * entry is used. Returns undefined rather than inventing a number.
 */
export function resolvePrice(
  snapshot: CatalogSnapshot | undefined,
  provider: string,
  modelId: string,
  fallbackTable: Record<string, StampedPrice> = DEFAULT_FALLBACK_PRICES,
): StampedPrice | undefined {
  const hit = snapshot ? lookupModel(snapshot, provider, modelId) : undefined;
  if (hit?.cost) {
    return { ...hit.cost, costSource: hit.costSource || "models.dev", asOf: hit.asOf || "unknown" };
  }
  return fallbackTable[`${provider}/${modelId}`] ?? fallbackTable[modelId];
}

/** Adapter for the frozen contract's `priceCost(usage)` hook. */
export function makePriceCost(
  snapshot: CatalogSnapshot | undefined,
  provider: string,
  modelId: string,
  fallbackTable?: Record<string, StampedPrice>,
): (usage: { input: number; output: number; cacheRead: number; cacheWrite: number }) => number {
  const price = resolvePrice(snapshot, provider, modelId, fallbackTable);
  return (usage) => estimateCost(price, usage);
}

/**
 * Snapshot freshness for the catalog panel. Warns once the snapshot is older
 * than `staleDays` (default 14), which the weekly CI refresh keeps ahead of.
 */
export function catalogStatus(meta: CatalogMeta, options: CatalogStatusOptions = {}): CatalogStatus {
  const now = options.now instanceof Date ? options.now.getTime() : (options.now ?? Date.now());
  const staleDays = options.staleDays ?? STALE_AFTER_DAYS;
  const fetched = Date.parse(meta.fetchedAt);
  const ageDays = Number.isFinite(fetched) ? Math.max(0, (now - fetched) / 86_400_000) : Number.POSITIVE_INFINITY;
  const stale = ageDays > staleDays;
  return {
    fetchedAt: meta.fetchedAt,
    fetchDate: meta.fetchDate,
    ageDays,
    stale,
    modelCount: meta.modelCount,
    providerCount: meta.providerCount,
    ...(stale
      ? {
          warning: `模型目录快照已过期 ${Math.floor(ageDays)} 天（阈值 ${staleDays} 天），请运行 node scripts/vendor-models-dev.mjs 刷新`,
        }
      : {}),
  };
}

/** Display lines for the catalog panel (UI wiring is another owner; this is the data). */
export function describeCatalogPanel(meta: CatalogMeta, options: CatalogStatusOptions = {}): string[] {
  const status = catalogStatus(meta, options);
  const lines = [
    `快照日期: ${status.fetchDate || status.fetchedAt}`,
    `模型数: ${status.modelCount}（providers: ${status.providerCount}）`,
  ];
  if (status.warning) lines.push(`⚠ ${status.warning}`);
  return lines;
}

/**
 * Minimal stamped fallback table. These are *fallbacks*, not the source of
 * truth: each carries the models.dev snapshot it was transcribed from and the
 * date, and the vendored snapshot always wins when present.
 */
export const DEFAULT_FALLBACK_PRICES: Record<string, StampedPrice> = {
  "anthropic/claude-sonnet-4-5-20250929": {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    costSource: "fallback:models.dev@2026-11-26",
    asOf: "2026-11-26",
  },
  "openai/gpt-4.1": {
    input: 2,
    output: 8,
    cacheRead: 0.5,
    cacheWrite: 0,
    costSource: "fallback:models.dev@2026-11-26",
    asOf: "2026-11-26",
  },
};