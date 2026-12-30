// Unit tests for src/model_rate_limit.js (iteration 22).
// Pure parsing/decision logic plus a tiny in-memory D1 stub for admission and
// lease behaviour. `node tests/test_model_rate_limit.mjs`.
import assert from 'node:assert/strict';
import {
  OPTION_MODEL_RATE_LIMIT_ENABLED, OPTION_MODEL_RATE_LIMIT_DURATION_MINUTES,
  OPTION_MODEL_RATE_LIMIT_COUNT, OPTION_MODEL_RATE_LIMIT_SUCCESS_COUNT,
  OPTION_MODEL_RATE_LIMIT_GROUP, MODEL_RATE_LIMIT_OPTION_KEYS,
  MAX_DURATION_MINUTES, MAX_RATE_LIMIT_COUNT, MAX_RATE_LIMIT_GROUPS,
  DEFAULT_MODEL_RATE_LIMIT,
  defaultModelRateLimitConfig, normalizeModelRateLimitConfig,
  modelRateLimitConfigFromEnv, validateModelRateLimitGroup,
  parseModelRateLimitOption, serializeModelRateLimitOption,
  modelRateLimitOptionValue, modelRateLimitOptionRows, applyModelRateLimitRows,
  resolveModelRateLimitLimits, modelRateLimitKey, evaluateModelRateLimit,
  admitModelRequest, cleanupModelRateLimits,
} from '../src/model_rate_limit.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

