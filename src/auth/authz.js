// newapi · iteration G · RBAC / permission catalog (upstream service/authz).
//
// Upstream model at 185e1e5:
//   * a runtime registry of resources; each action has `DefaultRoles`;
//   * built-in roles root (superuser: every permission) and admin (only the
//     actions whose DefaultRoles list "admin");
//   * custom roles are rows in `authz_roles` and can bind any catalog
//     permission (upstream: authz_role.go + authz_bindings).
// This module mirrors that with the same evaluation order and fails closed on
// anything unknown:
//
//   root  > explicit per-user allow/deny override > custom role grants
//         > admin baseline > plain user (no admin permission)
//
// The local numeric roles map the same way upstream does: role >= 100 is root,
// role >= 10 is admin (ROLE_ROOT / ROLE_ADMIN in src/index.js).

import { dbAll, dbFirst, nowSec, randomId, requireDb } from './shared.js';
import { AUTH_SCHEMA } from './schema.js';

export const ROLE_USER_NUM = 1;
export const ROLE_ADMIN_NUM = 10;
export const ROLE_ROOT_NUM = 100;
export const BUILT_IN_ROLES = ['root', 'admin'];

// ---- catalog ----
// Upstream naming is kept where the CF edition has the same feature; the
// `code` field is the numeric-code counterpart of upstream's string error
// codes (AUTH_FORBIDDEN etc.) and is safe to show in a UI.
const RESOURCES = [
  {
    key: 'user', label: '用户管理', actions: [
      { action: 'read', defaultRoles: ['admin'] },
      { action: 'write', defaultRoles: ['admin'] },
      { action: 'manage', defaultRoles: ['admin'] }, // role changes / bans only
    ],
  },
  {
    key: 'token', label: '令牌管理', actions: [
      { action: 'read', defaultRoles: [] }, // API keys ("令牌") are per-user
      { action: 'write', defaultRoles: [] },
    ],
  },
  {
    key: 'channel', label: '渠道管理', actions: [
      { action: 'read', defaultRoles: ['admin'] },
      { action: 'operate', defaultRoles: ['admin'] },
      { action: 'write', defaultRoles: ['admin'] },
      { action: 'sensitive_write', defaultRoles: [] }, // upstream default: root only
      { action: 'secret_view', defaultRoles: [] },     // upstream default: root only
    ],
  },
  {
    key: 'redemption', label: '兑换码', actions: [
      { action: 'read', defaultRoles: ['admin'] },
      { action: 'write', defaultRoles: ['admin'] },
    ],
  },
  {
    key: 'log', label: '日志管理', actions: [
      { action: 'read', defaultRoles: ['admin'] },
      { action: 'audit', defaultRoles: ['admin'] },
      { action: 'cleanup', defaultRoles: ['admin'] },
    ],
  },
  {
    key: 'data', label: '运营数据', actions: [
      { action: 'read', defaultRoles: ['admin'] },
    ],
  },
  {
    key: 'option', label: '系统设置', actions: [
      { action: 'read', defaultRoles: ['admin'] },
      { action: 'write', defaultRoles: [] }, // upstream: option write is root-only by default
    ],
  },
  {
    key: 'group', label: '分组', actions: [
      { action: 'read', defaultRoles: ['admin'] },
      { action: 'write', defaultRoles: ['admin'] },
    ],
  },
  {
    key: 'audit', label: '审计', actions: [
      { action: 'read', defaultRoles: [] }, // root only by default
    ],
  },
  {
    key: 'passkey', label: 'Passkey 管理', actions: [
      { action: 'reset', defaultRoles: ['admin'] }, // admin reset of *other* users
    ],
  },
  {
    key: 'session', label: '会话管理', actions: [
      { action: 'revoke', defaultRoles: ['admin'] }, // revoke other users' sessions
    ],
  },
  {
    key: 'authz', label: '权限管理', actions: [
      { action: 'read', defaultRoles: ['admin'] },
      { action: 'write', defaultRoles: [] },
    ],
  },
];

const INDEX = new Map();
const ALL = [];
for (const r of RESOURCES) {
  const actions = new Map();
  for (const a of r.actions) {
    const perm = { resource: r.key, action: a.action, id: `${r.key}:${a.action}`, defaultRoles: [...a.defaultRoles] };
    actions.set(a.action, perm);
    ALL.push(perm);
  }
  INDEX.set(r.key, { ...r, actions });
}

export function catalog() {
  return RESOURCES.map((r) => ({
    resource: r.key,
    label: r.label,
    actions: r.actions.map((a) => ({ action: a.action, defaultRoles: [...a.defaultRoles], id: `${r.key}:${a.action}` })),
  }));
}

