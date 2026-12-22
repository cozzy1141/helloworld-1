/**
 * Composer model picker — grouping, de-duplication and search.
 *
 * The vendored models.dev catalog contains 300+ chat-capable entries: the same
 * model is listed once per provider (`openai/gpt-5.5`) and again per dated
 * snapshot (`gpt-4o-2024-11-20`, `claude-haiku-4-5-20251001`). Rendering all of
 * them flat made the picker a 300-row wall of near-duplicates.
 *
 * This module collapses every catalog entry onto a *canonical* model identity
 * and picks one default entry per identity, keeping the rest as variants behind
 * a disclosure. It is pure (no DOM, no React) so the grouping rules are unit
 * testable and stable across renders.
 */
import type { ModelOption } from "./settings.ts";

export interface PickerEntry {
  provider: string;
  id: string;
  name: string;
  /** USD per 1M in/out tokens; hidden by default in the UI. */
  price?: string;
  reasoning?: boolean;
}

export interface ModelGroup {
  /** Canonical model identity: no provider prefix, no snapshot date. */
  key: string;
  /** Human display name for the collapsed row. */
  name: string;
  /** Provider that owns the default entry — also the section bucket. */
  provider: string;
  /** Entry selected when the collapsed row is clicked. */
  preferred: PickerEntry;
  /** Every catalog entry folded into this group, `preferred` first. */
  variants: PickerEntry[];
  /** Lower-cased haystack used by the search box. */
  haystack: string;
}

export interface ModelSection {
  provider: string;
  groups: ModelGroup[];
}

const AGGREGATORS = new Set(["openrouter", "requesty", "ai-gateway", "openrouter-ai"]);

/** Catalog providers that get their own section first, in this order. */
const SECTION_ORDER = ["deepseek", "openai", "anthropic", "google", "openrouter"];

const VENDOR_PREFIX = /^[a-z0-9~][a-z0-9_.~-]*\//;
/** `claude-opus-4.5` is the openrouter spelling of `claude-opus-4-5`. */
const DOTTED_VERSION = /(\d)\.(?=\d)/g;
const SNAPSHOT_SUFFIX = /[-_.](?:20\d{2}[-_.]?\d{1,2}[-_.]?\d{1,2}|\d{8}|\d{6}|\d{1,2}[-_.]20\d{2})$/;
const LATEST_SUFFIX = /[-_.]latest$/;
const VARIANT_SUFFIX = /:(?:free|extended|thinking|beta|online)$/;

export function stripVendorPrefix(rawId: string): string {
  return String(rawId ?? "").trim().toLowerCase().replace(VENDOR_PREFIX, "");
}

/**
 * Canonical identity for a catalog model id.
 *
 * `openai/gpt-4o-2024-11-20` and `gpt-4o` both collapse to `gpt-4o`;
 * `anthropic/claude-haiku-4-5-20251001` collapses to `claude-haiku-4-5`.
 * Version numbers that are genuinely part of a name (`gpt-5.4`, `qwen3-235b`)
 * are kept verbatim — only snapshot dates and `-latest` shorthands are cut.
 */
export function canonicalModelKey(rawId: string): string {
  let key = stripVendorPrefix(rawId).replace(VARIANT_SUFFIX, "");
  for (;;) {
    const next = key.replace(SNAPSHOT_SUFFIX, "").replace(LATEST_SUFFIX, "");
    if (next === key || !next) break;
    key = next;
  }
  return key || stripVendorPrefix(rawId);
}

/**
 * Grouping identity: the canonical key with dotted versions folded onto
 * dashed ones, so `claude-opus-4.5` (openrouter) lands in the same bucket as
 * `claude-opus-4-5` (anthropic). Kept separate from `canonicalModelKey` so the
 * displayed group key keeps the spelling the catalog uses.
 */
function identityKey(rawId: string): string {
  return canonicalModelKey(rawId).replace(DOTTED_VERSION, "$1-");
}

/** Vendor namespace of an id (`openai/gpt-5.5` → `openai`), else "". */
export function vendorOf(rawId: string): string {
  const match = VENDOR_PREFIX.exec(String(rawId ?? "").trim().toLowerCase());
  return match ? match[0].slice(0, -1) : "";
}

