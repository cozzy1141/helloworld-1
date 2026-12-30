// newapi · iteration G · panel access tokens (PAT) with scopes
// (upstream controller/access_token(s).go + service/access_token_scope.go +
// middleware/access_token_routes.go).
//
// Differences from upstream that matter for integration:
//   * Upstream tokens at 185e1e5 are 32-byte server-side sessions rotated with a
//     refresh cookie. The CF edition's sessions do not rotate, so a PAT here is
//     a standalone bearer credential `pat-<43 chars>`; only sha256(token) is
//     stored and the raw value is returned exactly once at creation.
//   * Scope rules are the same three kinds and the same route table: `scope`
//     (exact scope required), `any` (any valid PAT), `session` (PAT rejected).
//
// Enforcement: `authorizeAccessToken(request, env, opts)` is the middleware
// used by src/index.js (patAuthGate). It returns { status, body, headers } or
// null. PAT credentials are kept apart from GAP-021 dashboard sessions: a PAT
// never reads/writes auth_sessions, and session-only routes reject PATs with
// ACCESS_TOKEN_SESSION_REQUIRED. Every /api request carrying a pat- bearer is
// recorded in access_token_audit (fingerprint only, never the raw token).

import { builtInRoleOf } from './authz.js';
import { channelPermissionFor, optionPermissionFor } from './authz_guard.js';
import { AUTHZ_SCOPES } from './least_privilege.js';
import {
  dbAll, dbFirst, clientIp, getBearer, nowSec, randomBytes, requireDb, sha256Hex,
  timingSafeEqualStr, toInt,
} from './shared.js';
import { AUTH_SCHEMA } from './schema.js';

export const PAT_PREFIX = 'pat-';
export const MAX_TOKENS_PER_USER = 20;
export const MIN_LIFETIME_SEC = 3600;
export const DEFAULT_EXPIRY_DAYS = 30;
export const TOKEN_SCOPE_SEPARATOR = ':';

// ---- scope dictionary (upstream AccessTokenScopeDictionary; resources only) ----
export const STATIC_RESOURCES = [
  'profile', 'api_key', 'usage', 'wallet', 'account_security',
  'user', 'billing', 'model', 'deployment', 'log', 'redemption', 'group',
  'option', 'plugin', 'ops',
];

// Vacant resources: the CF edition has no endpoint for them yet. They are
// "known but not grantable" (upstream ErrAccessTokenScopeForbidden).
export const VACANT_RESOURCES = ['billing', 'model', 'deployment', 'plugin', 'ops', 'wallet'];

// Static (non-authz) scope list for the CF edition. Every endpoint that exists
// in src/index.js and is reachable with a PAT is in the route table below.
export const STATIC_SCOPES = [
  'profile:read', 'profile:write',
  'api_key:read', 'api_key:write', 'api_key:reveal',
  'usage:read',
  'account_security:read', 'account_security:write',
  'user:read', 'user:write',
  'log:read', 'redemption:read', 'redemption:write', 'group:read', 'group:write',
  'option:read', 'option:write',
];

// Authz-derived scopes ("<resource>:<action>") come from least_privilege.js so
// this module never carries a second copy of the catalog (upstream warns the
// two must not diverge).

// ---- route permission table ----
export const KIND_SCOPE = 'scope';
export const KIND_ANY = 'any';
export const KIND_SESSION = 'session';

function scope(method, path, s) { return [`${method} ${path}`, { kind: KIND_SCOPE, scope: s }]; }
function any(method, path) { return [`${method} ${path}`, { kind: KIND_ANY }]; }
function session(method, path) { return [`${method} ${path}`, { kind: KIND_SESSION }]; }

