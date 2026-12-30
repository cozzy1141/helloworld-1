// newapi · GAP-024 · router-facing authorization guard (pure, testable).
// Keeps the legacy role gate semantics while adding D1 policy evaluation.

import { isAdminUser } from './authz.js';
import { policyAllows } from './authz_policy.js';

export function channelPermissionFor(method, path) {
  if (method === 'GET') return 'channel:read';
  if (/^\/api\/channel\/\d+\/key\/?$/.test(path)) return 'channel:secret_view';
  if (method === 'DELETE' || path === '/api/channel' || path === '/api/channel/') return 'channel:sensitive_write';
  // GAP-026 batch 4 mirrors upstream channelPermissionRoutes: model fetching is
  // ChannelOperate (GET) / ChannelSensitiveWrite (POST), copies and plugin
  // logins are ChannelSensitiveWrite, and Ollama pulls are sensitive writes.
  if (/^\/api\/channel\/fetch_models(\/|$)/.test(path)) {
    return method === 'GET' ? 'channel:operate' : 'channel:sensitive_write';
  }
  if (/^\/api\/channel\/copy\//.test(path) || /plugin_login/.test(path)
      || /^\/api\/channel\/ollama\/pull\/stream$/.test(path)) {
    return 'channel:sensitive_write';
  }
  if (/\/(status|test|update_balance|upstream_updates\/detect|multi_key)(\/|$)/.test(path)) return 'channel:operate';
  return 'channel:write';
}

export function optionPermissionFor(method) {
  return method === 'GET' ? 'option:read' : 'option:write';
}

// Returns a result object instead of a Response so tests can exercise the
// exact fallback/error paths; the router maps !ok to its normal fail().
export async function checkPermission(env, user, permission) {
  if (!user) return { ok: false, code: 'AUTH_UNAUTHORIZED', status: 401, message: 'unauthorized' };
  // Role >= 10 (and root >= 100) keeps the whole pre-GAP-024 admin surface:
  // numeric admin was equivalent to superuser before the policy table existed.
  if (isAdminUser(user)) return { ok: true, via: 'role' };
  let allowed = false;
  try {
    allowed = await policyAllows(env, user, permission);
  } catch (e) {
    return { ok: false, code: 'AUTHZ_STORAGE_ERROR', status: 403, message: '需要权限: ' + permission, error: e };
  }
  if (!allowed) return { ok: false, code: 'AUTHZ_DENIED', status: 403, message: '需要权限: ' + permission };
  return { ok: true, via: 'policy' };
}
