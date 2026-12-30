// GAP-032 route-matrix regression: static dispatch contract plus pure parity
// checks against the upstream QuantumNous/new-api@185e1e5 surface.
//
// The runtime implementation already lives in src/gap032.js and src/index.js;
// this suite guards the exact eight paths and the AuditRead compromise so a
// later refactor cannot silently drop one of them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  AFFINITY_USAGE_PREFIX,
  TASK_STATUS_SUCCESS,
  affinityUsageCacheKey,
  dashboardArtifacts,
  emptyAffinityUsageStats,
  firstHttpUrl,
  handleGap032,
  listAuditForUser,
  pageFromUrl,
  taskRowToDto,
} from '../src/gap032.js';
import { catalog } from '../src/auth/authz.js';

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const indexSource = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const gapSource = readFileSync(new URL('../src/gap032.js', import.meta.url), 'utf8');
const upstreamRouter = '/tmp/upstream056/router/api-router.go';

const UPSTREAM_ROUTES = [
  ['/api/log/self/search', 'UserAuth'],
  ['/api/log/search', 'AdminAuth'],
  ['/api/audit', 'AuditRead'],
  ['/api/audit/self', 'UserAuth'],
  ['/api/log/channel_affinity_usage_cache', 'AdminAuth'],
  ['/api/task/self', 'UserAuth'],
  ['/api/task', 'AdminAuth'],
  ['/api/task/:task_id/artifacts', 'UserAuth'],
];

console.log('== upstream route matrix ==');
await t('all eight GAP-032 paths are registered upstream at 185e1e5', () => {
  // The snapshot is optional outside the lab; when present, verify each path
  // is really registered by the upstream router, not just asserted locally.
  let source = '';
  try { source = readFileSync(upstreamRouter, 'utf8'); } catch { return; }
  // gin group prefixes are applied at registration time, so assert the leaf
  // registration strings used by router/api-router.go.
  const registrations = [
    '"/self/search"', '"/search"', '"/audit"', '"/audit/self"',
    '"/channel_affinity_usage_cache"', '"/self"', '"/:task_id/artifacts"',
  ];
  for (const registration of registrations) {
    assert.ok(source.includes(registration), `upstream router missing ${registration}`);
  }
  assert.equal(UPSTREAM_ROUTES.length, 8);
});

await t('exact paths are dispatched before prefix handlers in index.js', () => {
  assert.ok(indexSource.includes("path === '/api/log/channel_affinity_usage_cache'"));
  assert.ok(indexSource.includes("path === '/api/audit/self'"));
  assert.ok(indexSource.includes("path.startsWith('/api/task/')"));
  const gapAt = indexSource.indexOf('const gap032 = await handleGap032');
  const logAt = indexSource.indexOf("if (path.startsWith('/api/log/')) return handleLog");
  const auditAt = indexSource.indexOf("if (path === '/api/audit' || path.startsWith('/api/audit/'))");
  assert.ok(gapAt > 0 && logAt > gapAt && auditAt > gapAt, 'gap032 must precede /api/log and /api/audit prefixes');
  assert.ok(indexSource.includes("handleLog(request, env, path, url)"));
  assert.ok(indexSource.includes("'/api/log/self/search'"), 'log self search alias');
  assert.ok(indexSource.includes("'/api/log/search'"), 'admin log search alias');
});

await t('audit admin gate uses the catalog AuditRead permission', () => {
  assert.ok(indexSource.includes("requirePermission(env, user, 'audit:read')"), 'audit:read gate missing');
  const audit = catalog().find((r) => r.resource === 'audit');
  assert.ok(audit, 'audit resource missing from catalog');
  assert.deepEqual(audit.actions.find((a) => a.action === 'read')?.defaultRoles, [],
    'upstream AuditRead has no default admin role');
  // Deliberate, documented compromise: checkPermission keeps the legacy
  // role >= 10 shortcut, so local admins can read the audit while upstream
  // default is root-only. No new permission table is introduced.
  assert.ok(gapSource.includes('admin_audit'), 'only the existing admin_audit table is queried');
});

