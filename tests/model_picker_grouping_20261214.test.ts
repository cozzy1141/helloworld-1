/**
 * Composer model picker — grouping/dedup/search rules.
 *
 * The live picker used to render one row per catalog entry (322 chat models),
 * so the same model appeared once per provider and again per snapshot date.
 * These tests pin the folding rules: one canonical row per model, one default
 * entry per row, and the remaining variants reachable as explicit choices.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  buildModelGroups,
  canonicalModelKey,
  entryMatchesQuery,
  filterModelGroups,
  MODEL_RECENT_LIMIT,
  pickerEntryKey,
  pushRecent,
  readKeyList,
  resolveEntryKeys,
  sectionGroups,
  vendorOf,
  writeKeyList,
  type KeyListStorage,
} from "../src/providers/modelPicker.ts";
import { chatModelOptions } from "../src/providers/settings.ts";

function memoryStorage(seed: Record<string, string> = {}): KeyListStorage & { data: Record<string, string> } {
  const data = { ...seed };
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

test("canonical ids collapse provider prefixes, snapshot dates and -latest", () => {
  assert.equal(canonicalModelKey("openai/gpt-4o"), "gpt-4o");
  assert.equal(canonicalModelKey("gpt-4o-2024-11-20"), "gpt-4o");
  assert.equal(canonicalModelKey("anthropic/claude-haiku-4-5-20251001"), "claude-haiku-4-5");
  assert.equal(canonicalModelKey("gemini-flash-latest"), "gemini-flash");
  assert.equal(canonicalModelKey("openai/gpt-5.5:free"), "gpt-5.5");
  // Version numbers are part of the name, not a snapshot date.
  assert.equal(canonicalModelKey("gpt-5.4"), "gpt-5.4");
  assert.equal(canonicalModelKey("gpt-5.4-nano"), "gpt-5.4-nano");
  assert.equal(canonicalModelKey("qwen3-235b-a22b"), "qwen3-235b-a22b");
  assert.equal(vendorOf("openai/gpt-4o"), "openai");
  assert.equal(vendorOf("gpt-4o"), "");
});

test("catalog folds into canonical groups without losing a single entry", () => {
  const options = chatModelOptions();
  const groups = buildModelGroups(options);
  const folded = groups.reduce((sum, group) => sum + group.variants.length, 0);
  assert.equal(folded, options.length, "every catalog entry belongs to exactly one group");
  assert.ok(groups.length < options.length, "near-duplicates are folded, not listed twice");
  // No group may contain the same provider/id twice.
  for (const group of groups) {
    const keys = group.variants.map((variant) => pickerEntryKey(variant));
    assert.equal(new Set(keys).size, keys.length, `duplicate variant inside group ${group.key}`);
  }
  const keys = groups.map((group) => group.key);
  assert.equal(new Set(keys).size, keys.length, "group keys are unique");
});

test("a group defaults to the provider that owns the model, not an aggregator", () => {
  const options = chatModelOptions();
  const groups = buildModelGroups(options);
  const byKey = new Map(groups.map((group) => [group.key, group]));
  assert.equal(pickerEntryKey(byKey.get("gpt-4o")!.preferred), "openai/gpt-4o");
  assert.equal(pickerEntryKey(byKey.get("gpt-5.5")!.preferred), "openai/gpt-5.5");
  assert.equal(pickerEntryKey(byKey.get("claude-opus-4-5")!.preferred), "anthropic/claude-opus-4-5");
  assert.equal(pickerEntryKey(byKey.get("deepseek-v4-pro")!.preferred), "deepseek/deepseek-v4-pro");
  // The dated snapshot is a variant of the undated alias, never the default.
  const gpt4o = byKey.get("gpt-4o")!;
  assert.equal(gpt4o.variants.length, 7);
  assert.ok(gpt4o.variants.some((variant) => variant.id === "gpt-4o-2024-11-20"));
});

test("the active default model keeps a plain, selectable row", () => {
  const groups = buildModelGroups(chatModelOptions());
  const flat = groups.flatMap((group) => group.variants.map((variant) => pickerEntryKey(variant)));
  assert.ok(flat.includes("deepseek/deepseek-flash"));
  assert.ok(flat.includes("deepseek/deepseek-v4-pro"));
});

test("search matches names, ids and providers; multiple tokens must all hit", () => {
  const groups = buildModelGroups(chatModelOptions());
  const gpt = filterModelGroups(groups, "gpt-5.5");
  assert.ok(gpt.length > 0);
  assert.ok(gpt.every((group) => group.haystack.includes("gpt-5.5")));
  assert.ok(filterModelGroups(groups, "claude opus").length > 0, "space-separated tokens are ANDed");
  assert.equal(filterModelGroups(groups, "zzz-not-a-model").length, 0);
  assert.equal(filterModelGroups(groups, "   ").length, groups.length);
  // Pasting a full catalog id works even though the row is provider-agnostic.
  assert.ok(filterModelGroups(groups, "deepseek/deepseek-v4-pro").some((group) => group.key === "deepseek-v4-pro"));
  // Searching an aggregator-only id also finds the canonical row.
  const claude = filterModelGroups(groups, "anthropic/claude-haiku-4-5");
  assert.ok(claude.some((group) => group.key === "claude-haiku-4-5"));
  assert.equal(entryMatchesQuery({ provider: "openai", id: "gpt-4o", name: "GPT-4o" }, "openai gpt"), true);
  assert.equal(entryMatchesQuery({ provider: "openai", id: "gpt-4o", name: "GPT-4o" }, "gemini"), false);
});

test("sections keep a stable provider order and drop empty buckets", () => {
  const groups = buildModelGroups(chatModelOptions());
  const sections = sectionGroups(groups);
  const providers = sections.map((section) => section.provider);
  const known = ["deepseek", "openai", "anthropic", "google", "openrouter"];
  assert.deepEqual(providers, known.filter((provider) => providers.includes(provider)));
  assert.equal(sections.reduce((sum, section) => sum + section.groups.length, 0), groups.length);
  assert.deepEqual(sectionGroups([]).length, 0);
});

test("recent/favourite keys resolve to the exact provider entry, deduped and ordered", () => {
  const groups = buildModelGroups(chatModelOptions());
  const entries = resolveEntryKeys(groups, [
    "openrouter/openai/gpt-4o",
    "missing/model",
    "openrouter/openai/gpt-4o",
    "openai/gpt-4o",
  ]);
  assert.deepEqual(entries.map((entry) => pickerEntryKey(entry)), ["openrouter/openai/gpt-4o", "openai/gpt-4o"]);
  assert.deepEqual(resolveEntryKeys(groups, []), []);
});

test("recent list is most-recent-first, deduped and capped", () => {
  let list: string[] = [];
  for (const key of ["a/1", "b/2", "c/3", "a/1"]) list = pushRecent(list, key, 3);
  assert.deepEqual(list, ["a/1", "c/3", "b/2"]);
  assert.equal(pushRecent([], "x/1").length, 1);
  const many = Array.from({ length: MODEL_RECENT_LIMIT + 4 }, (_, index) => `p/${index}`);
  const capped = many.reduce((acc: string[], key) => pushRecent(acc, key), [] as string[]);
  assert.equal(capped.length, MODEL_RECENT_LIMIT);
  assert.equal(capped[0], `p/${MODEL_RECENT_LIMIT + 3}`);
});

test("storage helpers survive junk, quota errors and a missing localStorage", () => {
  const storage = memoryStorage({ "oa.modelPicker.recent.v1": JSON.stringify(["a/1", 5, "bad-key"]), junk: "{" });
  assert.deepEqual(readKeyList(storage, "oa.modelPicker.recent.v1"), ["a/1"]);
  assert.deepEqual(readKeyList(storage, "junk"), []);
  assert.deepEqual(readKeyList(storage, "absent"), []);
  writeKeyList(storage, "oa.modelPicker.favorites.v1", ["b/2"]);
  assert.deepEqual(JSON.parse(storage.data["oa.modelPicker.favorites.v1"]), ["b/2"]);
  assert.deepEqual(readKeyList(undefined, "any"), []);
  assert.doesNotThrow(() => writeKeyList(undefined, "any", ["x"]));
  const throwing: KeyListStorage = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("quota");
    },
  };
  assert.deepEqual(readKeyList(throwing, "any"), []);
  assert.doesNotThrow(() => writeKeyList(throwing, "any", ["x"]));
});
