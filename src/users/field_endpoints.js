// users/field_endpoints.js — GAP-030 · shared helpers for the user-field
// endpoints wired in src/index.js.
//
// The field/service layer already lives in ./fields.js and ./self_account.js
// (reused from the earlier GAP-030 module phase). This file only adds the
// join/validation work the router needs: admin field lookup, profile writes
// for display_name / remark / setting, and the auth-version bump that keeps
// the upstream `users.auth_version` column in sync with the session version
// table used by src/auth/session.js.
//
// Reference: upstream QuantumNous/new-api @185e1e5
//   model/user.go      (User struct, sortable/indexed identity columns)
//   controller/user.go (GetAllUsers / SearchUsers / UpdateSelf / UpdateUserSetting)
//   middleware rate-limit / session invalidation semantics.
import { dbAll, dbFirst, dbRun, nowSec } from '../auth/shared.js';
import { invalidateUserForDB } from '../hotpath_cache.js';
import {
  validateDisplayName, validateRemark, validateUsername,
  parseUserSetting, serializeUserSetting, mergeUserSetting, normalizeSidebarModules,
} from './fields.js';

const fail = (message, code = 'invalid', status = 400) => ({ ok: false, message, code, status });
const ok = (data = {}, message = '') => ({ ok: true, data, message });
const has = (obj, key) => !!obj && Object.prototype.hasOwnProperty.call(obj, key);

// Upstream index columns that administrators may filter on. A strict
// whitelist is essential: these names are interpolated into SQL.
export const USER_QUERY_FIELDS = Object.freeze([
  'inviter_id', 'discord_id', 'oidc_id', 'wechat_id',
  'telegram_id', 'linux_do_id', 'stripe_customer',
]);
const INT_FIELDS = new Set(['inviter_id']);
const MAX_VALUE_LENGTH = 128;

export function normalizeQueryField(raw) {
  const field = String(raw ?? '').trim().toLowerCase();
  return USER_QUERY_FIELDS.includes(field) ? field : null;
}

/** Accept `?field=x&value=y`, the shorthand `?x=y`, or nothing. */
export function detectFieldQuery(params) {
  const explicit = normalizeQueryField(params.get('field'));
  if (explicit) return { field: explicit, value: params.get('value') ?? '' };
  for (const field of USER_QUERY_FIELDS) {
    if (params.has(field)) return { field, value: params.get(field) };
  }
  return null;
}

export function normalizeFieldValue(field, raw) {
  if (INT_FIELDS.has(field)) {
    const n = Number(raw);
    return Number.isFinite(n) ? Math.trunc(n) : -1;
  }
  return String(raw ?? '').trim().slice(0, MAX_VALUE_LENGTH);
}

const QUERY_COLUMNS = [
  'id', 'username', 'display_name', 'email', 'role', 'status', 'group_name',
  'quota', 'used_quota', 'request_count', 'aff_code', 'aff_count', 'aff_quota',
  'aff_history_quota', 'github_id', 'created_at', 'updated_at',
  ...USER_QUERY_FIELDS, 'last_login_at', 'auth_version',
].join(', ');

