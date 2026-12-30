// newapi · GAP-032 · log / audit / task query surface
//
// Upstream router/api-router.go @185e1e5:
//   GET  /api/log/self/search               UserAuth + SearchRateLimit  (SearchUserLogs)
//   GET  /api/log/channel_affinity_usage_cache  AdminAuth              (GetChannelAffinityUsageCacheStats)
//   GET  /api/audit                         AdminAuth + AuditRead      (GetAuditLogs)
//   GET  /api/audit/self                    UserAuth                   (GetAuditLogs self view)
//   GET  /api/task/self                     UserAuth                   (GetUserTask)
//   GET  /api/task                          AdminAuth                  (GetAllTask)
//   GET  /api/task/:task_id/artifacts       UserAuth                   (GetDashboardTaskArtifacts)
//
// `/api/log/search` and `/api/log/` (and `/api/log/self/search` vs `/api/log/self`)
// are answered by handleLog in src/index.js; this module owns the audit self
// view, the affinity usage-cache inspection and the dashboard task views.
//
// Local data model differences from upstream, kept explicit:
//   * `admin_audit` is the only audit table. The self view therefore returns the
//     rows this user performed; upstream's separate `audit_logs` table does not
//     exist yet (GAP-024 RBAC/audit wiring is still open).
//   * `/api/task` reads the local `task` table (src/tasks/store.js) and projects
//     it to the upstream TaskDto keys that the dashboard consumes.
//   * The affinity usage cache has no writer in this build (GAP-051); a missing
//     entry returns the same zeroed payload upstream returns on a cache miss.

import { ok, fail } from './lib.js';
import { normalizePaging } from './log_query.js';
import { ensureTaskSchema } from './tasks/store.js';

export const AFFINITY_USAGE_PREFIX = 'affinity:usage:';
export const TASK_STATUS_SUCCESS = 'SUCCESS';

// Upstream common.GetPageQuery accepts p/page_size with ps/size fallbacks.
export function pageFromUrl(url) {
  const q = url.searchParams;
  const pick = (...names) => {
    for (const name of names) {
      const raw = q.get(name);
      if (raw !== null && raw !== '') return raw;
    }
    return undefined;
  };
  return normalizePaging({
    page: pick('p', 'page'),
    page_size: pick('page_size', 'ps', 'size'),
  });
}

function intOr(value, fallback = 0) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? n : fallback;
}

function parseTs(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseJsonOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return fallback; }
}

// First absolute URL in a task's `data` snapshot. Upstream stores this in
// PrivateData.ResultURL; local task rows only persist the provider payload.
export function firstHttpUrl(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return '';
  if (typeof value === 'string') return /^https?:\/\//i.test(value) ? value : '';
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstHttpUrl(item, depth + 1);
      if (found) return found;
    }
    return '';
  }
  if (typeof value !== 'object') return '';
  for (const key of ['url', 'video_url', 'result_url', 'output_url', 'download_url']) {
    const found = firstHttpUrl(value[key], depth + 1);
    if (found) return found;
  }
  for (const key of ['data', 'result', 'output', 'video', 'videos', 'files']) {
    const found = firstHttpUrl(value[key], depth + 1);
    if (found) return found;
  }
  return '';
}

// Upstream relay.TaskModel2Dto. `withUser` mirrors the admin list's username
// backfill; `data` stays null because upstream task lists omit the snapshot.
export function taskRowToDto(row, { withUser = false, selfView = false } = {}) {
  const status = String(row.status || '');
  const success = status === TASK_STATUS_SUCCESS;
  const data = parseJsonOr(row.data, null);
  const resultUrl = success ? firstHttpUrl(data) : '';
  const dto = {
    id: intOr(row.id),
    created_at: intOr(row.created_at),
    updated_at: intOr(row.updated_at),
    task_id: String(row.task_id || ''),
    platform: String(row.platform || ''),
    user_id: intOr(row.user_id),
    group: String(row.group_name || 'default'),
    channel_id: selfView ? 0 : intOr(row.channel_id),
    quota: intOr(row.quota),
    action: String(row.action || ''),
    status,
    fail_reason: String(row.fail_reason || ''),
    submit_time: intOr(row.submit_time),
    start_time: intOr(row.start_time),
    finish_time: intOr(row.finish_time),
    progress: String(intOr(row.progress)),
    properties: parseJsonOr(row.properties, {}),
    data: null,
  };
  if (resultUrl) dto.result_url = resultUrl;
  if (withUser) dto.username = String(row.username || '');
  return dto;
}

function taskFilter(query, { admin }) {
  const where = [];
  const args = [];
  if (admin) {
    const channelId = String(query.channel_id || '').trim();
    if (channelId) { where.push('t.channel_id = ?'); args.push(channelId); }
    const userId = String(query.user_id || '').trim();
    if (userId) { where.push('t.user_id = ?'); args.push(userId); }
  }
  const addText = (column, value) => {
    const s = String(value || '').trim();
    if (!s) return;
    where.push(`t.${column} = ?`);
    args.push(s);
  };
  addText('platform', query.platform);
  addText('task_id', query.task_id);
  addText('action', query.action);
  addText('status', query.status);
  const start = parseTs(query.start_timestamp);
  if (start) { where.push('t.submit_time >= ?'); args.push(start); }
  const end = parseTs(query.end_timestamp);
  if (end) { where.push('t.submit_time <= ?'); args.push(end); }
  return { where, args };
}

