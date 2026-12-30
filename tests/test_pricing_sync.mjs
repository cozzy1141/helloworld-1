// Unit tests for src/pricing_sync.js (iteration 40).
// Pure logic only — no Worker runtime, no network, no D1.
// `node tests/test_pricing_sync.mjs`.
import assert from 'node:assert/strict';
import {
  OPTION_MODEL_RATIO, OPTION_COMPLETION_RATIO, OPTION_CACHE_RATIO,
  OPTION_CREATE_CACHE_RATIO, OPTION_MODEL_PRICE,
} from '../src/model_pricing.js';
import {
  resolveFetchUrl, parseUpstreamPayload, buildPricingDifferences,
  buildPricesTable, buildApplyPlan, nearlyEqual, roundRatio,
  MAX_UPSTREAMS, MAX_MODELS_PER_SOURCE, DIFF_EPSILON,
} from '../src/pricing_sync.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

// ---------- URL resolution / SSRF guard ----------
console.log('== URL resolution ==');
t('default endpoint appends /api/pricing', () => {
  assert.deepEqual(resolveFetchUrl('https://api.example.com', ''),
    { ok: true, url: 'https://api.example.com/api/pricing', kind: 'newapi' });
});
t('trailing slash stripped', () => {
  assert.equal(resolveFetchUrl('https://api.example.com///', '').url, 'https://api.example.com/api/pricing');
});
t('base_url with /v1 path keeps path', () => {
  assert.equal(resolveFetchUrl('https://api.example.com/v1', '').url, 'https://api.example.com/v1/api/pricing');
});
t('openrouter preset maps to /v1/models', () => {
  const r = resolveFetchUrl('https://openrouter.ai', 'openrouter');
  assert.deepEqual(r, { ok: true, url: 'https://openrouter.ai/v1/models', kind: 'openrouter' });
});
t('models.dev preset maps to /api.json', () => {
  const r = resolveFetchUrl('https://models.dev', 'models.dev');
  assert.deepEqual(r, { ok: true, url: 'https://models.dev/api.json', kind: 'modelsdev' });
});
t('absolute http endpoint overrides base', () => {
  const r = resolveFetchUrl('https://ignored.example', 'https://prices.example/custom');
  assert.equal(r.url, 'https://prices.example/custom');
  assert.equal(r.kind, 'newapi');
});
t('absolute models.dev endpoint detected as modelsdev', () => {
  const r = resolveFetchUrl('https://x.example', 'https://models.dev/api.json');
  assert.equal(r.kind, 'modelsdev');
});
t('rejects non-http schemes (file:, data:, javascript:)', () => {
  for (const u of ['file:///etc/passwd', 'data:text/plain,hi', 'javascript:alert(1)', 'ftp://x.example']) {
    assert.equal(resolveFetchUrl(u, '').ok, false, u);
  }
});
t('rejects userinfo in base_url', () => {
  assert.equal(resolveFetchUrl('https://user:pass@api.example.com', '').ok, false);
});
t('rejects empty base_url', () => {
  assert.equal(resolveFetchUrl('', '').ok, false);
});
t('rejects malformed URL', () => {
  assert.equal(resolveFetchUrl('not a url', '').ok, false);
});
t('rejects endpoint with userinfo', () => {
  assert.equal(resolveFetchUrl('https://api.example.com', 'https://u:p@evil.example/x').ok, false);
});