function fakeDB({ first, run } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      const stmt = {
        args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          calls.push({ kind: 'first', sql, args: this.args });
          return first ? first(sql, this.args, calls.length) : null;
        },
        async run() {
          calls.push({ kind: 'run', sql, args: this.args });
          return run ? run(sql, this.args) : { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };
}

console.log('== defaults / normalization ==');
t('defaults match upstream (disabled, 1 min, unlimited requests, 1000 successes)', () => {
  const c = defaultModelRateLimitConfig();
  assert.equal(c.enabled, false);
  assert.equal(c.duration_minutes, 1);
  assert.equal(c.total_count, 0);
  assert.equal(c.success_count, 1000);
  assert.deepEqual(c.group, {});
  assert.equal(DEFAULT_MODEL_RATE_LIMIT.success_count, 1000);
});
t('default config returns a fresh group object', () => {
  const a = defaultModelRateLimitConfig();
  a.group.x = [1, 1];
  assert.deepEqual(defaultModelRateLimitConfig().group, {});
});
t('normalize clamps duration/counts and keeps valid group overrides', () => {
  const c = normalizeModelRateLimitConfig({
    enabled: 'true', duration_minutes: 999999, total_count: -5, success_count: 2,
    group: { vip: [3, 1] },
  });
  assert.equal(c.enabled, true);
  assert.equal(c.duration_minutes, MAX_DURATION_MINUTES);
  assert.equal(c.total_count, 0);
  assert.equal(c.success_count, 2);
  assert.deepEqual(c.group, { vip: [3, 1] });
});
t('normalize rejects malformed group maps without throwing', () => {
  const c = normalizeModelRateLimitConfig({ group: { vip: [1] } });
  assert.deepEqual(c.group, {});
});
t('env fallback is parsed and clamped', () => {
  const c = modelRateLimitConfigFromEnv({
    MODEL_RATE_LIMIT_ENABLED: '1',
    MODEL_RATE_LIMIT_DURATION_MINUTES: '15',
    MODEL_RATE_LIMIT_COUNT: '60',
    MODEL_RATE_LIMIT_SUCCESS_COUNT: '50',
    MODEL_RATE_LIMIT_GROUP: '{"svip":[10,5]}',
  });
  assert.equal(c.enabled, true);
  assert.equal(c.duration_minutes, 15);
  assert.equal(c.total_count, 60);
  assert.equal(c.success_count, 50);
  assert.deepEqual(c.group, { svip: [10, 5] });
});
t('empty env keeps upstream defaults', () => {
  assert.deepEqual(modelRateLimitConfigFromEnv({}), defaultModelRateLimitConfig());
});

console.log('== option parsing ==');
t('enabled accepts booleans, 0/1 and aliases', () => {
  for (const v of [true, 'true', 1, '1', 'on', 'YES']) {
    assert.deepEqual(parseModelRateLimitOption(OPTION_MODEL_RATE_LIMIT_ENABLED, v), { ok: true, value: true }, String(v));
  }
  for (const v of [false, 'false', 0, '0', 'off', 'no']) {
    assert.deepEqual(parseModelRateLimitOption(OPTION_MODEL_RATE_LIMIT_ENABLED, v), { ok: true, value: false }, String(v));
  }
  assert.equal(parseModelRateLimitOption(OPTION_MODEL_RATE_LIMIT_ENABLED, 'maybe').ok, false);
});
t('duration must be a 1..1440 integer', () => {
  assert.deepEqual(parseModelRateLimitOption(OPTION_MODEL_RATE_LIMIT_DURATION_MINUTES, '5'), { ok: true, value: 5 });
  for (const v of ['0', '-1', '1.5', String(MAX_DURATION_MINUTES + 1), 'abc']) {
    assert.equal(parseModelRateLimitOption(OPTION_MODEL_RATE_LIMIT_DURATION_MINUTES, v).ok, false, v);
  }
});
t('request count may be 0 (unlimited) but not negative/fractional', () => {
  assert.deepEqual(parseModelRateLimitOption(OPTION_MODEL_RATE_LIMIT_COUNT, '0'), { ok: true, value: 0 });
  for (const v of ['-1', '2.5', String(MAX_RATE_LIMIT_COUNT + 1), 'x']) {
    assert.equal(parseModelRateLimitOption(OPTION_MODEL_RATE_LIMIT_COUNT, v).ok, false, v);
  }
});
t('success count may be 0 (disabled) like upstream', () => {
  assert.deepEqual(parseModelRateLimitOption(OPTION_MODEL_RATE_LIMIT_SUCCESS_COUNT, '0'), { ok: true, value: 0 });
  assert.equal(parseModelRateLimitOption(OPTION_MODEL_RATE_LIMIT_SUCCESS_COUNT, '-2').ok, false);
});
t('unknown option key is rejected', () => {
  assert.equal(parseModelRateLimitOption('NotAnOption', '1').ok, false);
});

console.log('== group map validation ==');
t('accepts [count, success] pairs, including count 0', () => {
  const r = validateModelRateLimitGroup({ default: [100, 10], vip: [0, 5] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { default: [100, 10], vip: [0, 5] });
});
t('accepts JSON strings (dashboard/upstream option encoding)', () => {
  const r = validateModelRateLimitGroup('{"vip":[3,2]}');
  assert.deepEqual(r.value, { vip: [3, 2] });
});
t('rejects non-objects, bad pair length, negative/zero success', () => {
  for (const v of [null, [], 'nope', { vip: 1 }, { vip: [1] }, { vip: [1, 2, 3] },
    { vip: [-1, 1] }, { vip: [1, 0] }, { vip: [1, 1.5] }]) {
    assert.equal(validateModelRateLimitGroup(v).ok, false, JSON.stringify(v));
  }
});
t('rejects empty/overlong/control-character group names', () => {
  assert.equal(validateModelRateLimitGroup({ '': [1, 1] }).ok, false);
  assert.equal(validateModelRateLimitGroup({ ['x'.repeat(65)]: [1, 1] }).ok, false);
  assert.equal(validateModelRateLimitGroup({ 'a\nb': [1, 1] }).ok, false);
});
t('caps the number of group overrides', () => {
  const big = {};
  for (let i = 0; i < MAX_RATE_LIMIT_GROUPS + 1; i++) big['g' + i] = [1, 1];
  assert.equal(validateModelRateLimitGroup(big).ok, false);
});
t('trims group names and rejects duplicates after trim (last wins safely)', () => {
  const r = validateModelRateLimitGroup({ ' vip ': [1, 1], vip: [2, 2] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { vip: [2, 2] });
});

console.log('== serialization / rows ==');
t('serializes each option to upstream string shape', () => {
  assert.equal(serializeModelRateLimitOption(OPTION_MODEL_RATE_LIMIT_ENABLED, true), 'true');
  assert.equal(serializeModelRateLimitOption(OPTION_MODEL_RATE_LIMIT_DURATION_MINUTES, 5), '5');
  assert.equal(serializeModelRateLimitOption(OPTION_MODEL_RATE_LIMIT_GROUP, { vip: [2, 1] }), '{"vip":[2,1]}');
});
t('modelRateLimitOptionValue projects the effective config', () => {
  const c = normalizeModelRateLimitConfig({ enabled: true, total_count: 4, success_count: 3, group: { vip: [2, 1] } });
  assert.equal(modelRateLimitOptionValue(OPTION_MODEL_RATE_LIMIT_ENABLED, c), 'true');
  assert.equal(modelRateLimitOptionValue(OPTION_MODEL_RATE_LIMIT_COUNT, c), '4');
  assert.equal(modelRateLimitOptionValue(OPTION_MODEL_RATE_LIMIT_GROUP, c), '{"vip":[2,1]}');
});
t('option rows include all five upstream keys', () => {
  const rows = modelRateLimitOptionRows(defaultModelRateLimitConfig());
  assert.deepEqual(rows.map((r) => r.key), [...MODEL_RATE_LIMIT_OPTION_KEYS]);
  assert.equal(rows.length, 5);
});
t('persisted rows override a base config; invalid rows are ignored', () => {
  const base = modelRateLimitConfigFromEnv({ MODEL_RATE_LIMIT_SUCCESS_COUNT: '9' });
  const merged = applyModelRateLimitRows(base, [
    { key: OPTION_MODEL_RATE_LIMIT_ENABLED, value: 'true' },
    { key: OPTION_MODEL_RATE_LIMIT_DURATION_MINUTES, value: '2' },
    { key: OPTION_MODEL_RATE_LIMIT_COUNT, value: '12' },
    { key: OPTION_MODEL_RATE_LIMIT_SUCCESS_COUNT, value: '7' },
    { key: OPTION_MODEL_RATE_LIMIT_GROUP, value: '{"vip":[2,1]}' },
    { key: OPTION_MODEL_RATE_LIMIT_COUNT, value: 'bad' },
  ]);
  assert.equal(merged.enabled, true);
  assert.equal(merged.duration_minutes, 2);
  assert.equal(merged.total_count, 12);
  assert.equal(merged.success_count, 7);
  assert.deepEqual(merged.group, { vip: [2, 1] });
});

console.log('== limits / keys ==');
t('group override wins over global limits and is scoped', () => {
  const c = normalizeModelRateLimitConfig({ total_count: 100, success_count: 50, group: { vip: [5, 2] } });
  assert.deepEqual(resolveModelRateLimitLimits(c, 'vip'), { total: 5, success: 2, scoped: true, group: 'vip' });
});
t('unlisted/empty group uses global limits and is unscoped', () => {
  const c = normalizeModelRateLimitConfig({ total_count: 100, success_count: 50 });
  assert.deepEqual(resolveModelRateLimitLimits(c, 'svip'), { total: 100, success: 50, scoped: false, group: 'svip' });
  assert.deepEqual(resolveModelRateLimitLimits(c, ''), { total: 100, success: 50, scoped: false, group: 'default' });
});
t('key is per user, optionally group-scoped, and bounded', () => {
  assert.equal(modelRateLimitKey(7, 'vip', false), 'mrl|7');
  assert.equal(modelRateLimitKey(7, 'vip', true), 'mrl|7|vip');
  assert.equal(modelRateLimitKey(7, '', false), 'mrl|7');
  assert.ok(modelRateLimitKey(7, 'x'.repeat(200), true).length <= 200);
});

console.log('== evaluateModelRateLimit ==');
const opts = { duration_minutes: 1, total: 3, success: 2 };
t('missing/expired/future window allows', () => {
  assert.equal(evaluateModelRateLimit(null, 1000, opts).allowed, true);
  assert.equal(evaluateModelRateLimit({ window_start: 0 }, 1000, opts).allowed, true);
  assert.equal(evaluateModelRateLimit({ window_start: 1000, total_count: 99, success_count: 99 }, 1060, opts).allowed, true);
  assert.equal(evaluateModelRateLimit({ window_start: 1000, total_count: 99, success_count: 99 }, 999, opts).allowed, true);
});
t('under both limits allows', () => {
  assert.equal(evaluateModelRateLimit({ window_start: 1000, total_count: 2, success_count: 1 }, 1010, opts).allowed, true);
});
t('total limit hit wins and reports retry-after', () => {
  const r = evaluateModelRateLimit({ window_start: 1000, total_count: 3, success_count: 0 }, 1010, opts);
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'total');
  assert.equal(r.retry_after, 50);
});
t('success limit hit reports success', () => {
  const r = evaluateModelRateLimit({ window_start: 1000, total_count: 2, success_count: 2 }, 1010, opts);
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'success');
  assert.equal(r.retry_after, 50);
  assert.equal(r.remaining_success, 0);
});
t('0 means unlimited for either limit', () => {
  const r = evaluateModelRateLimit({ window_start: 1000, total_count: 999, success_count: 999 }, 1010, {
    duration_minutes: 1, total: 0, success: 0,
  });
  assert.equal(r.allowed, true);
});
t('window boundary is half-open [start, start+duration)', () => {
  assert.equal(evaluateModelRateLimit({ window_start: 1000, total_count: 3, success_count: 2 }, 1059, opts).allowed, false);
  assert.equal(evaluateModelRateLimit({ window_start: 1000, total_count: 3, success_count: 2 }, 1060, opts).allowed, true);
});

console.log('== admission / lease ==');
await ta('disabled config never touches D1', async () => {
  const DB = { prepare() { throw new Error('D1 must not be used'); } };
  const r = await admitModelRequest(DB, { userId: 1, group: 'default', config: { enabled: false } });
  assert.equal(r.allowed, true);
  assert.equal(r.lease, null);
});
await ta('both limits 0 (unlimited) never touches D1', async () => {
  const DB = { prepare() { throw new Error('D1 must not be used'); } };
  const r = await admitModelRequest(DB, {
    userId: 1, group: 'default',
    config: { enabled: true, total_count: 0, success_count: 0 },
  });
  assert.equal(r.allowed, true);
  assert.equal(r.lease, null);
});
await ta('admitted request returns a window-scoped lease and remaining counts', async () => {
  const DB = fakeDB({ first: () => ({ window_start: 1000, total_count: 2, success_count: 1 }) });
  const r = await admitModelRequest(DB, {
    userId: 9, group: 'vip', now: 1010,
    config: { enabled: true, duration_minutes: 1, total_count: 5, success_count: 3 },
  });
  assert.equal(r.allowed, true);
  assert.equal(r.lease.key, 'mrl|9');
  assert.equal(r.lease.window_start, 1000);
  assert.deepEqual(r.remaining, { total: 3, success: 2 });
});
await ta('lease.fail releases the success slot exactly once (window-guarded)', async () => {
  const DB = fakeDB({ first: () => ({ window_start: 1000, total_count: 1, success_count: 1 }) });
  const r = await admitModelRequest(DB, {
    userId: 9, group: 'default', now: 1010,
    config: { enabled: true, duration_minutes: 1, total_count: 5, success_count: 3 },
  });
  await r.lease.fail();
  await r.lease.fail();
  const updates = DB.calls.filter((c) => c.kind === 'run');
  assert.equal(updates.length, 1);
  assert.match(updates[0].sql, /success_count = CASE/);
  assert.deepEqual(updates[0].args, ['mrl|9', 1000]);
});
await ta('lease.commit prevents a later fail update', async () => {
  const DB = fakeDB({ first: () => ({ window_start: 1000, total_count: 1, success_count: 1 }) });
  const r = await admitModelRequest(DB, {
    userId: 9, group: 'default', now: 1010,
    config: { enabled: true, duration_minutes: 1, total_count: 5, success_count: 3 },
  });
  r.lease.commit();
  await r.lease.fail();
  assert.equal(DB.calls.filter((c) => c.kind === 'run').length, 0);
});
await ta('blocked request reports reason/retry-after from the fallback read', async () => {
  const DB = fakeDB({
    first(sql, args, n) {
      if (n === 1) return null; // upsert refused by the WHERE guard
      return { window_start: 1000, total_count: 2, success_count: 1 };
    },
  });
  const r = await admitModelRequest(DB, {
    userId: 9, group: 'default', now: 1010,
    config: { enabled: true, duration_minutes: 1, total_count: 2, success_count: 5 },
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'total');
  assert.equal(r.retry_after, 50);
  assert.equal(r.lease, undefined);
});
await ta('expired window is retried once and admitted', async () => {
  let upserts = 0;
  const DB = fakeDB({
    first(sql, args, n) {
      if (sql.includes('INSERT INTO')) {
        upserts++;
        return upserts === 1 ? null : { window_start: 1010, total_count: 1, success_count: 1 };
      }
      return { window_start: 900, total_count: 9, success_count: 9 };
    },
  });
  const r = await admitModelRequest(DB, {
    userId: 9, group: 'default', now: 1010,
    config: { enabled: true, duration_minutes: 1, total_count: 2, success_count: 2 },
  });
  assert.equal(r.allowed, true);
  assert.equal(upserts, 2);
});
await ta('D1 failure fails open (availability over throttling)', async () => {
  const DB = { prepare() { throw new Error('D1 down'); } };
  const r = await admitModelRequest(DB, {
    userId: 9, group: 'default', now: 1010,
    config: { enabled: true, duration_minutes: 1, total_count: 2, success_count: 2 },
  });
  assert.equal(r.allowed, true);
  assert.equal(r.lease, null);
  assert.match(r.error, /D1 down/);
});
await ta('cleanup deletes rows before the cutoff', async () => {
  let bound;
  const DB = fakeDB({ run: (sql, args) => { bound = args; return { meta: { changes: 4 } }; } });
  const r = await cleanupModelRateLimits(DB, 1234);
  assert.deepEqual(bound, [1234]);
  assert.equal(r.deleted, 4);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
