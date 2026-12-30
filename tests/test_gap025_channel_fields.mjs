// GAP-025 · Channel model field parity — unit tests.
//
//   node tests/test_gap025_channel_fields.mjs
//
// Upstream baseline: QuantumNous/new-api @185e1e5 model/channel.go (Channel),
// controller/channel_authz.go (writable vs read-only fields), service/error.go
// (status-code mapping), model/channel.go updateChannelUsedQuota.
//
// Covers: schema.sql columns + idempotent migrate.py ALTERs, normalizeChannel
// payload validation, CHANNEL_UPDATABLE whitelist filtering, create/update/read
// round-trip, admin view masking, channel_info projection, and the shared
// used_quota accumulator. Router/audit wiring is checked by source assertions
// (handleChannel create/update already write admin_audit for every field set).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import {
  CHANNEL_EXTRA_COLUMNS, CHANNEL_EXTRA_UPDATABLE, CHANNEL_EXTRA_READ_ONLY,
  normalizeChannelExtras, channelExtraView, channelInfoFromRow,
  parseJsonObjectColumn, addChannelUsedQuota,
} from '../src/channel_gap025.js';
import {
  createChannel, getChannelById, updateChannel, recordChannelTest, listChannels,
} from '../src/db.js';

const root = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const schema = read('schema.sql');
const migrations = read('scripts/migrate.py');
const dbSource = read('src/db.js');
const indexSource = read('src/index.js');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

// DDL straight from schema.sql, so a column removed from the schema breaks
// these tests instead of silently passing with a hand-made fixture.
const channelDDL = (() => {
  const m = schema.match(/CREATE TABLE IF NOT EXISTS channels \(([\s\S]*?)\n\);/);
  assert.ok(m, 'channels CREATE TABLE missing from schema.sql');
  return `CREATE TABLE channels (${m[1]}\n);`;
})();

function freshDB() {
  const DB = createFakeD1();
  DB._exec(channelDDL);
  DB._exec('CREATE INDEX IF NOT EXISTS idx_channels_tag ON channels(tag)');
  return DB;
}

const baseWrite = {
  name: 'gap025', type: 1, key: 'sk-test', base_url: 'https://up.example',
  models: 'gpt-4o-mini', group_name: 'default', weight: 0, priority: 0,
  status: 1, model_mapping: '', remark: 'parity',
};

console.log('== upstream Channel field declarations ==');
t('all 13 GAP-025 columns are in schema.sql and migrate.py', () => {
  const expected = [
    'tag', 'setting', 'settings', 'other', 'auto_ban', 'status_code_mapping',
    'param_override', 'header_override', 'other_info', 'channel_info',
    'used_quota', 'openai_organization', 'test_time',
  ];
  const channelBlock = schema.match(/CREATE TABLE IF NOT EXISTS channels \(([\s\S]*?)\n\);/)[1];
  for (const col of expected) {
    assert.match(channelBlock, new RegExp(`\\b${col}\\s+`), `schema.sql: ${col}`);
    assert.match(migrations, new RegExp(`\\('channels', '${col}',`), `migrate.py: ${col}`);
    assert.ok(CHANNEL_EXTRA_COLUMNS[col], `module: ${col}`);
  }
  // idx_channels_tag is created by migrate.py AFTER backfilling channels.tag.
  // schema.sql must NOT create it: it runs before migrate.py, and on a
  // pre-existing DB channels has no tag column yet, so the index statement
  // would fail the deploy with "no such column: tag" (2026-12-07 D1 drift
  // fix; same pattern as the v1.18.1 idx_logs_channel removal).
  assert.match(migrations, /idx_channels_tag ON channels\(tag\)/);
  assert.doesNotMatch(schema, /CREATE INDEX IF NOT EXISTS idx_channels_tag ON channels\(tag\)/);
});