export const ALL_PERMISSIONS = ALL.map((p) => p.id);

// Parse "resource:action" or { resource, action }. Returns null when unknown.
export function parsePermission(perm) {
  if (perm && typeof perm === 'object') {
    const r = INDEX.get(String(perm.resource || ''));
    if (!r) return null;
    return r.actions.get(String(perm.action || '')) || null;
  }
  const s = String(perm || '');
  const i = s.indexOf(':');
  if (i <= 0 || s.indexOf(':', i + 1) !== -1) return null;
  const r = INDEX.get(s.slice(0, i));
  if (!r) return null;
  return r.actions.get(s.slice(i + 1)) || null;
}

export function isKnownPermission(perm) { return parsePermission(perm) !== null; }

// Normalise a scope/permission list: trim, drop empties, validate, sort, dedupe.
// Returns { ok, value } or { ok: false, invalid: [entries] }.
export function normalizePermissionList(list) {
  if (!Array.isArray(list)) return { ok: false, invalid: ['<not an array>'] };
  const good = new Set();
  const bad = [];
  for (const raw of list) {
    if (typeof raw !== 'string' || raw.trim() === '') { bad.push(String(raw)); continue; }
    const s = raw.trim();
    if (isKnownPermission(s)) good.add(s); else bad.push(s);
  }
  if (bad.length) return { ok: false, invalid: bad };
  return { ok: true, value: [...good].sort() };
}

// ---- role resolution ----
// Accepts the local user row (numeric role) or upstream role keys
// ({ roles: ['admin'] } / { roleKeys: [...] } / a string).
export function builtInRoleOf(user) {
  if (!user) return null;
  if (Array.isArray(user.roles) && user.roles.length) {
    if (user.roles.includes('root') || user.roles.includes('superuser')) return 'root';
    if (user.roles.includes('admin')) return 'admin';
    return null;
  }
  if (typeof user.roleKey === 'string') {
    if (user.roleKey === 'root' || user.roleKey === 'superuser') return 'root';
    if (user.roleKey === 'admin') return 'admin';
    return null;
  }
  const n = Number(user.role);
  if (!Number.isFinite(n)) return null;
  if (n >= ROLE_ROOT_NUM) return 'root';
  if (n >= ROLE_ADMIN_NUM) return 'admin';
  return null;
}

export function isRoot(user) { return builtInRoleOf(user) === 'root'; }
export function isAdminUser(user) { return builtInRoleOf(user) !== null; }

function defaultGrant(builtIn, perm) {
  if (builtIn === 'root') return true;
  return builtIn === 'admin' && perm.defaultRoles.includes('admin');
}

// Pure evaluation against a loaded principal:
//   principal = { builtIn: 'root'|'admin'|null, customRoles: [{key, bindings:[...]}],
//                 overrides: [{permission, effect:'allow'|'deny'}] }
export function evaluatePermission(principal, perm) {
  const p = parsePermission(perm);
  if (!p) return false; // unknown permission => deny (fail closed)
  if (principal.builtIn === 'root') return true;
  const id = p.id;
  for (const o of principal.overrides || []) {
    if (o.permission !== id && o.permission !== '*') continue;
    return o.effect === 'allow';
  }
  for (const role of principal.customRoles || []) {
    for (const b of role.bindings || []) {
      if (b === '*' || b === id) return true;
    }
  }
  return defaultGrant(principal.builtIn, p);
}

// Built-in role self-permission: can `operator` manage `target`? Mirrors
// upstream canManageTargetRole (src/index.js canManageTarget): root manages all,
// admin only strictly lower numeric roles.
export function canManageTarget(operator, target) {
  const op = builtInRoleOf(operator);
  if (!op) return false;
  if (op === 'root') return true;
  const t = Number((target && target.role) ?? 0);
  const o = Number((operator && operator.role) ?? 0);
  return Number.isFinite(t) && o > t && t < ROLE_ROOT_NUM;
}

// ---- persistence ----
export async function ensureAuthzSchema(env) {
  const DB = requireDb(env);
  await DB.batch(AUTH_SCHEMA.filter((s) => /authz_|auth_user_versions/.test(s)).map((s) => DB.prepare(s)));
}

export function validateRoleKey(key) {
  const s = String(key || '').trim();
  if (!/^[a-z][a-z0-9_-]{1,63}$/.test(s)) return { ok: false, error: 'role key must match [a-z][a-z0-9_-]{1,63}' };
  if (BUILT_IN_ROLES.includes(s)) return { ok: false, error: `role key "${s}" is built in` };
  return { ok: true, value: s };
}

