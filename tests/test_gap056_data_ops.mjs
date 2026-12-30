// newapi · GAP-056 · data & operations regression suite.
// Run with `node tests/test_gap056_data_ops.mjs`.
//
// Covers: write-time quota_data pre-aggregation (consume / refund / manual
// adjustment), dashboard reads from the aggregate, consistency oracle + repair,
// sampled async operational metrics, checksummed R2 backup + isolated restore
// drill, and GAP-053 cron registration.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as db from '../src/db.js';
import * as quota from '../src/quota_data.js';
import * as ops from '../src/data_ops_metrics.js';
import * as backup from '../src/data_backup.js';
import * as cron from '../src/cron_tasks.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const INDEX_SRC = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const WRANGLER = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');

let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + (e?.stack || e.message)); }
}

function freshD1() {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  return DB;
}

function fakeR2() {
  const objects = new Map();
  return {
    objects,
    async get(key) { return objects.has(key) ? { text: async () => objects.get(key) } : null; },
    async put(key, value, opts = {}) { objects.set(key, String(value)); return opts; },
  };
}

const nowSec = () => Math.floor(Date.now() / 1000);
const baseLog = (over = {}) => ({
  user_id: 42, token_id: 7, token_name: 'tk', model_name: 'gpt-4o-mini',
  type: quota.LOG_TYPE_CONSUME, quota: 100, prompt_tokens: 1000,
  completion_tokens: 500, cache_read_tokens: 200, cache_creation_tokens: 50,
  channel_id: 9, group_name: 'default', ...over,
});

console.log('\n== GAP-056 data & operations ==');

await ta('schema + migration source carry both new D1 tables', () => {
  assert.match(SCHEMA, /CREATE TABLE IF NOT EXISTS quota_data/);
  assert.match(SCHEMA, /CREATE TABLE IF NOT EXISTS data_ops_metrics/);
  const migration = readFileSync(new URL('../scripts/migrate.py', import.meta.url), 'utf8');
  assert.match(migration, /CREATE TABLE IF NOT EXISTS quota_data/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS data_ops_metrics/);
  assert.match(migration, /migration:g056_quota_data_backfill/);
});

await ta('consume logs pre-aggregate in the same batch as the detail log', async () => {
  const DB = freshD1();
  await db.addLog(DB, baseLog({ created_at: nowSec() }));
  await db.addLog(DB, baseLog({
    created_at: nowSec(), quota: 40, prompt_tokens: 300, completion_tokens: 0,
    cache_read_tokens: 0, cache_creation_tokens: 0,
  }));
  const logs = DB.q('SELECT COUNT(*) n, SUM(quota) q FROM logs').get();
  const rows = DB.q('SELECT * FROM quota_data ORDER BY model_name').all();
  assert.equal(logs.n, 2);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 2);
  assert.equal(rows[0].quota, 140);
  assert.equal(rows[0].token_used, 1800);
  assert.equal(rows[0].cache_read_tokens, 200);
  assert.equal(rows[0].cache_creation_tokens, 50);
  assert.ok(rows[0].day > 0 && rows[0].created_at > 0);
});

await ta('refund subtracts quota and does not inflate request counts', async () => {
  const DB = freshD1();
  await db.addLog(DB, baseLog());
  await db.addLog(DB, baseLog({ type: quota.LOG_TYPE_REFUND, quota: -40 }));
  const row = DB.q('SELECT count, quota FROM quota_data').get();
  assert.equal(row.count, 1);
  assert.equal(row.quota, 60);
});

await ta('manual quota adjustment writes type-3 log + signed aggregate delta', async () => {
  const DB = freshD1();
  const user = await db.createUser(DB, { username: 'manual', password_hash: 'x', quota: 100 });
  await db.setUserQuotaAbsolute(DB, user.id, 250, { delta: 150, user, mode: 'add', requestId: 'req-manual' });
  const wallet = DB.q('SELECT quota FROM users WHERE id = ?').get(user.id);
  const logs = DB.q('SELECT type, quota, request_id FROM logs').all();
  const row = DB.q('SELECT count, quota FROM quota_data').get();
  assert.equal(wallet.quota, 250);
  assert.deepEqual(logs.map((l) => [l.type, l.quota, l.request_id]), [[3, 150, 'req-manual']]);
  assert.equal(row.count, 0);
  assert.equal(row.quota, 150);
  // Legacy callers without a delta keep the old "wallet only" behaviour.
  await db.setUserQuotaAbsolute(DB, user.id, 300);
  assert.equal(DB.q('SELECT COUNT(*) n FROM logs').get().n, 1);
});

