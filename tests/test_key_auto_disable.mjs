// tests/test_key_auto_disable.mjs — iteration 39: per-key automatic disable for
// multi-key pools (upstream model/channel.go handlerMultiKeyUpdate).
import assert from 'node:assert/strict';
import * as keys from '../src/channel_keys.js';
import * as kad from '../src/key_auto_disable.js';
import * as failover from '../src/channel_failover.js';

let passed = 0;
function t(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (e) {
    console.error(`FAIL ${name}: ${e && e.message}`);
    process.exitCode = 1;
    throw e;
  }
}
async function ta(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (e) {
    console.error(`FAIL ${name}: ${e && e.message}`);
    process.exitCode = 1;
    throw e;
  }
}

// A tiny D1 stand-in: only the statements used by key_auto_disable.js.
function fakeDB(channel) {
  const state = { channel: { ...channel }, options: {} };
  const api = {
    state,
    prepare(sql) {
      const stmt = {
        args: [],
        bind(...args) { stmt.args = args; return stmt; },
        async first() {
          if (/FROM options WHERE key = \?/.test(sql)) {
            const key = stmt.args[0];
            return state.options[key] === undefined ? null : { value: state.options[key] };
          }
          if (/FROM channels WHERE id = \?/.test(sql)) {
            return stmt.args[0] === state.channel.id ? { ...state.channel } : null;
          }
          return null;
        },
        async run() {
          if (/INSERT INTO options/.test(sql)) {
            state.options[stmt.args[0]] = stmt.args[1];
            return { meta: { changes: 1 } };
          }
          if (/UPDATE channels SET multi_key_status = \?, updated_at = \?/.test(sql)) {
            state.channel.multi_key_status = stmt.args[0];
            return { meta: { changes: 1 } };
          }
          if (/UPDATE channels SET status = \?, updated_at = \?/.test(sql)) {
            state.channel.status = stmt.args[0];
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        },
        async all() { return { results: [] }; },
      };
      return stmt;
    },
  };
  return api;
}

function channel(over = {}) {
  return {
    id: 77, name: 'mk', key: 'sk-a\nsk-b\nsk-c', multi_key_mode: 'polling',
    multi_key_status: '{}', multi_key_polling_index: 0, status: 1, ...over,
  };
}

// ---- autoDisableKey (pure) ----
t('autoDisableKey disables exactly one key of the pool', () => {
  const res = keys.autoDisableKey(channel(), 1, { reason: 'HTTP 401', now: 1700 });
  assert.equal(res.changed, true);
  assert.equal(res.remaining, 2);
  assert.equal(res.allDisabled, false);
  const map = JSON.parse(res.status);
  assert.equal(map['1'].status, keys.KEY_STATUS_AUTO_DISABLED);
  assert.equal(map['1'].reason, 'HTTP 401');
  assert.equal(map['1'].time, 1700);
  assert.equal(map['0'], undefined);
});

t('autoDisableKey reports allDisabled only after the last enabled key', () => {
  const first = keys.autoDisableKey(channel(), 0, { now: 1 });
  const second = keys.autoDisableKey({ ...channel(), multi_key_status: first.status }, 1, { now: 2 });
  assert.equal(second.remaining, 1);
  assert.equal(second.allDisabled, false);
  const third = keys.autoDisableKey({ ...channel(), multi_key_status: second.status }, 2, { now: 3 });
  assert.equal(third.remaining, 0);
  assert.equal(third.allDisabled, true);
});

t('autoDisableKey never overrides a manual disable', () => {
  const manual = keys.applyKeyStatus(channel(), 1, keys.KEY_STATUS_MANUAL_DISABLED, { reason: 'ops', now: 9 });
  const res = keys.autoDisableKey({ ...channel(), multi_key_status: manual.status }, 1, { now: 10 });
  assert.equal(res.changed, false);
  assert.equal(res.reason, 'manual_disabled');
  assert.equal(JSON.parse(res.status)['1'].status, keys.KEY_STATUS_MANUAL_DISABLED);
  assert.equal(JSON.parse(res.status)['1'].reason, 'ops');
});

t('autoDisableKey is idempotent for an already auto-disabled key', () => {
  const once = keys.autoDisableKey(channel(), 2, { reason: 'HTTP 401', now: 5 });
  const twice = keys.autoDisableKey({ ...channel(), multi_key_status: once.status }, 2, { now: 6 });
  assert.equal(twice.changed, false);
  assert.equal(twice.reason, 'already_auto_disabled');
  assert.equal(JSON.parse(twice.status)['2'].time, 5);
});

t('autoDisableKey refuses single-key channels and bad indexes', () => {
  assert.equal(keys.autoDisableKey(channel({ key: 'sk-only' }), 0).notMulti, true);
  assert.ok(keys.autoDisableKey(channel(), 9).error);
  assert.ok(keys.autoDisableKey(channel(), -1).error);
});

t('disabled key is skipped by the selector', () => {
  const res = keys.autoDisableKey(channel({ multi_key_mode: 'polling' }), 1, { now: 1 });
  const selected = keys.selectChannelKey({ ...channel({ multi_key_mode: 'polling' }), multi_key_status: res.status }, { randomInt: () => 0 });
  assert.equal(selected.index, 0);
  const next = keys.selectChannelKey({
    ...channel({ multi_key_mode: 'polling', multi_key_polling_index: 1 }),
    multi_key_status: res.status,
  }, { randomInt: () => 0 });
  assert.equal(next.index, 2); // 1 is skipped
});

// ---- config / option parsing ----
t('config default is off and env fallback works', () => {
  assert.equal(kad.keyAutoDisableConfigFromEnv({}).enabled, false);
  assert.equal(kad.keyAutoDisableConfigFromEnv({ AUTO_DISABLE_KEY: 'true' }).enabled, true);
  assert.equal(kad.keyAutoDisableConfigFromEnv({ AUTO_DISABLE_KEY: 'on' }).enabled, true);
  assert.equal(kad.keyAutoDisableConfigFromEnv({ AUTO_DISABLE_KEY: 'nonsense' }).enabled, false);
});

t('option parser rejects junk and non-booleans', () => {
  assert.deepEqual(kad.parseKeyAutoDisableOption('AutomaticDisableKeyEnabled', 'true'), { ok: true, value: true });
  assert.deepEqual(kad.parseKeyAutoDisableOption('AutomaticDisableKeyEnabled', false), { ok: true, value: false });
  assert.equal(kad.parseKeyAutoDisableOption('AutomaticDisableKeyEnabled', 'maybe').ok, false);
  assert.equal(kad.parseKeyAutoDisableOption('RetryTimes', '1').ok, false);
});

t('keyDisableReason is bounded and strips control characters', () => {
  const reason = kad.keyDisableReason({ status: 401, errorText: 'x\n'.repeat(400) });
  assert.ok(reason.length <= keys.MAX_KEY_STATUS_REASON);
  assert.ok(!/[\u0000-\u001f]/.test(reason));
  assert.ok(reason.startsWith('HTTP 401: x '));
});

// ---- fault classification ----
t('isKeyFault matches upstream ShouldDisableChannel', () => {
  assert.equal(kad.isKeyFault({ status: 401 }), true);
  assert.equal(kad.isKeyFault({ status: 401, isException: false }), true);
  assert.equal(kad.isKeyFault({ status: 402 }), false);           // upstream default is 401 only
  assert.equal(kad.isKeyFault({ status: 429 }), false);
  assert.equal(kad.isKeyFault({ status: 400, isException: false }), false);
  assert.equal(kad.isKeyFault({ status: 502, isException: true }), true); // transport fault
  assert.equal(kad.isKeyFault({ status: 200, errorText: 'You exceeded your current quota' }), true);
});

// ---- persistence ----
await ta('applyKeyAutoDisable persists the key state and keeps the channel enabled', async () => {
  const DB = fakeDB(channel());
  const res = await kad.applyKeyAutoDisable(DB, 77, 1, { reason: 'HTTP 401', now: 42 });
  assert.equal(res.disabled, true);
  assert.equal(res.remaining, 2);
  assert.equal(res.allDisabled, false);
  const map = JSON.parse(DB.state.channel.multi_key_status);
  assert.equal(map['1'].status, keys.KEY_STATUS_AUTO_DISABLED);
  assert.equal(DB.state.channel.status, 1);
});

await ta('applyKeyAutoDisable auto-disables the channel when the last key goes', async () => {
  const DB = fakeDB(channel());
  await kad.applyKeyAutoDisable(DB, 77, 0, { reason: 'HTTP 401', now: 1 });
  await kad.applyKeyAutoDisable(DB, 77, 1, { reason: 'HTTP 401', now: 2 });
  const last = await kad.applyKeyAutoDisable(DB, 77, 2, { reason: 'HTTP 401', now: 3 });
  assert.equal(last.allDisabled, true);
  assert.equal(last.remaining, 0);
  assert.equal(DB.state.channel.status, 3);   // upstream ChannelStatusAutoDisabled
});

await ta('applyKeyAutoDisable is a no-op for manual disables and unknown channels', async () => {
  const DB = fakeDB(channel({
    multi_key_status: JSON.stringify({ 1: { status: keys.KEY_STATUS_MANUAL_DISABLED, reason: 'ops', time: 9 } }),
  }));
  const res = await kad.applyKeyAutoDisable(DB, 77, 1, { reason: 'HTTP 401', now: 10 });
  assert.equal(res.disabled, false);
  assert.equal(res.reason, 'manual_disabled');
  const missing = await kad.applyKeyAutoDisable(DB, 999, 1, { reason: 'x', now: 1 });
  assert.equal(missing.disabled, false);
  assert.equal(missing.reason, 'channel_missing');
});

await ta('loadKeyAutoDisableConfig: D1 option wins over the env fallback', async () => {
  const DB = fakeDB(channel());
  assert.equal((await kad.loadKeyAutoDisableConfig(DB, { AUTO_DISABLE_KEY: 'true' })).enabled, true);
  await kad.setKeyAutoDisableOption(DB, false);
  assert.equal((await kad.loadKeyAutoDisableConfig(DB, { AUTO_DISABLE_KEY: 'true' })).enabled, false);
  await kad.setKeyAutoDisableOption(DB, true);
  assert.equal((await kad.loadKeyAutoDisableConfig(DB, {})).enabled, true);
});

await ta('recordKeyAutoDisable only touches key-scoped faults', async () => {
  const DB = fakeDB(channel());
  const notAFault = await kad.recordKeyAutoDisable(DB, { id: 77 }, { keyIndex: 0, status: 400, errorText: 'bad request' });
  assert.equal(notAFault.disabled, false);
  assert.equal(notAFault.reason, 'fault_not_key_scoped');
  assert.equal(DB.state.channel.multi_key_status, '{}');
  const noIndex = await kad.recordKeyAutoDisable(DB, { id: 77 }, { status: 401 });
  assert.equal(noIndex.disabled, false);
  assert.equal(noIndex.reason, 'no_key_index');
  const okRes = await kad.recordKeyAutoDisable(DB, { id: 77 }, { keyIndex: 2, status: 401, errorText: 'invalid api key' });
  assert.equal(okRes.disabled, true);
  assert.equal(JSON.parse(DB.state.channel.multi_key_status)['2'].reason, 'HTTP 401: invalid api key');
});

// ---- failover orchestration ----
async function runLoop({ autoDisable = true, autoDisableKey = true, status = 401, keyIndex = 1, onKeyDisable } = {}) {
  const calls = [];
  const channels = [
    { id: 11, name: 'pool', key: 'a\nb\nc' },
    { id: 12, name: 'other', key: 'z' },
  ];
  const loop = await failover.relayWithFailover({
    maxRetries: 1,
    autoDisable,
    autoDisableKey,
    selectAvailable: async (exclude) => channels.find((c) => !exclude.has(c.id)) || null,
    attempt: async (ch) => {
      calls.push(ch.id);
      if (ch.id === 11) return { status, errorText: 'invalid api key', keyIndex };
      return { status: 200, reply: { ok: true } };
    },
    onDisable: (ch) => { calls.push(`cool:${ch.id}`); },
    onKeyDisable: onKeyDisable || (async (ch, fault) => {
      calls.push(`key:${ch.id}:${fault.keyIndex}`);
      return { disabled: true, allDisabled: false, remaining: 2 };
    }),
  });
  return { loop, calls };
}

await ta('relayWithFailover disables the key and skips the channel cooldown', async () => {
  const log = [];
  const { loop, calls } = await runLoop({
    onKeyDisable: async (ch, fault) => {
      log.push(`key:${ch.id}:${fault.keyIndex}`);
      return { disabled: true, allDisabled: false, remaining: 2 };
    },
  });
  assert.equal(loop.ok, true);
  assert.deepEqual(log, ['key:11:1']);
  assert.deepEqual(calls, [11, 12]);           // no channel cooldown
});

await ta('relayWithFailover cools the channel when the pool is exhausted', async () => {
  const log = [];
  const { loop, calls } = await runLoop({
    onKeyDisable: async (ch, fault) => {
      log.push(`key:${ch.id}:${fault.keyIndex}`);
      return { disabled: true, allDisabled: true, remaining: 0 };
    },
  });
  assert.equal(loop.ok, true);
  assert.deepEqual(log, ['key:11:1']);
  assert.deepEqual(calls, [11, 'cool:11', 12]); // last key gone -> cooldown, as before
});

await ta('relayWithFailover keeps cooling single-key channels', async () => {
  const { loop, calls } = await runLoop({ autoDisableKey: false });
  assert.equal(loop.ok, true);
  assert.deepEqual(calls, [11, 'cool:11', 12]);
});

await ta('relayWithFailover does nothing for a non-disable-worthy fault', async () => {
  const { loop, calls } = await runLoop({ status: 400 });
  // 400 is neither a key fault nor a disable-worthy status, and not retryable:
  assert.equal(loop.ok, false);
  assert.equal(loop.decision.reason, 'status_not_retryable');
  assert.deepEqual(calls, [11]);
});

await ta('relayWithFailover falls back to cooldown when no key was disabled', async () => {
  const log = [];
  const { loop, calls } = await runLoop({
    onKeyDisable: async (ch, fault) => {
      log.push(`key:${ch.id}:${fault.keyIndex}`);
      return { disabled: false, allDisabled: false, reason: 'manual_disabled' };
    },
  });
  assert.equal(loop.ok, true);
  assert.deepEqual(log, ['key:11:1']);
  assert.deepEqual(calls, [11, 'cool:11', 12]);
});

console.log(`test_key_auto_disable: ${passed} passed`);
