// GAP-037 model pricing admin tests.
// `node tests/test_model_pricing_admin_gap037.mjs`
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import {
  ADMIN_PRICING_OPTION_KEYS, OPTION_BILLING_MODE, OPTION_BILLING_EXPR,
  OPTION_MODEL_RATIO, OPTION_COMPLETION_RATIO, OPTION_MODEL_PRICE,
  OPTION_CACHE_RATIO, OPTION_CREATE_CACHE_RATIO, OPTION_IMAGE_RATIO,
  BILLING_MODE_TIERED_EXPR, CACHE_WRITE_CLAUDE_TTL, CACHE_WRITE_OPENAI_TTL,
  CACHE_WRITE_NONE, ModelPricingConflictError,
  stableStringify, modelPricingVersion, EMPTY_PRICING_VERSION,
  adminDefaultPricingMaps, resolveCompletionRatio, hardcodedCompletionRatio,
  resolveCacheWriteMode, getModelPricingSnapshot, previewModelPricing,
  previewModelPricingConversion, updateModelPricing, readModelPricingMaps,
  getModelPricingIssues, parseChannelModels, findMissingModels,
} from '../src/model_pricing_admin.js';
import { compileBillingExpr } from '../src/billing_expr.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function rejects(fn, re) {
  try { await fn(); } catch (e) {
    if (re && !re.test(e.message)) throw new Error(`unexpected error: ${e.message}`);
    return e;
  }
  throw new Error('expected rejection');
}

function db() {
  const DB = createFakeD1();
  DB._exec('CREATE TABLE options (key TEXT PRIMARY KEY, value TEXT)');
  return DB;
}