// Hand-written rules for the *existing* CF routes (paths and shapes taken from
// src/index.js handleUser / handleToken / handleLog / handleData / handleChannel
// ...), using the same scopes as the upstream table for the same operations.
export const ROUTE_RULES = Object.fromEntries([
  // self / profile
  scope('GET', '/api/user/self', 'profile:read'),
  scope('GET', '/api/user/models', 'profile:read'),
  scope('GET', '/api/user/groups', 'profile:read'),
  scope('PUT', '/api/user/self', 'profile:write'),
  scope('GET', '/api/user/aff', 'usage:read'),
  scope('GET', '/api/pricing', 'profile:read'),            // upstream: any
  scope('GET', '/api/user/checkin', 'profile:read'),
  scope('POST', '/api/user/checkin', 'profile:write'),
  scope('GET', '/api/user/topup/info', 'profile:read'),
  scope('GET', '/api/user/topup/self', 'profile:read'),
  // account security
  scope('GET', '/api/user/2fa', 'account_security:read'),
  scope('GET', '/api/user/2fa/status', 'account_security:read'),
  scope('POST', '/api/user/2fa/setup', 'account_security:write'),
  scope('POST', '/api/user/2fa/enable', 'account_security:write'),
  scope('POST', '/api/user/2fa/disable', 'account_security:write'),
  scope('GET', '/api/user/passkey', 'account_security:read'),
  scope('POST', '/api/user/passkey/register/begin', 'account_security:write'),
  scope('POST', '/api/user/passkey/register/finish', 'account_security:write'),
  scope('DELETE', '/api/user/passkey', 'account_security:write'),
  any('POST', '/api/user/passkey/verify/begin'),
  any('POST', '/api/user/passkey/verify/finish'),
  scope('POST', '/api/user/change_password', 'account_security:write'),
  scope('POST', '/api/user/update', 'profile:write'),
  // api keys (relay tokens)
  scope('GET', '/api/token/', 'api_key:read'),
  scope('GET', '/api/token', 'api_key:read'),
  scope('GET', '/api/token/search', 'api_key:read'),
  scope('GET', '/api/token/:id', 'api_key:read'),
  scope('POST', '/api/token/:id/reveal', 'api_key:reveal'),
  scope('POST', '/api/token/:id/key', 'api_key:reveal'),
  scope('POST', '/api/token/', 'api_key:write'),
  scope('POST', '/api/token', 'api_key:write'),
  scope('PUT', '/api/token/', 'api_key:write'),
  scope('PUT', '/api/token', 'api_key:write'),
  scope('DELETE', '/api/token/:id', 'api_key:write'),
  scope('POST', '/api/token/batch', 'api_key:write'),
  scope('GET', '/api/usage/token', 'usage:read'),
  scope('GET', '/api/usage/token/', 'usage:read'),
  // usage / logs (self vs admin)
  scope('GET', '/api/log/self/stat', 'usage:read'),
  scope('GET', '/api/log/self', 'usage:read'),
  scope('GET', '/api/log/token', 'usage:read'),
  scope('GET', '/api/log/search', 'log:read'),
  scope('GET', '/api/log/', 'log:read'),
  scope('GET', '/api/log', 'log:read'),
  scope('GET', '/api/log/channel_affinity_usage_cache', 'log:read'),
  scope('GET', '/api/log/stat', 'log:read'),
  scope('GET', '/api/log/export', 'log:read'),
  scope('GET', '/api/log/self/export', 'usage:read'),
  scope('GET', '/api/data/self', 'usage:read'),
  scope('GET', '/api/data/flow/self', 'usage:read'),
  scope('GET', '/api/data/flow', 'log:read'),
  scope('GET', '/api/data/users', 'log:read'),
  scope('GET', '/api/data', 'log:read'),
  // GAP-058 / upstream c27abf3626 middleware/access_token_routes.go.
  scope('GET', '/api/models/square_usage', 'log:read'),
  scope('GET', '/api/data/', 'log:read'),
  scope('GET', '/api/audit/self', 'usage:read'),
  // GAP-004 part 3 / upstream middleware/access_token_routes.go:
  // GET /api/mj/self -> usage:read, GET /api/mj/ -> log:read.
  scope('GET', '/api/mj/self', 'usage:read'),
  scope('GET', '/api/mj/', 'log:read'),
  scope('GET', '/api/mj', 'log:read'),
  // users (admin)
  scope('GET', '/api/user/', 'user:read'),
  scope('GET', '/api/user', 'user:read'),
  scope('GET', '/api/user/search', 'user:read'),
  scope('GET', '/api/user/:id', 'user:read'),
  scope('POST', '/api/user/', 'user:write'),
  scope('POST', '/api/user', 'user:write'),
  scope('POST', '/api/user/manage', 'user:write'),
  scope('PUT', '/api/user/', 'user:write'),
  scope('PUT', '/api/user', 'user:write'),
  scope('DELETE', '/api/user/:id', 'user:write'),
  scope('DELETE', '/api/user/:id/reset_passkey', 'user:write'),
  scope('DELETE', '/api/user/:id/2fa', 'user:write'),
  scope('GET', '/api/user/2fa/stats', 'user:read'),
  // channels (admin)
  scope('GET', '/api/channel/', 'channel:read'),
  scope('GET', '/api/channel', 'channel:read'),
  scope('GET', '/api/channel/search', 'channel:read'),
  scope('GET', '/api/channel/:id', 'channel:read'),
  scope('POST', '/api/channel/', 'channel:write'),
  scope('POST', '/api/channel', 'channel:write'),
  scope('PUT', '/api/channel/', 'channel:write'),
  scope('PUT', '/api/channel', 'channel:write'),
  scope('DELETE', '/api/channel/:id', 'channel:write'),
  scope('POST', '/api/channel/:id/key', 'channel:secret_view'),
  scope('GET', '/api/channel/:id/key', 'channel:secret_view'),
  // redemption / group
  scope('GET', '/api/redemption/', 'redemption:read'),
  scope('GET', '/api/redemption', 'redemption:read'),
  scope('POST', '/api/redemption/', 'redemption:write'),
  scope('POST', '/api/redemption', 'redemption:write'),
  scope('PUT', '/api/redemption/', 'redemption:write'),
  scope('DELETE', '/api/redemption/:id', 'redemption:write'),
  scope('GET', '/api/group/', 'group:read'),
  scope('GET', '/api/group', 'group:read'),
  scope('POST', '/api/group/', 'group:write'),
  scope('PUT', '/api/group/', 'group:write'),
  scope('DELETE', '/api/group/:id', 'group:write'),
  // option
  scope('GET', '/api/option/', 'option:read'),
  scope('GET', '/api/option', 'option:read'),
  scope('PUT', '/api/option/', 'option:write'),
  scope('PUT', '/api/option', 'option:write'),
  scope('PUT', '/api/option/passkey/domains', 'option:write'),
  // audit (admin) + authz catalog
  scope('GET', '/api/audit/', 'audit:read'),
  scope('GET', '/api/audit', 'audit:read'),
  scope('GET', '/api/authz/catalog', 'user:read'),
  // bare log list (after the specific /api/log/* rules above)
  scope('GET', '/api/log/', 'log:read'),
  scope('GET', '/api/log', 'log:read'),
  // session-only routes: PATs may never touch session or PAT management
  session('GET', '/api/user/sessions'),
  session('DELETE', '/api/user/sessions/:sid'),
  session('POST', '/api/user/sessions/revoke-others'),
  session('GET', '/api/user/access_tokens'),
  session('GET', '/api/user/access_tokens/catalog'),
  session('GET', '/api/user/access_tokens/scopes'),
  session('POST', '/api/user/access_tokens'),
  session('PATCH', '/api/user/access_tokens/:id'),
  session('PUT', '/api/user/access_tokens/:id'),
  session('DELETE', '/api/user/access_tokens/:id'),
  session('DELETE', '/api/user/access_tokens/legacy'),
  session('POST', '/api/oauth/state'),
  session('GET', '/api/oauth/:provider'),
  session('GET', '/api/oauth/github'),
  session('POST', '/api/user/login'),
  session('POST', '/api/user/login/2fa'),
  session('POST', '/api/user/register'),
  session('POST', '/api/user/auth/refresh'),
  session('POST', '/api/user/auth/logout'),
  session('POST', '/api/user/logout'),
  session('POST', '/api/user/passkey/login/begin'),
  session('POST', '/api/user/passkey/login/finish'),
  session('POST', '/api/user/login/passkey/begin'),
  session('POST', '/api/user/login/passkey/finish'),
  session('POST', '/api/user/2fa/backup_codes'),
  session('POST', '/api/user/delete'),
  session('POST', '/api/reset_password'),
  session('POST', '/api/verification'),
  // GAP-008: plugin management is a dashboard-root surface; a PAT may never
  // activate plugins, change their status or read their management metadata.
  session('GET', '/api/plugin/task'),
  session('POST', '/api/plugin/task'),
  session('PUT', '/api/plugin/task'),
  session('GET', '/api/plugin/task/runtime/status'),
  session('GET', '/api/plugin/task/:key'),
  session('GET', '/api/plugin/task/:key/icon'),
  session('GET', '/api/plugin/task/:key/versions'),
  session('POST', '/api/plugin/task/:key/activate'),
  session('POST', '/api/plugin/task/:key/status'),
  session('POST', '/api/plugin/task/:key/dryrun'),
  session('GET', '/api/task_plugin_options'),
  session('GET', '/api/request_plugin/instances'),
  session('PUT', '/api/request_plugin/instances'),
  session('POST', '/api/request_plugin/instances'),
  session('POST', '/api/request_plugin/dry_run'),
  // GAP-008 part 2: marketplace sources, icons, versions and instance ids.
  // Unlisted dynamic shapes stay fail-closed in routeRule().
  session('GET', '/api/plugin/marketplace'),
  session('POST', '/api/plugin/marketplace'),
  session('PUT', '/api/plugin/marketplace'),
  session('GET', '/api/plugin/task/marketplace'),
  session('POST', '/api/plugin/task/marketplace'),
  session('PUT', '/api/plugin/task/marketplace'),
  session('GET', '/api/plugin/task/marketplace/sources'),
  session('POST', '/api/plugin/task/marketplace/sources'),
  session('PUT', '/api/plugin/task/marketplace/sources'),
  session('DELETE', '/api/plugin/task/marketplace/sources'),
  session('DELETE', '/api/plugin/task/marketplace/sources/:id'),
  session('GET', '/api/plugin/sources'),
  session('POST', '/api/plugin/sources'),
  session('PUT', '/api/plugin/sources'),
  session('DELETE', '/api/plugin/sources/:id'),
  session('POST', '/api/plugin/sources/:id/import'),
  session('GET', '/api/plugin/task/:key/icon'),
  session('POST', '/api/plugin/task/:key/icon'),
  session('PUT', '/api/plugin/task/:key/icon'),
  session('GET', '/api/plugin/task/:key/versions'),
  session('POST', '/api/plugin/task/:key/versions'),
  session('DELETE', '/api/plugin/task/:key/versions/:version'),
  session('POST', '/api/plugin/task/:key/rollback'),
  session('PUT', '/api/request_plugin/instances/:id'),
  session('PATCH', '/api/request_plugin/instances/:id'),
  session('DELETE', '/api/request_plugin/instances/:id'),
  session('POST', '/api/request_plugin/instances/:id/enable'),
  session('POST', '/api/request_plugin/instances/:id/disable'),
]);

