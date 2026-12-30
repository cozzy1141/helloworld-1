// GAP-031 acceptance — upstream model/log.go field extension.
//   node tests/test_gap031_log_fields.mjs
//
// Covers: schema.sql + migrate.py columns, two-pass migration, all four fields
// on streaming and non-streaming addLog paths, query/read projections, and
// legacy rows that predate the columns.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { createRealtimeSessionRegistry, handleRealtimeUpgrade } from '../src/realtime_ws.js';
import {
  LOG_EXTENDED_DDL, elapsedSeconds, logExtraFields, logView,
  normalizeOther, streamBoolean,
} from '../src/log_fields.js';
import { addLog, exportLogsPage, listAllLogs, listLogs, listLogsByToken } from '../src/db.js';
import { exportLine } from '../src/log_export.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}

const LEGACY_LOGS = `
CREATE TABLE logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  token_id INTEGER,
  token_name TEXT NOT NULL DEFAULT '',
  model_name TEXT NOT NULL DEFAULT '',
  type INTEGER NOT NULL DEFAULT 2,
  content TEXT NOT NULL DEFAULT '',
  quota INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  group_name TEXT NOT NULL DEFAULT 'default',
  channel_id INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  request_id TEXT NOT NULL DEFAULT '',
  upstream_request_id TEXT NOT NULL DEFAULT ''
)`;

