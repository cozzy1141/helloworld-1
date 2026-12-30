// Unit tests for src/billing_expr.js (GAP-037 expression billing).
// Pure logic only — no Worker runtime, no D1, no network.
// `node tests/test_billing_expr_gap037.mjs`.
import assert from 'node:assert/strict';
import {
  compileBillingExpr, runBillingExpr, smokeTestExpr,
  computeTieredQuota, buildTieredTokenParams, extractTieredUsage,
  quotaRound, quotaRoundChecked, quotaRoundStrict, quotaConversion,
  parseExprVersion, exprHashString, resolveBodyPath,
  usedVars, usedUsageKeys, usesFixedPricing, usesChatQuantities,
  invalidateExprCache,
  MAX_QUOTA,
} from '../src/billing_expr.js';
import { sha256Hex } from '../src/sha256.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
const near = (got, want, tol = 1e-6) => assert.ok(Math.abs(got - want) <= tol, `${got} != ${want}`);

// ---------- hashing / versions ----------
console.log('== hashing / versions ==');
t('sha256 matches FIPS vectors', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
});
t('expr hash is deterministic and expression-specific', () => {
  assert.equal(exprHashString('p * 0.5'), exprHashString('p * 0.5'));
  assert.notEqual(exprHashString('p * 0.5'), exprHashString('p * 0.6'));
});
t('v1 prefix is stripped, absent prefix defaults to v1', () => {
  assert.deepEqual(parseExprVersion('v1:tier("x", p)'), { version: 1, body: 'tier("x", p)' });
  assert.deepEqual(parseExprVersion('tier("x", p)'), { version: 1, body: 'tier("x", p)' });
});

// ---------- evaluation ----------
console.log('== evaluation ==');
t('flat token pricing', () => {
  const r = runBillingExpr('p * 2.5 + c * 15 + cr * 0.25', { p: 900, c: 100, cr: 100 });
  near(r.cost, 3775);
  assert.equal(r.trace.matchedTier, '');
  assert.equal(r.trace.billingUnit, 'token');
});
t('tier records the selected tier and cost branch', () => {
  const r = runBillingExpr('p <= 200000 ? tier("standard", p * 1.5 + c * 7.5) : tier("long", p * 3 + c * 11.25)', { p: 300000, c: 10000 });
  near(r.cost, 1012500);
  assert.equal(r.trace.matchedTier, 'long');
});
t('multi-branch GLM tiers', () => {
  const expr = '( p < 32000 && c < 200 ? tier("t1", p * 2 + c * 8) '
    + ': p < 32000 && c >= 200 ? tier("t2", p * 3 + c * 14) '
    + ': tier("t3", p * 4 + c * 16) ) / 1000000';
  near(runBillingExpr(expr, { p: 15000, c: 100 }).cost, 0.0308);
  assert.equal(runBillingExpr(expr, { p: 15000, c: 500 }).trace.matchedTier, 't2');
  near(runBillingExpr(expr, { p: 50000, c: 100 }).cost, 0.2016);
});
t('math helpers', () => {
  near(runBillingExpr('max(p, c) * 0.5 + min(p, c) * 0.1', { p: 300, c: 500 }).cost, 280);
  near(runBillingExpr('ceil(p / 1000) * 0.5', { p: 1500 }).cost, 1);
  near(runBillingExpr('abs(0 - p) + floor(2.9)', { p: 3 }).cost, 5);
});
t('len tier condition uses full context', () => {
  const expr = 'len <= 200000 ? tier("standard", p * 3 + c * 15 + cr * 0.3) : tier("long", p * 6 + c * 22.5 + cr * 0.6)';
  const r = runBillingExpr(expr, { p: 50000, c: 5000, len: 300000, cr: 250000 });
  assert.equal(r.trace.matchedTier, 'long');
  near(r.cost, 562500);
});
t('image and audio variables', () => {
  near(runBillingExpr('tier("base", p * 1 + img * 3 + ai * 5 + ao * 10)', { p: 100, img: 50, ai: 20, ao: 10 }).cost, 450);
  near(runBillingExpr('tier("base", p * 2 + c * 10 + ao * 50)', { p: 1000, c: 500, ao: 100 }).cost, 12000);
});
t('division by zero stays a float result (smoke test rejects it)', () => {
  const r = runBillingExpr('p / 0', { p: 1 });
  assert.equal(Number.isFinite(r.cost), false);
});

