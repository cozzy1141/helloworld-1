// newapi · iteration G · D1 I/O layer for the auth modules (new file).
//
// src/auth/{passkey,session,access_token,authz}.js are pure logic that reads
// and writes D1 directly. This module is the single seam between them and the
// Worker handlers: it owns
//   * the idempotent DDL / maintenance for every table they use (existing
//     auth tables plus the two new passkey-proof tables defined here),
//   * user lookup semantics (active users only, `status = 1`),
//   * the options key/value store used by /api/option/passkey/domains,
//   * the session -> `ctx.user` bridge for the route adapters.
// Nothing in here writes a Response; handlers stay in passkey_http.js.

import { dbFirst, requireDb } from './shared.js';

// Tables introduced in this iteration by the session-bound proof design.
export const PASSKEY_PROOF_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS auth_passkey_pending (
     id            TEXT PRIMARY KEY,
     user_id       INTEGER NOT NULL,
     session_basis TEXT NOT NULL,
     scope         TEXT NOT NULL,
     context_hash  TEXT NOT NULL,
     created_at    INTEGER NOT NULL,
     expires_at    INTEGER NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_auth_passkey_pending_expires ON auth_passkey_pending(expires_at)',
  `CREATE TABLE IF NOT EXISTS auth_passkey_session_proofs (
     session_basis TEXT NOT NULL,
     user_id       INTEGER NOT NULL,
     method        TEXT NOT NULL,
     scope         TEXT NOT NULL,
     context_hash  TEXT NOT NULL,
     proof_hash    TEXT NOT NULL UNIQUE,
     created_at    INTEGER NOT NULL,
     expires_at    INTEGER NOT NULL,
     PRIMARY KEY (session_basis, scope, context_hash)
   )`,
  'CREATE INDEX IF NOT EXISTS idx_auth_passkey_session_proofs_expires ON auth_passkey_session_proofs(expires_at)',
];

// One call, safe to repeat. Runs every auth module's own ensure() (which each
// create their subset) plus this module's two tables.
export async function ensureAuthSchema(env) {
  const DB = requireDb(env);
  await DB.batch(PASSKEY_PROOF_SCHEMA.map((sql) => DB.prepare(sql)));
  return true;
}

// Daily scheduled-job cleanup: expired flows, pendings and proofs.
export async function cleanupAuthTables(env, now = Math.floor(Date.now() / 1000)) {
  const DB = requireDb(env);
  const res = await DB.batch([
    DB.prepare('DELETE FROM auth_flows WHERE expires_at < ?').bind(now),
    DB.prepare('DELETE FROM auth_passkey_pending WHERE expires_at < ?').bind(now),
    DB.prepare('DELETE FROM auth_passkey_session_proofs WHERE expires_at < ?').bind(now),
  ]);
  return res.map((r) => (r && r.meta && r.meta.changes) || 0);
}

// Active user by id — same contract as src/db.js::getUserById.
export async function loadActiveUser(env, userId) {
  return dbFirst(requireDb(env), 'SELECT * FROM users WHERE id = ? AND status = 1', userId);
}

// Any-status user (admins manage banned accounts too).
export async function loadUserAnyStatus(env, userId) {
  return dbFirst(requireDb(env), 'SELECT id, username, status, role FROM users WHERE id = ?', userId);
}

export async function userExists(env, userId) {
  const row = await dbFirst(requireDb(env), 'SELECT id FROM users WHERE id = ?', userId);
  return !!row;
}

// ---- options store (the `options` key/value table from schema.sql) ----
export function optionStore(env) {
  const DB = requireDb(env);
  const cache = new Map();
  return {
    async get(key) {
      if (cache.has(key)) return cache.get(key);
      const row = await dbFirst(DB, 'SELECT value FROM options WHERE key = ?', key);
      const v = row ? row.value : null;
      cache.set(key, v);
      return v;
    },
    async put(key, value) {
      await DB.prepare('INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .bind(key, String(value ?? '')).run();
      cache.set(key, String(value ?? ''));
    },
    async putAll(values) {
      // D1 batch = one transaction: rp_id, legacy rp ids and origins change
      // together (upstream keeps them transactional as well).
      const stmts = Object.entries(values).map(([k, v]) => DB.prepare(
        'INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).bind(k, String(v ?? '')));
      await DB.batch(stmts);
      for (const [k, v] of Object.entries(values)) cache.set(k, String(v ?? ''));
    },
  };
}

// Passkey domain settings in the shape passkey_domains.js expects.
export async function loadPasskeyDomainSettings(env) {
  const store = env.__passkeyOptionStore || optionStore(env);
  const [rpId, legacyRpIds, origins, serverAddress] = await Promise.all([
    store.get('passkey.rp_id'), store.get('passkey.legacy_rp_ids'),
    store.get('passkey.origins'), store.get('ServerAddress'),
  ]);
  return {
    rpId: rpId || '', legacyRpIds: legacyRpIds || '', origins: origins || '',
    serverAddress: serverAddress || String(env.SERVER_ADDRESS || ''),
  };
}
