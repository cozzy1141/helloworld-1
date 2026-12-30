// Unit tests for src/gap032.js (GAP-032 task/audit/affinity query surface).
// `node tests/test_gap032.mjs`.
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import {
  pageFromUrl, firstHttpUrl, taskRowToDto, listUserTasks, listAllTasks,
  listAuditForUser, affinityUsageCacheKey, getAffinityUsageStats,
  emptyAffinityUsageStats, dashboardArtifacts,
} from '../src/gap032.js';
import { ensureTaskSchema, insertTask } from '../src/tasks/store.js';

let pass = 0, fail = 0;
function t(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { pass++; console.log('  ok  - ' + name); })
    .catch((e) => { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); });
}

const NOW = 1_800_000_000;

function seed(DB) {
  DB._exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL, password_hash TEXT NOT NULL DEFAULT '',
      role INTEGER NOT NULL DEFAULT 1, status INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE admin_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, operator_id INTEGER NOT NULL,
      operator_role INTEGER NOT NULL, action TEXT NOT NULL, target_id INTEGER,
      detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
    );
    INSERT INTO users (id, username) VALUES (1, 'admin'), (2, 'demo');
  `);
  DB._exec(`
    INSERT INTO admin_audit (operator_id, operator_role, action, target_id, detail, created_at)
    VALUES (1, 10, 'user.update', 2, 'role=1', ${NOW - 10}),
           (2, 1, 'access_token.create', NULL, 'name=cli', ${NOW - 5});
  `);
}

async function taskRows(DB) {
  await ensureTaskSchema(DB);
  await insertTask(DB, {
    task_id: 'task_a', platform: 'sora', action: 'generate', user_id: 2,
    group_name: 'default', channel_id: 7, model_name: 'sora-2', quota: 1000, now: NOW - 100,
  });
  await insertTask(DB, {
    task_id: 'task_b', platform: 'suno', action: 'MUSIC', user_id: 2,
    group_name: 'vip', channel_id: 8, model_name: 'suno', quota: 2000, now: NOW - 50,
  });
  await insertTask(DB, {
    task_id: 'task_c', platform: 'sora', action: 'generate', user_id: 1,
    group_name: 'default', channel_id: 7, model_name: 'sora-2', quota: 500, now: NOW - 20,
  });
  await DB.prepare("UPDATE task SET status = 'SUCCESS', submit_time = ?, finish_time = ?, progress = 100, data = ? WHERE task_id = 'task_a'")
    .bind(NOW - 90, NOW - 60, JSON.stringify({ data: [{ url: 'https://cdn.example/a.mp4' }] })).run();
  await DB.prepare("UPDATE task SET status = 'FAILURE', fail_reason = 'upstream 500', submit_time = ? WHERE task_id = 'task_b'")
    .bind(NOW - 40).run();
  await DB.prepare('UPDATE task SET status = ?, submit_time = ? WHERE task_id = ?')
    .bind('SUCCESS', NOW - 10, 'task_c').run();
  await DB.prepare(
    `INSERT INTO task_artifact (artifact_id, task_id, user_id, kind, content_type, filename, url, auth_required, inline_data, size_bytes, created_at)
     VALUES ('art_1', 'task_a', 2, 'video', 'video/mp4', 'a.mp4', '', 0, '', 12, ?)`
  ).bind(NOW).run();
}

function fakeKV(entries = {}) {
  return {
    async get(key, type) {
      const value = Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : null;
      if (value !== null && type === 'json' && typeof value === 'string') return JSON.parse(value);
      return value;
    },
  };
}

console.log('== pageFromUrl (upstream GetPageQuery) ==');
await t('p + page_size', () => {
  const p = pageFromUrl(new URL('http://x/?p=3&page_size=7'));
  assert.deepEqual(p, { page: 3, page_size: 7 });
});
await t('ps/size fallbacks and cap', () => {
  assert.equal(pageFromUrl(new URL('http://x/?ps=4')).page_size, 4);
  assert.equal(pageFromUrl(new URL('http://x/?size=999')).page_size, 100);
  assert.equal(pageFromUrl(new URL('http://x/')).page, 1);
});

console.log('== firstHttpUrl / taskRowToDto ==');
await t('firstHttpUrl finds nested result url', () => {
  assert.equal(firstHttpUrl({ data: [{ url: 'https://cdn.example/v.mp4' }] }), 'https://cdn.example/v.mp4');
  assert.equal(firstHttpUrl({ result: { output_url: 'http://x/y' } }), 'http://x/y');
  assert.equal(firstHttpUrl({ nothing: true }), '');
});
await t('taskRowToDto success fields', () => {
  const dto = taskRowToDto({
    id: 1, created_at: NOW, updated_at: NOW, task_id: 'task_a', platform: 'sora',
    user_id: 2, group_name: 'default', channel_id: 7, quota: 1000, action: 'generate',
    status: 'SUCCESS', fail_reason: '', submit_time: NOW - 9, start_time: NOW - 8,
    finish_time: NOW - 7, progress: 100,
    properties: '{"prompt":"hi"}', data: '{"data":[{"url":"https://cdn.example/a.mp4"}]}',
  });
  assert.equal(dto.group, 'default');
  assert.equal(dto.progress, '100');
  assert.equal(dto.result_url, 'https://cdn.example/a.mp4');
  assert.deepEqual(dto.properties, { prompt: 'hi' });
  assert.equal(dto.data, null);
  assert.equal(dto.username, undefined);
});
await t('taskRowToDto failure has no result_url', () => {
  const dto = taskRowToDto({ status: 'FAILURE', data: '{"url":"https://x/y"}' });
  assert.equal(dto.result_url, undefined);
  assert.equal(dto.data, null);
});

console.log('== task queries ==');
const DB = createFakeD1();
seed(DB);
await taskRows(DB);

await t('listUserTasks scopes to owner', async () => {
  const r = await listUserTasks(DB, 2, { page: 1, page_size: 10, query: {} });
  assert.equal(r.total, 2);
  assert.deepEqual(r.rows.map((x) => x.task_id), ['task_b', 'task_a']);
});
await t('listUserTasks filters platform/status/time', async () => {
  const r = await listUserTasks(DB, 2, {
    page: 1, page_size: 10,
    query: { platform: 'sora', status: 'SUCCESS', start_timestamp: String(NOW - 200) },
  });
  assert.equal(r.total, 1);
  assert.equal(r.rows[0].task_id, 'task_a');
});
await t('listUserTasks paginates', async () => {
  const r = await listUserTasks(DB, 2, { page: 2, page_size: 1, query: {} });
  assert.equal(r.total, 2);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].task_id, 'task_a');
});
await t('listAllTasks joins username and filters channel', async () => {
  const r = await listAllTasks(DB, { page: 1, page_size: 10, query: { channel_id: '7' } });
  assert.equal(r.total, 2);
  assert.deepEqual(r.rows.map((x) => x.username).sort(), ['admin', 'demo']);
  const dto = taskRowToDto(r.rows[0], { withUser: true });
  assert.ok(dto.username);
});
await t('listAllTasks task_id filter', async () => {
  const r = await listAllTasks(DB, { page: 1, page_size: 10, query: { task_id: 'task_c' } });
  assert.equal(r.total, 1);
  assert.equal(r.rows[0].user_id, 1);
});

console.log('== audit self ==');
await t('listAuditForUser returns only own operator rows', async () => {
  const r = await listAuditForUser(DB, 1, { page: 1, page_size: 20 });
  assert.equal(r.total, 1);
  assert.equal(r.rows[0].action, 'user.update');
  const empty = await listAuditForUser(DB, 99, { page: 1, page_size: 20 });
  assert.equal(empty.total, 0);
});

console.log('== affinity usage cache ==');
await t('key requires rule and fingerprint', () => {
  assert.equal(affinityUsageCacheKey('', 'g', 'fp'), '');
  assert.equal(affinityUsageCacheKey('r', 'g', ''), '');
  assert.equal(affinityUsageCacheKey('r', 'g', 'fp'), 'affinity:usage:r:g:fp');
});
await t('miss returns zeroed upstream shape', async () => {
  const s = await getAffinityUsageStats(fakeKV(), { ruleName: 'r', usingGroup: 'g', keyFp: 'fp' });
  assert.deepEqual(s, emptyAffinityUsageStats('r', 'g', 'fp'));
});
await t('stored counters are read and clamped', async () => {
  const key = affinityUsageCacheKey('r', 'g', 'fp');
  const s = await getAffinityUsageStats(
    fakeKV({ [key]: JSON.stringify({ hit: 3, total: 5, window_seconds: 60, prompt_tokens: 10, cached_tokens: -4, last_seen_at: 99 }) }),
    { ruleName: 'r', usingGroup: 'g', keyFp: 'fp' },
  );
  assert.equal(s.hit, 3);
  assert.equal(s.total, 5);
  assert.equal(s.window_seconds, 60);
  assert.equal(s.cached_tokens, 0, 'negative counter clamps to zero');
  assert.equal(s.last_seen_at, 99);
});

console.log('== dashboard artifacts ==');
await t('successful task projects artifact rows', async () => {
  const task = await DB.prepare("SELECT * FROM task WHERE task_id = 'task_a'").first();
  const arts = (await DB.prepare("SELECT * FROM task_artifact WHERE task_id = 'task_a'").all()).results;
  const out = dashboardArtifacts(task, arts, 'https://gw.example');
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], {
    key: 'art_1', type: 'video', mime_type: 'video/mp4',
    content_url: 'https://gw.example/v1/tasks/task_a/artifacts/art_1/content',
  });
});
await t('failed task exposes no artifacts', async () => {
  const task = await DB.prepare("SELECT * FROM task WHERE task_id = 'task_b'").first();
  assert.deepEqual(dashboardArtifacts(task, [{ artifact_id: 'x' }], 'https://gw.example'), []);
});
await t('unknown task id never resolves another owner', async () => {
  const row = await DB.prepare('SELECT * FROM task WHERE task_id = ? AND user_id = ?').bind('task_c', 2).first();
  assert.equal(row, null);
});

console.log(`\n${pass} passed, ${fail} failed`);
DB._close();
if (fail) process.exit(1);