// ---------- fixed request pricing ----------
console.log('== fixed request pricing ==');
t('fixed scales by 1e6 and records unit + price', () => {
  const r = runBillingExpr('tier("request", fixed(0.01))', {});
  near(r.cost, 10000);
  assert.equal(r.trace.billingUnit, 'request');
  assert.equal(r.trace.fixedPrice, 0.01);
});
t('zero usage still charges the fixed leaf', () => {
  const expr = '(len <= 32000 ? tier("short", fixed(0.01)) : tier("long", p * 2 + c * 8)) * (param("fast") == true ? 2 : 1)';
  const r = runBillingExpr(expr, {}, { body: { fast: true } });
  near(r.cost, 20000);
  assert.equal(r.trace.matchedTier, 'short');
});
t('token branch of a fixed expression uses actual usage', () => {
  const expr = '(len <= 32000 ? tier("short", fixed(0.01)) : tier("long", p * 2 + c * 8)) * (param("fast") == true ? 2 : 1)';
  near(runBillingExpr(expr, { p: 32001, c: 100, len: 32001 }).cost, 64802);
});
t('fixed image price multiplies by image_count', () => {
  const r = runBillingExpr('tier("image", fixed(0.04)) * image_count', {}, { imageCount: 3 });
  near(r.cost, 120000);
  assert.equal(r.trace.imageCount, 3);
});
t('image_count validates 1..128', () => {
  for (const count of [-1, 0, 129, 1.5]) {
    assert.throws(() => runBillingExpr('tier("image", fixed(0.04)) * image_count', {}, { imageCount: count }), /image_count/);
  }
});
t('explicit fixed(0) is free', () => {
  const r = runBillingExpr('tier("free", fixed(0))', { p: 1000 });
  assert.equal(r.cost, 0);
  assert.equal(r.trace.fixedPrice, 0);
  assert.equal(r.trace.billingUnit, 'request');
});
t('unselected fixed branch is still detected at compile time', () => {
  const expr = 'true ? tier("tokens", p) : tier("request", fixed(0.01))';
  assert.equal(usesFixedPricing(expr), true);
  const r = runBillingExpr(expr, { p: 10 });
  assert.equal(r.trace.billingUnit, 'token');
  assert.equal(r.trace.fixedPrice, undefined);
});
t('invalid fixed trees are rejected at compile time', () => {
  const invalid = [
    'true ? tier("ok", p) : tier("bad", fixed(-0.01))',
    'tier("bad", fixed(p))',
    'tier("bad", fixed(0.01 + 0.02))',
    'tier("bad", fixed(1e308))',
    'tier("bad", fixed(0.01) + p * 2)',
    'tier("bad", p * fixed(0.01))',
    'tier("a", fixed(0.01)) + tier("b", p * 2)',
    'fixed(0.01)',
    'tier("bad", fixed(0.01)) * p',
    'tier("bad", fixed(0.01)) * (param("fast") == true ? -2 : 1)',
  ];
  for (const expr of invalid) assert.throws(() => compileBillingExpr(expr), /fixed pricing|fixed price/, expr);
});