await ta('dashboard reads are sourced from quota_data', async () => {
  const DB = freshD1();
  await db.addLog(DB, baseLog({ channel_id: 9 }));
  await db.addLog(DB, baseLog({ model_name: 'claude-sonnet', channel_id: 9, quota: 20 }));
  const opts = { start_ts: nowSec() - 3600, end_ts: nowSec() + 60 };
  const models = await quota.quotaDataByModel(DB, opts);
  const users = await quota.quotaDataByUser(DB, opts);
  const self = await quota.quotaDataByUserId(DB, { ...opts, user_id: 42 });
  const flow = await quota.quotaFlowData(DB, opts);
  assert.equal(models.length, 2);
  assert.equal(users.length, 1);
  assert.equal(self.length, 2);
  assert.equal(flow.length, 2);
  assert.equal(flow.reduce((n, r) => n + Number(r.quota || 0), 0), 120);
  assert.match(INDEX_SRC, /quotaData\.quotaDataByModel\(env\.DB/);
  assert.doesNotMatch(INDEX_SRC, /db\.quotaDataByModel\(env\.DB/);
});

await ta('dashboard username is resolved from users even when logs omit it', async () => {
  const DB = freshD1();
  const user = await db.createUser(DB, { username: 'dash-user', password_hash: 'x', quota: 100 });
  await db.addLog(DB, baseLog({ user_id: user.id }));
  const opts = { start_ts: nowSec() - 3600, end_ts: nowSec() + 60 };
  const self = await quota.quotaDataByUserId(DB, { ...opts, user_id: user.id });
  const users = await quota.quotaDataByUser(DB, opts);
  assert.equal(self.length, 1);
  assert.equal(self[0].username, 'dash-user');
  assert.equal(users[0].username, 'dash-user');
});

await ta('consistency oracle detects drift and rebuild repairs it atomically', async () => {
  const DB = freshD1();
  await db.addLog(DB, baseLog());
  await db.addLog(DB, baseLog({ type: quota.LOG_TYPE_REFUND, quota: -25 }));
  const opts = { start_ts: nowSec() - 3600, end_ts: nowSec() + 60 };
  const before = await quota.quotaConsistency(DB, opts);
  assert.equal(before.ok, true);
  assert.equal(before.logs.quota, 75);
  assert.equal(before.quota_data.quota, 75);
  DB.q('DELETE FROM quota_data').get; // no-op select keeps helper API exercised
  DB._exec('DELETE FROM quota_data');
  const drift = await quota.quotaConsistency(DB, opts);
  assert.equal(drift.ok, false);
  const repaired = await quota.reconcileQuotaData(DB, opts);
  assert.equal(repaired.ok, true);
  const after = await quota.quotaConsistency(DB, opts);
  assert.equal(after.ok, true);
});

await ta('sampled metrics flush to D1 and expose latency quantiles / rates', async () => {
  ops.resetOpsMetrics();
  const DB = freshD1();
  for (const ms of [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 5000]) {
    ops.recordOpsSample({ metric: 'request_latency', dimension: 'all', ms, rate: 1 });
  }
  ops.recordOpsSample({ metric: 'd1_query', dimension: 'DB', ms: 4, rate: 1 });
  ops.recordOpsSample({ metric: 'kv_hit', dimension: 'global', success: true, rate: 1 });
  ops.recordOpsSample({ metric: 'kv_hit', dimension: 'global', success: false, rate: 1 });
  ops.recordOpsSample({ metric: 'channel_success', dimension: '9', success: true, rate: 1 });
  ops.recordOpsSample({ metric: 'channel_success', dimension: '9', success: false, rate: 1 });
  assert.equal(await ops.flushOpsMetrics(DB), 4);
  assert.equal(ops.pendingSnapshot().length, 0);
  const report = await ops.queryOpsMetrics(DB, { start_ts: 0, end_ts: 2 ** 31 - 1, env: {} });
  assert.equal(report.format, ops.OPS_METRICS_FORMAT);
  assert.equal(report.request_latency_ms.samples, 11);
  assert.ok(report.request_latency_ms.p50_ms > 0);
  assert.ok(report.request_latency_ms.p95_ms >= report.request_latency_ms.p50_ms);
  assert.ok(report.request_latency_ms.p99_ms >= report.request_latency_ms.p95_ms);
  assert.ok(report.d1_query_ms.p99_ms >= 3.5 && report.d1_query_ms.p99_ms <= 4);
  assert.equal(report.kv_hit_rate.hit_rate, 0.5);
  assert.equal(report.channel_success_rate[0].channel_id, 9);
  assert.equal(report.channel_success_rate[0].success_rate, 0.5);
  // Sampling is configurable and never writes to D1 on the hot path.
  ops.resetOpsMetrics();
  assert.equal(ops.recordOpsSample({ metric: 'request_latency', rate: 0 }), false);
  assert.equal(ops.pendingSnapshot().length, 0);
  assert.equal(ops.sampleRateFor({ DATA_OPS_METRIC_SAMPLE_RATE: '1' }, 'd1_query'), 1);
});

await ta('backup has timestamp + checksum; restore drill passes in isolation', async () => {
  const DB = freshD1();
  await db.addLog(DB, baseLog());
  const payload = await backup.createD1Backup(DB);
  assert.match(payload.timestamp, /^\d{8}T\d{6}Z$/);
  assert.equal(payload.checksum.length, 64);
  assert.equal(payload.counts.quota_data, 1);
  const bucket = fakeR2();
  const stored = await backup.putD1Backup({ BACKUPS: bucket }, payload);
  assert.match(stored.key, /newapi-\d{8}T\d{6}Z-[0-9a-f]{12}\.json$/);
  assert.equal(bucket.objects.has(stored.key), true);
  const manifest = JSON.parse(bucket.objects.get('d1/latest.json'));
  assert.equal(manifest.checksum, stored.checksum);
  const restored = await backup.readD1Backup(bucket, stored.key);
  assert.deepEqual(restored.tables.users, payload.tables.users);

  const fixture = resolve(ROOT, 'tmp', 'gap056-backup-drill.json');
  mkdirSync(resolve(ROOT, 'tmp'), { recursive: true });
  writeFileSync(fixture, JSON.stringify(payload));
  assert.ok(statSync(fixture).size > 0);
  const output = execFileSync(process.execPath, [
    resolve(ROOT, 'scripts', 'restore_drill.mjs'), fixture,
  ], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const drill = JSON.parse(output);
  assert.equal(drill.ok, true);
  assert.equal(drill.checksum, payload.checksum);
  assert.equal(drill.tables.quota_data.actual, 1);
  assert.equal(drill.tables.logs.actual, 1);

  const tampered = { ...payload, tables: { ...payload.tables, logs: [] } };
  await assert.rejects(() => backup.verifyBackup(tampered), /checksum mismatch/);
});

await ta('manual adjustment passes the request id from the router', () => {
  assert.match(INDEX_SRC, /adminManageUser\(request, env, user, requestId\)/);
  assert.match(INDEX_SRC, /async function adminManageUser\(request, env, operator, requestId = ''\)/);
});

await ta('GAP-053 registry owns the three new data-ops tasks', () => {
  const names = cron.BUILTIN_CRON_TASKS.map((t) => t.name);
  for (const name of ['quota_data_reconcile', 'd1_r2_backup', 'ops_metrics_flush']) {
    assert.ok(names.includes(name), `missing cron task ${name}`);
  }
  assert.equal(cron.BUILTIN_CRON_TASKS.find((t) => t.name === 'd1_r2_backup').cron, cron.BACKUP_CRON);
  assert.match(WRANGLER, /binding = "BACKUPS"/);
  assert.match(WRANGLER, /"23 4 \* \* \*"/);
  assert.match(INDEX_SRC, /handleDataConsistency/);
  assert.match(INDEX_SRC, /handleOpsMetrics/);
});

await ta('scheduled handlers execute backup / reconcile / metric flush', async () => {
  const DB = freshD1();
  await db.addLog(DB, baseLog());
  const bucket = fakeR2();
  const env = { DB, BACKUPS: bucket };
  const find = (name) => cron.BUILTIN_CRON_TASKS.find((t) => t.name === name);
  const now = nowSec();
  const bk = await find('d1_r2_backup').handler({ env, nowSec: now });
  assert.ok(bk.detail.key.includes(String(payloadTimestamp(now))));
  assert.equal(bucket.objects.has('d1/latest.json'), true);
  const rc = await find('quota_data_reconcile').handler({ env, nowSec: now });
  assert.equal(rc.ok, 1);
  ops.resetOpsMetrics();
  ops.recordOpsSample({ metric: 'kv_hit', dimension: 'global', success: true, rate: 1 });
  const fl = await find('ops_metrics_flush').handler({ env, nowSec: now });
  assert.equal(fl.affected_rows, 1);
});

function payloadTimestamp(nowSecValue) {
  return new Date(nowSecValue * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exitCode = fail ? 1 : 0;