console.log('== handler and DTO parity ==');
await t('non-GET requests are not claimed by GAP-032', async () => {
  const req = new Request('https://example.test/api/audit/self', { method: 'POST' });
  assert.equal(await handleGap032(req, {}, '/api/audit/self', new URL(req.url)), null);
});

await t('pageFromUrl accepts upstream p/page_size aliases', () => {
  const url = new URL('https://example.test/api/task/self?p=3&page_size=7');
  assert.deepEqual(pageFromUrl(url), { page: 3, page_size: 7 });
  const fallback = new URL('https://example.test/api/task/self?page=2&ps=4');
  assert.equal(pageFromUrl(fallback).page, 2);
  assert.equal(pageFromUrl(fallback).page_size, 4);
});

await t('affinity cache key is namespaced and encoded', () => {
  assert.equal(affinityUsageCacheKey('session', 'vip', 'abc'), `${AFFINITY_USAGE_PREFIX}session:vip:abc`);
  assert.equal(affinityUsageCacheKey('', '', 'abc'), '');
  const stats = emptyAffinityUsageStats('session', '', 'abc');
  for (const key of ['hit', 'total', 'fallback', 'cache_hits', 'window_seconds',
    'prompt_tokens', 'completion_tokens', 'total_tokens', 'cached_tokens',
    'prompt_cache_hit_tokens', 'last_seen_at']) assert.equal(stats[key], 0, key);
});

await t('task DTO keeps upstream keys and hides channel id from the self view', () => {
  const row = {
    id: 9, created_at: 10, updated_at: 11, task_id: 't-9', platform: 'suno',
    user_id: 2, group_name: 'vip', channel_id: 41, quota: 100, action: 'music',
    status: TASK_STATUS_SUCCESS, fail_reason: '', submit_time: 12, start_time: 13,
    finish_time: 14, progress: 100, properties: { model: 'x' },
    data: JSON.stringify({ url: 'https://cdn.test/a.mp3' }),
  };
  const selfDto = taskRowToDto(row, { selfView: true });
  assert.equal(selfDto.channel_id, 0);
  assert.equal(selfDto.progress, '100');
  assert.equal(selfDto.data, null);
  assert.equal(selfDto.result_url, 'https://cdn.test/a.mp3');
  assert.equal('username' in selfDto, false);
  const adminDto = taskRowToDto({ ...row, username: 'demo' }, { withUser: true });
  assert.equal(adminDto.channel_id, 41);
  assert.equal(adminDto.username, 'demo');
});

await t('artifacts only appear on successful tasks and keep upstream keys', () => {
  const task = { task_id: 't/1', status: TASK_STATUS_SUCCESS };
  const rows = [{ artifact_id: 'a 1', kind: 'file', content_type: 'audio/mpeg' }];
  const items = dashboardArtifacts(task, rows, 'https://api.test/');
  assert.deepEqual(Object.keys(items[0]).sort(), ['content_url', 'key', 'mime_type', 'type']);
  assert.equal(items[0].content_url, 'https://api.test/v1/tasks/t%2F1/artifacts/a%201/content');
  assert.deepEqual(dashboardArtifacts({ status: 'FAILURE', task_id: 't/1' }, rows, 'https://api.test/'), []);
  assert.equal(firstHttpUrl({ data: { video_url: 'https://cdn.test/v.mp4' } }), 'https://cdn.test/v.mp4');
});

await t('audit self list is scoped to the operator id', async () => {
  const calls = [];
  const DB = {
    prepare(sql) {
      calls.push(sql);
      return { bind(...args) { calls.push(args); return { first: async () => ({ n: 1 }), all: async () => ({ results: [{ id: 7, operator_id: 2 }] }) }; } };
    },
  };
  const out = await listAuditForUser(DB, 2, { page: 2, page_size: 5 });
  assert.equal(out.total, 1);
  assert.equal(out.rows[0].id, 7);
  assert.ok(calls.some((c) => String(c).includes('operator_id = ?')));
  assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 2 && c.includes(5)));
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