console.log('== versioning ==');
t('stableStringify sorts object keys recursively', () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  assert.equal(stableStringify([{ b: 1, a: 2 }]), '[{"a":2,"b":1}]');
  assert.equal(stableStringify(null), 'null');
});
t('version is deterministic and empty version is sha256("{}")', () => {
  assert.equal(EMPTY_PRICING_VERSION, modelPricingVersion({}));
  assert.equal(EMPTY_PRICING_VERSION, '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
  assert.equal(modelPricingVersion({ a: 1, b: 2 }), modelPricingVersion({ b: 2, a: 1 }));
  assert.notEqual(modelPricingVersion({ a: 1 }), modelPricingVersion({ a: 2 }));
});

console.log('== catalog defaults ==');
t('generated upstream maps are merged with curated defaults', () => {
  const maps = adminDefaultPricingMaps();
  assert.equal(ADMIN_PRICING_OPTION_KEYS.length, 10);
  assert.equal(maps[OPTION_MODEL_RATIO]['gpt-4o'], 1.25);
  assert.equal(maps[OPTION_MODEL_RATIO]['grok-3-beta'], 1.5);
  assert.equal(maps[OPTION_MODEL_RATIO]['ERNIE-4.0-8K'] > 0, true);
  assert.equal(maps[OPTION_MODEL_PRICE]['dall-e-3'], 0.04);
  assert.equal(maps[OPTION_CACHE_RATIO]['gpt-4o'], 0.5);
  assert.ok(Object.keys(maps[OPTION_MODEL_RATIO]).length > 200);
  const again = adminDefaultPricingMaps();
  again[OPTION_MODEL_RATIO]['gpt-4o'] = 99;
  assert.equal(adminDefaultPricingMaps()[OPTION_MODEL_RATIO]['gpt-4o'], 1.25);
});
t('completion ratio hardcodes mirror upstream', () => {
  assert.deepEqual(hardcodedCompletionRatio('gpt-4o'), { ratio: 4, locked: false });
  assert.deepEqual(hardcodedCompletionRatio('gpt-4o-2024-05-13'), { ratio: 3, locked: true });
  assert.deepEqual(hardcodedCompletionRatio('gpt-5'), { ratio: 8, locked: true });
  assert.deepEqual(hardcodedCompletionRatio('gpt-5.6-sol'), { ratio: 6, locked: false });
  assert.deepEqual(hardcodedCompletionRatio('claude-sonnet-4-20250514'), { ratio: 5, locked: true });
  assert.deepEqual(hardcodedCompletionRatio('gemini-2.5-flash'), { ratio: 2.5 / 0.3, locked: false });
  assert.deepEqual(hardcodedCompletionRatio('unknown-model'), { ratio: 1, locked: false });
  assert.deepEqual(resolveCompletionRatio('gpt-4o', 7), { ratio: 7, locked: false });
  assert.deepEqual(resolveCompletionRatio('gpt-4o-2024-05-13', 7), { ratio: 3, locked: true });
  assert.deepEqual(resolveCompletionRatio('org/model', 7), { ratio: 7, locked: false });
});
t('cache write modes', () => {
  assert.equal(resolveCacheWriteMode('claude-sonnet-4', {}), CACHE_WRITE_CLAUDE_TTL);
  assert.equal(resolveCacheWriteMode('gpt-4o', { [OPTION_CREATE_CACHE_RATIO]: 1.25 }), CACHE_WRITE_OPENAI_TTL);
  assert.equal(resolveCacheWriteMode('deepseek-chat', { [OPTION_CREATE_CACHE_RATIO]: 1.25 }), 'standard');
  assert.equal(resolveCacheWriteMode('gpt-4o', {}), CACHE_WRITE_NONE);
});

console.log('== snapshot ==');
await ta('snapshot returns effective and configured entries', async () => {
  const DB = db();
  const snap = await getModelPricingSnapshot(DB, ['gpt-4o', 'grok-3-beta', 'unknown-x']);
  assert.equal(snap.empty_version, EMPTY_PRICING_VERSION);
  assert.deepEqual(snap.entries.map((e) => e.model_name), ['gpt-4o', 'grok-3-beta', 'unknown-x']);
  const gpt = snap.entries[0];
  assert.equal(gpt.effective[OPTION_MODEL_RATIO], 1.25);
  assert.equal(gpt.effective[OPTION_COMPLETION_RATIO], 4);
  assert.equal(gpt.effective[OPTION_CACHE_RATIO], 0.5);
  assert.equal(gpt.effective[OPTION_BILLING_MODE], 'ratio');
  assert.equal(gpt.cache_write_mode, CACHE_WRITE_NONE);
  assert.equal(gpt.version, modelPricingVersion(gpt.configured));
  const grok = snap.entries[1];
  assert.equal(grok.effective[OPTION_MODEL_RATIO], 1.5);
  const unknown = snap.entries[2];
  assert.equal(unknown.effective[OPTION_COMPLETION_RATIO], 1);
  assert.equal(unknown.effective[OPTION_CACHE_RATIO], 1);
  for (const key of ADMIN_PRICING_OPTION_KEYS) assert.equal(typeof snap.options[key], 'string');
  DB._close();
});
await ta('full snapshot covers the generated catalog and persisted overrides', async () => {
  const DB = db();
  await DB.prepare('INSERT INTO options (key, value) VALUES (?, ?)')
    .bind(OPTION_MODEL_RATIO, JSON.stringify({ 'custom-one': 3 })).run();
  const snap = await getModelPricingSnapshot(DB);
  assert.ok(snap.entries.length > 200);
  const custom = snap.entries.find((e) => e.model_name === 'custom-one');
  assert.equal(custom.effective[OPTION_MODEL_RATIO], 3);
  const grok = snap.entries.find((e) => e.model_name === 'grok-3-beta');
  assert.equal(grok.effective[OPTION_MODEL_RATIO], 1.5);
  DB._close();
});
await ta('tiered mode exposes the configured expression', async () => {
  const DB = db();
  await DB.prepare('INSERT INTO options (key, value) VALUES (?, ?)')
    .bind(OPTION_BILLING_MODE, JSON.stringify({ 'tier-model': BILLING_MODE_TIERED_EXPR })).run();
  await DB.prepare('INSERT INTO options (key, value) VALUES (?, ?)')
    .bind(OPTION_BILLING_EXPR, JSON.stringify({ 'tier-model': 'tier("base", p * 2 + c * 8)' })).run();
  const snap = await getModelPricingSnapshot(DB, ['tier-model']);
  assert.equal(snap.entries[0].effective[OPTION_BILLING_MODE], BILLING_MODE_TIERED_EXPR);
  assert.equal(snap.entries[0].effective[OPTION_BILLING_EXPR], 'tier("base", p * 2 + c * 8)');
  DB._close();
});

console.log('== preview / conversion ==');
await ta('preview applies a complete draft without writing', async () => {
  const DB = db();
  const out = await previewModelPricing(DB, 'preview-model', {
    [OPTION_MODEL_RATIO]: 2, [OPTION_COMPLETION_RATIO]: 3, [OPTION_CACHE_RATIO]: 0.5,
  });
  assert.equal(out.effective[OPTION_MODEL_RATIO], 2);
  assert.equal(out.effective[OPTION_COMPLETION_RATIO], 3);
  assert.equal(out.effective[OPTION_CACHE_RATIO], 0.5);
  const snap = await getModelPricingSnapshot(DB, ['preview-model']);
  assert.equal(snap.entries[0].effective[OPTION_MODEL_RATIO], undefined);
  DB._close();
});
await ta('preview rejects bad fields, numbers and expressions', async () => {
  const DB = db();
  await rejects(() => previewModelPricing(DB, '', { [OPTION_MODEL_RATIO]: 1 }), /model name/);
  await rejects(() => previewModelPricing(DB, 'x', { Evil: 1 }), /unsupported pricing field/);
  await rejects(() => previewModelPricing(DB, 'x', { [OPTION_MODEL_RATIO]: -1 }), /non-negative/);
  await rejects(() => previewModelPricing(DB, 'x', { [OPTION_MODEL_RATIO]: Number.POSITIVE_INFINITY }), /finite/);
  await rejects(() => previewModelPricing(DB, 'x', { [OPTION_BILLING_MODE]: 'wrong' }), /invalid billing mode/);
  await rejects(() => previewModelPricing(DB, 'x', { [OPTION_BILLING_MODE]: BILLING_MODE_TIERED_EXPR }), /expression is required/);
  await rejects(() => previewModelPricing(DB, 'x', {
    [OPTION_BILLING_MODE]: BILLING_MODE_TIERED_EXPR, [OPTION_BILLING_EXPR]: 'p *',
  }), /expr compile error/);
  await rejects(() => previewModelPricing(DB, 'x', {
    [OPTION_BILLING_MODE]: BILLING_MODE_TIERED_EXPR, [OPTION_BILLING_EXPR]: 'tier("x", fixed(-1))',
  }), /fixed|amount/);
  DB._close();
});
await ta('fixed-price conversion produces an executable expression', async () => {
  const DB = db();
  const out = await previewModelPricingConversion(DB, 'dall-e-3', { [OPTION_MODEL_PRICE]: 0.04 });
  assert.ok(out.expression.startsWith('tier("image", fixed(0.04)) * image_count'));
  assert.equal(compileBillingExpr(out.expression).fixedPricing, true);
  assert.equal(out.billing_details.image_count, true);
  DB._close();
});
await ta('ratio conversion mirrors legacy coefficients', async () => {
  const DB = db();
  const out = await previewModelPricingConversion(DB, 'claude-sonnet-4-20250514', {
    [OPTION_MODEL_RATIO]: 1.5, [OPTION_COMPLETION_RATIO]: 5,
    [OPTION_CACHE_RATIO]: 0.1, [OPTION_CREATE_CACHE_RATIO]: 1.25,
  });
  assert.equal(out.cache_write_mode, CACHE_WRITE_CLAUDE_TTL);
  assert.equal(out.effective[OPTION_MODEL_RATIO], 1.5);
  // base = ratio * 1e6 / 500000 = ratio * 2
  assert.ok(out.expression.startsWith('tier("base", p * 3 '));
  assert.ok(out.expression.includes('c * 15'));
  assert.ok(out.expression.includes('cr * 0.3'));
  assert.ok(out.expression.includes('cc * 3.75'));
  assert.ok(out.expression.includes('cc1h * 6'));
  const compiled = compileBillingExpr(out.expression);
  assert.equal(compiled.fixedPricing, false);
  DB._close();
});
await ta('conversion returns unsupported reason for tiered drafts', async () => {
  const DB = db();
  const out = await previewModelPricingConversion(DB, 'm', {
    [OPTION_BILLING_MODE]: BILLING_MODE_TIERED_EXPR,
    [OPTION_BILLING_EXPR]: 'tier("x", p * 1)',
  });
  assert.match(out.unsupported_reason, /already uses an expression/);
  const rt = await previewModelPricingConversion(DB, 'gpt-4o-realtime-preview', { [OPTION_MODEL_RATIO]: 1 });
  assert.match(rt.unsupported_reason, /Realtime/);
  DB._close();
});

console.log('== versioned updates ==');
await ta('PATCH rejects missing/mismatched versions and duplicates', async () => {
  const DB = db();
  await rejects(() => updateModelPricing(DB, []), /select model pricing changes/);
  await rejects(() => updateModelPricing(DB, [{ model_name: 'gpt-4o', pricing: {} }]), /reload/);
  const snap = await getModelPricingSnapshot(DB, ['gpt-4o']);
  const version = snap.entries[0].version;
  await rejects(() => updateModelPricing(DB, [{
    model_name: 'gpt-4o', expected_version: 'deadbeef', pricing: { [OPTION_MODEL_RATIO]: 2 },
  }]), /reload/);
  await rejects(() => updateModelPricing(DB, [
    { model_name: 'gpt-4o', expected_version: version, pricing: {} },
    { model_name: 'gpt-4o', expected_version: version, pricing: {} },
  ]), /duplicate/);
  const err = await rejects(() => updateModelPricing(DB, [{
    model_name: 'gpt-4o', pricing: { [OPTION_MODEL_RATIO]: 2 },
  }]), /reload/);
  assert.ok(err instanceof ModelPricingConflictError);
  DB._close();
});
await ta('PATCH persists an override and bumps only that model version', async () => {
  const DB = db();
  const before = await getModelPricingSnapshot(DB, ['gpt-4o', 'gpt-4o-mini']);
  const v0 = before.entries[0].version;
  const vMini = before.entries[1].version;
  const updated = await updateModelPricing(DB, [{
    model_name: 'gpt-4o', expected_version: v0,
    pricing: { [OPTION_MODEL_RATIO]: 2, [OPTION_COMPLETION_RATIO]: 3 },
  }]);
  assert.deepEqual(updated, ['gpt-4o']);
  const after = await getModelPricingSnapshot(DB, ['gpt-4o', 'gpt-4o-mini']);
  assert.equal(after.entries[0].effective[OPTION_MODEL_RATIO], 2);
  assert.equal(after.entries[0].effective[OPTION_COMPLETION_RATIO], 3);
  assert.notEqual(after.entries[0].version, v0);
  assert.equal(after.entries[1].version, vMini);
  const stored = await DB.prepare("SELECT value FROM options WHERE key = 'ModelRatio'").first();
  assert.deepEqual(JSON.parse(stored.value), { 'gpt-4o': 2 });
  DB._close();
});
await ta('PATCH reset removes overrides and restores defaults', async () => {
  const DB = db();
  let snap = await getModelPricingSnapshot(DB, ['gpt-4o']);
  await updateModelPricing(DB, [{
    model_name: 'gpt-4o', expected_version: snap.entries[0].version,
    pricing: { [OPTION_MODEL_RATIO]: 9 },
  }]);
  snap = await getModelPricingSnapshot(DB, ['gpt-4o']);
  assert.equal(snap.entries[0].effective[OPTION_MODEL_RATIO], 9);
  await updateModelPricing(DB, [{
    model_name: 'gpt-4o', expected_version: snap.entries[0].version, reset: true,
  }]);
  snap = await getModelPricingSnapshot(DB, ['gpt-4o']);
  assert.equal(snap.entries[0].effective[OPTION_MODEL_RATIO], 1.25);
  assert.deepEqual(snap.entries[0].configured, { [OPTION_MODEL_RATIO]: 1.25, [OPTION_CACHE_RATIO]: 0.5 });
  DB._close();
});
await ta('PATCH can save a tiered expression', async () => {
  const DB = db();
  const snap = await getModelPricingSnapshot(DB, ['expr-model']);
  await updateModelPricing(DB, [{
    model_name: 'expr-model', expected_version: snap.entries[0].version,
    pricing: {
      [OPTION_BILLING_MODE]: BILLING_MODE_TIERED_EXPR,
      [OPTION_BILLING_EXPR]: 'tier("base", p * 1.5 + c * 6)',
    },
  }]);
  const after = await getModelPricingSnapshot(DB, ['expr-model']);
  assert.equal(after.entries[0].effective[OPTION_BILLING_MODE], BILLING_MODE_TIERED_EXPR);
  assert.equal(after.entries[0].effective[OPTION_BILLING_EXPR], 'tier("base", p * 1.5 + c * 6)');
  DB._close();
});

console.log('== issues / missing models ==');
await ta('issues report invalid and missing expressions', async () => {
  const DB = db();
  await DB.prepare('INSERT INTO options (key, value) VALUES (?, ?)')
    .bind(OPTION_BILLING_MODE, JSON.stringify({ a: BILLING_MODE_TIERED_EXPR, b: BILLING_MODE_TIERED_EXPR })).run();
  await DB.prepare('INSERT INTO options (key, value) VALUES (?, ?)')
    .bind(OPTION_BILLING_EXPR, JSON.stringify({ a: 'p *' })).run();
  const issues = await getModelPricingIssues(DB);
  assert.equal(issues.length, 2);
  assert.equal(issues.find((i) => i.model_name === 'a').reason, 'invalid_expression');
  assert.equal(issues.find((i) => i.model_name === 'b').reason, 'missing_expression');
  assert.deepEqual(await getModelPricingIssues(DB, 'plugin-x'), []);
  DB._close();
});
t('parseChannelModels accepts commas and newlines', () => {
  assert.deepEqual(parseChannelModels('a,b\nc, d'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(parseChannelModels(['a', ' b ']), ['a', 'b']);
  assert.deepEqual(parseChannelModels(''), []);
});
t('findMissingModels returns sorted unique unknown names', () => {
  const known = new Set(['gpt-4o', 'grok-3-beta']);
  const missing = findMissingModels(['gpt-4o,zzz,aaa', 'zzz,aaa,mmm'], known);
  assert.deepEqual(missing, ['aaa', 'mmm', 'zzz']);
  assert.deepEqual(findMissingModels([], known), []);
});
await ta('readModelPricingMaps ignores malformed rows', async () => {
  const DB = db();
  await DB.prepare('INSERT INTO options (key, value) VALUES (?, ?)').bind(OPTION_MODEL_RATIO, '{oops').run();
  await DB.prepare('INSERT INTO options (key, value) VALUES (?, ?)').bind(OPTION_MODEL_PRICE, JSON.stringify({ m: -1 })).run();
  const { maps, overrides } = await readModelPricingMaps(DB);
  assert.equal(maps[OPTION_MODEL_RATIO]['gpt-4o'], 1.25);
  assert.equal(overrides[OPTION_MODEL_RATIO], undefined);
  assert.equal(overrides[OPTION_MODEL_PRICE], undefined);
  DB._close();
});

console.log(`\nmodel_pricing_admin: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);