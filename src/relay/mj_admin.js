// newapi · GAP-004 part 3: Midjourney management views.
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   router/api-router.go::mjRoute
//     GET /api/mj/self  UserAuth  -> controller.GetUserMidjourney
//     GET /api/mj/      AdminAuth -> controller.GetAllMidjourney
//   controller/midjourney.go, model/midjourney.go (TaskQueryParams),
//   middleware/access_token_routes.go (usage:read / log:read scopes).
//
// Local edition keeps the authoritative MJ rows in the shared `task` table
// (src/tasks/store.js), so this module projects those rows into the upstream
// Midjourney fields instead of inventing a second table. All queries are
// read-only: no quota mutation, no consume/refund log, no admin_audit write.

import { ok, fail } from '../lib.js';
import { pageFromUrl } from '../gap032.js';
import { ensureTaskSchema } from '../tasks/store.js';
import { taskToDto } from './mjproxy.js';

const SELF_PATHS = new Set(['/api/mj/self', '/api/mj/self/']);
const ADMIN_PATHS = new Set(['/api/mj', '/api/mj/']);

function intOr(value, fallback = 0) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? n : fallback;
}

function positiveTs(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function jsonOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return fallback; }
}

/**
 * Row -> management DTO. Keeps taskToDto's upstream DTO keys and adds the
 * local task columns the console needs (channel, billing state, timestamps).
 * `properties.action` is the action persisted at submit time; the top-level
 * `action` alias mirrors upstream model.Midjourney.Action.
 */
export function mjTaskView(row, { withUser = false } = {}) {
  const dto = taskToDto(row);
  const properties = jsonOr(row.properties, {});
  const dtoProperties = dto.properties && typeof dto.properties === 'object' ? dto.properties : {};
  const view = {
    ...dto,
    // taskToDto's `id` is the provider task id (upstream MidjourneyDto.id);
    // `row.id` is the database primary key used for stable ordering.
    row_id: intOr(row.id),
    task_id: String(row.task_id || ''),
    upstream_task_id: String(row.upstream_task_id || row.task_id || ''),
    mj_id: String(row.upstream_task_id || row.task_id || ''),
    user_id: intOr(row.user_id),
    channel_id: intOr(row.channel_id),
    group_name: String(row.group_name || 'default'),
    group_ratio: Number.isFinite(Number(row.group_ratio)) ? Number(row.group_ratio) : 1,
    model_name: String(row.model_name || ''),
    platform: String(row.platform || ''),
    status: String(row.status || dto.status || ''),
    progress_value: intOr(row.progress),
    failReason: String(row.fail_reason || dto.failReason || ''),
    fail_reason: String(row.fail_reason || dto.failReason || ''),
    properties: { ...properties, ...dtoProperties },
    billing_state: String(row.billing_state || 'none'),
    quota: intOr(row.quota),
    refunded_quota: intOr(row.refunded_quota),
    quota_consumed: intOr(row.quota) - intOr(row.refunded_quota),
    request_id: String(row.request_id || ''),
    submit_time: intOr(row.submit_time),
    start_time: intOr(row.start_time),
    finish_time: intOr(row.finish_time),
    created_at: intOr(row.created_at),
    updated_at: intOr(row.updated_at),
  };
  if (withUser) view.username = String(row.username || '');
  return view;
}

// Every filter is a bound parameter; only the column names come from this
// fixed allow-list. `user_id` is admin-only so /self cannot probe other users.
function buildWhere(query, { admin, userId }) {
  const clauses = ["t.platform = 'midjourney'"];
  const args = [];
  if (!admin) {
    clauses.push('t.user_id = ?');
    args.push(intOr(userId));
  }
  const exact = (column, value) => {
    const s = String(value ?? '').trim();
    if (!s) return;
    clauses.push(`t.${column} = ?`);
    args.push(s);
  };
  if (admin) exact('user_id', query.user_id);
  exact('channel_id', query.channel_id);
  exact('action', query.action);
  exact('billing_state', query.billing_state);
  const mjId = String(query.mj_id ?? query.upstream_task_id ?? '').trim();
  if (mjId) {
    clauses.push('(t.upstream_task_id = ? OR t.task_id = ?)');
    args.push(mjId, mjId);
  }
  // Local rows store status as SUBMITTED/QUEUED/SUCCESS/FAILURE; upstream DTOs
  // use the same words, so a comma list is the only extra convenience needed.
  const statuses = String(query.status ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20);
  if (statuses.length) {
    clauses.push(`t.status IN (${statuses.map(() => '?').join(', ')})`);
    args.push(...statuses);
  }
  const from = positiveTs(query.start_timestamp);
  const to = positiveTs(query.end_timestamp);
  if (from) { clauses.push('t.created_at >= ?'); args.push(from); }
  if (to) { clauses.push('t.created_at <= ?'); args.push(to); }
  return { sql: `WHERE ${clauses.join(' AND ')}`, args };
}

export async function listMjTasks(DB, { page, page_size, admin, userId, query = {} } = {}) {
  await ensureTaskSchema(DB);
  const { sql, args } = buildWhere(query, { admin, userId });
  const totalRow = await DB.prepare(`SELECT COUNT(*) AS n FROM task t ${sql}`).bind(...args).first();
  const rows = await DB.prepare(
    `SELECT t.*, u.username AS username FROM task t LEFT JOIN users u ON u.id = t.user_id
     ${sql} ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?`
  ).bind(...args, page_size, (page - 1) * page_size).all();
  return { total: intOr(totalRow?.n), rows: rows.results || [] };
}

/**
 * Worker entry point. Returns null for paths/methods this module does not own,
 * exactly like the other route modules in src/index.js.
 */
export async function handleMjAdmin(request, env, url, { currentUser, isAdmin } = {}) {
  if (String(request.method || 'GET').toUpperCase() !== 'GET') return null;
  const path = url.pathname;
  const self = SELF_PATHS.has(path);
  if (!self && !ADMIN_PATHS.has(path)) return null;

  const user = await currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  // Upstream AdminAuth on GET /api/mj/, UserAuth on GET /api/mj/self.
  if (!self && !isAdmin(user)) return fail('需要管理员权限', 403);

  const paging = pageFromUrl(url);
  const query = Object.fromEntries(url.searchParams);
  // An explicit user_id in /self is ignored: the identity always comes from
  // the signed session (or the scoped PAT), never from the query string.
  const data = await listMjTasks(env.DB, {
    ...paging, admin: !self, userId: user.id, query,
  });
  return ok({
    page: paging.page,
    page_size: paging.page_size,
    total: data.total,
    items: data.rows.map((row) => mjTaskView(row, { withUser: !self })),
  });
}