// ---------- new-api payload parsing ----------
console.log('== new-api parsing ==');
t('parses top-level data array with all five fields', () => {
  const r = parseUpstreamPayload('newapi', { data: [{
    model_name: 'gpt-4o', model_ratio: 1.25, completion_ratio: 4,
    cache_ratio: 0.5, create_cache_ratio: 1.25, model_price: 0.04,
  }] });
  assert.equal(r.ok, true);
  assert.equal(r.data[OPTION_MODEL_RATIO]['gpt-4o'], 1.25);
  assert.equal(r.data[OPTION_COMPLETION_RATIO]['gpt-4o'], 4);
  assert.equal(r.data[OPTION_CACHE_RATIO]['gpt-4o'], 0.5);
  assert.equal(r.data[OPTION_CREATE_CACHE_RATIO]['gpt-4o'], 1.25);
  assert.equal(r.data[OPTION_MODEL_PRICE]['gpt-4o'], 0.04);
});
t('skips negative and non-numeric values', () => {
  const r = parseUpstreamPayload('newapi', { data: [{
    model_name: 'm', model_ratio: -1, completion_ratio: 'abc', cache_ratio: 0,
  }] });
  assert.equal(r.data[OPTION_MODEL_RATIO]['m'], undefined);
  assert.equal(r.data[OPTION_COMPLETION_RATIO]['m'], undefined);
  assert.equal(r.data[OPTION_CACHE_RATIO]['m'], 0); // zero is valid (free cache)
});
t('accepts zero ratio (free model)', () => {
  const r = parseUpstreamPayload('newapi', { data: [{ model_name: 'free', model_ratio: 0 }] });
  assert.equal(r.data[OPTION_MODEL_RATIO]['free'], 0);
});
t('skips rows without model_name', () => {
  const r = parseUpstreamPayload('newapi', { data: [{ model_ratio: 2 }, { model_name: '  ', model_ratio: 3 }] });
  assert.equal(Object.keys(r.data[OPTION_MODEL_RATIO]).length, 0);
});
t('parses one-api map-shaped data', () => {
  const r = parseUpstreamPayload('newapi', { data: {
    model_ratio: { a: 1 }, completion_ratio: { a: 2 },
    cache_ratio: { a: 0.5 }, model_price: { b: 0.01 },
  } });
  assert.equal(r.data[OPTION_MODEL_RATIO]['a'], 1);
  assert.equal(r.data[OPTION_COMPLETION_RATIO]['a'], 2);
  assert.equal(r.data[OPTION_MODEL_PRICE]['b'], 0.01);
});
t('rounds ratio noise to 6 decimals', () => {
  const r = parseUpstreamPayload('newapi', { data: [{ model_name: 'm', model_ratio: 0.1 + 0.2 }] });
  assert.equal(r.data[OPTION_MODEL_RATIO]['m'], 0.3);
});
t('rejects non-object payload', () => {
  assert.equal(parseUpstreamPayload('newapi', []).ok, false);
  assert.equal(parseUpstreamPayload('newapi', null).ok, false);
});
t('caps models per source', () => {
  const data = Array.from({ length: MAX_MODELS_PER_SOURCE + 50 }, (_, i) => ({ model_name: 'm' + i, model_ratio: 1 }));
  const r = parseUpstreamPayload('newapi', { data });
  assert.equal(Object.keys(r.data[OPTION_MODEL_RATIO]).length, MAX_MODELS_PER_SOURCE);
});
t('strips control chars from model names', () => {
  const r = parseUpstreamPayload('newapi', { data: [{ model_name: 'bad\u0000name', model_ratio: 1 }] });
  assert.equal(r.data[OPTION_MODEL_RATIO]['bad\u0000name'], undefined);
});

// ---------- OpenRouter / models.dev parsing ----------
console.log('== OpenRouter / models.dev parsing ==');
t('OpenRouter converts USD prompt price to ratio (price*500000)', () => {
  const r = parseUpstreamPayload('openrouter', { data: [{
    id: 'openai/gpt-4o', pricing: { prompt: '0.0000025', completion: '0.00001', input_cache_read: '0.00000125' },
  }] });
  // 0.0000025 * 500000 = 1.25 ; completion/prompt = 4 ; cache/prompt = 0.5
  assert.equal(r.data[OPTION_MODEL_RATIO]['openai/gpt-4o'], 1.25);
  assert.equal(r.data[OPTION_COMPLETION_RATIO]['openai/gpt-4o'], 4);
  assert.equal(r.data[OPTION_CACHE_RATIO]['openai/gpt-4o'], 0.5);
});
t('OpenRouter skips free/invalid prompt models', () => {
  const r = parseUpstreamPayload('openrouter', { data: [
    { id: 'a', pricing: { prompt: '0', completion: '0' } },
    { id: 'b', pricing: { prompt: '-1', completion: '0.001' } },
    { id: 'c', pricing: { prompt: 'x', completion: '0.001' } },
  ] });
  assert.equal(Object.keys(r.data[OPTION_MODEL_RATIO]).length, 0);
});
t('OpenRouter handles free models with both prices zero', () => {
  // prompt must be >0 to derive ratio; zero prompt is skipped per safety
  const r = parseUpstreamPayload('openrouter', { data: [{ id: 'f', pricing: { prompt: '0', completion: '0' } }] });
  assert.equal(r.data[OPTION_MODEL_RATIO]['f'], undefined);
});
t('models.dev converts cost to ratio', () => {
  const r = parseUpstreamPayload('modelsdev', { models: {
    'gpt-4o': { cost: { input: 0.0000025, output: 0.00001, cache_read: 0.00000125 } },
  } });
  assert.equal(r.data[OPTION_MODEL_RATIO]['gpt-4o'], 1.25);
  assert.equal(r.data[OPTION_COMPLETION_RATIO]['gpt-4o'], 4);
  assert.equal(r.data[OPTION_CACHE_RATIO]['gpt-4o'], 0.5);
});
t('models.dev skips models without input cost', () => {
  const r = parseUpstreamPayload('modelsdev', { models: { a: { cost: {} }, b: {} } });
  assert.equal(Object.keys(r.data[OPTION_MODEL_RATIO]).length, 0);
});

