import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  STALE_AFTER_DAYS,
  catalogStatus,
  countModels,
  describeCatalogPanel,
  estimateCost,
  loadVendoredCatalog,
  lookupModel,
  makePriceCost,
  parseCatalog,
  parseMeta,
  resolvePrice,
  DEFAULT_FALLBACK_PRICES,
} from "../src/providers/catalog.ts";

const SNAPSHOT_PATH = fileURLToPath(new URL("../src/providers/models.dev.json", import.meta.url));
const META_PATH = fileURLToPath(new URL("../src/providers/_meta.json", import.meta.url));

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

const snapshot = parseCatalog(readJson(SNAPSHOT_PATH));
const meta = parseMeta(readJson(META_PATH));

test("vendored snapshot matches _meta and ships the registry providers", () => {
  assert.equal(countModels(snapshot), meta.modelCount);
  assert.equal(Object.keys(snapshot.providers).length, meta.providerCount);
  for (const provider of ["anthropic", "openai", "google", "openrouter", "deepseek"]) {
    assert.ok(snapshot.providers[provider], `missing provider ${provider}`);
  }
  assert.ok(meta.modelCount >= meta.guard.min && meta.modelCount <= meta.guard.max);
});

test("zero-cost coding-plan placeholders were excluded at vendor time", () => {
  let zero = 0;
  for (const provider of Object.values(snapshot.providers)) {
    for (const model of Object.values(provider.models)) {
      if (model.cost && model.cost.input === 0 && model.cost.output === 0) zero++;
    }
  }
  assert.equal(zero, 0);
  assert.ok(meta.excludedZeroCost > 0, "upstream had free placeholders that must be dropped");
});

test("prices come from models.dev with provenance", () => {
  // Pinned model must exist in the vendored snapshot: claude-sonnet-4-5-20250929
  // was removed upstream by the 2026-12-07 refresh; claude-opus-4-5 replaces it.
  const model = lookupModel(snapshot, "anthropic", "claude-opus-4-5");
  assert.ok(model);
  assert.equal(model.cost?.input, 5);
  assert.equal(model.cost?.output, 25);
  assert.equal(model.costSource, "models.dev");
  assert.equal(model.asOf, meta.fetchDate);

  // 1M input tokens at $5/1M.
  assert.equal(estimateCost(model.cost, { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }), 5);
});

test("fallback prices are only allowed with costSource/asOf stamps", () => {
  for (const [key, price] of Object.entries(DEFAULT_FALLBACK_PRICES)) {
    assert.ok(price.costSource.startsWith("fallback:"), `${key} lacks costSource`);
    assert.match(price.asOf, /^\d{4}-\d{2}-\d{2}$/, `${key} lacks asOf`);
  }
  // With no snapshot, the stamped fallback is used rather than an invented number.
  const fallback = resolvePrice(undefined, "anthropic", "claude-sonnet-4-5-20250929");
  assert.equal(fallback?.costSource, "fallback:models.dev@2026-11-26");
  // A completely unknown model resolves to undefined, never 0-as-fact.
  assert.equal(resolvePrice(undefined, "anthropic", "no-such-model"), undefined);
});

test("makePriceCost is pluggable into the usage contract", () => {
  const priceCost = makePriceCost(snapshot, "anthropic", "claude-opus-4-5");
  const cost = priceCost({ input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 });
  assert.equal(cost, 30);
});

test("catalog panel shows snapshot date and model count, warns after 14 days", () => {
  const fetched = Date.parse(meta.fetchedAt);
  const fresh = catalogStatus(meta, { now: fetched + 3 * 86_400_000 });
  assert.equal(fresh.stale, false);
  assert.equal(fresh.warning, undefined);
  const lines = describeCatalogPanel(meta, { now: fetched + 3 * 86_400_000 });
  assert.ok(lines.some((line) => line.startsWith("快照日期:")));
  assert.ok(lines.some((line) => line.startsWith(`模型数: ${meta.modelCount}`)));

  const stale = catalogStatus(meta, { now: fetched + (STALE_AFTER_DAYS + 1) * 86_400_000 });
  assert.equal(stale.stale, true);
  assert.ok(stale.warning && stale.warning.includes(String(STALE_AFTER_DAYS)));
  const staleLines = describeCatalogPanel(meta, { now: fetched + 15 * 86_400_000 });
  assert.ok(staleLines.some((line) => line.startsWith("⚠")));
});

test("loadVendoredCatalog validates counts through an injected JSON fetcher", async () => {
  const fetchJson = async (file: string) => {
    const name = file.endsWith("_meta.json") ? "_meta.json" : "models.dev.json";
    return readJson(name === "_meta.json" ? META_PATH : SNAPSHOT_PATH);
  };
  const loaded = await loadVendoredCatalog({ fetchJson, baseUrl: "https://app.local/providers" });
  assert.equal(countModels(loaded.snapshot), loaded.meta.modelCount);
});

test("parseMeta enforces the model-count guard", () => {
  assert.throws(
    () => parseMeta({ modelCount: 5, guard: { min: 100, max: 4000 } }),
    /模型数量守卫失败/,
  );
});