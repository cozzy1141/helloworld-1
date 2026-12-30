// Unit tests for src/model_pricing.js (iteration 18).
// Pure logic + a tiny D1 stub — no Worker runtime, no network.
// `node tests/test_model_pricing.mjs`.
import assert from 'node:assert/strict';
import {
  OPTION_MODEL_RATIO, OPTION_COMPLETION_RATIO, OPTION_MODEL_PRICE,
  OPTION_CACHE_RATIO, OPTION_CREATE_CACHE_RATIO,
  DEFAULT_CACHE_RATIO, DEFAULT_CREATE_CACHE_RATIO, MAX_SETTLED_QUOTA,
  defaultPricingMaps, validatePricingMap, parsePricingValue,
  lookupRatio, resolveModelPricing, isKnownModel, effectiveModelNames,
  pricingList, extractUsage, computeQuota, loadModelPricing,
} from '../src/model_pricing.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

// Minimal D1 stub: only the prepared SELECT used by loadModelPricing.
function stubDB(rows) {
  return {
    prepare(sql) {
      assert.ok(sql.includes('FROM options'), 'unexpected SQL: ' + sql);
      return {
        bind(...keys) {
          return {
            async all() {
              return { results: rows.filter((r) => keys.includes(r.key)) };
            },
          };
        },
      };
    },
  };
}

console.log('== upstream defaults ==');
const defaults = defaultPricingMaps();
t('all five option maps exist', () => {
  for (const k of [OPTION_MODEL_RATIO, OPTION_COMPLETION_RATIO, OPTION_MODEL_PRICE,
    OPTION_CACHE_RATIO, OPTION_CREATE_CACHE_RATIO]) {
    assert.ok(defaults[k] && typeof defaults[k] === 'object', k);
  }
});
t('gpt-4o defaults match upstream ($2.5/$10 per 1M, cache 0.5)', () => {
  assert.equal(defaults[OPTION_MODEL_RATIO]['gpt-4o'], 1.25);
  assert.equal(defaults[OPTION_COMPLETION_RATIO]['gpt-4o'], 4);
  assert.equal(defaults[OPTION_CACHE_RATIO]['gpt-4o'], 0.5);
});
t('claude-sonnet-4 defaults match upstream (cache 0.1 / write 1.25)', () => {
  const m = 'claude-sonnet-4-20250514';
  assert.equal(defaults[OPTION_MODEL_RATIO][m], 1.5);
  assert.equal(defaults[OPTION_COMPLETION_RATIO][m], 5);
  assert.equal(defaults[OPTION_CACHE_RATIO][m], 0.1);
  assert.equal(defaults[OPTION_CREATE_CACHE_RATIO][m], 1.25);
});
t('defaultPricingMaps returns independent copies', () => {
  const a = defaultPricingMaps();
  a[OPTION_MODEL_RATIO]['gpt-4o'] = 999;
  assert.equal(defaultPricingMaps()[OPTION_MODEL_RATIO]['gpt-4o'], 1.25);
});

console.log('== validation (upstream LoadFromJsonString + admin guards) ==');
t('accepts numeric values', () => {
  const r = validatePricingMap(OPTION_MODEL_RATIO, { m: 1.5 });
  assert.deepEqual(r, { ok: true, value: { m: 1.5 } });
});
t('accepts numeric strings', () => {
  const r = validatePricingMap(OPTION_MODEL_RATIO, { m: '2' });
  assert.ok(r.ok && r.value.m === 2);
});
t('accepts trailing wildcard, rejects embedded wildcard', () => {
  assert.ok(validatePricingMap(OPTION_MODEL_RATIO, { 'gpt-4o-*': 1 }).ok);
  assert.equal(validatePricingMap(OPTION_MODEL_RATIO, { 'gpt-*-o': 1 }).ok, false);
});
t('rejects negative / NaN / Infinity / boolean / empty string', () => {
  for (const v of [-1, NaN, Infinity, true, null, '']) {
    assert.equal(validatePricingMap(OPTION_MODEL_RATIO, { m: v }).ok, false, String(v));
  }
});
t('rejects empty model name / control chars / oversized name', () => {
  assert.equal(validatePricingMap(OPTION_MODEL_RATIO, { '  ': 1 }).ok, false);
  assert.equal(validatePricingMap(OPTION_MODEL_RATIO, { 'a\nb': 1 }).ok, false);
  assert.equal(validatePricingMap(OPTION_MODEL_RATIO, { ['x'.repeat(201)]: 1 }).ok, false);
});
t('rejects non-object and unknown option key', () => {
  assert.equal(validatePricingMap(OPTION_MODEL_RATIO, []).ok, false);
  assert.equal(validatePricingMap('Nope', { m: 1 }).ok, false);
});
t('rejects more than MAX_MODELS_PER_MAP entries', () => {
  const big = {};
  for (let i = 0; i < 2001; i++) big['m' + i] = 1;
  assert.equal(validatePricingMap(OPTION_MODEL_RATIO, big).ok, false);
});
t('parsePricingValue handles JSON strings', () => {
  assert.ok(parsePricingValue(OPTION_MODEL_RATIO, '{"m":3}').ok);
  assert.equal(parsePricingValue(OPTION_MODEL_RATIO, '{bad').ok, false);
});