// ---------- diff ----------
console.log('== diff ==');
t('reports a differing field', () => {
  const local = { [OPTION_MODEL_RATIO]: { m: 1 } };
  const src = [{ name: 'up', data: { [OPTION_MODEL_RATIO]: { m: 2 } } }];
  const d = buildPricingDifferences(local, src);
  assert.equal(d.m[OPTION_MODEL_RATIO].local, 1);
  assert.equal(d.m[OPTION_MODEL_RATIO].upstreams.up, 2);
});
t('marks equal values as same and omits non-differences', () => {
  const local = { [OPTION_MODEL_RATIO]: { m: 1 } };
  const src = [{ name: 'up', data: { [OPTION_MODEL_RATIO]: { m: 1 } } }];
  const d = buildPricingDifferences(local, src);
  assert.equal(d.m, undefined); // no difference at all
});
t('epsilon tolerance treats near-equal as same', () => {
  assert.equal(nearlyEqual(1, 1 + DIFF_EPSILON / 2), true);
  assert.equal(nearlyEqual(1, 1.001), false);
});
t('models new to upstream show in prices table (not diff)', () => {
  // Upstream semantics: diff highlights value changes for known models; brand
  // new models surface in the prices table for the admin to pick a source.
  const local = {};
  const src = [{ name: 'up', data: { [OPTION_MODEL_RATIO]: { newmodel: 3 } } }];
  const d = buildPricingDifferences(local, src);
  assert.equal(d.newmodel, undefined); // no local baseline -> no diff row
  const p = buildPricesTable(local, src);
  assert.equal(p.newmodel.upstreams.up[OPTION_MODEL_RATIO], 3);
});
t('aggregates multiple sources with same marker', () => {
  const local = { [OPTION_MODEL_RATIO]: { m: 1 } };
  const src = [
    { name: 'a', data: { [OPTION_MODEL_RATIO]: { m: 2 } } },
    { name: 'b', data: { [OPTION_MODEL_RATIO]: { m: 1 } } },
  ];
  const d = buildPricingDifferences(local, src);
  assert.equal(d.m[OPTION_MODEL_RATIO].upstreams.a, 2);
  assert.equal(d.m[OPTION_MODEL_RATIO].upstreams.b, 'same');
});
t('prices table includes current + candidates', () => {
  const local = { [OPTION_MODEL_RATIO]: { m: 1 } };
  const src = [{ name: 'up', data: { [OPTION_MODEL_RATIO]: { m: 2, n: 5 } } }];
  const p = buildPricesTable(local, src);
  assert.equal(p.m.current[OPTION_MODEL_RATIO], 1);
  assert.equal(p.m.upstreams.up[OPTION_MODEL_RATIO], 2);
  assert.ok(p.n);
});

// ---------- apply plan ----------
console.log('== apply plan ==');
t('builds updates from selections', () => {
  const plan = buildApplyPlan({ 'gpt-x': { [OPTION_MODEL_RATIO]: 2, [OPTION_COMPLETION_RATIO]: 5 } });
  assert.equal(plan.ok, true);
  assert.equal(plan.updates.length, 2);
  const mr = plan.updates.find((u) => u.key === OPTION_MODEL_RATIO);
  assert.equal(mr.map['gpt-x'], 2);
});
t('skips same/null fields', () => {
  const plan = buildApplyPlan({ m: { [OPTION_MODEL_RATIO]: 'same', [OPTION_COMPLETION_RATIO]: null } });
  assert.equal(plan.ok, false); // nothing to apply
});
t('rejects unknown field keys', () => {
  const plan = buildApplyPlan({ m: { evil_field: 1 } });
  assert.equal(plan.ok, false);
});
t('rejects invalid numbers', () => {
  assert.equal(buildApplyPlan({ m: { [OPTION_MODEL_RATIO]: -1 } }).ok, false);
  assert.equal(buildApplyPlan({ m: { [OPTION_MODEL_RATIO]: 'abc' } }).ok, false);
  assert.equal(buildApplyPlan({ m: { [OPTION_MODEL_RATIO]: true } }).ok, false);
});
t('rejects empty model name', () => {
  assert.equal(buildApplyPlan({ '  ': { [OPTION_MODEL_RATIO]: 1 } }).ok, false);
});
t('rejects non-object selections', () => {
  assert.equal(buildApplyPlan(null).ok, false);
  assert.equal(buildApplyPlan([]).ok, false);
});
t('rejects too-large values via validatePricingMap', () => {
  assert.equal(buildApplyPlan({ m: { [OPTION_MODEL_RATIO]: 1e12 } }).ok, false);
});
t('accepts nested selections wrapper', () => {
  const plan = buildApplyPlan({ selections: { m: { [OPTION_MODEL_RATIO]: 3 } } });
  // buildApplyPlan itself does not unwrap; the handler does. Confirm raw shape
  // is rejected so the handler must unwrap explicitly.
  assert.equal(plan.ok, false);
});

// ---------- helpers ----------
console.log('== helpers ==');
t('roundRatio rounds to 6 decimals', () => {
  assert.equal(roundRatio(1.23456789), 1.234568);
  assert.equal(roundRatio('bad'), undefined);
  assert.equal(roundRatio(-1), -1); // negative allowed here; validator rejects later
});

console.log(`\npricing_sync: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
