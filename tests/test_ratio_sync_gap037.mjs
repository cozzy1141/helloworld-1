import assert from 'node:assert/strict';
import {
  DEFAULT_SYNC_ENDPOINT, OFFICIAL_RATIO_PRESET_ID, MODELS_DEV_PRESET_ID,
  SYNC_FIELDS, emptySyncData, normalizeSyncData, effectivePricingData,
  localSyncDataFromMaps, resolveSyncUrl, parseUpstreamRatioPayload,
  buildRatioDifferences, buildRatioPrices, syncableChannels, normalizeUpstreamSpecs,
  readExposeRatioEnabled, pricingSyncValues, buildTestResults, exposedRatioConfigData,
} from '../src/ratio_sync_gap037.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (err) { failed++; console.error(`FAIL ${name}\n     ${err.message}`); }
}

const zeros = (map) => Object.fromEntries(SYNC_FIELDS.map((f) => [f, map[f] || {}]));

await test('emptySyncData has every wire field', () => {
  assert.deepEqual(Object.keys(emptySyncData()), [...SYNC_FIELDS]);
});

await test('normalizeSyncData drops invalid numbers and unknown fields', () => {
  const out = normalizeSyncData({
    model_ratio: { a: 1, b: -1, c: 'x', d: Infinity },
    completion_ratio: { a: '2' },
    junk: { a: 9 },
  });
  assert.deepEqual(out.model_ratio, { a: 1 });
  assert.deepEqual(out.completion_ratio, { a: 2 });
  assert.equal(out.junk, undefined);
});

await test('effectivePricingData tiered expression suppresses numeric fields', () => {
  const data = effectivePricingData({
    model_ratio: { m: 1 }, model_price: { m: 2 },
    billing_mode: { m: 'tiered_expr' }, billing_expr: { m: ' tier("base", p) ' },
  });
  assert.equal(data.model_ratio.m, undefined);
  assert.equal(data.model_price.m, undefined);
  assert.equal(data.billing_mode.m, 'tiered_expr');
  assert.equal(data.billing_expr.m, 'tier("base", p)');
});

await test('effectivePricingData tiered without expression removes the model', () => {
  const data = effectivePricingData({ model_ratio: { m: 1 }, billing_mode: { m: 'tiered_expr' } });
  assert.equal(data.model_ratio.m, undefined);
  assert.equal(data.billing_mode.m, undefined);
});

await test('effectivePricingData ratio mode drops expression, defaults mode', () => {
  const data = effectivePricingData({
    model_ratio: { m: 1 }, billing_mode: { m: '' }, billing_expr: { m: 'fixed(1)' },
  });
  assert.equal(data.billing_expr.m, undefined);
  assert.equal(data.billing_mode.m, 'ratio');
});

await test('effectivePricingData fixed price drops token ratios', () => {
  const data = effectivePricingData({
    model_ratio: { m: 1 }, completion_ratio: { m: 2 }, model_price: { m: 0.5 },
  });
  assert.equal(data.model_ratio.m, undefined);
  assert.equal(data.completion_ratio.m, undefined);
  assert.equal(data.model_price.m, 0.5);
  assert.equal(data.billing_mode.m, 'ratio');
});

await test('effectivePricingData drops models without price or ratio', () => {
  const data = effectivePricingData({ cache_ratio: { m: 0.1 }, completion_ratio: { m: 2 } });
  assert.deepEqual(data.cache_ratio, {});
  assert.deepEqual(data.completion_ratio, {});
});

await test('effectivePricingData keeps model_price zero', () => {
  const data = effectivePricingData({ model_price: { free: 0 } });
  assert.equal(data.model_price.free, 0);
});

await test('localSyncDataFromMaps maps option keys to wire fields', () => {
  const data = localSyncDataFromMaps({
    ModelRatio: { a: 1 }, CompletionRatio: { a: 2 }, ModelPrice: {}, CacheRatio: {},
    'billing_setting.billing_mode': { b: 'tiered_expr' },
    'billing_setting.billing_expr': { b: 'fixed(2)' },
  });
  assert.equal(data.model_ratio.a, 1);
  assert.equal(data.completion_ratio.a, 2);
  assert.equal(data.billing_mode.b, 'tiered_expr');
  assert.equal(data.billing_expr.b, 'fixed(2)');
});

await test('parse type-1 map payload', () => {
  const r = parseUpstreamRatioPayload('newapi', {
    success: true,
    data: { model_ratio: { a: 1.5 }, completion_ratio: { a: 4 }, model_price: { b: 0.02 } },
  });
  assert.equal(r.ok, true);
  assert.equal(r.data.model_ratio.a, 1.5);
  assert.equal(r.data.model_price.b, 0.02);
});