// ---- permission declarations (upstream DeclareAccessTokenPermissionRoute) ----
// Upstream's handlePermissionRoute() declares the Casbin permission as the PAT
// scope in the same call that registers the route, so the two can never drift.
// The CF edition has no Gin registry and @casbin/casbin cannot run in a Worker
// (its enforcer imports node:fs); GAP-024's own evaluator (authz_guard.js) is
// the one authority here. Every route shape below is derived from the very
// function index.js calls with checkPermission(), then written into ROUTE_RULES
// as the scope rule for that route. 'parity' re-derives the mapping so a test
// (or a future route addition) can detect drift.
const PERMISSION_DECLARATIONS = new Map();

function declarePermissionRoute(method, fullPath, permission, examplePath = fullPath) {
  const key = routeShape(method, fullPath);
  const expected = tokenScopeOf(permission);
  const existing = PERMISSION_DECLARATIONS.get(key);
  if (existing && existing !== expected) {
    throw new Error(`access token route ${key} declared with ${existing} and ${expected}`);
  }
  PERMISSION_DECLARATIONS.set(key, expected);
  ROUTE_RULES[key] = { kind: KIND_SCOPE, scope: expected };
  return expected;
}

// [method, route shape, concrete path fed to GAP-024's permission mapping].
// Numeric ids must be replaced for channelPermissionFor's key-route regex.
const CHANNEL_PERMISSION_SHAPES = [
  ['GET', '/api/channel/', '/api/channel/'],
  ['GET', '/api/channel/search'],
  ['GET', '/api/channel/models'],
  ['GET', '/api/channel/ops'],
  ['GET', '/api/channel/default_base_urls'],
  ['GET', '/api/channel/models_enabled'],
  ['GET', '/api/channel/priority/order'],
  ['POST', '/api/channel/priority/reorder'],
  ['GET', '/api/channel/test'],
  ['GET', '/api/channel/test/:id', '/api/channel/test/1'],
  ['GET', '/api/channel/update_balance'],
  ['GET', '/api/channel/update_balance/:id', '/api/channel/update_balance/1'],
  ['GET', '/api/channel/update_balance/task/:task_id', '/api/channel/update_balance/task/1'],
  ['GET', '/api/channel/fetch_models/:id', '/api/channel/fetch_models/1'],
  ['POST', '/api/channel/fetch_models'],
  ['GET', '/api/channel/tag/models'],
  ['GET', '/api/channel/vllm/status/:id', '/api/channel/vllm/status/1'],
  ['GET', '/api/channel/sglang/status/:id', '/api/channel/sglang/status/1'],
  ['GET', '/api/channel/:id/plugin_credentials', '/api/channel/1/plugin_credentials'],
  ['GET', '/api/channel/:id/codex/usage', '/api/channel/1/codex/usage'],
  ['GET', '/api/channel/:id/codex/usage/reset-credits', '/api/channel/1/codex/usage/reset-credits'],
  ['POST', '/api/channel/:id/codex/usage/reset', '/api/channel/1/codex/usage/reset'],
  ['POST', '/api/channel/:id/status', '/api/channel/1/status'],
  ['POST', '/api/channel/status/batch'],
  ['POST', '/api/channel/:id/key', '/api/channel/1/key'],
  ['GET', '/api/channel/:id/key', '/api/channel/1/key'],
  ['GET', '/api/channel/:id', '/api/channel/1'],
  ['POST', '/api/channel/', '/api/channel/'],
  ['PUT', '/api/channel/', '/api/channel/'],
  ['PUT', '/api/channel/tag'],
  ['POST', '/api/channel/batch'],
  ['POST', '/api/channel/fix'],
  ['DELETE', '/api/channel/disabled'],
  ['POST', '/api/channel/tag/disabled'],
  ['POST', '/api/channel/tag/enabled'],
  ['DELETE', '/api/channel/:id', '/api/channel/1'],
  ['POST', '/api/channel/ollama/pull'],
  ['POST', '/api/channel/ollama/pull/stream'],
  ['DELETE', '/api/channel/ollama/delete'],
  ['GET', '/api/channel/ollama/version/:id', '/api/channel/ollama/version/1'],
  ['POST', '/api/channel/copy/:id', '/api/channel/copy/1'],
  ['POST', '/api/channel/multi_key/manage'],
  ['POST', '/api/channel/upstream_updates/apply'],
  ['POST', '/api/channel/upstream_updates/apply_all'],
  ['POST', '/api/channel/upstream_updates/detect'],
  ['POST', '/api/channel/upstream_updates/detect_all'],
];
const OPTION_PERMISSION_SHAPES = [
  ['GET', '/api/option/'],
  ['PUT', '/api/option/'],
  ['GET', '/api/option/model_pricing'],
  ['POST', '/api/option/rest_model_ratio'],
  ['GET', '/api/option/request_policy'],
  ['PATCH', '/api/option/request_policy'],
  ['GET', '/api/option/channel_affinity_cache'],
  ['DELETE', '/api/option/channel_affinity_cache'],
  ['GET', '/api/option/passkey/domains'],
];