export async function listUserTasks(DB, userId, { page = 1, page_size = 10, query = {} } = {}) {
  const { where, args } = taskFilter(query, { admin: false });
  const scope = ['t.user_id = ?', ...where];
  const scopeArgs = [intOr(userId), ...args];
  const sqlWhere = `WHERE ${scope.join(' AND ')}`;
  const totalRow = await DB.prepare(`SELECT COUNT(*) AS n FROM task t ${sqlWhere}`).bind(...scopeArgs).first();
  const rows = await DB.prepare(
    `SELECT t.* FROM task t ${sqlWhere} ORDER BY t.id DESC LIMIT ? OFFSET ?`
  ).bind(...scopeArgs, page_size, (page - 1) * page_size).all();
  return { total: Number(totalRow?.n ?? 0), rows: rows.results || [] };
}

export async function listAllTasks(DB, { page = 1, page_size = 10, query = {} } = {}) {
  const { where, args } = taskFilter(query, { admin: true });
  const sqlWhere = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const totalRow = await DB.prepare(`SELECT COUNT(*) AS n FROM task t ${sqlWhere}`).bind(...args).first();
  const rows = await DB.prepare(
    `SELECT t.*, u.username AS username FROM task t LEFT JOIN users u ON u.id = t.user_id
     ${sqlWhere} ORDER BY t.id DESC LIMIT ? OFFSET ?`
  ).bind(...args, page_size, (page - 1) * page_size).all();
  return { total: Number(totalRow?.n ?? 0), rows: rows.results || [] };
}

export async function listAuditForUser(DB, userId, { page = 1, page_size = 20 } = {}) {
  const totalRow = await DB.prepare('SELECT COUNT(*) AS n FROM admin_audit WHERE operator_id = ?')
    .bind(intOr(userId)).first();
  const rows = await DB.prepare(
    'SELECT * FROM admin_audit WHERE operator_id = ? ORDER BY id DESC LIMIT ? OFFSET ?'
  ).bind(intOr(userId), page_size, (page - 1) * page_size).all();
  return { total: Number(totalRow?.n ?? 0), rows: rows.results || [] };
}

// Upstream ChannelAffinityUsageCacheStats JSON (service/channel_affinity.go).
export function emptyAffinityUsageStats(ruleName, usingGroup, keyFp) {
  return {
    rule_name: ruleName, using_group: usingGroup, key_fp: keyFp,
    cached_token_rate_mode: '',
    hit: 0, total: 0, fallback: 0, cache_hits: 0, window_seconds: 0,
    prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
    cached_tokens: 0, prompt_cache_hit_tokens: 0, last_seen_at: 0,
  };
}

export function affinityUsageCacheKey(ruleName, usingGroup, keyFp) {
  const rule = String(ruleName || '').trim();
  const group = String(usingGroup || '').trim();
  const fp = String(keyFp || '').trim();
  if (!rule || !fp) return '';
  return `${AFFINITY_USAGE_PREFIX}${encodeURIComponent(rule)}:${encodeURIComponent(group)}:${encodeURIComponent(fp)}`;
}

function boundedCounter(value) {
  const n = intOr(value, 0);
  return n < 0 ? 0 : n;
}

// Returns the upstream stats shape. A cache miss (or absent KV binding) is the
// zeroed payload upstream returns when the entry is not found.
export async function getAffinityUsageStats(KV, { ruleName, usingGroup = '', keyFp } = {}) {
  const stats = emptyAffinityUsageStats(ruleName, usingGroup, keyFp);
  const key = affinityUsageCacheKey(ruleName, usingGroup, keyFp);
  if (!key || !KV) return stats;
  const stored = await KV.get(key, 'json').catch(() => null);
  if (!stored || typeof stored !== 'object') return stats;
  stats.cached_token_rate_mode = String(stored.cached_token_rate_mode || '');
  stats.hit = boundedCounter(stored.hit);
  stats.total = boundedCounter(stored.total);
  stats.fallback = boundedCounter(stored.fallback);
  stats.cache_hits = boundedCounter(stored.cache_hits);
  stats.window_seconds = boundedCounter(stored.window_seconds);
  stats.prompt_tokens = boundedCounter(stored.prompt_tokens);
  stats.completion_tokens = boundedCounter(stored.completion_tokens);
  stats.total_tokens = boundedCounter(stored.total_tokens);
  stats.cached_tokens = boundedCounter(stored.cached_tokens);
  stats.prompt_cache_hit_tokens = boundedCounter(stored.prompt_cache_hit_tokens);
  stats.last_seen_at = boundedCounter(stored.last_seen_at);
  return stats;
}