await test('parse type-2 /api/pricing array', () => {
  const r = parseUpstreamRatioPayload('newapi', {
    data: [
      { model_name: 'tok', quota_type: 0, model_ratio: 2, completion_ratio: 3, cache_ratio: 0.5 },
      { model_name: 'fix', quota_type: 1, model_price: 0.1, model_ratio: 99 },
      { model_name: 'expr', billing_mode: 'tiered_expr', billing_expr: 'fixed(1)', model_ratio: 7 },
    ],
  });
  assert.equal(r.ok, true);
  assert.equal(r.data.model_ratio.tok, 2);
  assert.equal(r.data.cache_ratio.tok, 0.5);
  assert.equal(r.data.model_price.fix, 0.1);
  assert.equal(r.data.model_ratio.fix, undefined);
  assert.equal(r.data.billing_expr.expr, 'fixed(1)');
  assert.equal(r.data.model_ratio.expr, undefined);
});

await test('parse OpenRouter /v1/models', () => {
  const r = parseUpstreamRatioPayload('openrouter', {
    data: [{ id: 'x/y', pricing: { prompt: '0.000002', completion: '0.000008', input_cache_read: '0.0000005' } }],
  });
  assert.equal(r.ok, true);
  assert.equal(r.data.model_ratio['x/y'], 1);
  assert.equal(r.data.completion_ratio['x/y'], 4);
  assert.equal(r.data.cache_ratio['x/y'], 0.25);
});

await test('parse models.dev api.json', () => {
  const r = parseUpstreamRatioPayload('modelsdev', {
    models: { m: { cost: { input: 1, output: 3, cache_read: 0.25 } } },
  });
  assert.equal(r.ok, true);
  assert.equal(r.data.model_ratio.m, 500000);
  assert.equal(r.data.completion_ratio.m, 3);
  assert.equal(r.data.cache_ratio.m, 0.25);
});

await test('parse rejects non-object and upstream failure', () => {
  assert.equal(parseUpstreamRatioPayload('newapi', []).ok, false);
  assert.equal(parseUpstreamRatioPayload('newapi', { success: false, message: 'nope' }).ok, false);
  assert.equal(parseUpstreamRatioPayload('newapi', { data: 42 }).ok, false);
});

await test('differences: equal values collapse to same then drop', () => {
  const local = { model_ratio: { a: 1, b: 2 }, completion_ratio: { a: 4 } };
  const diff = buildRatioDifferences(local, [
    { name: 's1', data: { model_ratio: { a: 1, b: 2 }, completion_ratio: { a: 4 } } },
  ]);
  assert.deepEqual(diff, {});
});

await test('differences: changed upstream value is reported', () => {
  const diff = buildRatioDifferences(
    { model_ratio: { a: 1 }, completion_ratio: { a: 2 } },
    [{ name: 's1', data: { model_ratio: { a: 1.5 }, completion_ratio: { a: 2 } } }],
  );
  assert.equal(diff.a.model_ratio.current, 1);
  assert.equal(diff.a.model_ratio.upstreams.s1, 1.5);
  assert.equal(diff.a.completion_ratio, undefined);
});

await test('differences: local-only model is not shown, upstream-only is', () => {
  const diff = buildRatioDifferences(
    { model_ratio: { local: 1 } },
    [{ name: 's1', data: { model_ratio: { remote: 2 } } }],
  );
  assert.equal(diff.local, undefined);
  assert.equal(diff.remote.model_ratio.current, null);
  assert.equal(diff.remote.model_ratio.upstreams.s1, 2);
});

await test('differences: unchanged channel is dropped globally', () => {
  const diff = buildRatioDifferences(
    { model_ratio: { a: 1 } },
    [
      { name: 'same', data: { model_ratio: { a: 1 } } },
      { name: 'diff', data: { model_ratio: { a: 2 } } },
    ],
  );
  assert.deepEqual(Object.keys(diff.a.model_ratio.upstreams), ['diff']);
  assert.deepEqual(Object.keys(diff.a.model_ratio.confidence), ['diff']);
});

await test('differences: 37.5 / 1 heuristic marks low confidence', () => {
  const diff = buildRatioDifferences(
    { model_ratio: { m: 1 } },
    [{ name: 's', data: { model_ratio: { m: 37.5 }, completion_ratio: { m: 1 } } }],
  );
  assert.equal(diff.m.model_ratio.confidence.s, false);
});

await test('differences: expression priority suppresses numeric comparison', () => {
  const diff = buildRatioDifferences(
    { model_ratio: { m: 1 }, billing_mode: { m: 'ratio' } },
    [{ name: 's', data: { model_ratio: { m: 2 }, billing_mode: { m: 'tiered_expr' }, billing_expr: { m: 'fixed(1)' } } }],
  );
  assert.equal(diff.m.model_ratio, undefined);
  assert.equal(diff.m.billing_mode.upstreams.s, 'tiered_expr');
  assert.equal(diff.m.billing_expr.upstreams.s, 'fixed(1)');
});