export async function loadRoles(env) {
  const DB = requireDb(env);
  const roles = await dbAll(DB, 'SELECT * FROM authz_roles ORDER BY sort, id');
  const binds = await dbAll(DB, 'SELECT role_key, permission FROM authz_bindings ORDER BY role_key, permission');
  const byRole = new Map();
  for (const b of binds) {
    if (!byRole.has(b.role_key)) byRole.set(b.role_key, []);
    byRole.get(b.role_key).push(b.permission);
  }
  return roles.map((r) => ({
    key: r.key, name: r.name, description: r.description || '', enabled: !!r.enabled,
    sort: r.sort, builtIn: BUILT_IN_ROLES.includes(r.key),
    bindings: (byRole.get(r.key) || []).filter((p) => p === '*' || isKnownPermission(p)),
    created_at: r.created_at, updated_at: r.updated_at,
  }));
}

export async function createRole(env, { key, name, description = '', bindings = [], sort = 0 } = {}) {
  const k = validateRoleKey(key);
  if (!k.ok) return { ok: false, error: k.error };
  const n = String(name || '').trim();
  if (!n || n.length > 100) return { ok: false, error: 'name must be 1..100 characters' };
  const norm = normalizeBindings(bindings);
  if (!norm.ok) return { ok: false, error: `unknown permissions: ${norm.invalid.join(', ')}` };
  const DB = requireDb(env);
  const now = nowSec();
  try {
    await DB.batch([
      DB.prepare('INSERT INTO authz_roles (key, name, description, enabled, sort, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)')
        .bind(k.value, n, String(description || '').slice(0, 1000), Math.trunc(Number(sort) || 0), now, now),
      ...norm.value.map((p) => DB.prepare('INSERT INTO authz_bindings (role_key, permission, created_at) VALUES (?, ?, ?)').bind(k.value, p, now)),
    ]);
  } catch (e) {
    if (/UNIQUE/i.test(String(e && e.message))) return { ok: false, error: 'role key already exists' };
    throw e;
  }
  return { ok: true, key: k.value };
}

function normalizeBindings(bindings) {
  if (!Array.isArray(bindings)) return { ok: false, invalid: ['<not an array>'] };
  const good = new Set();
  const bad = [];
  for (const raw of bindings) {
    const s = String(raw || '').trim();
    if (s === '*') { good.add('*'); continue; }
    if (isKnownPermission(s)) good.add(s); else bad.push(s);
  }
  if (bad.length) return { ok: false, invalid: bad };
  return { ok: true, value: [...good].sort() };
}

export async function updateRole(env, key, patch = {}) {
  const k = validateRoleKey(key);
  if (!k.ok) return { ok: false, error: k.error };
  const DB = requireDb(env);
  const row = await dbFirst(DB, 'SELECT key FROM authz_roles WHERE key = ?', k.value);
  if (!row) return { ok: false, error: 'role not found', status: 404 };
  const now = nowSec();
  const stmts = [];
  if (patch.name !== undefined) {
    const n = String(patch.name || '').trim();
    if (!n || n.length > 100) return { ok: false, error: 'name must be 1..100 characters' };
    stmts.push(DB.prepare('UPDATE authz_roles SET name = ?, updated_at = ? WHERE key = ?').bind(n, now, k.value));
  }
  if (patch.description !== undefined) {
    stmts.push(DB.prepare('UPDATE authz_roles SET description = ?, updated_at = ? WHERE key = ?')
      .bind(String(patch.description || '').slice(0, 1000), now, k.value));
  }
  if (patch.enabled !== undefined) {
    stmts.push(DB.prepare('UPDATE authz_roles SET enabled = ?, updated_at = ? WHERE key = ?')
      .bind(patch.enabled ? 1 : 0, now, k.value));
  }
  if (patch.sort !== undefined) {
    stmts.push(DB.prepare('UPDATE authz_roles SET sort = ?, updated_at = ? WHERE key = ?')
      .bind(Math.trunc(Number(patch.sort) || 0), now, k.value));
  }
  if (patch.bindings !== undefined) {
    const norm = normalizeBindings(patch.bindings);
    if (!norm.ok) return { ok: false, error: `unknown permissions: ${norm.invalid.join(', ')}` };
    stmts.push(DB.prepare('DELETE FROM authz_bindings WHERE role_key = ?').bind(k.value));
    for (const p of norm.value) {
      stmts.push(DB.prepare('INSERT INTO authz_bindings (role_key, permission, created_at) VALUES (?, ?, ?)').bind(k.value, p, now));
    }
  }
  if (stmts.length) await DB.batch(stmts);
  return { ok: true };
}

