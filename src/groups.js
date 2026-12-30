// newapi · user group ratio billing (iteration 10)
//
// Mirrors upstream New API's setting/ratio_setting/group_ratio.go and
// service/group.go. In upstream, every user belongs to a `group` and each
// group has a billing `ratio` (default 1). A "vip" group can e.g. be 0.5 to
// give a 50% discount. Persistence here is the existing `options` D1 table
// (key = 'group_ratio'), equivalent to upstream's Option("GroupRatio").
//
import * as hotpath from './hotpath_cache.js';

// Two-level ratios are supported to stay faithful to upstream:
//   group_ratio[group]                -> base ratio for a group
//   group_group_ratio[userGroup][g]   -> per-user-group override when that
//                                        user operates in group `g`
// resolveUserGroupRatio() prefers the override, else the base, else 1.

export const DEFAULT_GROUP_RATIO = Object.freeze({ default: 1, vip: 1, svip: 1 });
export const OPTION_GROUP_RATIO = 'group_ratio';
export const OPTION_GROUP_GROUP_RATIO = 'group_group_ratio';
// GAP-052 · upstream GroupSpecialUsableGroup. The key is already registered
// in option_registry.js (group_ratio_setting.* namespace); read it verbatim,
// do not invent a short alias here (see reports/gap052-group-prefix-20261206.md A2).
export const OPTION_GROUP_SPECIAL_USABLE_GROUP = 'group_ratio_setting.group_special_usable_group';
// Groups surfaced to the dashboard even when not present in the config map.
// Mirrors upstream defaultGroupRatio (default/vip/svip).
export const USER_SELECTABLE_GROUPS = Object.freeze(['default', 'vip', 'svip']);

function isPlainObject(o) {
  return !!o && typeof o === 'object' && !Array.isArray(o);
}

// Parse a JSON ratio map from an options row, validating every value. Invalid
// or missing data falls back to `fallback` rather than ever yielding NaN/<=0.
export function parseRatioMap(raw, fallback = DEFAULT_GROUP_RATIO) {
  if (!raw) return { ...fallback };
  let obj;
  try { obj = JSON.parse(raw); } catch { return { ...fallback }; }
  if (!isPlainObject(obj)) return { ...fallback };
  const out = {};
  for (const [name, value] of Object.entries(obj)) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return { ...fallback }; // any bad entry rejects the map
    out[String(name).slice(0, 64)] = n;
  }
  // An empty object is a legitimate "no groups configured" state in upstream;
  // keep it (do NOT merge defaults) so admins can fully control the catalogue.
  return out;
}

// Validate a client-supplied ratio map. Returns {ok, value} or {ok:false,error}.
// Mirrors upstream CheckGroupRatio: JSON object of name -> ratio >= 0.
export function validateRatioMap(map) {
  if (!isPlainObject(map)) return { ok: false, error: '倍率配置必须是对象' };
  const out = {};
  for (const [name, value] of Object.entries(map)) {
    const key = String(name).trim().slice(0, 64);
    if (!key) return { ok: false, error: '分组名不能为空' };
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: `分组 ${key} 的倍率必须为非负数` };
    out[key] = n;
  }
  return { ok: true, value: out };
}

// Validate group_group_ratio: {userGroup: {group: ratio}} with all ratios >= 0.
export function validateGroupGroupRatio(map) {
  if (!isPlainObject(map)) return { ok: false, error: '分组特例配置必须是对象' };
  const out = {};
  for (const [userGroup, inner] of Object.entries(map)) {
    const checked = validateRatioMap(inner);
    if (!checked.ok) return checked;
    out[String(userGroup).slice(0, 64)] = checked.value;
  }
  return { ok: true, value: out };
}

// Parse a nested group_group_ratio map. Unlike parseRatioMap (flat number
// values), each value here is itself a {group: ratio} object; a single bad
// inner value discards just that entry rather than the whole map.
export function parseGroupGroupRatio(raw) {
  if (!raw) return {};
  let obj;
  try { obj = JSON.parse(raw); } catch { return {}; }
  if (!isPlainObject(obj)) return {};
  const out = {};
  for (const [userGroup, inner] of Object.entries(obj)) {
    if (!isPlainObject(inner)) continue;
    const clean = {};
    for (const [group, value] of Object.entries(inner)) {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) clean[String(group).slice(0, 64)] = n;
    }
    if (Object.keys(clean).length) out[String(userGroup).slice(0, 64)] = clean;
  }
  return out;
}

