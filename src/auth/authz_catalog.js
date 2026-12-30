// newapi · GAP-024 · GET /api/authz/catalog payload shape.
//
// Upstream controller/authz.go returns data.resources (registry definitions
// with label_key/description_key) and data.roles (role descriptors with a
// resource -> action -> bool grant matrix). authz.catalogForUser() already owns
// the local catalogue/permission evaluation; this module only renders the
// upstream-compatible envelope, keeping additive local fields for the dashboard.

import { catalog } from './authz.js';

const ROLE_SPECS = [
  { key: 'root', name: 'Root', built_in: true, superuser: true, sort: 0 },
  { key: 'admin', name: 'Admin', built_in: true, superuser: false, sort: 10 },
];

export function buildCatalogPayload(base) {
  const resources = (base.resources || catalog()).map((r) => ({
    resource: r.resource,
    label_key: `authz.resource.${r.resource}`,
    // Additive local fields (dashboard has no i18n bundle on this Worker).
    label: r.label || '',
    actions: r.actions.map((a) => ({
      action: a.action,
      label_key: `authz.action.${r.resource}.${a.action}`,
      description_key: `authz.action.${r.resource}.${a.action}.hint`,
      ...a,
    })),
  }));
  const roles = ROLE_SPECS.map((spec) => {
    const grants = {};
    for (const r of resources) {
      grants[r.resource] = {};
      for (const a of r.actions) {
        grants[r.resource][a.action] = spec.superuser
          || Boolean((a.defaultRoles || []).includes(spec.key));
      }
    }
    return { ...spec, grants };
  });
  return {
    resources,
    roles,
    // Local extras, upstream clients ignore unknown fields.
    role_keys: base.roles || ROLE_SPECS.map((r) => r.key),
    user_role: base.user_role ?? null,
    custom_roles: base.custom_roles || [],
    permissions: base.permissions || [],
  };
}
