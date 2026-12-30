// users/self_account.js — GAP-030 · self-service account endpoints as library
// functions (no routes; wiring is a later session).
//
// Upstream routes covered (router/api-router.go selfRoute):
//   GET    /api/user/self          controller.GetSelf
//   PUT    /api/user/self          controller.UpdateSelf
//   DELETE /api/user/self          controller.DeleteSelf
//   GET    /api/user/aff           controller.GetAffCode
//   GET    /api/user/self/groups   controller.GetUserGroups
//   PUT    /api/user/setting       controller.UpdateUserSetting
//
// Responses use a plain { ok, message, code?, status?, data? } envelope so the
// caller can turn them into ok()/fail() from src/lib.js without importing the
// router. Every function takes the D1 binding explicitly and only touches the
// `users` row plus auth session/version tables.

import { dbAll, dbFirst, dbRun, nowSec } from '../auth/shared.js';
import * as db from '../db.js';
import * as hotpath from '../hotpath_cache.js';
import { hashPassword as realHashPassword, verifyPassword as realVerifyPassword } from '../lib.js';
import { getRatioMaps, usableGroups } from '../groups.js';
import {
  NOTIFY_TYPES, ROLE_ROOT, SELF_USER_COLUMNS,
  isValidEmail, mergeUserSetting, normalizeEmail, normalizeSidebarModules,
  parseUserSetting, selfUserView, serializeUserSetting,
  validateDisplayName, validatePassword, validateUsername,
} from './fields.js';

const success = (data = {}, message = '') => ({ ok: true, data, message });
const failure = (message, code = 'invalid', status = 400, data = undefined) => ({
  ok: false, message, code, status, ...(data === undefined ? {} : { data }),
});

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

async function loadRawUser(DB, userId) {
  return dbFirst(
    DB,
    'SELECT * FROM users WHERE id = ? AND deleted_at IS NULL',
    Number(userId)
  );
}

// ---- GET /api/user/self ----------------------------------------------------

export async function getSelf(DB, userId, { adminPermissions = [] } = {}) {
  const row = await dbFirst(
    DB,
    `SELECT ${SELF_USER_COLUMNS} FROM users WHERE id = ? AND deleted_at IS NULL`,
    Number(userId)
  );
  if (!row) return failure('用户不存在', 'not_found', 404);
  return success(selfUserView(row, { adminPermissions }));
}

// ---- PUT /api/user/self ----------------------------------------------------
//
// Order of checks mirrors upstream UpdateSelf:
//   1. password.json present and non-empty  -> password change (ignores other keys)
//   2. sidebar_modules present              -> update setting only
//   3. language present                     -> update setting only
//   4. otherwise                            -> username / display_name
//
// `deps` allows tests to inject hashing; production uses lib.js.