// ---------- request probes / tracing ----------
console.log('== request probes ==');
t('param probe reads a JSON path', () => {
  const r = runBillingExpr('p * (param("service_tier") == "fast" ? 2 : 1)', { p: 500 }, { body: { service_tier: 'fast' } });
  near(r.cost, 1000);
});
t('nested body path and array length', () => {
  const r = runBillingExpr('p * (param("stream_options.fast_mode") == true ? 1.5 : 1.0)', { p: 100 },
    { body: { stream_options: { fast_mode: true } } });
  near(r.cost, 150);
  const len = runBillingExpr('p * (param("messages.#") > 20 ? 1.2 : 1.0)', { p: 100 },
    { body: { messages: Array.from({ length: 21 }, (_, i) => i) } });
  near(len.cost, 120);
});
t('escaped dots address literal keys', () => {
  const r = runBillingExpr('param("a\\\\.b.items.0.price") + param("a\\\\.b.items.#")', {},
    { body: { 'a.b': { items: [{ price: 4 }, { price: 8 }] } } });
  near(r.cost, 6);
});
t('prototype keys are not exposed', () => {
  assert.equal(runBillingExpr('param("constructor") == nil ? 4 : 99', {}, { body: {} }).cost, 4);
  assert.equal(runBillingExpr('param("__proto__") == nil ? 4 : 99', {}, { body: {} }).cost, 4);
});
t('header lookup normalizes case and whitespace', () => {
  const r = runBillingExpr('tier("base", p * 2) * (header(" X-Priority ") == "high" ? 2 : 1)', { p: 100 },
    { headers: { ' X-Priority ': ' high ' } });
  near(r.cost, 400);
});
t('has compares Go-style scalars, arrays and maps', () => {
  const expr = 'has(param("n"), "12") && has(param("object"), "map[a:1 b:[true <nil>]]") && !has(nil, "x") && !has("abc", "") ? 8 : 99';
  assert.equal(runBillingExpr(expr, {}, { body: { n: 123, object: { b: [true, null], a: 1 } } }).cost, 8);
});
t('nil, false and zero compare correctly', () => {
  const expr = 'param("missing") == nil && param("zero") == 0 && param("enabled") == false ? tier("ok", 3.5) : tier("bad", 99)';
  const r = runBillingExpr(expr, {}, { body: { zero: 0, enabled: false } });
  near(r.cost, 3.5);
  assert.equal(r.trace.matchedTier, 'ok');
});
t('two canonical rules trace condition and multiplier', () => {
  const expr = '(tier("base", p * 2)) * (param("service_tier") == "fast" ? 2 : 1) * (has(header("anthropic-beta"), "fast-mode-2026-02-01") ? 2.5 : 1)';
  const r = runBillingExpr(expr, { p: 10 }, { headers: { 'Anthropic-Beta': 'fast-mode-2026-02-01' }, body: { service_tier: 'fast' } });
  near(r.cost, 100);
  assert.deepEqual(r.trace.requestRules, [
    { cond: 'param("service_tier") == "fast"', multiplier: 2, matched: true },
    { cond: 'has(header("anthropic-beta"), "fast-mode-2026-02-01")', multiplier: 2.5, matched: true },
  ]);
});
t('unmatched and short-circuited rules remain in the list', () => {
  const r = runBillingExpr('(tier("base", p * 2)) * (param("service_tier") == "fast" ? 2 : 1) * (has(header("x"), "y") ? 2.5 : 1)',
    { p: 10 }, { body: { service_tier: 'fast' } });
  near(r.cost, 40);
  assert.equal(r.trace.requestRules[1].matched, false);
  const skipped = runBillingExpr('param("enabled") == true ? tier("yes", 10) * (header("tier") == "fast" ? 3 : 1) : tier("no", 2)',
    {}, { headers: { tier: 'fast' }, body: {} });
  near(skipped.cost, 2);
  assert.equal(skipped.trace.requestRules.length, 1);
  assert.equal(skipped.trace.requestRules[0].matched, false);
});
t('non-canonical factor is evaluated but not traced', () => {
  const r = runBillingExpr('tier("base", 10) * (param("priority") == true ? 2 : 1.5)', {}, { body: {} });
  near(r.cost, 15);
  assert.equal(r.trace.requestRules.length, 0);
});
t('integer modulo keeps working through a traced factor', () => {
  const r = runBillingExpr('5 % (param("service_tier") == "fast" ? 2 : 1)', {}, { body: { service_tier: 'fast' } });
  near(r.cost, 1);
});
t('reserved trace identifiers are rejected', () => {
  assert.throws(() => compileBillingExpr('_trace(0, true, 5.0)'), /reserved for internal use/);
  assert.throws(() => compileBillingExpr('_trace_int(0, true, 5)'), /reserved for internal use/);
});
t('unknown identifiers and functions are rejected', () => {
  assert.throws(() => compileBillingExpr('p * 2 + secret'), /unknown identifier "secret"/);
  assert.throws(() => compileBillingExpr('eval("p")'), /unknown function "eval"/);
  assert.throws(() => compileBillingExpr('p * 2; c'), /multiple expressions/);
});

