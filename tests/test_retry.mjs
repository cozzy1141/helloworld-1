// test_retry.mjs — unit tests for retry_policy.js + channel_failover.js + relay_retry.js
// Pure Node, no Workers runtime required. Run: node tests/test_retry.mjs
import assert from 'node:assert/strict';
import * as policy from '../src/retry_policy.js';
import * as fo from '../src/channel_failover.js';
import * as relay from '../src/relay_retry.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}

// ---- retry_policy: status ranges ----
t('retry 401/429/500/503 true', () => {
  for (const c of [401, 429, 500, 503]) assert.equal(policy.shouldRetryByStatusCode(c), true);
});
t('no retry 200', () => assert.equal(policy.shouldRetryByStatusCode(200), false));
t('no retry 400/408 (local)', () => {
  assert.equal(policy.shouldRetryByStatusCode(400), false);
  assert.equal(policy.shouldRetryByStatusCode(408), false);
});
t('no retry 504/524 (always-skip)', () => {
  assert.equal(policy.shouldRetryByStatusCode(504), false);
  assert.equal(policy.shouldRetryByStatusCode(524), false);
});
t('retry 599 true', () => assert.equal(policy.shouldRetryByStatusCode(599), true));

// ---- retry_policy: disable decision ----
t('disable 401 true, 500 false', () => {
  assert.equal(policy.shouldDisableByStatusCode(401), true);
  assert.equal(policy.shouldDisableByStatusCode(500), false);
});
t('disable keyword matches case-insensitively', () => {
  assert.equal(policy.shouldDisableByKeywords('Your Credit Balance Is Too Low'), true);
  assert.equal(policy.shouldDisableByKeywords('permission DENIED'), true);
  assert.equal(policy.shouldDisableByKeywords('all good'), false);
});
t('shouldDisableChannel: local never disables', () => {
  assert.equal(policy.shouldDisableChannel({ status: 401, local: true }), false);
});
t('shouldDisableChannel: network exception disables', () => {
  assert.equal(policy.shouldDisableChannel({ channelError: true }), true);
});
t('shouldDisableChannel: quota keyword disables', () => {
  assert.equal(policy.shouldDisableChannel({ status: 429, errorText: 'you exceeded your current quota' }), true);
});

// ---- retry_policy: DecideRelayRetry ----
t('2xx never retries', () => {
  assert.deepEqual(policy.decideRelayRetry({ status: 200, maxRetries: 3 }), { retry: false, reason: 'system_retry_exclusion' });
});
t('exception retries within budget', () => {
  assert.deepEqual(policy.decideRelayRetry({ isException: true, attempt: 0, maxRetries: 2 }), { retry: true, reason: 'channel_error' });
  assert.equal(policy.decideRelayRetry({ isException: true, attempt: 2, maxRetries: 2 }).retry, false);
});
t('504 excluded even with budget', () => {
  assert.equal(policy.decideRelayRetry({ status: 504, attempt: 0, maxRetries: 3 }).retry, false);
});
t('retryable status retries within budget, stops at budget', () => {
  assert.equal(policy.decideRelayRetry({ status: 500, attempt: 0, maxRetries: 1 }).retry, true);
  assert.equal(policy.decideRelayRetry({ status: 500, attempt: 1, maxRetries: 1 }).retry, false);
});
t('non-retryable status 400 stops', () => {
  assert.equal(policy.decideRelayRetry({ status: 400, attempt: 0, maxRetries: 3 }).retry, false);
});

// ---- retry_policy: env parsing ----
t('envRetryTimes defaults 0 and clamps 0..5', () => {
  assert.equal(policy.envRetryTimes({}), 0);
  assert.equal(policy.envRetryTimes({ RETRY_TIMES: '2' }), 2);
  assert.equal(policy.envRetryTimes({ RETRY_TIMES: '99' }), 5);
  assert.equal(policy.envRetryTimes({ RETRY_TIMES: '-1' }), 0);
  assert.equal(policy.envRetryTimes({ RETRY_TIMES: 'junk' }), 0);
});
t('envAutoDisable only explicit truthy', () => {
  assert.equal(policy.envAutoDisable({}), false);
  assert.equal(policy.envAutoDisable({ AUTO_DISABLE_CHANNEL: 'true' }), true);
  assert.equal(policy.envAutoDisable({ AUTO_DISABLE_CHANNEL: '1' }), true);
  assert.equal(policy.envAutoDisable({ AUTO_DISABLE_CHANNEL: 'false' }), false);
});
t('envCooldownSec >= 60 and clamps', () => {
  assert.equal(policy.envCooldownSec({}), 60);
  assert.equal(policy.envCooldownSec({ CHANNEL_COOLDOWN_SEC: '10' }), 60);
  assert.equal(policy.envCooldownSec({ CHANNEL_COOLDOWN_SEC: '120' }), 120);
  assert.equal(policy.envCooldownSec({ CHANNEL_COOLDOWN_SEC: '99999' }), 3600);
});