// Parse the nested special-usable-group map (upstream
// GroupSpecialUsableGroup): {[userGroup]: {[special]: desc}} where special is
// '-:name' (remove), '+:name' (add) or a bare name (add). Mirrors
// parseGroupGroupRatio tolerance: bad JSON / non-objects fail open to {} (the
// pre-GAP-052 behaviour), a bad inner entry drops just that entry. Empty
// keys and empty-after-prefix keys ('-:' / '+:') are dropped — see report A7:
// '' is the inherit/anonymous sentinel locally, never a usable group name.
// Unknown-prefix keys ('*:x', '-x', '+x') are kept verbatim as bare names,
// exactly like upstream's else branch (service/group.go:29-32).
export function parseGroupSpecialUsableGroup(raw) {
  if (!raw) return {};
  let obj;
  try { obj = JSON.parse(raw); } catch { return {}; }
  if (!isPlainObject(obj)) return {};
  const out = {};
  for (const [userGroup, inner] of Object.entries(obj)) {
    const ug = String(userGroup).trim().slice(0, 64);
    if (!ug || !isPlainObject(inner)) continue;
    const clean = {};
    for (const [special, desc] of Object.entries(inner)) {
      const key = String(special).trim().slice(0, 64);
      if (!key) continue;
      if ((key.startsWith('-:') || key.startsWith('+:')) && !key.slice(2)) continue;
      clean[key] = desc === undefined || desc === null ? '' : String(desc).slice(0, 128);
    }
    if (Object.keys(clean).length) out[ug] = clean;
  }
  return out;
}

// Read ratio maps from the options D1 table. Kept here (not db.js) so the
// feature is self-contained and trivially unit-testable.
export async function getRatioMaps(DB) {
  return hotpath.cacheGetOrLoad(hotpath.kvFor(DB), hotpath.CACHE_KEYS.groupRatios, () => loadRatioMapsUncached(DB));
}

// Direct D1 read for the admin GET /api/group/ratio and GET /api/pricing
// paths (GAP-050 fix A). Same pattern as db.getUserByIdAnyStatusDirect
// (bd2f90e): the cached variant can serve a pre-write map for up to ~60s on
// another colo (KV.delete is only eventually consistent), so an admin
// read-after-write — e.g. the online backtest's `pricing reflects new
// ratios` check — sees stale data. Admin inspection is low-volume and must
// reflect the latest write. Same shape as the cached read.
export async function getRatioMapsDirect(DB) {
  return loadRatioMapsUncached(DB);
}

async function loadRatioMapsUncached(DB) {
  const rows = await DB.prepare('SELECT key, value FROM options WHERE key IN (?, ?, ?)')
    .bind(OPTION_GROUP_RATIO, OPTION_GROUP_GROUP_RATIO, OPTION_GROUP_SPECIAL_USABLE_GROUP).all();
  const byKey = {};
  for (const row of (rows.results || [])) byKey[row.key] = row.value;
  const groupRatio = Object.keys(byKey).includes(OPTION_GROUP_RATIO)
    ? parseRatioMap(byKey[OPTION_GROUP_RATIO])
    : { ...DEFAULT_GROUP_RATIO };
  const groupGroupRatio = parseGroupGroupRatio(byKey[OPTION_GROUP_GROUP_RATIO]);
  const groupSpecialUsableGroup = parseGroupSpecialUsableGroup(byKey[OPTION_GROUP_SPECIAL_USABLE_GROUP]);
  return { groupRatio, groupGroupRatio, groupSpecialUsableGroup };
}

// Persist a validated ratio map into options (upsert). `which` selects key.
export async function setRatioMap(DB, which, map) {
  const key = which === 'group_group_ratio' ? OPTION_GROUP_GROUP_RATIO : OPTION_GROUP_RATIO;
  await hotpath.setCachedOption(DB, hotpath.kvFor(DB), key, JSON.stringify(map));
}

