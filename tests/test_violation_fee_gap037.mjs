// GAP-037 violation fee tests. `node tests/test_violation_fee_gap037.mjs`
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import {
  VIOLATION_FEE_CODE_PREFIX, VIOLATION_FEE_GROK_CSAM,
  CSAM_VIOLATION_MARKER, CONTENT_VIOLATES_USAGE_MARKER,
  isViolationFeeCode, hasCSAMViolationMarker, wrapAsViolationFeeGrokCSAM,
  normalizeViolationFeeError, shouldChargeViolationFee, calcViolationFeeQuota,
  resolveViolationSettings, chargeViolationFeeIfNeeded,
  DEFAULT_VIOLATION_DEDUCTION_AMOUNT, DEFAULT_QUOTA_PER_UNIT,
} from '../src/violation_fee.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

async function one(DB, sql) { return DB.prepare(sql).first(); }
async function allRows(DB, sql) { return (await DB.prepare(sql).all()).results; }

function dbWithWallets({ userQuota = 100000, channelQuota = 0 } = {}) {
  const DB = createFakeD1();
  DB._exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, quota INTEGER NOT NULL DEFAULT 0,
    used_quota INTEGER NOT NULL DEFAULT 0, request_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER);
    CREATE TABLE channels (id INTEGER PRIMARY KEY, used_quota INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, token_id INTEGER,
      token_name TEXT, model_name TEXT, type INTEGER, content TEXT, quota INTEGER,
      prompt_tokens INTEGER, completion_tokens INTEGER, created_at INTEGER, group_name TEXT,
      channel_id INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER,
      request_id TEXT, upstream_request_id TEXT);`);
  DB._exec(`INSERT INTO users (id, quota, used_quota, request_count, updated_at) VALUES (1, ${userQuota}, 0, 0, 0);
    INSERT INTO channels (id, used_quota) VALUES (7, ${channelQuota});`);
  return DB;
}

console.log('== detection ==');
t('code prefix helper', () => {
  assert.equal(VIOLATION_FEE_CODE_PREFIX, 'violation_fee.');
  assert.equal(isViolationFeeCode('violation_fee.grok_csam'), true);
  assert.equal(isViolationFeeCode('violation_fee.other'), true);
  assert.equal(isViolationFeeCode('other_error'), false);
  assert.equal(isViolationFeeCode(null), false);
});
t('CSAM marker from plain string / message / nested error', () => {
  assert.equal(hasCSAMViolationMarker(`x ${CSAM_VIOLATION_MARKER} y`), true);
  assert.equal(hasCSAMViolationMarker({ message: CONTENT_VIOLATES_USAGE_MARKER }), true);
  assert.equal(hasCSAMViolationMarker({ error: { message: CSAM_VIOLATION_MARKER } }), true);
  assert.equal(hasCSAMViolationMarker({ error: 'no marker here' }), false);
  assert.equal(hasCSAMViolationMarker(null), false);
});
t('wrap marks stable code and skip-retry without mutating input', () => {
  const src = { status: 400, error: { message: `bad: ${CSAM_VIOLATION_MARKER}`, type: 'invalid_request_error' } };
  const out = wrapAsViolationFeeGrokCSAM(src);
  assert.equal(out.error.code, VIOLATION_FEE_GROK_CSAM);
  assert.equal(out.error.type, VIOLATION_FEE_GROK_CSAM);
  assert.equal(out.skipRetry, true);
  assert.equal(out.status, 400);
  assert.equal(src.error.code, undefined);
});
t('normalize prefers marker, then existing violation code', () => {
  const marker = normalizeViolationFeeError({ message: CSAM_VIOLATION_MARKER });
  assert.equal(marker.code, VIOLATION_FEE_GROK_CSAM);
  assert.equal(marker.skipRetry, true);
  const prefixed = normalizeViolationFeeError({ code: 'violation_fee.other', error: { message: 'x' } });
  assert.equal(prefixed.skipRetry, true);
  assert.equal(prefixed.error.code, undefined);
  const unrelated = normalizeViolationFeeError({ error: { message: 'rate limited' } });
  assert.equal(unrelated.skipRetry, undefined);
  assert.equal(normalizeViolationFeeError(null), null);
});
t('only CSAM/usage-guideline rejections are chargeable', () => {
  assert.equal(shouldChargeViolationFee({ error: { message: CSAM_VIOLATION_MARKER } }), true);
  assert.equal(shouldChargeViolationFee({ code: VIOLATION_FEE_GROK_CSAM }), true);
  assert.equal(shouldChargeViolationFee({ error: { message: 'bad request' } }), false);
  assert.equal(shouldChargeViolationFee(null), false);
});

console.log('== fee math ==');
t('default amount x quota unit', () => {
  assert.equal(calcViolationFeeQuota(0.05, 1), 25000);
  assert.equal(calcViolationFeeQuota(0.05, 2), 50000);
  assert.equal(calcViolationFeeQuota(0.05, 0.5), 12500);
});
t('invalid amount/group/unit is free, never negative', () => {
  assert.equal(calcViolationFeeQuota(0, 1), 0);
  assert.equal(calcViolationFeeQuota(-1, 1), 0);
  assert.equal(calcViolationFeeQuota(0.05, 0), 0);
  assert.equal(calcViolationFeeQuota(0.05, -2), 0);
  assert.equal(calcViolationFeeQuota(0.05, 1, 0), 0);
  assert.equal(calcViolationFeeQuota(Number.NaN, 1), 0);
  assert.equal(calcViolationFeeQuota(Number.POSITIVE_INFINITY, 1), 0);
});
t('rounds half away from zero', () => {
  // 0.0000025 * 500000 = 1.25 -> 1; 0.000005 * 500000 = 2.5 -> 3
  assert.equal(calcViolationFeeQuota(0.0000025, 1), 1);
  assert.equal(calcViolationFeeQuota(0.000005, 1), 3);
});
t('custom quota unit', () => {
  assert.equal(calcViolationFeeQuota(0.05, 1, 1000000), 50000);
  assert.equal(calcViolationFeeQuota(0.05, 1, 1), 0);
});

console.log('== settings ==');
t('defaults match upstream Grok settings', () => {
  assert.deepEqual(resolveViolationSettings({}), { enabled: true, amount: DEFAULT_VIOLATION_DEDUCTION_AMOUNT });
  assert.equal(DEFAULT_QUOTA_PER_UNIT, 500000);
});
t('snake_case and camelCase aliases', () => {
  assert.deepEqual(resolveViolationSettings({ violation_deduction_enabled: false, violation_deduction_amount: 0.2 }),
    { enabled: false, amount: 0.2 });
  assert.deepEqual(resolveViolationSettings({ ViolationDeductionEnabled: false, ViolationDeductionAmount: 0.2 }),
    { enabled: false, amount: 0.2 });
  assert.deepEqual(resolveViolationSettings({ enabled: false, amount: 0.2 }), { enabled: false, amount: 0.2 });
  assert.deepEqual(resolveViolationSettings({ violation_deduction_enabled: 0, violation_deduction_amount: '0.1' }),
    { enabled: false, amount: 0.1 });
});
t('malformed amount falls back to default', () => {
  assert.deepEqual(resolveViolationSettings({ violation_deduction_amount: 'abc' }),
    { enabled: true, amount: DEFAULT_VIOLATION_DEDUCTION_AMOUNT });
});

console.log('== charge orchestration ==');
await ta('charges wallet, channel and writes consume log', async () => {
  const DB = dbWithWallets();
  const r = await chargeViolationFeeIfNeeded({
    DB,
    relay: { userId: 1, tokenId: 3, tokenName: 'tk', model: 'grok-4', groupRatio: 1,
      group: 'vip', channelId: 7, requestId: 'req-1', upstreamRequestId: 'up-1' },
    error: { status: 400, error: { message: `rejected: ${CSAM_VIOLATION_MARKER}`, type: 'invalid_request_error' } },
  });
  assert.equal(r.charged, true);
  assert.equal(r.feeQuota, 25000);
  assert.equal(r.code, VIOLATION_FEE_GROK_CSAM);
  assert.equal(r.baseAmount, 0.05);
  assert.equal(r.groupRatio, 1);
  assert.equal(r.statusCode, 400);
  assert.equal(r.upstreamErrorType, 'invalid_request_error');
  const user = await one(DB, 'SELECT quota, used_quota, request_count FROM users WHERE id = 1');
  assert.deepEqual({ ...user }, { quota: 75000, used_quota: 25000, request_count: 1 });
  const ch = await one(DB, 'SELECT used_quota FROM channels WHERE id = 7');
  assert.equal(ch.used_quota, 25000);
  const log = await one(DB, 'SELECT * FROM logs');
  assert.equal(log.user_id, 1);
  assert.equal(log.token_id, 3);
  assert.equal(log.token_name, 'tk');
  assert.equal(log.model_name, 'grok-4');
  assert.equal(log.type, 2);
  assert.equal(log.content, 'Violation fee charged');
  assert.equal(log.quota, 25000);
  assert.equal(log.group_name, 'vip');
  assert.equal(log.channel_id, 7);
  assert.equal(log.request_id, 'req-1');
  assert.equal(log.upstream_request_id, 'up-1');
  DB._close();
});
await ta('group ratio scales the charge', async () => {
  const DB = dbWithWallets({ userQuota: 500000 });
  const r = await chargeViolationFeeIfNeeded({
    DB, relay: { userId: 1, groupRatio: 2 }, error: { message: CSAM_VIOLATION_MARKER },
  });
  assert.equal(r.feeQuota, 50000);
  assert.equal((await one(DB, 'SELECT quota FROM users WHERE id = 1')).quota, 450000);
  DB._close();
});
await ta('snake_case relay fields and missing channel are accepted', async () => {
  const DB = dbWithWallets();
  const r = await chargeViolationFeeIfNeeded({
    DB, relay: { user_id: 1, group_ratio: 1, group_name: 'default' },
    error: { code: VIOLATION_FEE_GROK_CSAM, error: { message: 'rejected' } },
  });
  assert.equal(r.charged, true);
  assert.equal((await one(DB, 'SELECT channel_id FROM logs')).channel_id, 0);
  DB._close();
});
await ta('disabled settings never charge', async () => {
  const DB = dbWithWallets();
  const r = await chargeViolationFeeIfNeeded({
    DB, relay: { userId: 1, groupRatio: 1 }, error: { message: CSAM_VIOLATION_MARKER },
    settings: { violation_deduction_enabled: false },
  });
  assert.equal(r.charged, false);
  assert.equal(r.reason, 'disabled');
  assert.equal((await one(DB, 'SELECT quota FROM users WHERE id = 1')).quota, 100000);
  assert.equal((await one(DB, 'SELECT COUNT(*) AS n FROM logs')).n, 0);
  DB._close();
});
await ta('unrelated errors and zero fee are no-ops', async () => {
  const DB = dbWithWallets();
  const a = await chargeViolationFeeIfNeeded({
    DB, relay: { userId: 1, groupRatio: 1 }, error: { message: 'rate limited' },
  });
  assert.equal(a.charged, false);
  const b = await chargeViolationFeeIfNeeded({
    DB, relay: { userId: 1, groupRatio: 0 }, error: { message: CSAM_VIOLATION_MARKER },
  });
  assert.equal(b.charged, false);
  assert.equal(b.reason, 'zero_fee');
  assert.equal((await one(DB, 'SELECT COUNT(*) AS n FROM logs')).n, 0);
  DB._close();
});
await ta('missing DB/user never throws', async () => {
  const a = await chargeViolationFeeIfNeeded({ DB: null, relay: { userId: 1 }, error: { message: CSAM_VIOLATION_MARKER } });
  assert.equal(a.charged, false);
  const DB = dbWithWallets();
  const b = await chargeViolationFeeIfNeeded({ DB, relay: {}, error: { message: CSAM_VIOLATION_MARKER } });
  assert.equal(b.charged, false);
  assert.equal(b.reason, 'no_user');
  DB._close();
});

console.log(`\nviolation_fee: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);