export async function updateSelf(DB, userId, body, deps = {}) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return failure('参数无效');
  }
  const hashPassword = deps.hashPassword || realHashPassword;
  const verifyPassword = deps.verifyPassword || realVerifyPassword;
  const now = deps.now ?? nowSec();

  const current = await loadRawUser(DB, userId);
  if (!current) return failure('用户不存在', 'not_found', 404);

  const passwordRequested = has(body, 'password') && body.password !== null &&
    (typeof body.password !== 'string' || body.password !== '');

  if (passwordRequested) {
    const newPassword = validatePassword(body.password);
    if (!newPassword.ok) return failure(newPassword.message, 'invalid_password');

    const existingHash = String(current.password_hash || '');
    if (existingHash !== '') {
      const original = String(body.original_password ?? body.old_password ?? '');
      const valid = await verifyPassword(original, existingHash);
      if (!valid) return failure('原密码错误', 'invalid_password');
    }

    const nextHash = await hashPassword(newPassword.value);
    await dbRun(
      DB,
      'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?',
      nextHash, now, userId
    );
    await hotpath.invalidateUserForDB(DB, userId);
    const authVersion = await bumpAuthVersion(DB, userId, now);
    await revokeAllSessions(DB, userId, 'user_security_changed', now);
    return success({ has_password: true, auth_version: authVersion }, '密码修改成功');
  }

  if (has(body, 'sidebar_modules')) {
    const normalized = normalizeSidebarModules(body.sidebar_modules);
    if (normalized === null) return failure('参数无效');
    const setting = mergeUserSetting(current.setting, { sidebar_modules: normalized });
    await persistSetting(DB, userId, setting, now);
    return success({}, '更新成功');
  }

  if (has(body, 'language')) {
    const language = String(body.language ?? '').trim();
    if (language.length > 16) return failure('参数无效');
    const setting = mergeUserSetting(current.setting, { language });
    await persistSetting(DB, userId, setting, now);
    return success({}, '更新成功');
  }

  const updates = [];
  const args = [];

  if (has(body, 'username') && String(body.username ?? '').trim() !== '') {
    const username = validateUsername(body.username);
    if (!username.ok) return failure(username.message, 'invalid_username');
    const taken = await dbFirst(
      DB,
      'SELECT id FROM users WHERE username = ? AND id <> ?',
      username.value, userId
    );
    if (taken) return failure('用户名已被使用', 'username_taken', 409);
    updates.push('username = ?');
    args.push(username.value);
  }

  if (has(body, 'display_name') && String(body.display_name ?? '').trim() !== '') {
    const displayName = validateDisplayName(body.display_name);
    if (!displayName.ok) return failure(displayName.message, 'invalid_display_name');
    updates.push('display_name = ?');
    args.push(displayName.value);
  }

  if (!updates.length) return failure('没有可更新的字段', 'invalid');

  await dbRun(
    DB,
    `UPDATE users SET ${updates.join(', ')}, updated_at = ? WHERE id = ?`,
    ...args, now, userId
  );
  await hotpath.invalidateUserForDB(DB, userId);
  return success({}, '更新成功');
}

// ---- PUT /api/user/setting -------------------------------------------------

const URL_TYPES = new Set(['webhook', 'bark', 'gotify']);

function isHttpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

// controller/user.go:UpdateUserSetting. Validation is intentionally strict:
// upstream rejects the whole request rather than partially persisting.
export async function updateUserSetting(DB, userId, body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return failure('参数无效');
  }

  const notifyType = String(body.notify_type ?? '');
  if (!NOTIFY_TYPES.includes(notifyType)) return failure('预警类型无效', 'invalid_notify_type');

  const threshold = Number(body.quota_warning_threshold ?? 0);
  if (!Number.isFinite(threshold) || threshold < 0) {
    return failure('提醒阈值不能为负数', 'invalid_threshold');
  }

  if (notifyType === 'webhook') {
    if (!body.webhook_url) return failure('Webhook 地址不能为空', 'invalid_webhook');
    if (!isHttpUrl(body.webhook_url)) return failure('Webhook 地址无效', 'invalid_webhook');
  }
  if (notifyType === 'email' && body.notification_email) {
    if (!isValidEmail(body.notification_email)) return failure('邮箱地址无效', 'invalid_email');
  }
  if (notifyType === 'bark') {
    if (!body.bark_url) return failure('Bark 推送地址不能为空', 'invalid_bark');
    if (!isHttpUrl(body.bark_url)) return failure('Bark 推送地址无效', 'invalid_bark');
  }
  if (notifyType === 'gotify') {
    if (!body.gotify_url) return failure('Gotify 地址不能为空', 'invalid_gotify');
    if (!isHttpUrl(body.gotify_url)) return failure('Gotify 地址无效', 'invalid_gotify');
    if (!body.gotify_token) return failure('Gotify Token 不能为空', 'invalid_gotify');
  }

  const current = await loadRawUser(DB, userId);
  if (!current) return failure('用户不存在', 'not_found', 404);
  const settings = parseUserSetting(current.setting);

  settings.notify_type = notifyType;
  settings.quota_warning_threshold = threshold;
  settings.accept_unset_model_ratio_model = Boolean(body.accept_unset_model_ratio_model);
  settings.record_ip_log = Boolean(body.record_ip_log);
  if (has(body, 'quota_warning_enabled') && body.quota_warning_enabled !== null) {
    settings.quota_warning_enabled = Boolean(body.quota_warning_enabled);
  }
  if (Number(current.role) >= 10) {
    if (has(body, 'upstream_model_update_notify_enabled') && body.upstream_model_update_notify_enabled !== null) {
      settings.upstream_model_update_notify_enabled = Boolean(body.upstream_model_update_notify_enabled);
    }
    if (has(body, 'channel_notify_enabled') && body.channel_notify_enabled !== null) {
      settings.channel_notify_enabled = Boolean(body.channel_notify_enabled);
    }
  }

  // Only the selected channel keeps its config (upstream clears the rest).
  settings.webhook_url = '';
  settings.webhook_secret = '';
  settings.notification_email = '';
  settings.bark_url = '';
  settings.gotify_url = '';
  settings.gotify_token = '';
  settings.gotify_priority = 0;
  switch (notifyType) {
    case 'webhook':
      settings.webhook_url = String(body.webhook_url);
      settings.webhook_secret = String(body.webhook_secret ?? '');
      break;
    case 'email':
      settings.notification_email = normalizeEmail(body.notification_email ?? '');
      break;
    case 'bark':
      settings.bark_url = String(body.bark_url);
      break;
    case 'gotify': {
      settings.gotify_url = String(body.gotify_url);
      settings.gotify_token = String(body.gotify_token);
      const priority = Number(body.gotify_priority ?? 0);
      settings.gotify_priority = priority >= 0 && priority <= 10 ? priority : 5;
      break;
    }
    default:
      break;
  }

  await persistSetting(DB, userId, settings, nowSec());
  return success({}, '设置已更新');
}

