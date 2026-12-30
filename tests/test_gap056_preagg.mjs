// GAP-056 cron-lane equivalence tests. Pure node (node:sqlite fake D1), no
// network, no Worker. `node tests/test_gap056_preagg.mjs`.
//
// Proves: preagg+live == a full live scan, repeated ticks are idempotent, the
// open hour stays live, the kill switch restores the old read path, bounded
// ticks resume via cursor, and empty windows are harmless.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as usage from '../src/usage_data.js';
import * as preagg from '../src/quota_preagg.js';
import * as quotaData from '../src/quota_data.js';
import { BUILTIN_CRON_TASKS, MINUTE_CRON } from '../src/cron_tasks.js';

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const HOUR = usage.HOUR_SECONDS;
let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok  - ${name}`); }
  catch (e) { failed++; console.log(`  NOT OK - ${name} :: ${e.message}`); }
}

function freshDB() {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  return DB;
}
async function seedDimensions(DB, now) {
  for (const [id, username, role] of [[1, 'admin', 10], [2, 'demo', 1]]) {
    await DB.prepare(
      `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
       VALUES (?, ?, 'x', ?, ?, ?)`
    ).bind(id, username, role, now - 10 * HOUR, now).run();
  }
  await DB.prepare(
    `INSERT INTO tokens (id, user_id, name, key_hash, key_prefix, created_at, updated_at)
     VALUES (7, 1, 'prod', 'hash', 'sk-prod', ?, ?)`
  ).bind(now - 10 * HOUR, now).run();
  await DB.prepare(
    `INSERT INTO channels (id, name, created_at, updated_at) VALUES (9, 'openai', ?, ?)`
  ).bind(now - 10 * HOUR, now).run();
}
async function addLog(DB, over = {}) {
  const row = {
    user_id: 1, token_id: 7, token_name: 'prod', model_name: 'gpt-4o-mini',
    type: 2, quota: 100, prompt_tokens: 1000, completion_tokens: 500,
    cache_read_tokens: 40, cache_creation_tokens: 10,
    created_at: 0, group_name: 'default', channel_id: 9, ...over,
  };
  await DB.prepare(
    `INSERT INTO logs
      (user_id, token_id, token_name, model_name, type, quota, prompt_tokens,
       completion_tokens, created_at, group_name, channel_id,
       cache_read_tokens, cache_creation_tokens)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(row.user_id, row.token_id, row.token_name, row.model_name, row.type, row.quota,
    row.prompt_tokens, row.completion_tokens, row.created_at, row.group_name, row.channel_id,
    row.cache_read_tokens, row.cache_creation_tokens).run();
}
async function one(DB, sql) { return (await DB.prepare(sql).all()).results?.[0]; }
async function all(DB, sql) { return (await DB.prepare(sql).all()).results || []; }
function canonical(kind, rows) {
  const shaped = kind === 'flow' ? usage.normalizeFlowRows(rows) : usage.normalizeQuotaRows(rows);
  const sorted = kind === 'flow' ? usage.sortFlowRows(shaped) : usage.sortQuotaRows(shaped);
  return sorted.map((r) => JSON.stringify(r));
}
const READERS = {
  model: (DB, opts, env) => preagg.quotaDataByModel(DB, opts, env),
  users: (DB, opts, env) => preagg.quotaDataByUser(DB, opts, env),
  self: (DB, opts, env) => preagg.quotaDataByUserId(DB, opts, env),
  flow: (DB, opts, env) => preagg.quotaFlowData(DB, opts, env),
};
async function snapshot(DB, opts) {
  const out = {};
  for (const [kind, read] of Object.entries(READERS)) {
    const local = { ...opts };
    if (kind === 'self') local.user_id = 1;
    out[kind] = canonical(kind, await read(DB, local, {}));
  }
  return out;
}

const hour = usage.bucketHour(1_800_012_345);        // fixed UTC hour for repeatability
const sealed = hour - HOUR;
const nowSec = hour + 45 * 60;                       // open hour is 45 min in
const WINDOW = { start_ts: sealed, end_ts: nowSec };  // exact hour boundary

console.log('== GAP-056 hourly pre-aggregation ==');