// ---------- time helpers ----------
console.log('== time helpers ==');
t('time helpers run in UTC and invalid zones', () => {
  near(runBillingExpr('tier("base", p) * (hour("UTC") >= 0 ? 1 : 1)', { p: 100 }).cost, 100);
  near(runBillingExpr('tier("base", p) * (hour("Invalid/Zone") >= 0 ? 1 : 2)', { p: 100 }).cost, 100);
  near(runBillingExpr('tier("base", p) * (weekday("UTC") >= 0 && weekday("UTC") <= 6 ? 1 : 999)', { p: 100 }).cost, 100);
  near(runBillingExpr('tier("base", p) * (month("Asia/Shanghai") >= 1 && day("Asia/Shanghai") >= 1 ? 1 : 999)', { p: 100 }).cost, 100);
  near(runBillingExpr('tier("base", p) * (minute("UTC") >= 0 ? 1 : 999)', { p: 100 }).cost, 100);
});

// ---------- smoke test ----------
console.log('== smoke test ==');
t('valid model expression passes', () => {
  assert.equal(smokeTestExpr('tier("base", p * 2 + c * 8 + cr * 0.25)'), true);
});
t('task usage keys are rejected for model prices', () => {
  assert.throws(() => smokeTestExpr('u("seconds") * 0.4'), /task plugin usage schema/);
});
t('non-finite or negative results are rejected', () => {
  assert.throws(() => smokeTestExpr('tier("base", p * 2) / 0'), /finite and non-negative/);
  assert.throws(() => smokeTestExpr('tier("base", 0 - p)'), /finite and non-negative/);
});
t('syntax errors surface as compile errors', () => {
  assert.throws(() => compileBillingExpr('invalid +-+ syntax'), /expr compile error/);
  assert.throws(() => compileBillingExpr(''), /empty/);
  assert.throws(() => compileBillingExpr('p * 2 + '), /expr compile error/);
});

// ---------- usage / variables ----------
console.log('== variables ==');
t('usedVars and usedUsageKeys', () => {
  const vars = usedVars('tier("base", p * 2 + cr * 1) * (param("x") == 1 ? 2 : 1)');
  assert.equal(vars.has('p'), true);
  assert.equal(vars.has('cr'), true);
  assert.equal(vars.has('c'), false);
  assert.equal(vars.has('_trace'), false);
  assert.deepEqual([...usedUsageKeys('u("seconds") * 0.4 + u("clips") * 1')].sort(), ['clips', 'seconds']);
});
t('usesChatQuantities detects token/image reads', () => {
  assert.equal(usesChatQuantities('u("seconds") * 0.4'), false);
  assert.equal(usesChatQuantities('tier("base", image_count * 0.04)'), true);
  assert.equal(usesChatQuantities('tier("base", p * 2)'), true);
});

