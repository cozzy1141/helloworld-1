// newapi · iteration G · D1 schema for the auth modules.
//
// Every statement is CREATE TABLE/INDEX IF NOT EXISTS, so `applyAuthSchema` is
// idempotent and safe to run on an existing database (local or remote) at boot,
// from a one-off script, or from a test. `auth_version` is NOT an ALTER TABLE on
// `users`: it lives in `auth_user_versions`, created lazily by the service, so
// the existing users table is never modified.

import { requireDb } from './shared.js';

export const AUTH_SCHEMA = [
  // ---- upstream Passkey (model/passkey.go equivalence) ----
  // One discoverable credential per user: `user_id` is UNIQUE, so registration
  // replaces an existing credential only after the new one is fully verified
  // (the writer deletes + inserts in one batch when replacing).
  `CREATE TABLE IF NOT EXISTS auth_passkeys (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     user_id       INTEGER NOT NULL UNIQUE,
     credential_id TEXT NOT NULL UNIQUE,          -- base64url raw credential id
     public_key    TEXT NOT NULL,                 -- base64url DER SubjectPublicKeyInfo
     alg           INTEGER NOT NULL,              -- COSE alg of the credential key (-7 = ES256)
     sign_count    INTEGER NOT NULL DEFAULT 0,
     user_handle   TEXT NOT NULL DEFAULT '',      -- base64url; upstream uses the decimal user id
     rp_id         TEXT NOT NULL,
     transports    TEXT NOT NULL DEFAULT '',      -- comma separated, e.g. "internal,hybrid"
     backup_eligible INTEGER NOT NULL DEFAULT 0,
     backup_state  INTEGER NOT NULL DEFAULT 0,
     aaguid        TEXT NOT NULL DEFAULT '',      -- hex, allows "this runner has no passkey"
     name          TEXT NOT NULL DEFAULT '',
     created_at    INTEGER NOT NULL,
     last_used_at  INTEGER NOT NULL DEFAULT 0
   )`,
  'CREATE INDEX IF NOT EXISTS idx_auth_passkeys_user ON auth_passkeys(user_id)',

  // ---- upstream auth_flow (model/auth_flow.go equivalence) ----
  // Server-side challenge store keyed by a one-time flow token. Rows are
  // consumed by a conditional DELETE, which makes each challenge single-use
  // even under concurrent finish requests. `challenge` is the raw WebAuthn
  // challenge (base64url) and is echoed back in clientDataJSON, so this table
  // must not be exposed to untrusted readers.
  `CREATE TABLE IF NOT EXISTS auth_flows (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     token_hash      TEXT NOT NULL UNIQUE,        -- sha256(flow token)
     purpose         TEXT NOT NULL,               -- passkey_login | passkey_register | passkey_stepup
     user_id         INTEGER,
     user_handle     TEXT NOT NULL DEFAULT '',
     allowed_creds   TEXT NOT NULL DEFAULT '[]',  -- JSON [credential_id] for register exclusion
     rp_id           TEXT NOT NULL,
     challenge       TEXT NOT NULL,
     scope           TEXT NOT NULL DEFAULT '',
     context_json    TEXT NOT NULL DEFAULT '{}',
     created_at      INTEGER NOT NULL,
     expires_at      INTEGER NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_auth_flows_expires ON auth_flows(expires_at)',

  // ---- upstream login sessions (controller/auth_session.go) ----
  // The session cookie becomes "{sid}.{sig}". `auth_version` pins the session
  // to the user's version at login; rotating the version (password / passkey /
  // 2FA change) revokes every session at once. revoked_at != 0 means revoked.
  `CREATE TABLE IF NOT EXISTS auth_sessions (
     sid            TEXT PRIMARY KEY,
     user_id        INTEGER NOT NULL,
     auth_version   INTEGER NOT NULL DEFAULT 1,
     ip             TEXT NOT NULL DEFAULT '',
     user_agent     TEXT NOT NULL DEFAULT '',
     created_at     INTEGER NOT NULL,
     last_active_at INTEGER NOT NULL,
     expires_at     INTEGER NOT NULL,
     revoked_at     INTEGER NOT NULL DEFAULT 0,
     revoked_reason TEXT NOT NULL DEFAULT ''
   )`,
  'CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id)',

  // Lazy per-user auth version. A missing row means version 1.
  `CREATE TABLE IF NOT EXISTS auth_user_versions (
     user_id      INTEGER PRIMARY KEY,
     auth_version INTEGER NOT NULL DEFAULT 1,
     updated_at   INTEGER NOT NULL
   )`,

  // ---- upstream panel access tokens (controller/access_tokens.go) ----
  // Only sha256(token) is stored. `token_shape` is the route permission table's
  // snapshot at issue time, used when a route has no hand-declared permission
  // (enforcement always prefers the richer hand table in access_token.js).
  `CREATE TABLE IF NOT EXISTS auth_access_tokens (
     id             INTEGER PRIMARY KEY AUTOINCREMENT,
     user_id        INTEGER NOT NULL,
     name           TEXT NOT NULL,
     token_hash     TEXT NOT NULL UNIQUE,
     token_hint     TEXT NOT NULL,                -- "pat-xxxxxxxx…last4"
     scopes         TEXT NOT NULL DEFAULT '[]',   -- JSON array, normalized (sorted, unique)
     expires_at     INTEGER NOT NULL DEFAULT 0,   -- 0 = never
     created_at     INTEGER NOT NULL,
     last_used_at   INTEGER NOT NULL DEFAULT 0,
     last_used_ip   TEXT NOT NULL DEFAULT ''
   )`,
  'CREATE INDEX IF NOT EXISTS idx_auth_access_tokens_user ON auth_access_tokens(user_id)',

  // ---- middleware/audit.go :: AccessTokenAudit() ----
  // One row per request carrying a dashboard access token (successful or
  // rejected), plus the security audit rows written by PAT management.
  // Only the sha256 fingerprint is persisted; raw tokens never reach D1.
  `CREATE TABLE IF NOT EXISTS access_token_audit (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     request_id      TEXT NOT NULL DEFAULT '',
     user_id         INTEGER NOT NULL DEFAULT 0,
     username        TEXT NOT NULL DEFAULT '',
     actor_role      INTEGER NOT NULL DEFAULT 0,
     category        TEXT NOT NULL DEFAULT 'access_token',
     action          TEXT NOT NULL DEFAULT 'request',
     method          TEXT NOT NULL DEFAULT '',
     path            TEXT NOT NULL DEFAULT '',
     status          INTEGER NOT NULL DEFAULT 0,
     success         INTEGER NOT NULL DEFAULT 0,
     auth_method     TEXT NOT NULL DEFAULT 'access_token',
     token_ref       TEXT NOT NULL DEFAULT '',
     failure_reason  TEXT NOT NULL DEFAULT '',
     required_scope  TEXT NOT NULL DEFAULT '',
     detail          TEXT NOT NULL DEFAULT '',
     created_at      INTEGER NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_access_token_audit_user ON access_token_audit(user_id, id)',

  // ---- upstream authz (service/authz + model/authz_role.go) ----
  // Custom roles only; the built-in `user` / `admin` / `root` roles are computed
  // in code. `authz_bindings` stores role -> permission ("*" = every permission
  // known to the catalog, including ones added later).
  `CREATE TABLE IF NOT EXISTS authz_roles (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     key         TEXT NOT NULL UNIQUE,
     name        TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     enabled     INTEGER NOT NULL DEFAULT 1,
     sort        INTEGER NOT NULL DEFAULT 0,
     created_at  INTEGER NOT NULL,
     updated_at  INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS authz_bindings (
     role_key   TEXT NOT NULL,
     permission TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (role_key, permission)
   )`,
  // Users holding custom roles (upstream assignments). One row per (user, role).
  `CREATE TABLE IF NOT EXISTS authz_user_roles (
     user_id    INTEGER NOT NULL,
     role_key   TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (user_id, role_key)
   )`,
];

export const AUTH_TABLE_NAMES = [
  'auth_passkeys', 'auth_flows', 'auth_sessions', 'auth_user_versions',
  'auth_access_tokens', 'access_token_audit', 'authz_roles', 'authz_bindings', 'authz_user_roles',
];

export async function applyAuthSchema(env) {
  const DB = requireDb(env);
  await DB.batch(AUTH_SCHEMA.map((sql) => DB.prepare(sql)));
  return AUTH_TABLE_NAMES;
}

// Maintenance: drop expired, unconsumed flows. Called by the daily scheduled
// handler (in addition to the existing rate-limit cleanup).
export async function cleanupAuthFlows(env, now = Math.floor(Date.now() / 1000)) {
  const DB = requireDb(env);
  const res = await DB.prepare('DELETE FROM auth_flows WHERE expires_at < ?').bind(now).run();
  return (res && res.meta && res.meta.changes) || 0;
}