for (const [method, shape, example] of CHANNEL_PERMISSION_SHAPES) {
  declarePermissionRoute(method, shape, channelPermissionFor(method, example || shape), example || shape);
}
for (const [method, shape] of OPTION_PERMISSION_SHAPES) {
  declarePermissionRoute(method, shape, optionPermissionFor(method, shape));
}
// handleAuthzCatalog() guards with authz:read (upstream's hand table says
// user:read); the local guard is authoritative because it is what the handler
// actually enforces.
declarePermissionRoute('GET', '/api/authz/catalog', 'authz:read');

// Re-derive the permissions from the router's guard functions and compare with
// the declared PAT rules. Returns the full audit so tests can print drift.
export function permissionScopeParity() {
  const declared = [];
  for (const [method, shape, example] of CHANNEL_PERMISSION_SHAPES) {
    declared.push([routeShape(method, shape),
      tokenScopeOf(channelPermissionFor(method, example || shape))]);
  }
  for (const [method, shape] of OPTION_PERMISSION_SHAPES) {
    declared.push([routeShape(method, shape), tokenScopeOf(optionPermissionFor(method, shape))]);
  }
  declared.push(['GET /api/authz/catalog', 'authz:read']);
  const known = knownScopes();
  const mismatched = [];
  const unknown = [];
  for (const [key, expected] of declared) {
    const rule = ROUTE_RULES[key];
    if (!rule || rule.kind !== KIND_SCOPE || rule.scope !== expected) {
      mismatched.push({ route: key, expected, actual: rule?.scope || null });
    }
    if (!known.has(expected)) unknown.push({ route: key, scope: expected });
  }
  return { ok: !mismatched.length && !unknown.length, count: declared.length, mismatched, unknown };
}

export function declaredPermissionScopes() {
  return [...PERMISSION_DECLARATIONS.entries()].map(([route, scope]) => ({ route, scope }));
}

// Route-shape snapshot of the upstream table. It only decides routes that have
// no hand-declared rule above; every entry whose scope the CF edition cannot
// grant is ignored (=> "unknown route" => 403), so the snapshot can never
// widen access beyond what the hand table exposes.
const SNAPSHOT_SCOPED = {
  'GET /api/models': 'profile:read', 'GET /api/status/test': 'log:read',
  'PUT /api/user/setting': 'profile:write', 'DELETE /api/user/self': 'account_security:write',
  'GET /api/user/topup': 'billing:read',
  'GET /api/user/:id/oauth/bindings': 'user:read', 'DELETE /api/user/:id/oauth/bindings/:provider_id': 'user:write',
  'GET /api/subscription/self': 'wallet:read',
  'GET /api/option/request_policy': 'option:read',
  'GET /api/performance/stats': 'ops:read',
  'GET /api/system-task/list': 'ops:read',
  'GET /api/token/auto-groups': 'api_key:read',
  'POST /api/token/batch/keys': 'api_key:reveal',
  'GET /api/redemption/search': 'redemption:read', 'GET /api/redemption/:id': 'redemption:read',
  'GET /api/log/': 'log:read', 'GET /api/log/stat': 'log:read',
  'GET /api/log/self/search': 'usage:read', 'GET /api/log/self/export': 'usage:read',
  'GET /api/data/perf-metrics/summary': 'log:read',
  'GET /api/group/': 'group:read',
  'GET /api/task/self': 'usage:read', 'GET /api/task': 'log:read',
};
const SNAPSHOT_ANY = ['GET /api/perf-metrics', 'GET /api/rankings', 'POST /api/verify'];