await t('cron registry owns the bounded hourly materialisation task', () => {
  const task = BUILTIN_CRON_TASKS.find((d) => d.name === 'quota_hourly_materialize');
  assert.ok(task, 'quota_hourly_materialize not registered');
  assert.equal(task.cron, MINUTE_CRON);
  assert.equal(task.allowOverlap, false);
  assert.equal(typeof task.handler, 'function');
});

await t('splitRangeByWatermark: sealed/open split is exhaustive and disjoint', () => {
  const s = usage.splitRangeByWatermark({ start_ts: sealed, end_ts: nowSec, watermark_hour: sealed });
  assert.deepEqual(s, {
    preagg: { start_ts: sealed, end_ts: sealed },
    live: [{ start_ts: hour, end_ts: nowSec }],
  });
  assert.deepEqual(usage.splitRangeByWatermark({ start_ts: sealed + 60, end_ts: nowSec, watermark_hour: sealed }),
    { preagg: null, live: [{ start_ts: sealed + 60, end_ts: nowSec }] });
  assert.deepEqual(usage.splitRangeByWatermark({ start_ts: 10, end_ts: 20, watermark_hour: 0 }),
    { preagg: null, live: [{ start_ts: 10, end_ts: 20 }] });
});

let equivalenceDB;
let direct;
await t('materialised sealed hour + live open hour == full live scan (all 5 readers)', async () => {
  const DB = freshDB();
  await seedDimensions(DB, nowSec);
  await addLog(DB, { created_at: sealed + 100 });
  await addLog(DB, { created_at: sealed + 2000, quota: 75, user_id: 2, token_id: 0, channel_id: 0 });
  await addLog(DB, { created_at: sealed + 3000, type: 6, quota: -25 });
  await addLog(DB, { created_at: hour + 15 * 60, quota: 33 });  // now - 30 min
  await addLog(DB, { created_at: hour + 44 * 60, quota: 44 });
  direct = await snapshot(DB, WINDOW);                          // watermark == 0 => live only
  const tick = await preagg.materializeHour(DB, { nowSec });
  assert.equal(tick.completed, true, JSON.stringify(tick));
  assert.equal(tick.hour, sealed);
  assert.equal(await preagg.preaggWatermark(DB), sealed);
  const hybrid = await snapshot(DB, WINDOW);
  for (const kind of Object.keys(direct)) {
    assert.deepEqual(hybrid[kind], direct[kind], `${kind} differs:\n${JSON.stringify(hybrid[kind])}\n${JSON.stringify(direct[kind])}`);
  }
  equivalenceDB = DB;
});

await t('open-hour log (now-30min) is present via the live half', async () => {
  const rows = canonical('model', await preagg.quotaDataByModel(equivalenceDB, WINDOW, {}));
  const sum = rows.reduce((n, s) => n + JSON.parse(s).quota, 0);
  const expected = direct.model.reduce((n, s) => n + JSON.parse(s).quota, 0);
  assert.equal(sum, expected);
  assert.ok(rows.some((s) => JSON.parse(s).created_at === hour), 'open-hour bucket missing');
});

await t('repeated tick for the same hour leaves row counts and values unchanged', async () => {
  const DB = equivalenceDB;
  const before = await one(DB, 'SELECT COUNT(*) n FROM quota_data_hourly');
  const beforeFlow = await one(DB, 'SELECT COUNT(*) n FROM quota_data_flow');
  const values = await all(DB, 'SELECT * FROM quota_data_hourly ORDER BY model_name, user_id');
  const second = await preagg.materializeHour(DB, { nowSec });
  assert.equal(second.skipped, 'current');
  // Force a full rebuild of the very same hour: the stage is reset and every
  // log is replayed, so upsert idempotence is exercised, not merely skipped.
  await DB.prepare('UPDATE quota_preagg_state SET value = ? WHERE name = ?')
    .bind(String(sealed - HOUR), 'watermark').run();
  const rebuild = await preagg.materializeHour(DB, { nowSec });
  assert.equal(rebuild.completed, true);
  const after = await one(DB, 'SELECT COUNT(*) n FROM quota_data_hourly');
  const afterFlow = await one(DB, 'SELECT COUNT(*) n FROM quota_data_flow');
  const rebuilt = await all(DB, 'SELECT * FROM quota_data_hourly ORDER BY model_name, user_id');
  assert.deepEqual([after.n, afterFlow.n], [before.n, beforeFlow.n]);
  assert.deepEqual(rebuilt, values);
  assert.deepEqual(await snapshot(DB, WINDOW), direct);
});