// ---- GET /api/user/aff -----------------------------------------------------

function randomAffCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

export async function getAffCode(DB, userId, { generate = randomAffCode, now = nowSec() } = {}) {
  const row = await dbFirst(
    DB,
    'SELECT id, aff_code FROM users WHERE id = ? AND deleted_at IS NULL',
    Number(userId)
  );
  if (!row) return failure('用户不存在', 'not_found', 404);
  if (row.aff_code) return success(row.aff_code);

  // Retry a few times in case the random code collides with a UNIQUE index.
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = String(generate()).slice(0, 32);
    if (!code) continue;
    const clash = await dbFirst(DB, 'SELECT id FROM users WHERE aff_code = ?', code);
    if (clash) continue;
    await dbRun(
      DB,
      'UPDATE users SET aff_code = ?, updated_at = ? WHERE id = ?',
      code, now, userId
    );
    await hotpath.invalidateUserForDB(DB, userId);
    return success(code);
  }
  return failure('邀请码生成失败，请稍后重试', 'conflict', 500);
}

// ---- GET /api/user/self/groups --------------------------------------------

export async function getSelfGroups(DB, userId, { maps } = {}) {
  const row = await dbFirst(
    DB,
    'SELECT id, group_name FROM users WHERE id = ? AND deleted_at IS NULL',
    Number(userId)
  );
  if (!row) return failure('用户不存在', 'not_found', 404);
  const ratioMaps = maps || await getRatioMaps(DB);
  return success(usableGroups(row.group_name || 'default', ratioMaps));
}

// ---- DELETE /api/user/self -------------------------------------------------
//
// Soft delete (upstream model.User.Delete): deleted_at is set, the auth version
// is bumped, sessions are revoked and the user's tokens are removed. Root
// accounts are refused. Hard deletion stays an admin operation (db.deleteUserAdmin).
export async function deleteSelf(DB, userId, { now = nowSec() } = {}) {
  const row = await dbFirst(
    DB,
    'SELECT id, username, role FROM users WHERE id = ? AND deleted_at IS NULL',
    Number(userId)
  );
  if (!row) return failure('用户不存在', 'not_found', 404);
  if (Number(row.role) === ROLE_ROOT) {
    return failure('不能删除超级管理员账号', 'forbidden', 403);
  }

  const kv = hotpath.kvFor(DB);
  if (kv) await hotpath.invalidateUserAndTokens(DB, kv, userId);
  // GAP-034: token deletion is a GORM-style soft delete (retention), not a
  // physical purge; the same count contract is kept for the caller.
  const tokenResult = await db.deleteTokensForUser(DB, userId, kv);
  await bumpAuthVersion(DB, userId, now);
  await revokeAllSessions(DB, userId, 'user_deleted', now);
  await dbRun(
    DB,
    'UPDATE users SET deleted_at = ?, status = 2, updated_at = ? WHERE id = ?',
    now, now, userId
  );
  return success({ revoked_access_tokens: tokenResult?.meta?.changes ?? 0 });
}