t('queue order: tag/setting before auto_ban/status_code_mapping before the rest', () => {
  const order = Object.keys(CHANNEL_EXTRA_COLUMNS);
  const at = (c) => order.indexOf(c);
  assert.ok(at('tag') < at('setting') && at('setting') < at('auto_ban'));
  assert.ok(at('auto_ban') < at('status_code_mapping'));
  assert.ok(at('status_code_mapping') < at('used_quota'));
  const migrationOrder = [...migrations.matchAll(/\('channels', '([a-z_]+)',/g)].map((m) => m[1]);
  for (const c of order) assert.ok(migrationOrder.includes(c), `migration order missing ${c}`);
});

console.log('== normalizeChannelExtras (admin write validation) ==');
t('create payload serialises every GAP-025 field', () => {
  const { value, error } = normalizeChannelExtras({
    ...baseWrite,
    tag: 'tag-a',
    setting: { proxy: 'https://proxy.example:8080', force_format: true },
    settings: { azure_responses_version: '2024-06-01' },
    other: '2024-06-01',
    auto_ban: true,
    status_code_mapping: { 429: 200, '503': '502' },
    param_override: { temperature: 0.2 },
    header_override: { 'X-Test': 'yes' },
    other_info: { status_reason: 'upstream_429' },
    channel_info: { is_multi_key: false, multi_key_mode: 'random' },
    openai_organization: ' org-1 ',
    used_quota: 999999, test_time: 999999,
  });
  assert.equal(error, undefined);
  assert.equal(value.tag, 'tag-a');
  assert.deepEqual(JSON.parse(value.setting), { proxy: 'https://proxy.example:8080', force_format: true });
  assert.deepEqual(JSON.parse(value.settings), { azure_responses_version: '2024-06-01' });
  assert.equal(value.other, '2024-06-01');
  assert.equal(value.auto_ban, 1);
  assert.deepEqual(JSON.parse(value.status_code_mapping), { 429: 200, '503': '502' });
  assert.deepEqual(JSON.parse(value.param_override), { temperature: 0.2 });
  assert.deepEqual(JSON.parse(value.header_override), { 'X-Test': 'yes' });
  assert.equal(value.used_quota, undefined, 'read-only field must be dropped');
  assert.equal(value.test_time, undefined, 'read-only field must be dropped');
  assert.equal(value.openai_organization, 'org-1');
});

t('partial patch only includes fields present in the body', () => {
  const { value } = normalizeChannelExtras({ tag: 'new-tag', auto_ban: false }, { partial: true });
  assert.deepEqual(value, { tag: 'new-tag', auto_ban: 0 });
});

t('malformed JSON / bad proxy / invalid mapping are rejected', () => {
  assert.ok(normalizeChannelExtras({ status_code_mapping: '{bad' }).error);
  assert.ok(normalizeChannelExtras({ status_code_mapping: { 429: 'oops' } }).error);
  assert.ok(normalizeChannelExtras({ param_override: [1, 2] }).error);
  assert.ok(normalizeChannelExtras({ setting: { proxy: 'ftp://x' } }).error);
  assert.ok(normalizeChannelExtras({ setting: { http_protocol: 'http3' } }).error);
  assert.ok(normalizeChannelExtras({ auto_ban: 7 }).error);
  assert.ok(normalizeChannelExtras({ tag: 'x'.repeat(129) }).error);
});

t('defaults match upstream (nil pointer semantics made non-null)', () => {
  const { value } = normalizeChannelExtras({});
  assert.equal(value.tag, '');
  assert.equal(value.setting, '{}');
  assert.equal(value.settings, '{}');
  assert.equal(value.other, '');
  assert.equal(value.auto_ban, 1);
  assert.equal(value.status_code_mapping, '');
  assert.equal(value.other_info, '');
  assert.equal(value.channel_info, '{}');
  assert.equal(value.openai_organization, '');
});

console.log('== admin view / ChannelInfo projection ==');
t('view parses JSON and masks proxy credentials', () => {
  const view = channelExtraView({
    tag: 'view-tag',
    setting: '{"proxy":"http://user:secret@proxy:8080"}',
    settings: '{"aws_key_type":"ak_sk"}',
    other: '2024-06-01',
    status_code_mapping: '{"429":200}',
    header_override: '{"X-Test":"yes"}',
    auto_ban: 1, used_quota: 42, test_time: 10,
  });
  assert.equal(view.tag, 'view-tag');
  assert.match(view.setting.proxy, /\*\*\*/);
  assert.doesNotMatch(JSON.stringify(view), /secret/);
  assert.deepEqual(view.status_code_mapping, { 429: 200 });
  assert.deepEqual(view.header_override, { 'X-Test': 'yes' });
  assert.equal(view.used_quota, 42);
  assert.equal(view.test_time, 10);
});

t('channel_info: stored object wins, otherwise project from multi-key pool', () => {
  const pool = {
    isMulti: true, count: 2, mode: 'polling', pollingIndex: 1,
    statusMap: { 0: { status: 2, reason: '401', time: 100 }, 1: 1 },
  };
  const projected = channelInfoFromRow({ multi_key_polling_index: 1 }, pool);
  assert.equal(projected.is_multi_key, true);
  assert.equal(projected.multi_key_size, 2);
  assert.deepEqual(projected.multi_key_status_list, { 0: 2 });
  assert.equal(projected.multi_key_mode, 'polling');
  const stored = { is_multi_key: true, multi_key_size: 9 };
  assert.deepEqual(channelInfoFromRow({ channel_info: JSON.stringify(stored) }, pool), stored);
  assert.deepEqual(parseJsonObjectColumn('{bad').value, {});
});

console.log('== D1 round trip + whitelist filtering ==');
await ta('create → update → read-back keeps every new field and data types', async () => {
  const DB = freshDB();
  const { value } = normalizeChannelExtras({ ...baseWrite, tag: 'round', auto_ban: 0,
    status_code_mapping: { 429: 200 }, param_override: { stream: true },
    other_info: { status_reason: 'x' }, openai_organization: 'org-2' });
  const created = await createChannel(DB, { ...baseWrite, ...value });
  const row = await getChannelById(DB, created.id);
  assert.equal(row.tag, 'round');
  assert.equal(row.auto_ban, 0);
  assert.deepEqual(JSON.parse(row.status_code_mapping), { 429: 200 });
  assert.deepEqual(JSON.parse(row.param_override), { stream: true });
  assert.equal(row.openai_organization, 'org-2');
  assert.equal(row.used_quota, 0);
  assert.equal(row.test_time, 0);
  const patch = normalizeChannelExtras({ tag: 'round-2', setting: { force_format: true },
    header_override: { 'X-A': 'b' }, channel_info: { is_multi_key: true } }, { partial: true }).value;
  await updateChannel(DB, created.id, patch);
  const updated = await getChannelById(DB, created.id);
  assert.equal(updated.tag, 'round-2');
  assert.deepEqual(JSON.parse(updated.setting), { force_format: true });
  assert.deepEqual(JSON.parse(updated.header_override), { 'X-A': 'b' });
  assert.deepEqual(JSON.parse(updated.channel_info), { is_multi_key: true });
  // Existing fields must survive a GAP-025 patch unchanged.
  assert.equal(updated.name, 'gap025');
  assert.equal(updated.key, 'sk-test');
});

await ta('CHANNEL_UPDATABLE filters read-only accounting fields', async () => {
  const DB = freshDB();
  const created = await createChannel(DB, baseWrite);
  for (const c of CHANNEL_EXTRA_UPDATABLE) assert.ok(dbSource.includes(`'${c}'`), `db.js whitelist: ${c}`);
  for (const c of CHANNEL_EXTRA_READ_ONLY) {
    assert.ok(!CHANNEL_EXTRA_UPDATABLE.includes(c), `${c} must not be admin-writable`);
  }
  await updateChannel(DB, created.id, { tag: 'kept', used_quota: 12345, test_time: 999 });
  const row = await getChannelById(DB, created.id);
  assert.equal(row.tag, 'kept');
  assert.equal(row.used_quota, 0, 'used_quota ignored by updateChannel');
  assert.equal(row.test_time, 0, 'test_time ignored by updateChannel');
});

await ta('listChannels still filters legacy columns after adding the fields', async () => {
  const DB = freshDB();
  await createChannel(DB, { ...baseWrite, name: 'alpha', models: 'gpt-4o' });
  await createChannel(DB, { ...baseWrite, name: 'beta', models: 'claude' });
  const all = await listChannels(DB, { page: 1, page_size: 10 });
  assert.equal(all.total, 2);
  assert.ok(all.items[0].tag !== undefined && 'used_quota' in all.items[0]);
  const filtered = await listChannels(DB, { keyword: 'beta' });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].name, 'beta');
});