export async function deleteRole(env, key) {
  const k = validateRoleKey(key);
  if (!k.ok) return { ok: false, error: k.error };
  const DB = requireDb(env);
  const held = await dbFirst(DB, 'SELECT COUNT(*) AS n FROM authz_user_roles WHERE role_key = ?', k.value);
  if (held && Number(held.n) > 0) return { ok: false, error: 'role is assigned to users; reassign them first', status: 409 };
  const res = await DB.batch([
    DB.prepare('DELETE FROM authz_bindings WHERE role_key = ?').bind(k.value),
    DB.prepare('DELETE FROM authz_roles WHERE key = ?').bind(k.value),
  ]);
  const changes = Number(res && res[1] && res[1].meta && res[1].meta.changes);
  if (!changes) return { ok: false, error: 'role not found', status: 404 };
  return { ok: true };
}

export async function assignRoles(env, userId, roleKeys) {
  const DB = requireDb(env);
  const keys = [...new Set((Array.isArray(roleKeys) ? roleKeys : []).map((s) => String(s || '').trim()).filter(Boolean))];
  for (const key of keys) {
    const v = validateRoleKey(key);
    if (!v.ok) return { ok: false, error: v.error };
    const r = await dbFirst(DB, 'SELECT key, enabled FROM authz_roles WHERE key = ?', v.value);
    if (!r) return { ok: false, error: `role not found: ${key}`, status: 404 };
    if (!r.enabled) return { ok: false, error: `role is disabled: ${key}` };
  }
  const now = nowSec();
  await DB.batch([
    DB.prepare('DELETE FROM authz_user_roles WHERE user_id = ?').bind(userId),
    ...keys.map((k) => DB.prepare('INSERT INTO authz_user_roles (user_id, role_key, created_at) VALUES (?, ?, ?)').bind(userId, k, now)),
  ]);
  return { ok: true, roles: keys };
}

// Load a principal for a user row (all DB reads are scoped to the user id).
export async function loadPrincipal(env, user) {
  const DB = requireDb(env);
  const builtIn = builtInRoleOf(user);
  const held = await dbAll(DB,
    `SELECT r.key FROM authz_user_roles ur JOIN authz_roles r ON r.key = ur.role_key
     WHERE ur.user_id = ? AND r.enabled = 1 ORDER BY r.key`, user.id);
  const keys = held.map((h) => h.key);
  const binds = keys.length
    ? await dbAll(DB, `SELECT role_key, permission FROM authz_bindings WHERE role_key IN (${keys.map(() => '?').join(',')})`, ...keys)
    : [];
  const byKey = new Map(keys.map((k) => [k, { key: k, bindings: [] }]));
  for (const b of binds) byKey.get(b.role_key)?.bindings.push(b.permission);
  return { userId: user.id, builtIn, customRoles: [...byKey.values()], overrides: [] };
}

// DB-backed check used by handlers: can(env, user, 'channel:write').
export async function can(env, user, permission) {
  if (!user) return false;
  const principal = await loadPrincipal(env, user);
  return evaluatePermission(principal, permission);
}

// The permission list for a principal (custom roles + built-in + overrides).
export function permissionsFor(principal) {
  return ALL.filter((p) => evaluatePermission(principal, p.id)).map((p) => p.id);
}

// Upstream GET /api/authz/catalog payload: the catalog plus what the viewer can do.
export async function catalogForUser(env, user) {
  const principal = user ? await loadPrincipal(env, user) : { builtIn: null, customRoles: [], overrides: [] };
  const resources = catalog().map((r) => ({
    ...r,
    actions: r.actions.map((a) => ({ ...a, allowed: evaluatePermission(principal, `${r.resource}:${a.action}`) })),
  }));
  return {
    roles: BUILT_IN_ROLES,
    user_role: principal.builtIn,
    custom_roles: principal.customRoles.map((r) => r.key),
    permissions: user ? permissionsFor(principal) : [],
    resources,
  };
}

// Idempotent seed of a sample custom role, used only by tooling/tests.
export async function ensureRole(env, spec) {
  const DB = requireDb(env);
  const v = validateRoleKey(spec.key);
  if (!v.ok) return { ok: false, error: v.error };
  const exists = await dbFirst(DB, 'SELECT key FROM authz_roles WHERE key = ?', v.value);
  if (exists) return { ok: true, existed: true, key: v.value };
  return createRole(env, spec);
}

// Namespaced helper for callers that want a random non-colliding role key
// (e.g. "ops_ab12cd34"). Not part of upstream; kept tiny.
export function suggestRoleKey(prefix = 'role') {
  return `${prefix}_${randomId(4)}`.toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