console.log('== lookup (exact + longest trailing wildcard) ==');
t('exact match wins', () => assert.deepEqual(lookupRatio({ a: 1, 'a*': 2 }, 'a'), { found: true, value: 1, key: 'a' }));
t('longest wildcard wins', () =>
  assert.deepEqual(lookupRatio({ 'gpt-*': 1, 'gpt-4o-*': 2 }, 'gpt-4o-mini'), { found: true, value: 2, key: 'gpt-4o-*' }));
t('no match', () => assert.equal(lookupRatio({ 'gpt-4*': 1 }, 'claude').found, false));

console.log('== effective pricing ==');
const cfg0 = { maps: defaults };
t('resolveModelPricing uses catalog defaults', () => {
  const p = resolveModelPricing('gpt-4o', cfg0);
  assert.equal(p.model_ratio, 1.25);
  assert.equal(p.completion_ratio, 4);
  assert.equal(p.cache_ratio, 0.5);
  assert.equal(p.use_price, false);
  assert.equal(p.known, true);
});
t('unknown model is not known', () => assert.equal(isKnownModel('nope', cfg0), false));
t('custom option model becomes known', () => {
  const cfg = { maps: { ...defaults, [OPTION_MODEL_RATIO]: { ...defaults[OPTION_MODEL_RATIO], custom: 2 } } };
  assert.equal(isKnownModel('custom', cfg), true);
  assert.equal(effectiveModelNames(cfg).includes('custom'), true);
  assert.equal(pricingList(cfg).some((p) => p.model_name === 'custom' && p.model_ratio === 2), true);
});
t('wildcard models are not exposed in /v1/models', () => {
  const cfg = { maps: { ...defaults, [OPTION_MODEL_RATIO]: { ...defaults[OPTION_MODEL_RATIO], 'gpt-4o-*': 9 } } };
  assert.equal(effectiveModelNames(cfg).includes('gpt-4o-*'), false);
  assert.equal(resolveModelPricing('gpt-4o-2024-08-06', cfg).model_ratio, 9);
});
t('model price takes precedence over ratio', () => {
  const cfg = { maps: { ...defaults, [OPTION_MODEL_PRICE]: { 'gpt-4o': 0.02 } } };
  const p = resolveModelPricing('gpt-4o', cfg);
  assert.equal(p.use_price, true);
  assert.equal(p.quota_type, 1);
  assert.equal(p.model_price, 0.02);
});
t('pricingList includes cache/create ratios and catalog metadata', () => {
  const row = pricingList(cfg0).find((p) => p.model_name === 'gpt-4o');
  assert.equal(row.cache_ratio, 0.5);
  assert.equal(row.create_cache_ratio, 1.25);
  assert.equal(row.vendor_id, 1);
});

console.log('== usage extraction ==');
t('OpenAI usage: prompt includes cached tokens', () => {
  const u = extractUsage({ prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 400 } });
  assert.deepEqual([u.prompt, u.completion, u.cached, u.cache_creation, u.prompt_includes_cached],
    [1000, 50, 400, 0, true]);
});
t('OpenAI usage: cache_creation recovered', () => {
  const u = extractUsage({ prompt_tokens: 1510, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 1200, cache_creation_input_tokens: 300 } });
  assert.deepEqual([u.prompt, u.cached, u.cache_creation], [1510, 1200, 300]);
});
t('Anthropic usage: input excludes cache reads/writes', () => {
  const u = extractUsage({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 800, cache_creation_input_tokens: 300 }, 'anthropic');
  assert.deepEqual([u.prompt, u.completion, u.cached, u.cache_creation, u.prompt_includes_cached],
    [100, 20, 800, 300, false]);
});
t('negative / non-numeric tokens become 0', () => {
  const u = extractUsage({ prompt_tokens: -5, completion_tokens: 'x' });
  assert.deepEqual([u.prompt, u.completion], [0, 0]);
});

console.log('== settlement (upstream service/text_quota.go) ==');
// 1 ratio unit = $2/1M => 1000 input tokens at ratio 1.25 = 1250 quota ($0.0025)
t('gpt-4o 1000 prompt -> 1250 quota', () =>
  assert.equal(computeQuota({ model: 'gpt-4o', usage: { prompt_tokens: 1000 }, cfg: cfg0 }).quota, 1250));
t('gpt-4o 1000 prompt + 1000 completion -> 6250 quota', () =>
  assert.equal(computeQuota({ model: 'gpt-4o', usage: { prompt_tokens: 1000, completion_tokens: 1000 }, cfg: cfg0 }).quota, 6250));
t('group ratio scales quota (0.5x)', () =>
  assert.equal(computeQuota({ model: 'gpt-4o', usage: { prompt_tokens: 1000, completion_tokens: 1000 }, groupRatio: 0.5, cfg: cfg0 }).quota, 3125));
