// newapi · iteration G · least-privilege helpers shared by access_token.js.
//
// Two small pieces that sit between the authz catalog and the PAT scope list:
//   1. AUTHZ_SCOPES — every catalog permission ("<resource>:<action>") except
//      the per-user resources, which have their own public scopes
//      (profile / api_key / usage / account_security). Keeping this derived
//      from authz.js means adding a catalog action automatically makes the
//      matching PAT scope known; grantability is still decided by role.
//   2. restrictScopesToPrincipal — a second, independent gate: even a role
//      allowed to grant a scope cannot grant a scope for a permission that
//      `authz.evaluatePermission` would deny it right now (e.g. a custom role
//      that was revoked meanwhile).

import { ALL_PERMISSIONS, evaluatePermission, loadPrincipal } from './authz.js';

const PERSONAL = new Set(['profile', 'api_key', 'usage', 'account_security']);

export const AUTHZ_SCOPES = Object.freeze(
  ALL_PERMISSIONS.filter((id) => !PERSONAL.has(id.split(':')[0])),
);

// Pure variant, useful in tests: `principal` comes from authz.loadPrincipal.
export function restrictScopesToPrincipal(principal, scopes) {
  return (Array.isArray(scopes) ? scopes : []).filter((s) => {
    if (PERSONAL.has(s.split(':')[0])) return true;
    if (!AUTHZ_SCOPES.includes(s)) return false;
    return evaluatePermission(principal, s);
  });
}

// DB-backed variant: load the principal once, then filter.
export async function restrictScopesForUser(env, user, scopes) {
  const principal = await loadPrincipal(env, user);
  return restrictScopesToPrincipal(principal, scopes);
}
