// newapi · GAP-024 · D1-backed Casbin-style policy rows.
//
// Upstream at 185e1e5 stores casbin_rule rows (sub, obj, act, eft) and evaluates
//   superuser role > explicit per-user effect > role baselines > deny,
// with the built-in admin role receiving the DefaultRoles baseline from the
// registry. Workers cannot load @casbin/casbin (its enforcer imports node:fs),
// so this module keeps the same policy shape in D1 and evaluates it with the
// pure evaluator in authz.js. No Node builtins, no npm dependency.
//
// Legacy local behaviour is deliberately preserved by the caller: numeric
// role >= 10 remains root-equivalent (requirePermission short-circuits). The
// policy rows add *fine-grained* grants/denials for users below admin.

import {
  dbAll, intArg, nowSec, requireDb, sqlArgs,
} from './shared.js';
import { evaluatePermission, loadPrincipal, parsePermission } from './authz.js';

const DDL = [
  `CREATE TABLE IF NOT EXISTS authz_policies (
     subject     TEXT NOT NULL,              -- "user:<id>" or "role:<key>"
     permission  TEXT NOT NULL,              -- "resource:action" from the catalog
     effect      TEXT NOT NULL,              -- "allow" | "deny"
     created_at  INTEGER NOT NULL,
     PRIMARY KEY (subject, permission)
   )`,
  'CREATE INDEX IF NOT EXISTS idx_authz_policies_subject ON authz_policies(subject)',
];

// D1 schema creation is idempotent, but an isolate should not replay DDL on
// every authorization check. Keyed by the binding object so multiple test DBs
// in one process stay independent.
const schemaReady = new WeakSet();

export async function ensureAuthzPolicySchema(env) {
  const DB = requireDb(env);
  if (schemaReady.has(DB)) return;
  await DB.batch(DDL.map((sql) => DB.prepare(sql)));
  schemaReady.add(DB);
}

export function userSubject(userId) { return `user:${Number(userId)}`; }
export function roleSubject(roleKey) { return `role:${String(roleKey)}`; }

function normalizeEffect(effect) {
  return String(effect || '').toLowerCase() === 'deny' ? 'deny' : 'allow';
}

function normalizePermission(permission) {
  const p = parsePermission(permission);
  if (!p) throw new Error(`unknown permission: ${String(permission)}`);
  return p.id;
}

// Replace all rows for one subject. Empty entries clear the subject's policy.
export async function replacePolicy(env, subject, entries = []) {
  const DB = requireDb(env);
  await ensureAuthzPolicySchema(env);
  const now = intArg(nowSec());
  const rows = new Map();
  for (const entry of entries) {
    const permission = normalizePermission(entry.permission ?? entry.id ?? entry);
    // Last write wins, matching how an operator edits a policy row in place.
    rows.set(permission, normalizeEffect(entry.effect));
  }
  const stmts = [DB.prepare('DELETE FROM authz_policies WHERE subject = ?').bind(String(subject))];
  for (const [permission, effect] of rows) {
    stmts.push(DB.prepare(
      'INSERT INTO authz_policies (subject, permission, effect, created_at) VALUES (?, ?, ?, ?)',
    ).bind(...sqlArgs([String(subject), permission, effect, now])));
  }
  await DB.batch(stmts);
  return { subject: String(subject), entries: [...rows].map(([permission, effect]) => ({ permission, effect })) };
}

export const replaceUserPolicy = (env, userId, entries) =>
  replacePolicy(env, userSubject(userId), entries);

export const replaceRolePolicy = (env, roleKey, entries) =>
  replacePolicy(env, roleSubject(roleKey), entries);

// Load the policy rows relevant to a user, in the evaluator's order:
// denies first (an explicit deny always wins over an allow), then allows.
// Role-level allows are folded into custom role bindings; role-level denies
// become overrides because authz.js applies overrides before role bindings.
export async function loadPolicyPrincipal(env, user) {
  const principal = await loadPrincipal(env, user); // needs authz_* tables
  await ensureAuthzPolicySchema(env);
  const DB = requireDb(env);
  const subjects = [userSubject(user.id), ...principal.customRoles.map((r) => roleSubject(r.key))];
  const rows = await dbAll(
    DB,
    `SELECT subject, permission, effect FROM authz_policies
      WHERE subject IN (${subjects.map(() => '?').join(',')})
      ORDER BY CASE effect WHEN 'deny' THEN 0 ELSE 1 END, subject, permission`,
    ...subjects,
  );
  const me = userSubject(user.id);
  const roleDenies = [];
  const userEntries = [];
  for (const row of rows) {
    const p = parsePermission(row.permission);
    if (!p) continue; // unknown row: fail closed, never grant
    const entry = { permission: p.id, effect: normalizeEffect(row.effect) };
    if (row.subject === me) {
      userEntries.push(entry);
    } else if (entry.effect === 'deny') {
      roleDenies.push(entry);
    } else {
      const role = principal.customRoles.find((r) => roleSubject(r.key) === row.subject);
      if (role && !role.bindings.includes(p.id)) role.bindings.push(p.id);
    }
  }
  principal.overrides = [
    ...userEntries.filter((e) => e.effect === 'deny'),
    ...roleDenies,
    ...userEntries.filter((e) => e.effect === 'allow'),
  ];
  return principal;
}

// Async DB-backed check used by router gates: policyAllows(env, user, perm).
// Root is short-circuited by evaluatePermission even when a deny row exists,
// matching upstream's superuser role.
export async function policyAllows(env, user, permission) {
  if (!user) return false;
  const p = parsePermission(permission);
  if (!p) return false;
  const principal = await loadPolicyPrincipal(env, user);
  return evaluatePermission(principal, p.id);
}