export function dashboardArtifacts(task, rows, origin = '') {
  if (!task || String(task.status || '') !== TASK_STATUS_SUCCESS) return [];
  const base = String(origin || '').replace(/\/+$/, '');
  return (rows || []).map((a) => {
    const item = {
      key: String(a.artifact_id || ''),
      type: String(a.kind || 'file'),
      content_url: `${base}/v1/tasks/${encodeURIComponent(task.task_id)}/artifacts/${encodeURIComponent(a.artifact_id)}/content`,
    };
    if (a.content_type) item.mime_type = String(a.content_type);
    return item;
  });
}

function parseArtifactPath(path) {
  const m = /^\/api\/task\/([^/]+)\/artifacts\/?$/.exec(String(path || ''));
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return ''; }
}

async function handleAuditSelf(DB, user, url) {
  const paging = pageFromUrl(url);
  const data = await listAuditForUser(DB, user.id, paging);
  return ok({ page: paging.page, page_size: paging.page_size, total: data.total, items: data.rows });
}

async function handleTaskList(env, user, url, admin) {
  await ensureTaskSchema(env.DB);
  const paging = pageFromUrl(url);
  const query = Object.fromEntries(url.searchParams);
  if (admin) {
    const data = await listAllTasks(env.DB, { ...paging, query });
    return ok({
      page: paging.page, page_size: paging.page_size, total: data.total,
      items: data.rows.map((row) => taskRowToDto(row, { withUser: true })),
    });
  }
  const data = await listUserTasks(env.DB, user.id, { ...paging, query });
  return ok({
    page: paging.page, page_size: paging.page_size, total: data.total,
    items: data.rows.map((row) => taskRowToDto(row, { selfView: true })),
  });
}

async function handleTaskArtifacts(request, env, user, taskId) {
  if (!taskId) return fail('Task not found', 404);
  await ensureTaskSchema(env.DB);
  const row = user.role >= 10
    ? await env.DB.prepare('SELECT * FROM task WHERE task_id = ?').bind(taskId).first()
    : await env.DB.prepare('SELECT * FROM task WHERE task_id = ? AND user_id = ?').bind(taskId, intOr(user.id)).first();
  if (!row) return fail('Task not found', 404);
  const artifacts = String(row.status || '') === TASK_STATUS_SUCCESS
    ? (await env.DB.prepare('SELECT * FROM task_artifact WHERE task_id = ? ORDER BY id ASC LIMIT 100')
      .bind(taskId).all()).results || []
    : [];
  return ok({
    task_id: row.task_id,
    artifacts: dashboardArtifacts(row, artifacts, new URL(request.url).origin),
  });
}

async function handleAffinityUsage(env, url) {
  const q = url.searchParams;
  const ruleName = String(q.get('rule_name') || '').trim();
  const keyFp = String(q.get('key_fp') || '').trim();
  const usingGroup = String(q.get('using_group') || '').trim();
  if (!ruleName) return fail('missing param: rule_name', 400);
  if (!keyFp) return fail('missing param: key_fp', 400);
  return ok(await getAffinityUsageStats(env.KV, { ruleName, usingGroup, keyFp }));
}

export async function handleGap032(request, env, path, url, { currentUser, isAdmin } = {}) {
  const method = String(request.method || 'GET').toUpperCase();
  if (method !== 'GET') return null;

  if (path === '/api/audit/self') {
    const user = await currentUser(request, env);
    if (!user) return fail('unauthorized', 401);
    return handleAuditSelf(env.DB, user, url);
  }

  if (path === '/api/log/channel_affinity_usage_cache') {
    const user = await currentUser(request, env);
    if (!user) return fail('unauthorized', 401);
    // GAP-051: this is a log-interface read. Role-based admins keep access,
    // and a non-admin explicitly granted `log:read` through the GAP-024
    // policy table is treated exactly like any other /api/log/ reader.
    let permitted = typeof isAdmin === 'function' && isAdmin(user);
    if (!permitted) {
      try {
        const authz = await import('./auth/authz_guard.js');
        permitted = (await authz.checkPermission(env, user, 'log:read')).ok;
      } catch { permitted = false; }
    }
    if (!permitted) return fail('需要管理员权限', 403);
    return handleAffinityUsage(env, url);
  }

  if (path === '/api/task/self') {
    const user = await currentUser(request, env);
    if (!user) return fail('unauthorized', 401);
    return handleTaskList(env, user, url, false);
  }

  if (path === '/api/task' || path === '/api/task/') {
    const user = await currentUser(request, env);
    if (!user) return fail('unauthorized', 401);
    if (!isAdmin(user)) return fail('需要管理员权限', 403);
    return handleTaskList(env, user, url, true);
  }

  const taskId = parseArtifactPath(path);
  if (taskId !== null) {
    const user = await currentUser(request, env);
    if (!user) return fail('unauthorized', 401);
    return handleTaskArtifacts(request, env, user, taskId);
  }

  return null;
}