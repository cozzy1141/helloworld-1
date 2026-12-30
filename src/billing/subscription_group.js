// newapi · iteration E · group transition for subscription expiry/cancel.
//
// Mirrors upstream model/subscription.go downgradeUserGroupForSubscriptionTx
// and the expire path of ExpireDueSubscriptions:
//   * a transition only happens when no other active upgraded subscription of
//     the user remains (rows whose end time was just moved into the past do
//     not count, so callers pass every subscription of the user);
//   * an explicit downgrade_group wins;
//   * otherwise the group held before purchase is restored, but only when the
//     subscription itself elevated the user (current group == upgrade group).
//
// Plain function declarations only (no imports) so this file is self-contained
// and easy to reason about in isolation.

export var SUB_ACTIVE = 'active';

function field(obj, name) {
  var v = obj == null ? undefined : obj[name];
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v.trim();
  return String(v).trim();
}

/** Effective current group: an empty group means "default". */
export function currentGroupOf(group) {
  let g = '';
  if (group !== undefined && group !== null) {
    if (typeof group === 'string') g = group.trim();
    else if (typeof group === 'number' || typeof group === 'boolean' || typeof group === 'bigint') g = String(group).trim();
  }
  return g === '' ? 'default' : g;
}

/** Group to restore for a single ended subscription ('' = no change). */
export function subTargetGroup(sub, currentGroup) {
  var downgrade = field(sub, 'downgrade_group');
  var upgrade = field(sub, 'upgrade_group');
  var current = currentGroupOf(currentGroup);
  // Explicit downgrade target always wins (upstream: "an explicit downgrade
  // group takes precedence"), provided it actually changes the group.
  if (downgrade !== '') return downgrade === current ? '' : downgrade;
  // Legacy behaviour: revert to the pre-purchase group only when this
  // subscription elevated the user.
  var prev = field(sub, 'prev_user_group');
  if (upgrade === '' || current !== upgrade) return '';
  return prev !== '' && prev !== current ? prev : '';
}

/** True when another upgraded subscription of the user is still effective. */
export function isOtherActiveUpgraded(rows, userId, subId, now) {
  var list = rows || [];
  for (var i = 0; i < list.length; i++) {
    var r = list[i];
    if (Number(field(r, 'user_id')) !== Number(userId)) continue;
    if (field(r, 'status') !== SUB_ACTIVE) continue;
    if (Number(field(r, 'end_time')) <= Number(now)) continue;
    if (Number(field(r, 'id')) === Number(subId)) continue;
    if (field(r, 'upgrade_group') === '') continue;
    return true;
  }
  return false;
}

/** Group to restore after `sub` ends, or '' for "no change". */
export function targetGroupAfterEnd(opts) {
  var ended = opts.sub;
  // Explicit downgrade target wins (no need to look at siblings).
  if (field(ended, 'downgrade_group') !== '') return subTargetGroup(ended, opts.currentGroup);
  if (isOtherActiveUpgraded(opts.rows, opts.userId, ended == null ? 0 : ended.id, opts.now)) return '';
  return subTargetGroup(ended, opts.currentGroup);
}

/** The most recently ended subscription that defines a group transition. */
export function lastTransitionRow(rows, userId, status) {
  var want = status === undefined ? 'expired' : status;
  var best = null;
  var list = rows || [];
  for (var i = 0; i < list.length; i++) {
    var r = list[i];
    if (Number(field(r, 'user_id')) !== Number(userId)) continue;
    if (field(r, 'status') !== want) continue;
    if (field(r, 'downgrade_group') === '' && field(r, 'upgrade_group') === '') continue;
    if (best === null) { best = r; continue; }
    var delta = Number(field(r, 'end_time')) - Number(field(best, 'end_time'));
    if (delta > 0 || (delta === 0 && Number(field(r, 'id')) > Number(field(best, 'id')))) best = r;
  }
  return best;
}