// ---------- quota conversion ----------
console.log('== quota conversion ==');
t('quota conversion v1 divides tokens by 1M', () => {
  near(quotaConversion(5000, { quotaPerUnit: 500000 }), 2500);
  near(quotaConversion(0.01 * 1_000_000, { quotaPerUnit: 500000 }), 5000);
});
t('task quota conversion keeps USD', () => {
  near(quotaConversion(2.5, { quotaPerUnit: 500000, taskUsageBilling: true }), 1250000);
});
t('quotaRound is half-away-from-zero with int32 saturation', () => {
  const cases = [[0, 0], [0.4, 0], [0.5, 1], [0.6, 1], [1.5, 2], [-0.5, -1], [-0.6, -1],
    [999.4999, 999], [999.5, 1000], [1e9 + 0.5, 1e9 + 1], [3.6893488147419103e19, MAX_QUOTA], [NaN, 0]];
  for (const [input, want] of cases) assert.equal(quotaRound(input), want, String(input));
  assert.equal(quotaRoundChecked(Infinity).clamp.kind, 'overflow');
  assert.equal(quotaRoundChecked(NaN).clamp.kind, 'nan');
  assert.equal(quotaRoundChecked(1.5).clamp, null);
  assert.throws(() => quotaRoundStrict(Infinity), /quota conversion/);
  assert.equal(quotaRoundChecked(-1e19).quota, -2147483648);
});
t('computeTieredQuota settles with group ratio and tier crossing', () => {
  const expr = 'p <= 200000 ? tier("standard", p * 1.5 + c * 7.5) : tier("long", p * 3 + c * 11.25)';
  const snapshot = { exprString: expr, groupRatio: 1, quotaPerUnit: 500000, estimatedTier: 'standard' };
  const r = computeTieredQuota(snapshot, { p: 300000, c: 10000 });
  near(r.actualQuotaBeforeGroup, 506250);
  assert.equal(r.actualQuotaAfterGroup, 506250);
  assert.equal(r.matchedTier, 'long');
  assert.equal(r.crossedTier, true);
});
t('computeTieredQuota applies rounding and fixed saturation', () => {
  const expr = 'tier("request", fixed(0.01))';
  const r = computeTieredQuota({ exprString: expr, groupRatio: 1.5, quotaPerUnit: 500000 }, {});
  assert.equal(r.actualQuotaAfterGroup, 7500);
  assert.equal(r.billingUnit, 'request');
  assert.equal(r.fixedPrice, 0.01);
  const huge = computeTieredQuota({ exprString: 'tier("huge", fixed(1e20))', groupRatio: 1, quotaPerUnit: 500000 }, {});
  assert.equal(huge.actualQuotaAfterGroup, MAX_QUOTA);
  assert.ok(huge.clamp);
  assert.throws(() => computeTieredQuota({ exprString: expr, groupRatio: 1, quotaPerUnit: 500000, taskUsageBilling: true }, {}), /task usage/);
});
t('computeTieredQuota reports request-probe tiers and rules', () => {
  const expr = 'param("fast") == true ? tier("fast", p * 4) : tier("normal", p * 2)';
  const snapshot = { exprString: expr, groupRatio: 1, quotaPerUnit: 500000, estimatedTier: 'normal' };
  assert.equal(computeTieredQuota(snapshot, { p: 1000 }).actualQuotaAfterGroup, 1000);
  const fast = computeTieredQuota(snapshot, { p: 1000 }, { body: { fast: true } });
  assert.equal(fast.actualQuotaAfterGroup, 2000);
  assert.equal(fast.crossedTier, true);
});
t('img_cr expressions surface billing tokens', () => {
  const expr = 'tier("standard", p * 5 + cr * 1.25 + img * 8 + img_cr * 2 + c * 30)';
  const r = computeTieredQuota({ exprString: expr, groupRatio: 1, quotaPerUnit: 500000 }, { p: 300, cr: 100, img: 400, imgCr: 200, c: 100 });
  assert.ok(r.billingTokens);
  assert.equal(r.billingTokens.imgCr, 200);
});