await t('QUOTA_PREAGG_ENABLED=false reads the old write-time quota_data path', async () => {
  const DB = freshDB();
  await seedDimensions(DB, nowSec);
  const log = { created_at: sealed + 100, user_id: 1, token_id: 7, token_name: 'prod',
    model_name: 'gpt-4o-mini', type: 2, quota: 123, prompt_tokens: 10, completion_tokens: 5,
    cache_read_tokens: 2, cache_creation_tokens: 1, channel_id: 9, group_name: 'default' };
  await addLog(DB, log);
  await quotaData.upsertQuotaData(DB, quotaData.quotaEntryFromLog(log));
  const legacy = canonical('model', await quotaData.quotaDataByModel(DB, WINDOW));
  const off = canonical('model', await preagg.quotaDataByModel(DB, WINDOW, { QUOTA_PREAGG_ENABLED: 'false' }));
  assert.deepEqual(off, legacy);
  assert.equal(JSON.parse(off[0]).quota, 123);
  // A log not reflected in the write-time table appears only on the new path.
  await addLog(DB, { ...log, quota: 77, created_at: hour + 100 });
  const offAfter = canonical('model', await preagg.quotaDataByModel(DB, WINDOW, { QUOTA_PREAGG_ENABLED: 'false' }));
  const onAfter = canonical('model', await preagg.quotaDataByModel(DB, WINDOW, {}));
  assert.deepEqual(offAfter, legacy, 'kill switch must be a pure legacy read');
  assert.notDeepEqual(onAfter, legacy, 'enabled path must not depend on write-time rows');
});

await t('bounded tick keeps its cursor and resumes without losing rows', async () => {
  const DB = freshDB();
  await seedDimensions(DB, nowSec);
  for (let i = 0; i < 240; i++) await addLog(DB, { created_at: sealed + 10 + i, quota: i + 1 });
  const t0 = Date.now();
  const first = await preagg.materializeHour(DB, { nowSec, maxRows: 100, chunkRows: 50 });
  assert.equal(first.completed, false);
  assert.equal(first.rows, 100);
  assert.equal(await preagg.preaggWatermark(DB), 0, 'incomplete hour must stay live');
  let ticks = 1;
  let last = first;
  while (!last.completed && ticks < 6) {
    last = await preagg.materializeHour(DB, { nowSec, maxRows: 100, chunkRows: 50 });
    ticks++;
  }
  assert.equal(last.completed, true, 'hour must finish within 3 ticks');
  assert.equal(last.rows, 40);   // 100 + 100 + 40, three bounded ticks
  assert.equal(ticks, 3);
  assert.equal(await preagg.preaggWatermark(DB), sealed);
  const hourly = await one(DB, 'SELECT COUNT(*) n FROM quota_data_hourly');
  assert.equal(hourly.n, 1);  // one (model,user,channel,token,group) key
  const total = await one(DB, 'SELECT SUM(quota) q FROM quota_data_hourly');
  assert.equal(total.q, (240 * 241) / 2);
  console.log(`       tick stats: ${ticks} ticks, ${first.rows}+${last.rows} rows, ${Date.now() - t0}ms wall`);
});

await t('empty logs and empty windows are harmless', async () => {
  const DB = freshDB();
  await seedDimensions(DB, nowSec);
  const tick = await preagg.materializeHour(DB, { nowSec });
  assert.equal(tick.completed, true);
  assert.equal(tick.rows, 0);
  assert.equal(await preagg.preaggWatermark(DB), sealed);
  const empty = { start_ts: sealed - 10 * HOUR, end_ts: sealed - 9 * HOUR };
  for (const [kind, read] of Object.entries(READERS)) {
    assert.deepEqual(await read(DB, { ...empty, user_id: 1 }, {}), [], kind);
  }
  assert.deepEqual(await READERS.model(DB, { start_ts: 0, end_ts: 0 }, {}), []);
});

console.log(`\n== RESULT: ${passed} passed, ${failed} failed ==`);
process.exit(failed ? 1 : 0);