// ---- email binding ---------------------------------------------------------
//
// Upstream binds email through /api/oauth/email/bind/start|resend|bind, which
// requires a verification code. This helper performs only the atomic
// normalise/unique/store step; the wiring must gate it on verification
// (GAP-015), otherwise it is an account-takeover vector.
export async function changeEmail(DB, userId, email, { now = nowSec() } = {}) {
  const normalized = normalizeEmail(email);
  if (!isValidEmail(normalized)) return failure('邮箱地址无效', 'invalid_email');
  const row = await dbFirst(
    DB,
    'SELECT id FROM users WHERE id = ? AND deleted_at IS NULL',
    Number(userId)
  );
  if (!row) return failure('用户不存在', 'not_found', 404);
  const clash = await dbFirst(
    DB,
    'SELECT id FROM users WHERE LOWER(email) = ? AND id <> ?',
    normalized, userId
  );
  if (clash) return failure('该邮箱已被使用', 'email_taken', 409);
  await dbRun(
    DB,
    'UPDATE users SET email = ?, updated_at = ? WHERE id = ?',
    normalized, now, userId
  );
  await hotpath.invalidateUserForDB(DB, userId);
  return success({ email: normalized });
}

// ---- login touch -----------------------------------------------------------

export async function touchLastLogin(DB, userId, { now = nowSec() } = {}) {
  await dbRun(DB, 'UPDATE users SET last_login_at = ? WHERE id = ?', now, userId);
  await hotpath.invalidateUserForDB(DB, userId);
  return now;
}

// ---- shared internals ------------------------------------------------------

async function persistSetting(DB, userId, setting, now) {
  await dbRun(
    DB,
    'UPDATE users SET setting = ?, updated_at = ? WHERE id = ?',
    serializeUserSetting(setting), now, userId
  );
  await hotpath.invalidateUserForDB(DB, userId);
}

// auth_user_versions is created lazily by src/auth/schema.js; a missing row
// means version 1, so upsert +1 is equivalent to upstream IncrementUserAuthVersion.
export async function bumpAuthVersion(DB, userId, now = nowSec()) {
  await dbRun(
    DB,
    `INSERT INTO auth_user_versions (user_id, auth_version, updated_at)
     VALUES (?, 1, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       auth_version = auth_user_versions.auth_version + 1,
       updated_at = excluded.updated_at`,
    userId, now
  );
  const row = await dbFirst(DB, 'SELECT auth_version FROM auth_user_versions WHERE user_id = ?', userId);
  const version = Number(row?.auth_version ?? 1);
  // GAP-021(new-api): users.auth_version is authoritative for sid-bearing
  // cookies; sync it here so service-layer password changes revoke sessions.
  try {
    await dbRun(DB, 'UPDATE users SET auth_version = ? WHERE id = ?', version, userId);
    const rows = await dbAll(DB, 'SELECT sid FROM sessions WHERE user_id = ? AND revoked = 0', userId);
    for (const s of rows) await hotpath.cacheDelete(hotpath.kvFor(DB), hotpath.CACHE_KEYS.session(s.sid));
    await dbRun(DB, 'UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0', userId);
  } catch { /* legacy database without the sessions table */ }
  return version;
}

async function revokeAllSessions(DB, userId, reason, now) {
  await dbRun(
    DB,
    `UPDATE auth_sessions SET revoked_at = ?, revoked_reason = ?
     WHERE user_id = ? AND revoked_at = 0`,
    now, reason, userId
  );
}

// Exposed for integration/tests: enumerate the columns this module reads that
// may not exist yet, so wiring can fail loudly instead of returning undefined.
export async function missingUserColumns(DB) {
  const rows = await dbAll(DB, 'PRAGMA table_info(users)');
  const present = new Set(rows.map((r) => r.name));
  const required = [
    'display_name', 'setting', 'aff_code', 'deleted_at', 'auth_version',
  ];
  return required.filter((name) => !present.has(name));
}