// ---------- usage normalization ----------
console.log('== usage normalization ==');
t('GPT cached tokens leave p when cr is priced', () => {
  const usage = { prompt_tokens: 1000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 200 } };
  const used = usedVars('tier("base", p * 2.5 + c * 15 + cr * 0.25)');
  const p = buildTieredTokenParams(usage, false, used);
  assert.deepEqual([p.p, p.c, p.cr, p.len], [800, 500, 200, 1000]);
  const merged = buildTieredTokenParams(usage, false, usedVars('tier("base", p * 2.5 + c * 15)'));
  assert.deepEqual([merged.p, merged.cr], [1000, 200]);
});
t('GPT image tokens leave p when img is priced', () => {
  const usage = { prompt_tokens: 1000, completion_tokens: 500, prompt_tokens_details: { image_tokens: 200 } };
  const p = buildTieredTokenParams(usage, false, usedVars('tier("base", p * 2 + c * 8 + img * 2.5)'));
  assert.deepEqual([p.p, p.img], [800, 200]);
});
t('image cache breakdown splits cr and img only when valid', () => {
  const expr = 'tier("standard", p * 5 + cr * 1.25 + img * 8 + img_cr * 2 + c * 30)';
  const used = usedVars(expr);
  const make = (details) => ({ prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 300, image_tokens: 600, cached_tokens_details: details } });
  const mixed = buildTieredTokenParams(make({ image_tokens: 200, text_tokens: 100 }), false, used);
  assert.deepEqual([mixed.p, mixed.cr, mixed.img, mixed.imgCr], [300, 100, 400, 200]);
  for (const details of [null, { text_tokens: 100 }, { image_tokens: -1 }, { image_tokens: 301 }, { image_tokens: 200, text_tokens: 101 }, { image_tokens: 0 }]) {
    const p = buildTieredTokenParams(make(details), false, used);
    assert.deepEqual([p.p, p.cr, p.img, p.imgCr], [100, 300, 600, 0], JSON.stringify(details));
  }
  const only = buildTieredTokenParams(make({ image_tokens: 200 }), false, usedVars('p * 5 + img_cr * 2 + c * 30'));
  assert.deepEqual([only.p, only.cr, only.img, only.imgCr], [800, 100, 400, 200]);
});
t('Claude usage keeps p text-only and len adds cache', () => {
  const expr = 'tier("base", p * 3 + c * 15 + cr * 0.3 + cc * 3.75 + cc1h * 6)';
  const usage = {
    input_tokens: 5000, output_tokens: 2000, cache_read_input_tokens: 3000,
    claude_cache_creation_5_m_tokens: 1000, claude_cache_creation_1_h_tokens: 500,
  };
  const p = buildTieredTokenParams(usage, true, usedVars(expr));
  assert.deepEqual([p.p, p.c, p.cr, p.cc, p.cc1h, p.len], [5000, 2000, 3000, 1000, 500, 9500]);
});
t('unsplit Claude cache writes bill as 5m', () => {
  const expr = 'tier("base", p * 3 + c * 15 + cr * 0.3 + cc * 3.75 + cc1h * 6)';
  const used = usedVars(expr);
  const total = buildTieredTokenParams({
    input_tokens: 100, output_tokens: 50, prompt_tokens_details: { cached_creation_tokens: 10000 },
  }, true, used);
  assert.deepEqual([total.cc, total.cc1h, total.len], [10000, 0, 10100]);
  const partial = buildTieredTokenParams({
    input_tokens: 100, output_tokens: 50, prompt_tokens_details: { cached_creation_tokens: 10000 },
    claude_cache_creation_1_h_tokens: 4000,
  }, true, used);
  assert.deepEqual([partial.cc, partial.cc1h], [6000, 4000]);
});
t('unpriced OpenAI 12h cache writes cost twice in p or cc', () => {
  const usage = { prompt_tokens: 12000, prompt_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000, cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 } } };
  const cases = [
    ['tier("base", p * 10 + cr * 1 + cc * 12.5 + cc12h * 25)', [1000, 3000, 0, 4000], 151500],
    ['tier("base", p * 10 + cr * 1 + cc * 12.5)', [1000, 11000, 0, 0], 151500],
    ['tier("base", p * 10 + cr * 1 + cc12h * 25)', [4000, 0, 0, 4000], 144000],
    ['tier("base", p * 10 + cr * 1)', [12000, 0, 0, 0], 124000],
  ];
  for (const [expr, want, cost] of cases) {
    const p = buildTieredTokenParams(usage, false, usedVars(expr));
    assert.deepEqual([p.p, p.cc, p.cc1h, p.cc12h], want, expr);
    near(runBillingExpr(expr, p).cost, cost);
  }
  const unsplit = buildTieredTokenParams({ prompt_tokens: 12000, prompt_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000 } },
    false, usedVars('tier("base", p * 10 + cr * 1 + cc * 12.5 + cc12h * 25)'));
  assert.deepEqual([unsplit.p, unsplit.cc, unsplit.cc12h], [1000, 7000, 0]);
});
t('unpriced Claude 1h cache writes cost 1.6x in p or cc', () => {
  const make = (s5, s1) => ({
    input_tokens: 100, output_tokens: 0, prompt_tokens_details: { cached_creation_tokens: s5 + s1 },
    claude_cache_creation_5_m_tokens: s5, claude_cache_creation_1_h_tokens: s1,
  });
  const cases = [
    [make(0, 10000), 'tier("base", p * 3 + c * 15 + cr * 0.3 + cc * 3.75)', [100, 16000, 0, 0], 60300],
    [make(10000, 0), 'tier("base", p * 3 + c * 15)', [10100, 0, 0, 0], 30300],
    [make(2000, 10000), 'tier("base", p * 3 + cc1h * 6)', [2100, 0, 10000, 0], 66300],
    [make(2000, 10000), 'tier("base", p * 3)', [18100, 0, 0, 0], 54300],
  ];
  for (const [usage, expr, want, cost] of cases) {
    const p = buildTieredTokenParams(usage, true, usedVars(expr));
    assert.deepEqual([p.p, p.cc, p.cc1h, p.cc12h], want, expr);
    near(runBillingExpr(expr, p).cost, cost);
  }
});
t('audio output leaves c when ao is priced', () => {
  const usage = { prompt_tokens: 1000, completion_tokens: 600, completion_tokens_details: { audio_tokens: 100 } };
  const p = buildTieredTokenParams(usage, false, usedVars('tier("base", p * 2 + c * 10 + ao * 50)'));
  assert.deepEqual([p.p, p.c, p.ao], [1000, 500, 100]);
  const merged = buildTieredTokenParams(usage, false, usedVars('tier("base", p * 2 + c * 10)'));
  assert.deepEqual([merged.c, merged.ao], [600, 100]);
});
t('extractTieredUsage accepts both prompt and input detail names', () => {
  const openai = extractTieredUsage({ prompt_tokens: 10, input_tokens_details: { cached_tokens: 3 } }, false);
  assert.equal(openai.cached, 3);
  const claude = extractTieredUsage({ input_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 4 } }, true);
  assert.deepEqual([claude.cacheCreation, claude.cacheCreation5m, claude.cacheCreation1h], [6, 2, 4]);
});