export const UPSTREAM_ROUTE_SNAPSHOT = {
  ...Object.fromEntries(Object.entries(SNAPSHOT_SCOPED).map(([k, v]) => [k, { kind: KIND_SCOPE, scope: v }])),
  ...Object.fromEntries(SNAPSHOT_ANY.map((k) => [k, { kind: KIND_ANY }])),
};

export const SESSION_SIDS = 'session';

// ---- scope validation ----
// Returns { ok, value } (normalised sorted unique) or
// { ok:false, code:'ACCESS_TOKEN_SCOPE_INVALID'|'ACCESS_TOKEN_SCOPE_FORBIDDEN', invalid, forbidden }.
export function normalizeAndValidateScopes(user, scopes) {
  if (!Array.isArray(scopes)) {
    return { ok: false, code: 'ACCESS_TOKEN_SCOPE_INVALID', invalid: ['<not an array>'], forbidden: [] };
  }
  const grantable = new Set(grantableScopes(user));
  const known = new Set(knownScopes());
  const out = new Set();
  const invalid = [];
  const forbidden = [];
  for (const raw of scopes) {
    if (typeof raw !== 'string' || raw.trim() === '') { invalid.push(String(raw)); continue; }
    const s = raw.trim();
    const i = s.indexOf(TOKEN_SCOPE_SEPARATOR);
    if (i <= 0 || !/^[a-z][a-z0-9_]*$/.test(s.slice(0, i)) || !/^[a-z][a-z0-9_]*$/.test(s.slice(i + 1))) {
      invalid.push(s); continue;
    }
    if (!known.has(s)) { invalid.push(s); continue; }
    if (!grantable.has(s)) { forbidden.push(s); continue; }
    out.add(s);
  }
  if (invalid.length) return { ok: false, code: 'ACCESS_TOKEN_SCOPE_INVALID', invalid, forbidden };
  if (forbidden.length) return { ok: false, code: 'ACCESS_TOKEN_SCOPE_FORBIDDEN', invalid, forbidden };
  return { ok: true, value: [...out].sort() };
}

export function knownScopes() {
  const ids = new Set(STATIC_SCOPES);
  for (const s of AUTHZ_SCOPES) ids.add(s);
  return ids;
}

// Scopes this user's role may grant. Upstream filters by the user's authz
// permissions (admins get the authz actions they hold); the CF edition keeps a
// simpler, still fail-closed rule: role >= admin grants every known scope,
// role >= root additionally nothing more (there is no scope above admin),
// plain users get personal scopes only.
export function grantableScopes(user) {
  const builtIn = builtInRoleOf(user);
  const personal = STATIC_SCOPES.filter((s) => /^(profile|api_key|usage|account_security):/.test(s));
  if (builtIn === 'root' || builtIn === 'admin') {
    return [...personal, ...STATIC_SCOPES.filter((s) => !personal.includes(s)),
      ...AUTHZ_SCOPES.filter((s) => s !== 'authz:write')];
  }
  return personal;
}

// Scope dictionary for the UI (upstream GET /api/user/access_tokens/scopes).
export function scopeDictionary() {
  const byRes = new Map();
  for (const s of [...STATIC_SCOPES, ...AUTHZ_SCOPES]) {
    const [r, a] = s.split(':');
    if (!byRes.has(r)) byRes.set(r, []);
    byRes.get(r).push(a);
  }
  return [...byRes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([resource, actions]) => ({
    resource, actions: [...new Set(actions)].sort(), vacant: VACANT_RESOURCES.includes(resource),
  }));
}

export function tokenScopeOf(permission) {
  const r = typeof permission === 'object' ? permission.resource : String(permission || '').split(':')[0];
  const a = typeof permission === 'object' ? permission.action : String(permission || '').split(':')[1];
  return `${r}${TOKEN_SCOPE_SEPARATOR}${a}`;
}

// ---- route rule lookup ----
// Trailing slashes are preserved in the shape ("/api/log/" vs "/api/log") so
// path-segment id wildcards can never collapse into a shorter route by accident.
export function routeShape(method, path) {
  const p = String(path || '/').startsWith('/') ? String(path) : `/${path}`;
  const segs = p.split('/').map((seg) => (/^\d+$/.test(seg) ? ':id' : seg));
  // GAP-008: plugin keys / instance ids are opaque strings (rp_…, semver), so
  // the numeric-only wildcard above would miss their session-only rules and
  // leave them fail-closed by accident. Normalize only the plugin namespaces;
  // the literal `runtime` and `marketplace` task routes keep their own rules.
  if (segs[1] === 'api' && segs[2] === 'plugin' && segs[3] === 'task'
    && segs[4] && segs[4] !== 'runtime' && segs[4] !== 'marketplace') {
    segs[4] = ':key';
    if (segs[5] === 'versions' && segs[6]) segs[6] = ':version';
  }
  // The marketplace-sources alias carries an opaque source id, so normalize it
  // the same way /api/plugin/sources/:id does; every other shape under the
  // alias stays fail-closed in routeRule().
  if (segs[1] === 'api' && segs[2] === 'plugin' && segs[3] === 'task'
    && segs[4] === 'marketplace' && segs[5] === 'sources' && segs[6] && segs[6] !== ':id') {
    segs[6] = ':id';
  }
  if (segs[1] === 'api' && segs[2] === 'request_plugin' && segs[3] === 'instances'
    && segs[4] && segs[4] !== ':id') segs[4] = ':id';
  if (segs[1] === 'api' && segs[2] === 'plugin' && segs[3] === 'sources'
    && segs[4] && segs[4] !== ':id') segs[4] = ':id';
  return `${String(method || 'GET').toUpperCase()} ${segs.join('/')}`;
}