/** Admin lookup by one indexed identity column. Soft-deleted rows are hidden. */
export async function queryUsersByField(DB, { field, value, page = 1, page_size = 10 } = {}) {
  const name = normalizeQueryField(field);
  if (!name) return fail('不支持的查询字段', 'invalid_field', 400);
  const wanted = normalizeFieldValue(name, value);
  const where = 'deleted_at IS NULL AND ' + name + ' = ?';
  const total = Number((await dbFirst(DB, `SELECT COUNT(*) AS n FROM users WHERE ${where}`, wanted))?.n ?? 0);
  const ps = Math.min(Math.max(Math.trunc(Number(page_size) || 10), 1), 100);
  const pg = Math.max(Math.trunc(Number(page) || 1), 1);
  const rows = await dbAll(DB, `SELECT ${QUERY_COLUMNS} FROM users WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, wanted, ps, (pg - 1) * ps);
  return ok({ page: pg, page_size: ps, total, items: rows });
}

/**
 * PUT /api/user/self for non-password updates. Upstream UpdateSelf accepts
 * username / display_name plus settings; GAP-030 adds remark and the raw
 * setting blob so the dashboard can round-trip all three self fields.
 * Password changes deliberately stay on the legacy branch in index.js (their
 * session semantics are covered by existing acceptance tests).
 */
export async function updateUserFields(DB, userId, body, { now = nowSec() } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('参数无效');
  const current = await dbFirst(DB, 'SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', Number(userId));
  if (!current) return fail('用户不存在', 'not_found', 404);

  const sets = [];
  const args = [];

  if (has(body, 'username') && String(body.username ?? '').trim() !== '') {
    const name = validateUsername(body.username);
    if (!name.ok) return fail(name.message, 'invalid_username');
    const clash = await dbFirst(DB, 'SELECT id FROM users WHERE username = ? AND id <> ?', name.value, userId);
    if (clash) return fail('用户名已被使用', 'username_taken', 409);
    sets.push('username = ?'); args.push(name.value);
  }
  if (has(body, 'display_name')) {
    const name = validateDisplayName(body.display_name);
    if (!name.ok) return fail(name.message, 'invalid_display_name');
    sets.push('display_name = ?'); args.push(name.value);
  }
  if (has(body, 'remark')) {
    const remark = validateRemark(body.remark);
    if (!remark.ok) return fail(remark.message, 'invalid_remark');
    sets.push('remark = ?'); args.push(remark.value);
  }

  if (has(body, 'setting') || has(body, 'sidebar_modules') || has(body, 'language')) {
    let setting = parseUserSetting(current.setting);
    if (has(body, 'setting')) {
      let patch = body.setting;
      if (typeof patch === 'string') {
        try { patch = JSON.parse(patch); } catch { return fail('setting 不是合法 JSON', 'invalid_setting'); }
      }
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return fail('setting 必须是对象', 'invalid_setting');
      setting = mergeUserSetting(serializeUserSetting(setting), patch);
    }
    if (has(body, 'sidebar_modules')) {
      const modules = normalizeSidebarModules(body.sidebar_modules);
      if (modules === null) return fail('sidebar_modules 参数无效', 'invalid_setting');
      setting.sidebar_modules = modules;
    }
    if (has(body, 'language')) {
      const language = String(body.language ?? '').trim();
      if (language.length > 16) return fail('language 参数无效', 'invalid_setting');
      setting.language = language;
    }
    sets.push('setting = ?'); args.push(serializeUserSetting(setting));
  }

  // Ignore unknown keys instead of failing: dashboards send mixed payloads
  // (role/status/quota included) and the legacy endpoint ignored them too.
  if (!sets.length) return ok({}, '更新成功');
  await dbRun(DB, `UPDATE users SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, ...args, now, userId);
  await invalidateUserForDB(DB, userId);
  const updated = await dbFirst(DB, 'SELECT display_name, remark, setting, auth_version, updated_at FROM users WHERE id = ?', userId);
  return ok(updated || {}, '更新成功');
}

/**
 * Bump both version stores. `auth_user_versions` is what src/auth/session.js
 * checks; `users.auth_version` is the upstream column added by GAP-030.
 * updated_at is set one second ahead of the bump so v1 cookies carrying an
 * older `iat` are rejected deterministically instead of racing the clock.
 */
export async function bumpAndSyncAuthVersion(DB, userId, { now = nowSec() } = {}) {
  // No row yet -> start at 2 (upstream users.auth_version starts at 1).
  // Existing row -> increment. Do NOT create a version row at registration:
  // resolveSession deliberately rejects v1 cookies for users with a version
  // row, and that would break the legacy dashboard session contract.
  await dbRun(
    DB,
    `INSERT INTO auth_user_versions (user_id, auth_version, updated_at) VALUES (?, 2, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       auth_version = auth_user_versions.auth_version + 1`,
    Number(userId), now
  );
  const row = await dbFirst(DB, 'SELECT auth_version FROM auth_user_versions WHERE user_id = ?', userId);
  const version = Number(row?.auth_version ?? 2);
  await dbRun(DB, 'UPDATE auth_user_versions SET updated_at = ? WHERE user_id = ?', now + 1, userId).catch(() => {});
  await dbRun(DB, 'UPDATE users SET auth_version = ?, updated_at = ? WHERE id = ?', version, now, userId).catch(() => {});
  await dbRun(
    DB,
    `UPDATE auth_sessions SET revoked_at = ?, revoked_reason = 'auth_version_changed'
     WHERE user_id = ? AND revoked_at = 0`,
    now + 1, userId
  ).catch(() => {});
  return version;
}

/** Admin listings must hide soft-deleted users by default. */
export async function hideDeletedUsers(DB, data) {
  let deleted;
  try {
    deleted = await DB.prepare('SELECT id FROM users WHERE deleted_at IS NOT NULL').all();
  } catch {
    return data; // pre-migration database: nothing to filter
  }
  const ids = new Set((deleted.results || []).map((r) => Number(r.id)));
  if (!ids.size) return data;
  const items = (data.items || []).filter((u) => !ids.has(Number(u.id)));
  return { ...data, items, total: Math.max(0, Number(data.total || 0) - ((data.items || []).length - items.length)) };
}
