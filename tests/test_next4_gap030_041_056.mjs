// newapi · NEXT-4 lane regression (GAP-030 / GAP-041 / GAP-056).
//
//   node tests/test_next4_gap030_041_056.mjs
//
// Deliberately independent of the 1263 lane's tests (test_gap029_2fa_admin.mjs
// and test_gap030_user_fields.mjs) and of package.json's test:unit chain, which
// is owned by the收口 lane. Uses only node:sqlite via fake_d1_node_sqlite.mjs,
// so no external sql.js tool is required.
//
// Upstream contract checked against QuantumNous/new-api@185e1e5:
//   router/api-router.go selfRoute:
//     GET /api/user/aff -> {success:true,message:"",data:<aff_code:string>}
//     GET /api/user/self/groups -> {success:true,message:"",data:{group:{ratio,desc}}}
//     PUT /api/user/setting -> {success:true,message,data:null}
//   router/api-router.go apiRouter:
//     POST /api/oauth/email/bind(/start|/resend) is the verified email flow;
//     ChangeEmail is never reachable without consuming fresh mailbox codes.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import worker from '../src/index.js';
import * as db from '../src/db.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { createSession } from '../src/auth/session.js';
import {
  MAX_WALLET_QUOTA, safeQuotaAdd, adminQuotaChange, QUOTA_REASON,
} from '../src/billing/safe_quota.js';
import * as quotaData from '../src/quota_data.js';
import * as usageData from '../src/usage_data.js';
import {
  createD1Backup, putD1Backup, readD1Backup, verifyBackup,
} from '../src/data_backup.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SCHEMA = readFileSync(join(ROOT, 'schema.sql'), 'utf8');
const INDEX_SRC = readFileSync(join(ROOT, 'src/index.js'), 'utf8');
const CTX = { waitUntil() {}, passThroughOnException() {} };

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.error('  NOT OK - ' + name + ' :: ' + (e?.stack || e.message)); }
}

async function fixture() {
  const DB = createFakeD1();
  // The D1 fake is one SQLite connection: serialise lazy batch() schema setup.
  const rawBatch = DB.batch.bind(DB);
  let queue = Promise.resolve();
  DB.batch = (...args) => {
    const p = queue.then(() => rawBatch(...args));
    queue = p.catch(() => {});
    return p;
  };
  DB._exec(SCHEMA);
  const env = {
    DB, JWT_SECRET: 'next4-test-only-secret', APP_NAME: 'NewAPI',
    EMAIL_MOCK: '1', EMAIL_VERIFY_ENABLED: 'true', GITHUB_OAUTH_MOCK: '1',
    DATA_MAX_RANGE_DAYS: '31',
  };
  await applyAuthSchema(env);
  // Warm the router's remaining lazily-created schemas.
  await worker.fetch(new Request('http://gw.test/api/user/2fa/stats'), env, CTX);
  const admin = await db.createUser(DB, {
    username: 'n4admin', password_hash: 'x', role: 10, aff_code: 'N4ADM',
  });
  const user = await db.createUser(DB, {
    username: 'n4user', password_hash: 'x', role: 1, aff_code: '', quota: 1000,
  });
  const mkCookie = async (id) => {
    const s = await createSession(env, id, new Request('http://gw.test/'));
    return String(s.cookie).split(';')[0];
  };
  return {
    env, DB, admin, user,
    adminCookie: await mkCookie(admin.id),
    cookie: await mkCookie(user.id),
  };
}