await ta('recordChannelTest writes both tested_at and test_time', async () => {
  const DB = freshDB();
  const created = await createChannel(DB, baseWrite);
  await recordChannelTest(DB, created.id, { testedAt: 1234, responseTime: 20, testModel: 'gpt-4o-mini' });
  const row = await getChannelById(DB, created.id);
  assert.equal(row.tested_at, 1234);
  assert.equal(row.test_time, 1234);
});

console.log('== migration: legacy row survives, re-run is a no-op ==');
await ta('add columns idempotently without losing existing data', async () => {
  const DB = createFakeD1();
  DB._exec(`CREATE TABLE channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, type INTEGER NOT NULL DEFAULT 1,
    key TEXT NOT NULL DEFAULT '', base_url TEXT NOT NULL DEFAULT '',
    models TEXT NOT NULL DEFAULT '', group_name TEXT NOT NULL DEFAULT 'default',
    weight INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 0,
    status INTEGER NOT NULL DEFAULT 1, model_mapping TEXT NOT NULL DEFAULT '',
    remark TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  DB._exec("INSERT INTO channels (id, name, key, models, created_at, updated_at) VALUES (7, 'legacy', 'sk-legacy', 'gpt-4o-mini', 10, 10)");
  const entries = [...migrations.matchAll(/^\s*\('channels', '([a-z_]+)', (['"])(.*?)\2\),\s*$/gm)]
    .filter((m) => CHANNEL_EXTRA_COLUMNS[m[1]])
    .map((m) => [m[1], m[3]]);
  assert.equal(entries.length, Object.keys(CHANNEL_EXTRA_COLUMNS).length);
  const cols = async () => (await DB.prepare("SELECT name FROM pragma_table_info('channels')").all())
    .results.map((r) => r.name);
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const [column, ddl] of entries) {
      if (!(await cols()).includes(column)) DB._exec(`ALTER TABLE channels ADD COLUMN ${ddl}`);
    }
  }
  const after = await cols();
  for (const column of Object.keys(CHANNEL_EXTRA_COLUMNS)) {
    assert.equal(after.filter((c) => c === column).length, 1, `${column} added exactly once`);
  }
  const row = await DB.prepare('SELECT * FROM channels WHERE id = ?').bind(7).first();
  assert.equal(row.name, 'legacy');
  assert.equal(row.key, 'sk-legacy');
  assert.equal(row.models, 'gpt-4o-mini');
  assert.equal(row.setting, '{}');
  assert.equal(row.used_quota, 0);
});

console.log('== used_quota shared accumulator ==');
await ta('addChannelUsedQuota is atomic, accumulates, and tolerates old schemas', async () => {
  const DB = freshDB();
  const created = await createChannel(DB, baseWrite);
  assert.equal(await addChannelUsedQuota(DB, created.id, 500), true);
  assert.equal(await addChannelUsedQuota(DB, created.id, 250), true);
  let row = await getChannelById(DB, created.id);
  assert.equal(row.used_quota, 750);
  assert.equal(await addChannelUsedQuota(DB, 99999, 10), false);
  assert.equal(await addChannelUsedQuota(DB, created.id, -5), false);
  row = await getChannelById(DB, created.id);
  assert.equal(row.used_quota, 750, 'invalid deltas do nothing');
  const legacy = createFakeD1();
  legacy._exec('CREATE TABLE channels (id INTEGER PRIMARY KEY)');
  legacy._exec('INSERT INTO channels (id) VALUES (1)');
  assert.equal(await addChannelUsedQuota(legacy, 1, 10), false, 'pre-migration DB tolerated');
});

console.log('== router + audit wiring (source assertions) ==');
t('normalizeChannel delegates to GAP-025 and channelView exposes the fields', () => {
  assert.match(indexSource, /channelGap025\.normalizeChannelExtras\(body, \{ partial \}\)/);
  assert.match(indexSource, /channelGap025\.channelExtraView\(c\)/);
  assert.match(indexSource, /channelGap025\.channelInfoFromRow\(c, pool\)/);
});
t('channel create/update are admin-only and write admin_audit with field names only', () => {
  const create = indexSource.slice(indexSource.indexOf("action: 'channel_create'") - 400, indexSource.indexOf("action: 'channel_create'") + 200);
  const update = indexSource.slice(indexSource.indexOf("action: 'channel_update'") - 400, indexSource.indexOf("action: 'channel_update'") + 200);
  for (const block of [create, update]) {
    assert.match(block, /db\.addAdminAudit/);
    assert.match(block, /operator_role: user\.role/);
    assert.match(block, /fields=|name=/);
  }
  assert.doesNotMatch(create + update, /detail:.*(setting|header_override|other_info):/);
});
t('violation fee uses the shared accumulator instead of an inline UPDATE', () => {
  assert.match(read('src/violation_fee.js'), /addChannelUsedQuota\(DB, channelId, feeQuota\)/);
  assert.doesNotMatch(read('src/violation_fee.js'), /UPDATE channels SET used_quota/);
});

console.log(`\n== GAP-025: ${pass} passed, ${fail} failed ==`);
if (fail) process.exitCode = 1;