export function routeRule(method, path) {
  const key = routeShape(method, path);
  return ROUTE_RULES[key] || UPSTREAM_ROUTE_SNAPSHOT[key] || null;
}

// Evaluate a rule against a token's scope list. Returns { ok } or { ok:false, code, required }.
export function checkRoute(tokenScopes, rule) {
  const scopes = Array.isArray(tokenScopes) ? tokenScopes : [];
  if (!rule) return { ok: false, code: 'ACCESS_TOKEN_ROUTE_FORBIDDEN' };
  if (rule.kind === KIND_SESSION) return { ok: false, code: 'ACCESS_TOKEN_SESSION_REQUIRED' };
  if (rule.kind === KIND_ANY) return scopes.length ? { ok: true } : { ok: false, code: 'ACCESS_TOKEN_SCOPE_FORBIDDEN' };
  if (rule.kind === KIND_SCOPE) {
    const has = scopes.some((s) => s === rule.scope);
    return has ? { ok: true } : { ok: false, code: 'ACCESS_TOKEN_SCOPE_FORBIDDEN', required: rule.scope };
  }
  return { ok: false, code: 'ACCESS_TOKEN_ROUTE_FORBIDDEN' };
}

// ---- token lifecycle ----
export async function ensureTokenSchema(env) {
  const DB = requireDb(env);
  await DB.batch(AUTH_SCHEMA.filter((s) => /auth_access_tokens|access_token_audit/.test(s)).map((s) => DB.prepare(s)));
}

export async function hashToken(raw) { return sha256Hex(String(raw)); }

export function tokenHint(raw) {
  const s = String(raw || '');
  return `${s.slice(0, 12)}…${s.slice(-4)}`;
}

// Upstream tokens are (prefix + 43 random chars). A 44-character body over
// [A-Za-z0-9] carries ~262 bits, well above the 128-bit floor a bearer secret
// needs; only sha256(token) is persisted.
const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export const TOKEN_BODY_LENGTH = 44;
export const TOKEN_PATTERN = /^pat-[A-Za-z0-9]{44}$/;

export function newRawToken() {
  let body = '';
  for (const b of randomBytes(TOKEN_BODY_LENGTH)) body += TOKEN_ALPHABET[b % TOKEN_ALPHABET.length];
  return PAT_PREFIX + body;
}

function tokenView(row) {
  return {
    id: Number(row.id), name: row.name, token_hint: row.token_hint,
    scopes: JSON.parse(row.scopes || '[]'),
    expires_at: Number(row.expires_at) || 0,
    created_at: Number(row.created_at),
    last_used_at: Number(row.last_used_at) || 0,
    last_used_ip: row.last_used_ip || '',
  };
}

export async function listTokens(env, userId) {
  const DB = requireDb(env);
  const rows = await dbAll(DB, 'SELECT * FROM auth_access_tokens WHERE user_id = ? ORDER BY id DESC', userId);
  return rows.map(tokenView);
}

export async function createAccessToken(env, user, input = {}, now = nowSec()) {
  const DB = requireDb(env);
  const name = String(input.name || '').trim();
  if (!name || name.length > 64) return { ok: false, status: 400, code: 'ACCESS_TOKEN_NAME_INVALID', message: 'name must be 1..64 characters' };
  const expiresAt = toInt(input.expires_at);
  if (expiresAt !== 0 && expiresAt < now + MIN_LIFETIME_SEC) {
    return { ok: false, status: 400, code: 'ACCESS_TOKEN_EXPIRY_INVALID', message: 'expires_at must be 0 (never) or at least one hour in the future' };
  }
  const norm = normalizeAndValidateScopes(user, input.scopes ?? []);
  if (!norm.ok) {
    return {
      ok: false, status: norm.code === 'ACCESS_TOKEN_SCOPE_FORBIDDEN' ? 403 : 400, code: norm.code,
      message: norm.code === 'ACCESS_TOKEN_SCOPE_FORBIDDEN' ? `scopes not grantable for this role: ${norm.forbidden.join(', ')}` : `unknown scopes: ${norm.invalid.join(', ')}`,
      invalid: norm.invalid, forbidden: norm.forbidden,
    };
  }
  const count = await dbFirst(DB, 'SELECT COUNT(*) AS n FROM auth_access_tokens WHERE user_id = ?', user.id);
  if (Number(count && count.n) >= MAX_TOKENS_PER_USER) {
    return { ok: false, status: 409, code: 'ACCESS_TOKEN_LIMIT', message: `access token limit reached (${MAX_TOKENS_PER_USER})` };
  }
  const raw = newRawToken();
  const hash = await hashToken(raw);
  await DB.prepare(
    `INSERT INTO auth_access_tokens (user_id, name, token_hash, token_hint, scopes, expires_at, created_at, last_used_at, last_used_ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, '')`
  ).bind(user.id, name, hash, tokenHint(raw), JSON.stringify(norm.value), expiresAt, now).run();
  const row = await dbFirst(DB, 'SELECT * FROM auth_access_tokens WHERE token_hash = ?', hash);
  return { ok: true, token: raw, item: tokenView(row) };
}