async function call(env, method, path, { body, cookie, ip = '198.51.100.77' } = {}) {
  const headers = { 'cf-connecting-ip': ip };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await worker.fetch(new Request(`http://gw.test${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, CTX);
  return { status: res.status, data: await res.json().catch(() => null) };
}
const workerOk = (r, label = '') => {
  assert.equal(r.status, 200, label + ' status ' + JSON.stringify(r.data));
  assert.equal(r.data?.success, true, label + ' ' + JSON.stringify(r.data));
  return r.data.data;
};

console.log('\n== NEXT-4 GAP-030 / GAP-041 / GAP-056 ==');

await t('030: router dispatches the three upstream selfRoute additions', () => {
  assert.match(INDEX_SRC, /sub === 'aff' && method === 'GET'/);
  assert.match(INDEX_SRC, /sub === 'self\/groups' && method === 'GET'/);
  assert.match(INDEX_SRC, /sub === 'setting' && method === 'PUT'/);
  assert.match(INDEX_SRC, /userSelf\.getAffCode\(env\.DB, user\.id\)/);
  assert.match(INDEX_SRC, /userSelf\.getSelfGroups\(env\.DB, user\.id\)/);
  assert.match(INDEX_SRC, /userSelf\.updateUserSetting\(env\.DB, user\.id, body\)/);
  // No extra /api/user/email/bind-style endpoint is invented: the only bound
  // email surface is the upstream /api/oauth/email/bind/* flow.
  assert.doesNotMatch(INDEX_SRC, /\/api\/user\/email\/bind/);
});

await t('030: GET /api/user/aff returns the upstream string envelope', async () => {
  const { env, DB, cookie } = await fixture();
  assert.equal((await call(env, 'GET', '/api/user/aff')).status, 401);
  const code = workerOk(await call(env, 'GET', '/api/user/aff', { cookie }));
  assert.equal(typeof code, 'string');
  assert.match(code, /^[A-Z2-9]{4,32}$/);
  const row = await DB.prepare('SELECT aff_code FROM users WHERE username = ?').bind('n4user').first();
  assert.equal(row.aff_code, code);
  assert.equal(workerOk(await call(env, 'GET', '/api/user/aff', { cookie })), code);
});

await t('030: GET /api/user/self/groups returns {group:{ratio,desc}}', async () => {
  const { env, cookie } = await fixture();
  const groups = workerOk(await call(env, 'GET', '/api/user/self/groups', { cookie }));
  assert.equal(typeof groups, 'object');
  assert.ok(groups.default, JSON.stringify(groups));
  assert.ok(groups.default.ratio !== undefined && typeof groups.default.desc === 'string');
});

await t('030: PUT /api/user/setting validates and persists upstream field names', async () => {
  const { env, DB, cookie } = await fixture();
  const bad = await call(env, 'PUT', '/api/user/setting', { cookie, body: { notify_type: 'carrier-pigeon' } });
  assert.equal(bad.status, 200);
  assert.equal(bad.data.success, false);
  workerOk(await call(env, 'PUT', '/api/user/setting', {
    cookie,
    body: {
      notify_type: 'webhook', quota_warning_threshold: 12.9,
      webhook_url: 'https://hooks.example.test/n4', webhook_secret: 's',
      notification_email: 'ignored@example.test', record_ip_log: true,
    },
  }));
  const row = await DB.prepare('SELECT setting FROM users WHERE username = ?').bind('n4user').first();
  const setting = JSON.parse(row.setting);
  assert.equal(setting.notify_type, 'webhook');
  assert.equal(setting.quota_warning_threshold, 12.9);
  assert.equal(setting.webhook_url, 'https://hooks.example.test/n4');
  // serializeUserSetting drops empty values, so an absent key is the empty
  // channel config (upstream clears every non-selected channel).
  assert.equal(setting.notification_email ?? '', '');
});

await t('030: email binding needs consumed mailbox codes from the upstream flow', async () => {
  const { env, DB, cookie } = await fixture();
  const readEmail = async () => {
    const r = await DB.prepare('SELECT email FROM users WHERE username = ?').bind('n4user').first();
    return r.email;
  };
  const noCode = await call(env, 'PUT', '/api/user/self/email', {
    cookie, body: { email: 'N4@Example.test' },
  });
  assert.equal(noCode.data.success, false);
  assert.equal(await readEmail(), '');

  const started = workerOk(await call(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'N4@Example.test' },
  }));
  assert.ok(started.new_code, JSON.stringify(started));
  const bound = workerOk(await call(env, 'PUT', '/api/user/self/email', {
    cookie, body: { email: 'N4@Example.test', code: started.new_code },
  }));
  assert.equal(bound.email, 'n4@example.test');
  assert.equal(await readEmail(), 'n4@example.test');

  // A consumed code cannot bind the same address a second time.
  const replay = await call(env, 'PUT', '/api/user/self/email', {
    cookie, body: { email: 'n4@example.test', verification_code: started.new_code },
  });
  assert.equal(replay.data.success, false);
  assert.equal(await readEmail(), 'n4@example.test');
});

await t('041: admin add_quota uses the saturating path and logs the applied delta', async () => {
  const { env, DB, adminCookie, user } = await fixture();
  const req = {
    id: user.id, action: 'add_quota', mode: 'add', value: MAX_WALLET_QUOTA,
  };
  const res = workerOk(await call(env, 'POST', '/api/user/manage', {
    cookie: adminCookie, body: req,
  }));
  assert.equal(res.quota, MAX_WALLET_QUOTA);
  const row = await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(user.id).first();
  assert.equal(Number(row.quota), MAX_WALLET_QUOTA);
  const audit = await DB.prepare(
    "SELECT detail FROM admin_audit WHERE action = 'add_quota' AND target_id = ?"
  ).bind(user.id).first();
  assert.match(audit.detail, new RegExp(`after=${MAX_WALLET_QUOTA}`));
  // Legacy Number.isSafeInteger(next) check must not reappear in the dispatcher.
  assert.doesNotMatch(INDEX_SRC, /Number\.isSafeInteger\(next\)/);
  assert.match(INDEX_SRC, /safeQuotaAdd\(base, v, \{ saturate: true \}\)/);
  assert.match(INDEX_SRC, /adminQuotaChange\(base, -v\)/);
});

await t('041: compensating credits/debits stay signed and bounded', async () => {
  const credit = safeQuotaAdd(MAX_WALLET_QUOTA - 10, 100, { saturate: true });
  assert.equal(credit.ok, true);
  assert.equal(credit.quota, MAX_WALLET_QUOTA);
  assert.equal(credit.added, 10);
  assert.equal(credit.reason, QUOTA_REASON.OVERFLOW);
  const debit = adminQuotaChange(MAX_WALLET_QUOTA, -20);
  assert.equal(debit.quota, MAX_WALLET_QUOTA - 20);
  assert.equal(debit.applied, -20);

  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const user = await db.createUser(DB, {
    username: 'n4comp', password_hash: 'x', quota: 50,
  });
  await db.setUserQuotaAbsolute(DB, user.id, 150, { delta: 100, user, mode: 'add' });
  await db.setUserQuotaAbsolute(DB, user.id, 120, { delta: -30, user, mode: 'subtract' });
  assert.equal((await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(user.id).first()).quota, 120);
  const logs = (await DB.prepare(
    "SELECT quota FROM logs WHERE type = 3 ORDER BY id"
  ).all()).results.map((r) => Number(r.quota));
  assert.deepEqual(logs, [100, -30]);
  const agg = await DB.prepare('SELECT count, quota FROM quota_data').first();
  assert.equal(Number(agg.quota), 70);
});

await t('056: live logs and the pre-aggregate agree; checksummed R2 restore drill passes', async () => {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const hour = usageData.bucketHour(Math.floor(Date.now() / 1000));
  await db.addLog(DB, {
    user_id: 42, token_id: 7, model_name: 'n4-model',
    type: quotaData.LOG_TYPE_CONSUME, quota: 300,
    prompt_tokens: 1000, completion_tokens: 500, channel_id: 3,
    group_name: 'default', created_at: hour + 10,
  });
  await db.addLog(DB, {
    user_id: 42, token_id: 7, model_name: 'n4-model',
    type: quotaData.LOG_TYPE_REFUND, quota: -50,
    prompt_tokens: 0, completion_tokens: 0, channel_id: 3,
    group_name: 'default', created_at: hour + 11,
  });
  const rows = await quotaData.quotaDataByModel(DB, {
    start_ts: hour - 1, end_ts: hour + 3600,
  });
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].quota), 250);
  assert.equal(Number(rows[0].token_used), 1500);
  const raw = await DB.prepare(
    'SELECT SUM(quota) q, SUM(prompt_tokens + completion_tokens) tok FROM logs WHERE created_at >= ? AND created_at < ?'
  ).bind(hour - 1, hour + 3600).first();
  assert.equal(Number(rows[0].quota), Number(raw.q));
  assert.equal(Number(rows[0].token_used), Number(raw.tok));
  assert.equal(rows[0].created_at, hour);

  const payload = await createD1Backup(DB);
  const objects = new Map();
  const bucket = {
    async get(key) { return objects.has(key) ? { text: async () => objects.get(key) } : null; },
    async put(key, value) { objects.set(key, String(value)); },
  };
  const stored = await putD1Backup({ BACKUPS: bucket }, payload);
  const restored = await readD1Backup(bucket, stored.key);
  assert.equal(restored.checksum, payload.checksum);
  assert.deepEqual(JSON.parse(JSON.stringify(restored.tables.logs)),
    JSON.parse(JSON.stringify(payload.tables.logs)));

  const dir = mkdtempSync(join(tmpdir(), 'next4-drill-'));
  try {
    const file = join(dir, 'backup.json');
    writeFileSync(file, JSON.stringify(restored));
    const out = execFileSync(process.execPath, [
      join(ROOT, 'scripts', 'restore_drill.mjs'), file,
    ], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const drill = JSON.parse(out);
    assert.equal(drill.ok, true, out);
    assert.equal(drill.checksum, payload.checksum);
    assert.equal(drill.tables.quota_data.actual, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const tampered = { ...payload, tables: { ...payload.tables, logs: [] } };
  await assert.rejects(() => verifyBackup(tampered), /checksum mismatch/);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
