import assert from 'node:assert/strict';
import {
  computeQuota, loadModelPricing, OPTION_BILLING_MODE, OPTION_BILLING_EXPR,
  BILLING_MODE_TIERED_EXPR, OPTION_MODEL_RATIO,
} from '../src/model_pricing.js';
import { defaultPricingMaps } from '../src/model_pricing.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (err) { failed++; console.error(`FAIL ${name}\n     ${err.message}`); }
}

function cfgWith(mode, expr, base = {}) {
  const maps = defaultPricingMaps();
  maps[OPTION_BILLING_MODE] = { model: mode };
  maps[OPTION_BILLING_EXPR] = { model: expr };
  return { maps, billing: { mode: maps[OPTION_BILLING_MODE], expr: maps[OPTION_BILLING_EXPR] }, ...base };
}

await test('fixed request price: $0.1 -> 50000 quota', () => {
  const r = computeQuota({
    model: 'model', usage: { prompt_tokens: 0, completion_tokens: 0 },
    cfg: cfgWith(BILLING_MODE_TIERED_EXPR, 'tier("request", fixed(0.1))'),
  });
  assert.equal(r.quota, 50000);
  assert.equal(r.tiered.fixedPrice, 0.1);
  assert.equal(r.tiered.matchedTier, 'request');
});

await test('token expression p*3 + c*15 on 1M each -> 9M quota', () => {
  const r = computeQuota({
    model: 'model', usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
    cfg: cfgWith(BILLING_MODE_TIERED_EXPR, 'tier("base", p * 3 + c * 15)'),
  });
  assert.equal(r.quota, 9_000_000);
});

await test('tiered quota applies group ratio', () => {
  const r = computeQuota({
    model: 'model', usage: { prompt_tokens: 1_000_000, completion_tokens: 0 },
    groupRatio: 2, cfg: cfgWith(BILLING_MODE_TIERED_EXPR, 'tier("base", p * 3)'),
  });
  assert.equal(r.quota, 3_000_000);
});

await test('image_count comes from the request and multiplies fixed price', () => {
  const r = computeQuota({
    model: 'model', usage: { prompt_tokens: 0 },
    cfg: cfgWith(BILLING_MODE_TIERED_EXPR, 'tier("image", fixed(0.04)) * image_count'),
    request: { imageCount: 3 },
  });
  assert.equal(r.quota, 60000);
  assert.equal(r.tiered.imageCount, 3);
});

await test('tiered expression wins over a configured fixed model price', () => {
  const cfg = cfgWith(BILLING_MODE_TIERED_EXPR, 'tier("req", fixed(0.2))');
  cfg.maps.ModelPrice = { model: 9 };
  const r = computeQuota({ model: 'model', usage: { prompt_tokens: 1 }, cfg });
  assert.equal(r.quota, 100000);
});

await test('invalid expression falls back to ratio pricing', () => {
  const cfg = cfgWith(BILLING_MODE_TIERED_EXPR, 'this is not (valid');
  cfg.maps[OPTION_MODEL_RATIO] = { model: 2 };
  const r = computeQuota({
    model: 'model', usage: { prompt_tokens: 1_000_000, completion_tokens: 0 }, cfg,
  });
  assert.equal(r.quota, 2_000_000);
  assert.equal(r.tiered, undefined);
});

await test('tiered mode without expression falls back to ratio pricing', () => {
  const cfg = cfgWith(BILLING_MODE_TIERED_EXPR, '');
  cfg.maps[OPTION_MODEL_RATIO] = { model: 2 };
  const r = computeQuota({
    model: 'model', usage: { prompt_tokens: 1_000_000, completion_tokens: 0 }, cfg,
  });
  assert.equal(r.quota, 2_000_000);
});

await test('zero fixed price stays free', () => {
  const r = computeQuota({
    model: 'model', usage: { prompt_tokens: 100 },
    cfg: cfgWith(BILLING_MODE_TIERED_EXPR, 'tier("free", fixed(0))'),
  });
  assert.equal(r.quota, 0);
});

await test('request rules select a multiplier', () => {
  const r = computeQuota({
    model: 'model', usage: { prompt_tokens: 1_000_000 },
    cfg: cfgWith(BILLING_MODE_TIERED_EXPR, 'tier("base", p * 3) * (param("long") == true ? 2 : 1)'),
    request: { body: { long: true } },
  });
  assert.equal(r.quota, 3_000_000);
});

await test('loadModelPricing reads billing maps and ignores malformed rows', async () => {
  const rows = [
    { key: OPTION_BILLING_MODE, value: '{"m":"tiered_expr"}' },
    { key: OPTION_BILLING_EXPR, value: '{"m":"fixed(1)"}' },
    { key: 'billing_setting.billing_mode_extra', value: 'x' },
  ];
  const DB = {
    prepare: () => ({
      bind: (...keys) => ({ all: async () => ({ results: rows.filter((r) => keys.includes(r.key)) }) }),
    }),
  };
  const cfg = await loadModelPricing(DB);
  assert.deepEqual(cfg.billing.mode, { m: 'tiered_expr' });
  assert.deepEqual(cfg.billing.expr, { m: 'fixed(1)' });
  assert.equal(cfg.maps[OPTION_BILLING_MODE].m, 'tiered_expr');
  assert.deepEqual(cfg.billing.mode, { m: 'tiered_expr' });

  const DBbad = {
    prepare: () => ({
      bind: (...keys) => ({
        all: async () => ({
          results: [
            { key: OPTION_BILLING_MODE, value: '{bad' },
            { key: OPTION_BILLING_EXPR, value: '[]' },
          ].filter((r) => keys.includes(r.key)),
        }),
      }),
    }),
  };
  const bad = await loadModelPricing(DBbad);
  assert.deepEqual(bad.billing, { mode: {}, expr: {} });
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);