t('cache read billed at cache_ratio (800 cached of 1000)', () => {
  // base 200*1.25 = 250; cached 800*1.25*0.5 = 500; total 750
  const q = computeQuota({ model: 'gpt-4o', usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 } }, cfg: cfg0 });
  assert.equal(q.quota, 750);
});
t('cache write billed at create_cache_ratio', () => {
  // base 0; cached 800*1.25*0.5 = 500; write 200*1.25*1.25 = 312.5 -> 813
  const q = computeQuota({
    model: 'gpt-4o',
    usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800, cache_creation_input_tokens: 200 } },
    cfg: cfg0,
  });
  assert.equal(q.quota, 813);
});
t('Anthropic cache reads/writes are added to input', () => {
  // 100*1.5 + 800*1.5*0.1 + 300*1.5*1.25 + 20*1.5*5 = 150+120+562.5+150 = 982.5
  const q = computeQuota({
    model: 'claude-sonnet-4-20250514',
    semantic: 'anthropic',
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 800, cache_creation_input_tokens: 300 },
    cfg: cfg0,
  });
  assert.equal(q.quota, 983);
});
t('OpenAI cache totals exceeding prompt clamp base at 0 (no negative charge)', () => {
  const q = computeQuota({
    model: 'gpt-4o',
    usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80, cache_creation_input_tokens: 80 } },
    cfg: cfg0,
  });
  assert.equal(q.usage.prompt, 100);
  assert.ok(q.quota > 0);
});
t('model price bills a fixed amount per request', () => {
  const cfg = { maps: { ...defaults, [OPTION_MODEL_PRICE]: { 'gpt-4o': 0.02 } } };
  assert.equal(computeQuota({ model: 'gpt-4o', usage: { prompt_tokens: 999999 }, cfg }).quota, 10000);
});
t('per-request price x group ratio', () => {
  const cfg = { maps: { ...defaults, [OPTION_MODEL_PRICE]: { 'gpt-4o': 0.02 } } };
  assert.equal(computeQuota({ model: 'gpt-4o', usage: {}, groupRatio: 0.5, cfg }).quota, 5000);
});
t('zero group ratio is free', () =>
  assert.equal(computeQuota({ model: 'gpt-4o', usage: { prompt_tokens: 1000 }, groupRatio: 0, cfg: cfg0 }).quota, 0));
t('zero model ratio is free (no minimum-1 charge)', () => {
  const cfg = { maps: { ...defaults, [OPTION_MODEL_RATIO]: { ...defaults[OPTION_MODEL_RATIO], free: 0 } } };
  assert.equal(computeQuota({ model: 'free', usage: { prompt_tokens: 1000 }, cfg }).quota, 0);
});
t('empty usage settles 0', () =>
  assert.equal(computeQuota({ model: 'gpt-4o', usage: {}, cfg: cfg0 }).quota, 0));
t('rounds half away from zero', () => {
  // 1 token at ratio 1.5 group 0.5 = 0.75 -> 1 (minimum charge)
  assert.equal(computeQuota({ model: 'claude-sonnet-4-20250514', usage: { prompt_tokens: 1 }, groupRatio: 0.5, cfg: cfg0 }).quota, 1);
});
t('clamps pathological quota to MAX_SETTLED_QUOTA (D1 safe)', () => {
  const cfg = { maps: { ...defaults, [OPTION_MODEL_RATIO]: { ...defaults[OPTION_MODEL_RATIO], huge: 1e9 } } };
  const q = computeQuota({ model: 'huge', usage: { prompt_tokens: 1e12 }, groupRatio: 1e6, cfg });
  assert.equal(q.quota, MAX_SETTLED_QUOTA);
});

console.log('== persistence ==');
await ta('loadModelPricing merges D1 overrides over defaults', async () => {
  const DB = stubDB([
    { key: OPTION_MODEL_RATIO, value: '{"gpt-4o":2}' },
    { key: OPTION_MODEL_PRICE, value: '{"custom":0.03}' },
    { key: OPTION_COMPLETION_RATIO, value: '{malformed' },
  ]);
  const cfg = await loadModelPricing(DB);
  assert.equal(cfg.maps[OPTION_MODEL_RATIO]['gpt-4o'], 2);
  assert.equal(cfg.maps[OPTION_MODEL_RATIO]['gpt-4o-mini'], 0.075);
  assert.equal(cfg.maps[OPTION_MODEL_PRICE]['custom'], 0.03);
  // malformed persisted map is ignored, defaults remain
  assert.equal(cfg.maps[OPTION_COMPLETION_RATIO]['gpt-4o'], 4);
  assert.equal(cfg.overrides[OPTION_COMPLETION_RATIO], undefined);
});
await ta('loadModelPricing with no rows equals defaults', async () => {
  const cfg = await loadModelPricing(stubDB([]));
  assert.deepEqual(cfg.maps[OPTION_MODEL_RATIO], defaults[OPTION_MODEL_RATIO]);
});
t('DEFAULT_CACHE_RATIO / DEFAULT_CREATE_CACHE_RATIO match upstream', () => {
  assert.equal(DEFAULT_CACHE_RATIO, 1);
  assert.equal(DEFAULT_CREATE_CACHE_RATIO, 1.25);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