// ---- channel_failover: KV cooldown ----
function mockKV() {
  const m = new Map();
  return {
    m,
    async put(k, v, opts) { m.set(k, { v, opts }); },
    async get(k) { return m.has(k) ? m.get(k).v : null; },
    async list({ prefix = '' } = {}) {
      return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
  };
}
await ta('markCooldown writes key with KV-safe TTL', async () => {
  const kv = mockKV();
  assert.equal(await fo.markCooldown(kv, 7, 45), true);
  assert.equal(kv.m.get('ch:cool:7').opts.expirationTtl, 60); // clamped to min
});
await ta('isCooledDown reflects mark', async () => {
  const kv = mockKV();
  assert.equal(await fo.isCooledDown(kv, 7), false);
  await fo.markCooldown(kv, 7, 60);
  assert.equal(await fo.isCooledDown(kv, 7), true);
});
await ta('cooledDownIds lists numeric ids only', async () => {
  const kv = mockKV();
  await fo.markCooldown(kv, 7, 60);
  await fo.markCooldown(kv, 9, 60);
  await kv.put('ch:cool:notnumeric', 'x');
  const ids = await fo.cooledDownIds(kv);
  assert.deepEqual([...ids].sort(), [7, 9]);
});
await ta('markCooldown ignores direct/null/no-KV', async () => {
  assert.equal(await fo.markCooldown(null, 7, 45), false);
  assert.equal(await fo.markCooldown(mockKV(), 'direct', 45), false);
  assert.equal(await fo.markCooldown(mockKV(), null, 45), false);
});

// ---- channel_failover: channelContext ----
t('channelContext maps model_mapping and labels', () => {
  const ch = { id: 3, name: 'p1', base_url: 'https://x', key: 'sk-1', model_mapping: '{"gpt-4o":"mapped"}' };
  const ctx = fo.channelContext(ch, 'gpt-4o', { UPSTREAM_API_KEY: 'env' }, 'fallback');
  assert.equal(ctx.upstreamModel, 'mapped');
  assert.equal(ctx.channelLabel, 'p1#3');
  assert.equal(ctx.upstreamKey, 'sk-1');
});
t('channelContext direct label without #direct', () => {
  const ctx = fo.channelContext({ id: 'direct', name: 'direct', base_url: 'u', key: '' }, 'm', {}, 'k');
  assert.equal(ctx.channelLabel, 'direct');
});

// ---- channel_failover: relayWithFailover loop ----
await ta('single attempt success on first channel', async () => {
  const r = await fo.relayWithFailover({
    maxRetries: 0, selectAvailable: async () => ({ id: 1 }),
    attempt: async () => ({ status: 200, ok: true }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 1);
});
await ta('no channel on first pick -> noChannel', async () => {
  const r = await fo.relayWithFailover({
    maxRetries: 2, selectAvailable: async () => null,
    attempt: async () => ({ status: 200 }),
  });
  assert.equal(r.noChannel, true);
  assert.equal(r.attempts, 0);
});
await ta('retryable 500 fails over to next channel then succeeds', async () => {
  const picks = [{ id: 1 }, { id: 2 }];
  let i = 0;
  const seen = [];
  const r = await fo.relayWithFailover({
    maxRetries: 1,
    selectAvailable: async (exclude) => { const c = picks[Math.min(i, picks.length - 1)]; i++; return c; },
    attempt: async (ch) => {
      seen.push(ch.id);
      return ch.id === 1 ? { status: 500, errorText: 'busy' } : { status: 200, ok: true };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.deepEqual(seen, [1, 2]);
});
await ta('noRetry local fault does not fail over', async () => {
  let calls = 0;
  const r = await fo.relayWithFailover({
    maxRetries: 3, selectAvailable: async () => ({ id: 1 }),
    attempt: async () => { calls++; return { status: 503, noRetry: true }; },
  });
  assert.equal(r.ok, false);
  assert.equal(calls, 1);
  assert.equal(r.decision.reason, 'local_fault');
});
await ta('network exception triggers retry within budget', async () => {
  let i = 0;
  const r = await fo.relayWithFailover({
    maxRetries: 1, selectAvailable: async () => ({ id: ++i }),
    attempt: async (ch) => { if (ch.id === 1) throw new Error('ECONNRESET'); return { status: 200 }; },
  });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
});
await ta('onDisable called for disables-worthy fault when enabled', async () => {
  const disabled = [];
  await fo.relayWithFailover({
    maxRetries: 0, autoDisable: true, selectAvailable: async () => ({ id: 5 }),
    attempt: async () => ({ status: 401, errorText: 'unauthorized' }),
    onDisable: (ch) => disabled.push(ch.id),
  });
  assert.deepEqual(disabled, [5]);
});
await ta('onDisable NOT called when autoDisable off', async () => {
  const disabled = [];
  await fo.relayWithFailover({
    maxRetries: 0, autoDisable: false, selectAvailable: async () => ({ id: 5 }),
    attempt: async () => ({ status: 401, errorText: 'unauthorized' }),
    onDisable: (ch) => disabled.push(ch.id),
  });
  assert.deepEqual(disabled, []);
});
await ta('exhausted budget returns failed after last attempt', async () => {
  const r = await fo.relayWithFailover({
    maxRetries: 1, selectAvailable: async () => ({ id: 7 }),
    attempt: async () => ({ status: 500, errorText: 'busy' }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.failed, undefined); // loop layer doesn't set failed; runRelay does
  assert.equal(r.last.status, 500);
});

// ---- relay_retry: settings + runRelay integration ----
t('retrySettings reads env with safe defaults', () => {
  const s = relay.retrySettings({});
  assert.equal(s.maxRetries, 0);
  assert.equal(s.autoDisable, false);
  assert.equal(s.cooldownSec, 60);
});
// A minimal D1 stub: selectChannel issues one prepare().all() and filters in JS.
function mockDB(channels) {
  return {
    prepare() {
      return { all: async () => ({ results: channels.map((c) => ({ ...c })) }) };
    },
  };
}

await ta('runRelay default-off = single attempt, same channel', async () => {
  const env = { DB: mockDB([{ id: 1, name: 'c1', key: 'sk', base_url: '', models: '', group_name: 'default', priority: 1, weight: 1 }]), UPSTREAM_BASE_URL: '' };
  const seen = [];
  const r = await relay.runRelay({
    env, model: 'm', group: 'default', fallbackKey: 'k',
    attempt: async (ch) => { seen.push(ch.id); return { status: 200, reply: { ok: true } }; },
  });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 1);
  assert.deepEqual(seen, [1]);
  assert.equal(r.channel.id, 1);
  assert.equal(r.ctx.channelLabel, 'c1#1');
});
await ta('runRelay fails over to a second channel on retryable 500', async () => {
  const channels = [
    { id: 1, name: 'bad', key: 'BAD', base_url: 'http://x', models: '', group_name: 'default', priority: 10, weight: 1 },
    { id: 2, name: 'good', key: 'GOOD', base_url: 'http://y', models: '', group_name: 'default', priority: 1, weight: 1 },
  ];
  const env = { DB: mockDB(channels), UPSTREAM_BASE_URL: '' };
  const seen = [];
  const r = await relay.runRelay({
    env, model: 'm', group: 'default', fallbackKey: 'k',
    settings: { maxRetries: 1, autoDisable: false, cooldownSec: 60 },
    attempt: async (ch) => {
      seen.push(ch.id);
      return ch.id === 1 ? { status: 500, errorText: 'busy' } : { status: 200, reply: { hi: 1 } };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.deepEqual(seen, [1, 2]);
  assert.equal(r.channel.id, 2);
  assert.deepEqual(r.result.reply, { hi: 1 });
});

console.log(`\n== test_retry: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