// Mirrors upstream service/group.go:GetUserGroupRatio:
//   override = group_group_ratio[userGroup][group]; if present use it,
//   else group_ratio[group], else 1.
export function resolveUserGroupRatio(userGroup, group, groupRatio, groupGroupRatio = {}) {
  const g = group || 'default';
  const inner = groupGroupRatio[userGroup];
  if (isPlainObject(inner) && Object.prototype.hasOwnProperty.call(inner, g)) {
    const n = Number(inner[g]);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  const n = groupRatio[g];
  return (Number.isFinite(n) && n >= 0) ? n : 1;
}

// Resolve the ratio that applies to a user's *own* requests. Upstream uses
// the user's group as the "using group" for billing by default; a token-level
// `group` (when present) can override it. `usingGroup` lets callers pass that.
export function billingRatio(user, usingGroup, maps) {
  const userGroup = user?.group_name || 'default';
  return resolveUserGroupRatio(userGroup, usingGroup || userGroup, maps.groupRatio, maps.groupGroupRatio);
}

// Upstream controller/group.go:GetGroups -> list of configured group names.
// Union with the built-in selectable groups so the catalogue is always usable.
export function groupNames(groupRatio) {
  const names = new Set(USER_SELECTABLE_GROUPS);
  for (const k of Object.keys(groupRatio || {})) names.add(k);
  return [...names].sort();
}

// ---- token-level group (upstream tokens.group) ----
// Upstream lets a token pin the billing/using group. An empty value inherits
// the owner's group, which is the only valid state for legacy CF tokens.
// The dashboard historically sent `group: "auto"`; this build has no
// cross-group retry/auto-group scheduling, so `auto` degrades to inheritance
// instead of rejecting every token created by the bundled UI.
export function normalizeTokenGroup(value) {
  if (value === undefined || value === null) return { ok: true, group: '' };
  if (typeof value !== 'string') return { ok: false, error: '令牌分组必须是字符串' };
  const raw = value.trim();
  if (!raw || raw === 'auto') return { ok: true, group: '' };
  if (raw.length > 64) return { ok: false, error: '令牌分组名称过长' };
  return { ok: true, group: raw };
}

// Validate a user-supplied token group against the groups this user may use.
// Mirrors upstream middleware/auth.go: a non-empty token group must exist in
// the user's usable group map; otherwise the token is rejected at creation and
// again at request time (so removing a group takes effect immediately).
export function validateTokenGroup(value, userGroup, maps) {
  const normalized = normalizeTokenGroup(value);
  if (!normalized.ok) return normalized;
  if (!normalized.group) return normalized;
  const usable = usableGroups(userGroup || 'default', maps || { groupRatio: {}, groupGroupRatio: {} });
  if (!Object.prototype.hasOwnProperty.call(usable, normalized.group)) {
    return { ok: false, error: `令牌分组不可用: ${normalized.group}` };
  }
  return normalized;
}

// Resolve the effective billing/channel group for a relay request. Validation
// here is the request-time half of upstream's TokenAuth check: if an admin
// later removes a custom group, tokens pinned to it fail closed with 403.
export function resolveRequestGroup(user, token, maps) {
  const userGroup = user?.group_name || 'default';
  const pinned = token?.group_name || '';
  const checked = validateTokenGroup(pinned, userGroup, maps);
  if (!checked.ok) return { ok: false, error: checked.error };
  const group = checked.group || userGroup;
  return {
    ok: true,
    group,
    inherited: !checked.group,
    ratio: resolveUserGroupRatio(userGroup, group, maps.groupRatio, maps.groupGroupRatio),
  };
}

// Upstream service/group.go:GetUserUsableGroups + controller/group.go:
// GetUserGroups -> map[group] -> {ratio, desc} for groups this user may select.
export function usableGroups(userGroup, maps) {
  const groupRatio = maps?.groupRatio || {};
  const groupGroupRatio = maps?.groupGroupRatio || {};
  const out = {};
  for (const name of groupNames(groupRatio)) {
    out[name] = {
      ratio: resolveUserGroupRatio(userGroup, name, groupRatio, groupGroupRatio),
      desc: name === 'default' ? 'default' : 'user group',
    };
  }
  // GAP-052 · upstream service/group.go:GetUserUsableGroups special settings.
  // Applied only for a non-empty userGroup (upstream `if userGroup != ""`;
  // the anonymous/Q5 path never comes through here with special settings).
  // Iteration follows the configured object's entry order — final-set
  // equivalence with upstream is what matters, not key order.
  if (userGroup) {
    const special = isPlainObject(maps?.groupSpecialUsableGroup)
      ? maps.groupSpecialUsableGroup[userGroup]
      : null;
    if (isPlainObject(special)) {
      for (const [key, desc] of Object.entries(special)) {
        const k = String(key);
        if (k.startsWith('-:')) {
          const name = k.slice(2);
          if (name) delete out[name];
        } else if (k.startsWith('+:')) {
          const name = k.slice(2);
          if (name) {
            out[name] = {
              ratio: resolveUserGroupRatio(userGroup, name, groupRatio, groupGroupRatio),
              desc: desc === undefined || desc === null ? '' : String(desc).slice(0, 128),
            };
          }
        } else if (k) {
          out[k] = {
            ratio: resolveUserGroupRatio(userGroup, k, groupRatio, groupGroupRatio),
            desc: desc === undefined || desc === null ? '' : String(desc).slice(0, 128),
          };
        }
      }
    }
    // Own-group fallback (upstream group.go:34-36): a non-empty user group
    // always remains usable, even if specially removed or never configured.
    if (!Object.prototype.hasOwnProperty.call(out, userGroup)) {
      out[userGroup] = {
        ratio: resolveUserGroupRatio(userGroup, userGroup, groupRatio, groupGroupRatio),
        desc: 'User group',
      };
    }
  }
  return out;
}

// ---- Q5 · anonymous catalogue (upstream controller/group.go:GetUserGroups) ----
// Upstream mounts `userRoute.GET("/groups", controller.GetUserGroups)` on the
// public /api/user group (router/api-router.go:91) — no UserAuth — so the
// handler always runs and `c.GetInt("id")` is 0 for an anonymous caller.
// `service.GetUserUsableGroups("")` then returns the administrator-managed
// public whitelist only (setting/user_usable_group.go:13, default
// {default, vip}), and the loop keeps just those names that also exist in
// GroupRatio. Internal groups therefore never reach an anonymous client.
//
// This build has no such whitelist yet (the `UserUsableGroups` option row is
// carried by option_registry.js but never read), so the public set is:
//   * keys of the `UserUsableGroups` option when an admin configured it, else
//   * the built-in USER_SELECTABLE_GROUPS (default/vip/svip).
// Either way the result is intersected with the configured group catalogue.
export const OPTION_USER_USABLE_GROUPS = 'UserUsableGroups';

export function parseUserUsableGroups(raw) {
  if (!raw) return {};
  let obj;
  try { obj = JSON.parse(raw); } catch { return {}; }
  if (!isPlainObject(obj)) return {};
  const out = {};
  for (const [name, desc] of Object.entries(obj)) {
    const key = String(name).trim().slice(0, 64);
    if (!key) continue;
    out[key] = desc === undefined || desc === null ? '' : String(desc).slice(0, 128);
  }
  return out;
}

// Public group names for an unauthenticated caller. Never widens the catalogue:
// names absent from groupNames(groupRatio) are dropped.
export function publicGroupNames(groupRatio, rawUserUsableGroups) {
  const configured = new Set(groupNames(groupRatio));
  const declared = parseUserUsableGroups(rawUserUsableGroups);
  const names = Object.keys(declared).length ? Object.keys(declared) : [...USER_SELECTABLE_GROUPS];
  return names.filter((name) => configured.has(name)).sort();
}

// Anonymous (userGroup === '') shape of /api/user/groups. Ratio goes through
// resolveUserGroupRatio('') exactly like upstream GetUserGroupRatio("", g):
// there is no user to apply a group_group_ratio override for. `desc` mirrors
// the authenticated payload so a logged-out dashboard renders identical text.
export function publicGroups(maps, rawUserUsableGroups) {
  const out = {};
  const groupRatio = maps?.groupRatio || {};
  const groupGroupRatio = maps?.groupGroupRatio || {};
  for (const name of publicGroupNames(groupRatio, rawUserUsableGroups)) {
    out[name] = {
      ratio: resolveUserGroupRatio('', name, groupRatio, groupGroupRatio),
      desc: name === 'default' ? 'default' : 'user group',
    };
  }
  return out;
}

// Map shape returned by upstream /api/pricing `group_ratio`: for the current
// user, each group's effective ratio (with overrides applied).
export function effectiveGroupRatios(userGroup, maps) {
  const out = {};
  for (const name of groupNames(maps.groupRatio)) {
    out[name] = resolveUserGroupRatio(userGroup, name, maps.groupRatio, maps.groupGroupRatio);
  }
  return out;
}