function entryKey(entry: Pick<PickerEntry, "provider" | "id">): string {
  return `${entry.provider}/${entry.id}`;
}

/** Lower is better: prefer the provider that actually owns the model. */
function entryScore(entry: PickerEntry): number {
  const vendor = vendorOf(entry.id);
  let score = 0;
  // The vendor's own API beats a reseller, which beats an aggregator.
  if (vendor) score += entry.provider === vendor ? 0 : 6;
  if (AGGREGATORS.has(entry.provider)) score += 2;
  // A dated snapshot is a duplicate of the undated alias.
  if (stripVendorPrefix(entry.id) !== canonicalModelKey(entry.id)) score += 3;
  return score;
}

function compareEntries(a: PickerEntry, b: PickerEntry): number {
  const byScore = entryScore(a) - entryScore(b);
  if (byScore !== 0) return byScore;
  const byLength = a.id.length - b.id.length;
  if (byLength !== 0) return byLength;
  const byProvider = a.provider.localeCompare(b.provider);
  if (byProvider !== 0) return byProvider;
  return a.id.localeCompare(b.id);
}

function displayName(entry: PickerEntry): string {
  const name = (entry.name ?? "").trim();
  if (!name) return entry.id;
  return name;
}

/** Display-name identity: `GPT-4o`, `gpt 4o` and `GPT4o` are the same row. */
function nameIdentity(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function haystackFor(group: { name: string; key: string; preferred: PickerEntry; variants: PickerEntry[] }): string {
  const parts = [group.name, group.key, group.preferred.provider, group.preferred.id];
  for (const variant of group.variants) parts.push(variant.provider, variant.id, variant.name);
  return parts.join(" ").toLowerCase();
}

/**
 * Fold rows that show the *same name* onto one row, keeping every entry as a
 * selectable variant. Two spellings of one model (`claude-opus-4.5` on
 * openrouter, `claude-opus-4-5` on anthropic) are different canonical keys but
 * read as the same model in the list, so the user should not see both rows.
 */
function dedupeGroupsByName(groups: readonly ModelGroup[]): ModelGroup[] {
  const byName = new Map<string, ModelGroup>();
  const merged: ModelGroup[] = [];
  for (const group of groups) {
    const identity = nameIdentity(group.name);
    const existing = identity ? byName.get(identity) : undefined;
    if (!existing) {
      if (identity) byName.set(identity, group);
      merged.push(group);
      continue;
    }
    for (const variant of group.variants) {
      const duplicate = existing.variants.some(
        (known) => known.provider === variant.provider && known.id === variant.id,
      );
      if (!duplicate) existing.variants.push(variant);
    }
    existing.variants.sort(compareEntries);
    existing.preferred = existing.variants[0];
    existing.provider = existing.preferred.provider;
    existing.haystack = haystackFor(existing);
  }
  return merged;
}

/** Fold a catalog option list into canonical model groups (preferred first). */
export function buildModelGroups(options: readonly ModelOption[]): ModelGroup[] {
  const buckets = new Map<string, PickerEntry[]>();
  for (const option of options) {
    const entry: PickerEntry = {
      provider: option.provider,
      id: option.id,
      name: option.name || option.id,
      price: option.price,
      reasoning: option.reasoning,
    };
    const key = identityKey(entry.id);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(entry);
    else buckets.set(key, [entry]);
  }
  const groups: ModelGroup[] = [];
  for (const [key, entries] of buckets) {
    entries.sort(compareEntries);
    const preferred = entries[0];
    const group: ModelGroup = {
      key: canonicalModelKey(preferred.id),
      name: displayName(preferred),
      provider: preferred.provider,
      preferred,
      variants: entries,
      haystack: "",
    };
    group.haystack = haystackFor(group);
    groups.push(group);
  }
  groups.splice(0, groups.length, ...dedupeGroupsByName(groups));
  groups.sort((a, b) => {
    const rankA = SECTION_ORDER.indexOf(a.provider);
    const rankB = SECTION_ORDER.indexOf(b.provider);
    const bySection = (rankA < 0 ? SECTION_ORDER.length : rankA) - (rankB < 0 ? SECTION_ORDER.length : rankB);
    if (bySection !== 0) return bySection;
    const byProvider = a.provider.localeCompare(b.provider);
    if (byProvider !== 0 && rankA < 0) return byProvider;
    return a.name.localeCompare(b.name, "en", { numeric: true });
  });
  return groups;
}

/**
 * Canonical group counts per provider. This is the single source of truth for
 * picker section headers: it is computed from the canonical grouping, never
 * from the transient post-shortcut/search row list, so changing the current
 * model (which updates recents/favourites) cannot move counts between sections.
 */
export function providerGroupCounts(groups: readonly ModelGroup[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const group of groups) {
    counts[group.provider] = (counts[group.provider] ?? 0) + 1;
  }
  return counts;
}

/** Section buckets in render order, empty providers dropped. */
export function sectionGroups(groups: readonly ModelGroup[]): ModelSection[] {
  const byProvider = new Map<string, ModelGroup[]>();
  for (const group of groups) {
    const bucket = byProvider.get(group.provider);
    if (bucket) bucket.push(group);
    else byProvider.set(group.provider, [group]);
  }
  const providers = [...byProvider.keys()].sort((a, b) => {
    const rankA = SECTION_ORDER.indexOf(a);
    const rankB = SECTION_ORDER.indexOf(b);
    const byRank = (rankA < 0 ? SECTION_ORDER.length : rankA) - (rankB < 0 ? SECTION_ORDER.length : rankB);
    return byRank !== 0 ? byRank : a.localeCompare(b);
  });
  return providers.map((provider) => ({ provider, groups: byProvider.get(provider) ?? [] }));
}

/**
 * Search filter. Every whitespace- or slash-separated token must match, so
 * `"claude opus"` and `"openai/gpt-4o"` both do what the user expects.
 */
function queryTokens(query: string): string[] {
  // Splitting on "/" too means pasting a full catalog id ("openai/gpt-4o")
  // still hits, without the user having to know the provider column.
  return query.trim().toLowerCase().split(/[\s/]+/).filter(Boolean);
}

export function filterModelGroups(groups: readonly ModelGroup[], query: string): ModelGroup[] {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return groups.slice();
  return groups.filter((group) => tokens.every((token) => group.haystack.includes(token)));
}

/** Exact entries for a list of `provider/id` keys, in the given order. */
export function resolveEntryKeys(
  groups: readonly ModelGroup[],
  keys: readonly string[],
): PickerEntry[] {
  const index = new Map<string, PickerEntry>();
  for (const group of groups) {
    for (const variant of group.variants) {
      const key = entryKey(variant);
      if (!index.has(key)) index.set(key, variant);
    }
  }
  const seen = new Set<string>();
  const entries: PickerEntry[] = [];
  for (const key of keys) {
    if (seen.has(key)) continue;
    const entry = index.get(key);
    if (!entry) continue;
    seen.add(key);
    entries.push(entry);
  }
  return entries;
}

/**
 * The picker's pinned "go back to Auto" row, plus the catalog's Auto Router
 * alias. Both are hoisted above recents/favourites/provider sections so the
 * auto entry never has to be found by searching (OA-AUTO-PIN-20261214).
 */
export const AUTO_PIN_ROUTER_KEY = "openrouter/openrouter/auto";

export interface AutoPin {
  /** Short row label ("Auto", "Auto Router"). */
  label: string;
  entry: PickerEntry;
}

function optionEntry(option: ModelOption): PickerEntry {
  return {
    provider: option.provider,
    id: option.id,
    name: option.name || option.id,
    price: option.price,
    reasoning: option.reasoning,
  };
}

/**
 * Resolve the pinned auto entries from the same options the picker lists.
 * `Auto` is the composer's default route (provider/model from settings);
 * `Auto Router` is kept only when the catalog actually ships it.
 */
export function autoPinEntries(
  options: readonly ModelOption[],
  defaultProvider: string,
  defaultModelId: string,
): AutoPin[] {
  const byKey = new Map<string, ModelOption>();
  for (const option of options) byKey.set(`${option.provider}/${option.id}`, option);
  const pins: AutoPin[] = [];
  const seen = new Set<string>();
  const add = (label: string, provider: string, id: string) => {
    const key = `${provider}/${id}`;
    if (seen.has(key)) return;
    const option = byKey.get(key);
    if (!option) return;
    seen.add(key);
    pins.push({ label, entry: optionEntry(option) });
  };
  add("Auto", defaultProvider, defaultModelId);
  add("Auto Router", "openrouter", "openrouter/auto");
  return pins;
}

/** Search filter for a pinned row: the visible label participates too. */
export function autoPinMatchesQuery(pin: AutoPin, query: string): boolean {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return true;
  const haystack =
    `${pin.label} ${pin.entry.name} ${pin.entry.id} ${pin.entry.provider}`.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

/**
 * Drop entries that are already pinned at the top, so one model never renders
 * twice in the same menu. Groups that only contained a pinned entry disappear;
 * the input array/objects are left untouched.
 */
export function withoutPinnedVariants(
  groups: readonly ModelGroup[],
  pinnedKeys: readonly string[],
): ModelGroup[] {
  const pinned = new Set(pinnedKeys);
  if (pinned.size === 0) return groups.slice();
  const result: ModelGroup[] = [];
  for (const group of groups) {
    const variants = group.variants.filter((variant) => !pinned.has(entryKey(variant)));
    if (variants.length === 0) continue;
    if (variants.length === group.variants.length) {
      result.push(group);
      continue;
    }
    const preferred = variants[0];
    const next: ModelGroup = {
      ...group,
      variants,
      preferred,
      provider: preferred.provider,
      name: displayName(preferred),
    };
    next.haystack = haystackFor(next);
    result.push(next);
  }
  return result;
}

/**
 * Drop a whole canonical group when any of its variants is already shown in a
 * shortcut area (recents/favourites), so the same model never renders twice.
 * The input array/objects are left untouched.
 */
export function withoutShortcutGroups(
  groups: readonly ModelGroup[],
  shortcutKeys: readonly string[],
): ModelGroup[] {
  const shortcuts = new Set(shortcutKeys);
  if (shortcuts.size === 0) return groups.slice();
  return groups.filter((group) => !group.variants.some((variant) => shortcuts.has(entryKey(variant))));
}

/** Canonical group key for an entry, or its own key when it is not in `groups`. */
export function groupKeyForEntry(
  groups: readonly ModelGroup[],
  entry: Pick<PickerEntry, "provider" | "id">,
): string {
  const key = entryKey(entry);
  for (const group of groups) {
    if (group.variants.some((variant) => entryKey(variant) === key)) return group.key;
  }
  return key;
}

/** Keep only the first entry per canonical model group, preserving order. */
export function dedupeEntriesByGroup(
  groups: readonly ModelGroup[],
  entries: readonly PickerEntry[],
): PickerEntry[] {
  const seen = new Set<string>();
  const result: PickerEntry[] = [];
  for (const entry of entries) {
    const groupKey = groupKeyForEntry(groups, entry);
    if (seen.has(groupKey)) continue;
    seen.add(groupKey);
    result.push(entry);
  }
  return result;
}

export function entryMatchesQuery(entry: PickerEntry, query: string): boolean {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return true;
  const haystack = `${entry.name} ${entry.id} ${entry.provider}`.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function pickerEntryKey(entry: Pick<PickerEntry, "provider" | "id">): string {
  return entryKey(entry);
}

export const MODEL_RECENT_STORAGE_KEY = "oa.modelPicker.recent.v1";
export const MODEL_FAVORITE_STORAGE_KEY = "oa.modelPicker.favorites.v1";
export const MODEL_RECENT_LIMIT = 6;

export interface KeyListStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** localStorage when available; never throws (private mode, SSR, jsdom). */
export function pickerStorage(): KeyListStorage | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined;
    return localStorage as KeyListStorage;
  } catch {
    return undefined;
  }
}

export function readKeyList(storage: KeyListStorage | undefined, key: string): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string" && value.includes("/"));
  } catch {
    return [];
  }
}

export function writeKeyList(storage: KeyListStorage | undefined, key: string, list: readonly string[]): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(list));
  } catch {
    /* quota / disabled storage: the picker still works, it just forgets. */
  }
}

/** Most-recent-first with a cap; re-selecting an entry moves it to the front. */
export function pushRecent(list: readonly string[], key: string, limit = MODEL_RECENT_LIMIT): string[] {
  const next = [key, ...list.filter((item) => item !== key)];
  return next.slice(0, Math.max(1, limit));
}