// ---------- body path helper ----------
console.log('== body path helper ==');
t('resolveBodyPath follows objects, arrays and #', () => {
  const body = { a: { b: [10, 20] } };
  assert.equal(resolveBodyPath(body, 'a.b.1'), 20);
  assert.equal(resolveBodyPath(body, 'a.b.#'), 2);
  assert.equal(resolveBodyPath(body, 'a.b.5'), null);
  assert.equal(resolveBodyPath(body, 'missing'), null);
  assert.equal(resolveBodyPath('{"x":1}', 'x'), 1);
  assert.equal(resolveBodyPath('not json', 'x'), null);
});

// ---------- cache ----------
console.log('== cache ==');
t('invalidateExprCache keeps results stable', () => {
  const a = runBillingExpr('p * 0.5', { p: 100 });
  invalidateExprCache();
  const b = runBillingExpr('p * 0.5', { p: 100 });
  assert.equal(a.cost, b.cost);
});
t('cached and fresh compiles agree on traces', () => {
  const expr = 'tier("base", p) * (param("x") == 1 ? 2 : 1)';
  const a = runBillingExpr(expr, { p: 10 }, { body: { x: 1 } });
  const b = runBillingExpr(expr, { p: 10 }, { body: { x: 1 } });
  assert.deepEqual(a.trace.requestRules, b.trace.requestRules);
});

console.log(`\nbilling_expr: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);