export async function updateAccessToken(env, user, id, patch = {}) {
  const DB = requireDb(env);
  const row = await dbFirst(DB, 'SELECT * FROM auth_access_tokens WHERE id = ? AND user_id = ?', toInt(id), Number(user.id));
  if (!row) return { ok: false, status: 404, code: 'ACCESS_TOKEN_NOT_FOUND' };
  const sets = [];
  const args = [];
  if (patch.name !== undefined) {
    const name = String(patch.name || '').trim();
    if (!name || name.length > 64) return { ok: false, status: 400, code: 'ACCESS_TOKEN_NAME_INVALID' };
    sets.push('name = ?'); args.push(name);
  }
  if (patch.scopes !== undefined && patch.scopes !== null) {
    const norm = normalizeAndValidateScopes(user, patch.scopes);
    if (!norm.ok) {
      return { ok: false, status: norm.code === 'ACCESS_TOKEN_SCOPE_FORBIDDEN' ? 403 : 400, code: norm.code, invalid: norm.invalid, forbidden: norm.forbidden };
    }
    sets.push('scopes = ?'); args.push(JSON.stringify(norm.value));
  }
  if (!sets.length) return { ok: false, status: 400, code: 'ACCESS_TOKEN_NOTHING_TO_UPDATE' };
  await DB.prepare(`UPDATE auth_access_tokens SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).bind(...args, Number(row.id), Number(user.id)).run();
  const after = await dbFirst(DB, 'SELECT * FROM auth_access_tokens WHERE id = ?', row.id);
  return { ok: true, item: tokenView(after) };
}

export async function deleteAccessToken(env, user, id) {
  const DB = requireDb(env);
  const row = await dbFirst(DB, 'SELECT id, user_id FROM auth_access_tokens WHERE id = ?', toInt(id));
  // Ownership is checked before anything else so probing other users' ids
  // never reveals whether they exist (upstream does the same before step-up).
  if (!row || Number(row.user_id) !== Number(user.id)) return { ok: false, status: 404, code: 'ACCESS_TOKEN_NOT_FOUND' };
  await DB.prepare('DELETE FROM auth_access_tokens WHERE id = ? AND user_id = ?').bind(Number(row.id), Number(user.id)).run();
  return { ok: true };
}

// ---- audit (upstream middleware/audit.go :: AccessTokenAudit + recordUserSecurityAudit) ----
// Only fingerprints ever reach D1: if a caller accidentally passes a raw PAT
// as tokenRef it is hashed here before binding, never stored verbatim.
export async function recordAccessTokenAudit(env, entry = {}, now = nowSec()) {
  const DB = requireDb(env);
  const rawRef = String(entry.tokenRef || '');
  const tokenRef = rawRef.startsWith(PAT_PREFIX) ? await hashToken(rawRef) : rawRef.slice(0, 128);
  await DB.prepare(
    `INSERT INTO access_token_audit
       (request_id, user_id, username, actor_role, category, action, method, path,
        status, success, auth_method, token_ref, failure_reason, required_scope, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    String(entry.requestId || '').slice(0, 64),
    toInt(entry.userId), String(entry.username || '').slice(0, 128), toInt(entry.actorRole),
    String(entry.category || 'access_token').slice(0, 32), String(entry.action || 'request').slice(0, 64),
    String(entry.method || '').slice(0, 16), String(entry.path || '').slice(0, 512),
    toInt(entry.status), entry.success ? 1 : 0,
    String(entry.authMethod || 'access_token').slice(0, 32), tokenRef,
    String(entry.failureReason || '').slice(0, 64), String(entry.requiredScope || '').slice(0, 64),
    String(entry.detail || '').slice(0, 1024), toInt(now || 0),
  ).run();
  return true;
}

export async function recordTokenManagementAudit(env, user, action, detail = {}, requestId = '') {
  try {
    return await recordAccessTokenAudit(env, {
      requestId, userId: user?.id || 0, username: user?.username || '', actorRole: user?.role || 0,
      category: 'security', action, status: 200, success: true, authMethod: 'session',
      detail: JSON.stringify(detail),
    });
  } catch (e) {
    // Audit must never turn a completed management operation into a 500.
    console.error('access token management audit failed', e?.message || e);
    return false;
  }
}

// Upstream RevokeLegacyAccessToken: the pre-scope users.access_token credential
// is retired; after the deadline it no longer exists for callers. The CF schema
// never issued one, so on a fresh database this is a 404. Deployments that did
// carry the legacy column are cleaned up here instead of silently keeping it.
export async function revokeLegacyAccessToken(env, user, now = nowSec()) {
  const DB = requireDb(env);
  const columns = await dbAll(DB, "SELECT name FROM pragma_table_info('users')");
  const hasColumn = columns.some((c) => String(c.name) === 'access_token');
  if (!hasColumn) return { ok: false, status: 404, code: 'ACCESS_TOKEN_NOT_FOUND', retired: true };
  const row = await dbFirst(DB, 'SELECT access_token FROM users WHERE id = ?', Number(user.id));
  const legacy = String(row?.access_token || '');
  if (!legacy) return { ok: false, status: 404, code: 'ACCESS_TOKEN_NOT_FOUND', retired: true };
  await DB.prepare("UPDATE users SET access_token = '' WHERE id = ?").bind(Number(user.id)).run();
  return { ok: true, tokenRef: await hashToken(legacy), now };
}

// ---- authentication at request time ----
// Returns { ok:true, userId, token, scopes } | { ok:false, status, code } | null
// when the request does not carry a PAT bearer.
export async function authenticateAccessToken(env, request, now = nowSec()) {
  const raw = getBearer(request);
  if (!raw || !raw.startsWith(PAT_PREFIX)) return null;
  if (!TOKEN_PATTERN.test(raw)) return { ok: false, status: 401, code: 'AUTH_TOKEN_INVALID' };
  const DB = requireDb(env);
  const hash = await hashToken(raw);
  const row = await dbFirst(DB, 'SELECT * FROM auth_access_tokens WHERE token_hash = ?', hash);
  if (!row || !timingSafeEqualStr(row.token_hash, hash)) return { ok: false, status: 401, code: 'AUTH_TOKEN_INVALID' };
  if (Number(row.expires_at) !== 0 && Number(row.expires_at) <= now) {
    // Keep the owner on a rejected lookup so AccessTokenAudit can still record
    // who tried to use an expired token (upstream lookupAccessToken does this).
    return { ok: false, status: 401, code: 'AUTH_TOKEN_EXPIRED', userId: Number(row.user_id), tokenId: Number(row.id), tokenRef: row.token_hash };
  }
  let scopes = [];
  try { scopes = JSON.parse(row.scopes || '[]'); } catch { scopes = []; }
  const last = Number(row.last_used_at) || 0;
  if (now - last >= 60) {
    await DB.prepare('UPDATE auth_access_tokens SET last_used_at = ?, last_used_ip = ? WHERE id = ?')
      .bind(now, clientIp(request).slice(0, 64), row.id).run();
  }
  return { ok: true, userId: Number(row.user_id), tokenId: Number(row.id), tokenRef: row.token_hash, token: tokenView(row), scopes };
}

// ---- middleware ----
// Returns null to continue (request is not PAT-authenticated), or
// { auth } to continue with PAT identity, or { response: {status, body, headers} }.
// Callers that need the resolved user load it by `auth.userId` themselves
// (the CF edition's user lookup already filters status = 1).
export async function authorizeAccessToken(request, env, opts = {}) {
  let url;
  try { url = new URL(request.url); } catch { return { response: { status: 400, body: { success: false, message: 'bad url' } } }; }
  const authenticated = opts.auth !== undefined ? opts.auth : await authenticateAccessToken(env, request);
  if (authenticated === null || authenticated === undefined) return null;
  if (!authenticated.ok) {
    return { response: { status: authenticated.status || 401, body: { success: false, code: authenticated.code || 'AUTH_TOKEN_INVALID' }, headers: { 'cache-control': 'no-store' } } };
  }
  const rule = routeRule(request.method, url.pathname);
  const res = checkRoute(authenticated.scopes, rule);
  if (!res.ok) {
    return {
      response: {
        status: rule && rule.kind === KIND_SESSION ? 403 : 403,
        body: { success: false, code: res.code, scope: res.required || null, message: 'access token is not permitted for this operation' },
        headers: { 'cache-control': 'no-store' },
      },
    };
  }
  return { auth: authenticated };
}

// ---- route handlers (upstream /api/user/access_tokens*) ----
// `resolveUser` is supplied by the caller because user lookup lives in src/db.js.
export async function handleAccessTokenRoutes(request, env, url, ctx = {}) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;
  const asSession = ctx.sessionAuth; // { ok, userId, mode } from session.resolveSession
  if (!asSession || !asSession.ok || asSession.mode !== 'session') {
    return { status: 403, body: { success: false, code: 'AUTH_SESSION_REQUIRED', message: 'a dashboard login session is required' } };
  }
  const user = ctx.user;
  if (!user || Number(user.id) !== Number(asSession.userId)) {
    return { status: 401, body: { success: false, code: 'AUTH_UNAUTHORIZED' } };
  }
  if (path === '/api/user/access_tokens' && method === 'GET') {
    return { status: 200, body: { success: true, data: { items: await listTokens(env, user.id), max_tokens: MAX_TOKENS_PER_USER, default_expiry_days: DEFAULT_EXPIRY_DAYS } } };
  }
  if (path === '/api/user/access_tokens/catalog' && method === 'GET') {
    return { status: 200, body: { success: true, data: { scopes: grantableScopes(user), max_tokens: MAX_TOKENS_PER_USER, default_expiry_days: DEFAULT_EXPIRY_DAYS } } };
  }
  if (path === '/api/user/access_tokens/scopes' && method === 'GET') {
    return { status: 200, body: { success: true, data: { resources: scopeDictionary() } } };
  }
  if (path === '/api/user/access_tokens' && method === 'POST') {
    const body = await readJson(request);
    const r = await createAccessToken(env, user, body);
    if (!r.ok) return { status: r.status, body: { success: false, code: r.code, message: r.message } };
    await recordTokenManagementAudit(env, user, 'access_token.generate',
      { token_id: r.item.id, name: r.item.name, token_ref: await hashToken(r.token) }, ctx.requestId);
    return { status: 200, body: { success: true, data: { token: r.token, item: r.item } }, headers: { 'cache-control': 'no-store' } };
  }
  const m = /^\/api\/user\/access_tokens\/(\d+)$/.exec(path);
  if (m && (method === 'PATCH' || method === 'PUT')) {
    const body = await readJson(request);
    const r = await updateAccessToken(env, user, m[1], body);
    if (!r.ok) return { status: r.status, body: { success: false, code: r.code, invalid: r.invalid, forbidden: r.forbidden } };
    await recordTokenManagementAudit(env, user, 'access_token.update',
      { token_id: r.item.id, name: r.item.name, scopes: r.item.scopes }, ctx.requestId);
    return { status: 200, body: { success: true, data: r.item } };
  }
  if (m && method === 'DELETE') {
    const r = await deleteAccessToken(env, user, m[1]);
    if (!r.ok) return { status: r.status, body: { success: false, code: r.code } };
    await recordTokenManagementAudit(env, user, 'access_token.revoke',
      { token_id: Number(m[1]) }, ctx.requestId);
    return { status: 200, body: { success: true, data: {} } };
  }
  if (path === '/api/user/access_tokens/legacy' && method === 'DELETE') {
    const r = await revokeLegacyAccessToken(env, user);
    if (!r.ok) return { status: r.status, body: { success: false, code: r.code } };
    await recordTokenManagementAudit(env, user, 'access_token.revoke',
      { legacy: true, token_ref: r.tokenRef }, ctx.requestId);
    return { status: 200, body: { success: true, data: { legacy: true, revoked: true } } };
  }
  return { status: 404, body: { success: false, message: 'not found' } };
}

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