// Pull the real migration entries out of migrate.py so this test cannot pass
// with a hand-written copy that diverges from the deployed migration.
function migrationColumns() {
  const py = read('scripts/migrate.py');
  const found = [];
  for (const m of py.matchAll(/\('logs', '([a-z_]+)',\s*(?:"([^"]+)"|'([^']*)')\),/g)) {
    if (Object.hasOwn(LOG_EXTENDED_DDL, m[1])) found.push([m[1], m[2] ?? m[3]]);
  }
  return found;
}

async function applyMigration(DB) {
  for (const [column, ddl] of migrationColumns()) {
    const cols = (await DB.prepare("SELECT name FROM pragma_table_info('logs')").all()).results.map((r) => r.name);
    if (cols.includes(column)) continue;
    DB._exec(`ALTER TABLE logs ADD COLUMN ${ddl}`);
  }
}

async function freshDb() {
  const DB = createFakeD1();
  DB._exec(LEGACY_LOGS);
  DB._exec(`CREATE TABLE users (
    id INTEGER PRIMARY KEY, username TEXT NOT NULL DEFAULT '', role INTEGER NOT NULL DEFAULT 1
  )`);
  DB._exec("INSERT INTO users (id, username) VALUES (1, 'alice'), (2, 'bob')");
  // One row written before the migration: it must keep its values and acquire
  // upstream's defaults for the four new columns.
  DB._exec(`INSERT INTO logs (user_id, token_id, model_name, type, content, quota, created_at)
            VALUES (1, NULL, 'legacy-model', 2, 'old row', 12, 1700000000)`);
  await applyMigration(DB);
  return DB;
}

const requestWithIp = (ip = '192.0.2.10') => new Request('https://example.test/v1/chat/completions', {
  headers: { 'cf-connecting-ip': ip },
});
const optInUser = { id: 1, setting: JSON.stringify({ record_ip_log: true }) };
const optOutUser = { id: 2, setting: '{}' };

console.log('== schema + migration ==');

await t('schema.sql declares all four columns with legacy-safe defaults', () => {
  const schema = read('schema.sql');
  const logs = /CREATE TABLE IF NOT EXISTS logs \(([\s\S]*?)\n\);/.exec(schema)?.[1] || '';
  for (const [column, ddl] of Object.entries(LOG_EXTENDED_DDL)) {
    assert.match(logs, new RegExp(`\\b${column}\\b`), `${column} missing from logs table`);
    assert.ok(ddl.includes('DEFAULT'), `${column} has no default`);
  }
  assert.match(schema, /use_time\s+INTEGER NOT NULL DEFAULT 0/);
  assert.match(schema, /is_stream\s+INTEGER NOT NULL DEFAULT 0/);
});

await t('migrate.py contains one guarded ALTER per new column', () => {
  const rows = migrationColumns();
  assert.deepEqual(rows.map(([name]) => name), ['use_time', 'is_stream', 'ip', 'other']);
  for (const [name, ddl] of rows) assert.equal(ddl, LOG_EXTENDED_DDL[name]);
  assert.match(read('scripts/migrate.py'), /idx_logs_ip ON logs\(ip\)/);
});

await t('migration is idempotent and leaves legacy rows readable', async () => {
  const DB = await freshDb();
  await applyMigration(DB); // second pass must be a no-op, not an ALTER error
  const row = await DB.prepare('SELECT * FROM logs WHERE id = 1').first();
  assert.equal(row.content, 'old row');
  assert.equal(row.quota, 12);
  assert.equal(row.use_time, 0);
  assert.equal(row.is_stream, 0);
  assert.equal(row.ip, '');
  assert.equal(row.other, '{}');
});

console.log('== write path ==');

await t('elapsed seconds match upstream Unix-second delta', () => {
  assert.equal(elapsedSeconds(1000, 1007), 7);
  assert.equal(elapsedSeconds(1007, 1000), 0);
  assert.equal(elapsedSeconds(undefined, 1000), 0);
  assert.equal(elapsedSeconds('bad'), 0);
});

await t('db.addLog supplies upstream defaults when a caller omits GAP-031 fields', async () => {
  const DB = await freshDb();
  await addLog(DB, { user_id: 1, model_name: 'defaulted', type: 2, quota: 1, created_at: 1700000001 });
  const row = (await listLogs(DB, 1)).items.find((r) => r.model_name === 'defaulted');
  assert.equal(row.use_time, 0);
  assert.equal(row.is_stream, 0);
  assert.equal(row.ip, '');
  assert.equal(row.other, '{}');
});

await t('other is always a bounded JSON object', () => {
  assert.equal(normalizeOther(undefined), '{}');
  assert.equal(normalizeOther('not json'), '{}');
  assert.equal(normalizeOther('[1,2]'), '{}');
  assert.equal(normalizeOther({ cache_tokens: 7 }), '{"cache_tokens":7}');
  assert.equal(normalizeOther({ big: 'x'.repeat(9000) }), '{}');
  assert.equal(streamBoolean(1), true);
  assert.equal(streamBoolean(0), false);
});

await t('streaming consume log writes all four fields (fake fixture IP)', async () => {
  const DB = await freshDb();
  await addLog(DB, {
    user_id: 1, token_name: 'k', model_name: 'gpt-4o', type: 2, quota: 10,
    ...logExtraFields({
      request: requestWithIp('192.0.2.10'), user: optInUser,
      startedAt: 1000, now: 1007, isStream: true, other: { cache_tokens: 7 },
    }),
  });
  const row = (await listLogs(DB, 1)).items.find((r) => r.model_name === 'gpt-4o');
  assert.equal(row.use_time, 7);
  assert.equal(row.is_stream, 1);
  assert.equal(row.ip, '192.0.2.10');
  assert.deepEqual(JSON.parse(row.other), { cache_tokens: 7 });
});

await t('non-streaming consume log writes all four fields', async () => {
  const DB = await freshDb();
  await addLog(DB, {
    user_id: 2, token_name: 'k2', model_name: 'emb-model', type: 2, quota: 4,
    ...logExtraFields({
      request: requestWithIp('192.0.2.44'), user: optOutUser,
      startedAt: 2000, now: 2002, isStream: false, other: {},
    }),
  });
  const row = (await listLogs(DB, 2)).items[0];
  assert.equal(row.use_time, 2);
  assert.equal(row.is_stream, 0);
  // Upstream privacy gate: no record_ip_log opt-in => ip stays empty.
  assert.equal(row.ip, '');
  assert.deepEqual(JSON.parse(row.other), {});
});

await t('every addLog call site builds the four fields', () => {
  // Scan every module in src, including newly landed GAP modules (the old
  // hard-coded 4-file list let src/realtime_ws.js slip through the audit).
  const walk = (dir) => readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory() ? walk(`${dir}/${entry.name}`)
      : entry.name.endsWith('.js') ? [`${dir}/${entry.name}`] : []);
  for (const name of walk('src')) {
    if (name === 'src/db.js' || name === 'src/log_fields.js') continue;
    const lines = read(name).split('\n');
    lines.forEach((line, i) => {
      // Skip the svc.addLog alias definitions in realtime_ws.js/responses_ws.js.
      if (!/(?:db|svc)\.addLog\(|(?<![\w.])addLog\(/.test(line)) return;
      if (/=> (?:db|svc)\.addLog\(|export async function addLog/.test(line)) return;
      const window = lines.slice(i, i + 25).join('\n');
      assert.match(window, /logExtraFields\(/, `${name}:${i + 1} does not write GAP-031 fields`);
    });
  }
  const index = read('src/index.js');
  assert.equal((index.match(/isStream: body\.stream === true/g) || []).length, 2);
  assert.match(index, /isStream: parsed\.stream === true/);
  assert.match(index, /isStream: !compact && body\.stream === true/);
  assert.match(read('src/relay/pipeline.js'), /isStream: body\?\.stream === true/);
  assert.match(read('src/realtime_ws.js'), /isStream: true/);
});

console.log('== streaming call sites ==');

// The realtime WebSocket relay is a bill() call site that was added after the
// first GAP-031 pass. Drive a complete session with in-process mock sockets
// (no network / D1) and assert what its addLog() actually receives.
class Gap031Socket {
  constructor() { this.listeners = new Map(); this.sent = []; }
  accept() {}
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  emit(type, event = {}) { for (const fn of [...(this.listeners.get(type) || [])]) fn(event); }
  send(value) { this.sent.push(String(value)); }
  close() { this.emit('close', { code: 1000, reason: 'test' }); }
}

await t('realtime WebSocket bill writes all four fields (fake fixture IP)', async () => {
  const logs = [];
  const services = {
    selectChannel: async () => ({ id: 7, name: 'rt', type: 1, base_url: 'https://upstream.test', model_mapping: '' }),
    channelKeyForRelay: async () => ({ ok: true, key: 'k', isMulti: false, index: 0 }),
    reserveForRelay: async () => ({ ok: true, reserved: 10 }),
    settleForRelay: async () => {},
    releaseForRelay: async () => {},
    addLog: async (...args) => { logs.push(args); },
    computeQuota: () => ({ quota: 5, usage: {} }),
    isKnownModel: () => true,
    tokenAllowsModel: () => true,
  };
  const [client, server] = [new Gap031Socket(), new Gap031Socket()];
  const upstream = new Gap031Socket();
  const registry = createRealtimeSessionRegistry();
  const request = new Request('https://example.test/v1/realtime?model=gpt-4o-realtime', {
    headers: { 'cf-connecting-ip': '192.0.2.77' },
  });
  await handleRealtimeUpgrade(request, { DB: {} }, {}, {
    pairFactory: () => [client, server],
    connectUpstream: async () => upstream,
    makeResponse: (ws) => Object.assign(new Response(null, { status: 200 }), { webSocket: ws }),
    registry, services,
    requestId: '20261129040000000000abc12345deadbeef',
    headers: {},
    token: { id: 3, name: 'rt-key', model_limits: '' },
    user: optInUser,
    pricingCfg: {},
    groupCtx: { group: 'default', ratio: 1 },
  });
  upstream.emit('message', { data: JSON.stringify({ type: 'response.done', response: { usage: {
    total_tokens: 10, input_tokens: 4, output_tokens: 6,
  } } }) });
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(logs.length, 1, 'realtime billing must write exactly one consume log');
  const fields = logExtraFields({ request, user: optInUser, isStream: true });
  for (const key of ['use_time', 'is_stream', 'ip', 'other']) {
    assert.ok(Object.hasOwn(logs[0][1], key), `realtime log is missing ${key}`);
  }
  assert.equal(logs[0][1].is_stream, fields.is_stream);
  assert.equal(logs[0][1].ip, '192.0.2.77');
  assert.equal(JSON.parse(logs[0][1].other).protocol, 'realtime');
  assert.ok(Number.isFinite(Number(logs[0][1].use_time)));
});

console.log('== read / query path ==');

await t('all log query surfaces expose the new fields', async () => {
  const DB = await freshDb();
  await addLog(DB, {
    user_id: 1, token_id: 3, token_name: 'k', model_name: 'gpt-4o', type: 2, quota: 10,
    ...logExtraFields({
      request: requestWithIp('192.0.2.10'), user: optInUser,
      startedAt: 3000, now: 3005, isStream: true, other: { pipeline: 'v2' },
    }),
  });
  const self = (await listLogs(DB, 1)).items.find((r) => r.model_name === 'gpt-4o');
  const admin = (await listAllLogs(DB, {})).items.find((r) => r.model_name === 'gpt-4o');
  const byToken = (await listLogsByToken(DB, 3)).find((r) => r.model_name === 'gpt-4o');
  const exported = (await exportLogsPage(DB, {}, { userId: 1 })).find((r) => r.model_name === 'gpt-4o');
  for (const row of [self, admin, byToken, exported]) {
    assert.ok(row, 'query surface did not return the inserted log');
    assert.equal(row.use_time, 5);
    assert.equal(row.is_stream, 1);
    assert.equal(row.ip, '192.0.2.10');
    assert.deepEqual(JSON.parse(row.other), { pipeline: 'v2' });
  }
  const line = JSON.parse(exportLine(exported));
  assert.equal(line.use_time, 5);
  assert.equal(line.is_stream, true);
  assert.equal(line.ip, '192.0.2.10');
  assert.deepEqual(JSON.parse(line.other), { pipeline: 'v2' });
});

await t('legacy rows without the columns do not break read-side projection', () => {
  const legacy = { id: 1, model_name: 'm', content: 'old', channel_id: 2 };
  const view = logView(legacy);
  assert.equal(view.use_time, 0);
  assert.equal(view.is_stream, false);
  assert.equal(view.ip, '');
  assert.equal(view.other, '{}');
  assert.equal(view.channel_id, 2);
  assert.equal(logView(null), null);
  const line = JSON.parse(exportLine(legacy));
  assert.equal(line.use_time, 0);
  assert.equal(line.is_stream, false);
  assert.equal(line.ip, '');
  assert.equal(line.other, '{}');
});

console.log(`\nGAP-031 unit: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