await test('prices: default only changed models, includeUnchanged adds all', () => {
  const local = { model_ratio: { a: 1, b: 2 } };
  const src = [{ name: 's', data: { model_ratio: { a: 1, b: 3 } } }];
  const changed = buildRatioPrices(local, src);
  assert.deepEqual(Object.keys(changed), ['b']);
  assert.equal(changed.b.current.model_ratio, 2);
  assert.equal(changed.b.upstreams.s.model_ratio, 3);
  const all = buildRatioPrices(local, src, true);
  assert.deepEqual(Object.keys(all), ['a', 'b']);
});

await test('prices: tiered upstream excludes its numeric fields', () => {
  const prices = buildRatioPrices(
    { model_ratio: { m: 1 } },
    [{ name: 's', data: { model_ratio: { m: 9 }, billing_mode: { m: 'tiered_expr' }, billing_expr: { m: 'fixed(1)' } } }],
  );
  assert.equal(prices.m.upstreams.s.model_ratio, undefined);
  assert.equal(prices.m.upstreams.s.billing_expr, 'fixed(1)');
});

await test('syncableChannels keeps base_url channels plus presets', () => {
  const list = syncableChannels([
    { id: 1, name: 'on', base_url: 'https://a', status: 1, type: 1 },
    { id: 2, name: 'off', base_url: 'https://b/', status: 2, type: 1 },
    { id: 3, name: 'none', base_url: '', status: 1, type: 1 },
  ]);
  assert.deepEqual(list.map((c) => c.id), [1, 2, OFFICIAL_RATIO_PRESET_ID, MODELS_DEV_PRESET_ID]);
  assert.equal(list[1].status, 2);
  assert.equal(list[2].base_url, 'https://basellm.github.io');
});

await test('resolveSyncUrl variants', () => {
  assert.equal(resolveSyncUrl('https://x', '').url, 'https://x' + DEFAULT_SYNC_ENDPOINT);
  assert.equal(resolveSyncUrl('https://x', '/api/ratio_config').url, 'https://x/api/ratio_config');
  assert.deepEqual(resolveSyncUrl('https://openrouter.ai', 'openrouter'),
    { ok: true, url: 'https://openrouter.ai/v1/models', kind: 'openrouter' });
  assert.equal(resolveSyncUrl('https://x', 'https://models.dev/api.json').kind, 'modelsdev');
  assert.equal(resolveSyncUrl('ftp://x', '').ok, false);
  assert.equal(resolveSyncUrl('https://u:p@x', '').ok, false);
  assert.equal(resolveSyncUrl('https://x', 'https://u:p@y').ok, false);
});

await test('normalizeUpstreamSpecs uses channel_ids and caps at 8', () => {
  const channels = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1, name: `c${i + 1}`, base_url: `https://c${i + 1}`, status: 1, type: 1,
  }));
  const specs = normalizeUpstreamSpecs(null, [2, 3], channels);
  assert.deepEqual(specs.map((s) => s.id), [2, 3]);
  const many = normalizeUpstreamSpecs(
    Array.from({ length: 12 }, (_, i) => ({ name: `s${i}`, base_url: `https://s${i}` })), null, [],
  );
  assert.equal(many.length, 8);
});

await test('readExposeRatioEnabled reads option', async () => {
  const mk = (row) => ({ prepare: () => ({ first: async () => row }) });
  assert.equal(await readExposeRatioEnabled(mk({ value: 'true' })), true);
  assert.equal(await readExposeRatioEnabled(mk({ value: '1' })), true);
  assert.equal(await readExposeRatioEnabled(mk({ value: 'false' })), false);
  assert.equal(await readExposeRatioEnabled(mk(null)), false);
});

await test('pricingSyncValues skips absent fields', () => {
  assert.deepEqual(pricingSyncValues(zeros({ model_ratio: { m: 1 } }), 'm'), { model_ratio: 1 });
});

await test('buildTestResults shapes statuses', () => {
  assert.deepEqual(buildTestResults([{ name: 'a' }, { name: 'b', error: 'boom' }]), [
    { name: 'a', status: 'success' }, { name: 'b', status: 'error', error: 'boom' },
  ]);
});

await test('exposedRatioConfigData keeps five maps plus billing only', () => {
  const data = exposedRatioConfigData({
    ModelRatio: { m: 1 }, CompletionRatio: { m: 2 }, CacheRatio: {}, CreateCacheRatio: {},
    ModelPrice: { f: 0.1 }, ImageRatio: { m: 3 },
    'billing_setting.billing_mode': { t: 'tiered_expr' },
    'billing_setting.billing_expr': { t: 'fixed(1)' },
  });
  assert.deepEqual(Object.keys(data).sort(),
    ['billing_expr', 'billing_mode', 'cache_ratio', 'completion_ratio', 'create_cache_ratio', 'model_price', 'model_ratio']);
  assert.equal(data.image_ratio, undefined);
  assert.equal(data.model_price.f, 0.1);
  assert.equal(data.billing_expr.t, 'fixed(1)');
});

await test('models.dev endpoint shorthand resolves to api.json', () => {
  assert.deepEqual(resolveSyncUrl('https://models.dev', 'models.dev'),
    { ok: true, url: 'https://models.dev/api.json', kind: 'modelsdev' });
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);