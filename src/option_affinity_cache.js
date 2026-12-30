// Channel-affinity KV inspection/clear — port of the CF-compatible parts of
// QuantumNous/new-api @185e1e5 controller/channel_affinity_cache.go and
// service/channel_affinity.go. Upstream uses an in-process hybrid cache; here
// the same entries live in the shared KV binding under `affinity:cache:` so
// they survive Worker restarts and can be inspected across isolates.
import { buildRequestPolicy } from './option_request_policy.js';
import { AFFINITY_CACHE_PREFIX } from './hotpath_cache.js';

export { AFFINITY_CACHE_PREFIX };

function cacheKeyParts(key) {
  if (!key.startsWith(AFFINITY_CACHE_PREFIX)) return null;
  const rest = key.slice(AFFINITY_CACHE_PREFIX.length);
  const parts = rest.split(':');
  // GAP-051 keys insert optional model/group/user components before the
  // fingerprint, which is always the final component.
  if (parts.length < 2 || parts.length > 6) return null;
  let ruleName = parts[0];
  try { ruleName = decodeURIComponent(ruleName); } catch { /* keep raw */ }
  return { ruleName, fingerprint: parts[parts.length - 1] };
}

async function listAll(KV) {
  const keys = [];
  let cursor = undefined;
  do {
    const page = await KV.list({ prefix: AFFINITY_CACHE_PREFIX, cursor, limit: 1000 });
    keys.push(...page.keys.map((k) => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

export async function affinityCacheStats(KV, effectiveOptions) {
  const policy = buildRequestPolicy(effectiveOptions);
  if (!policy.ok) return { ok: false, error: policy.error };
  const byRuleName = {};
  for (const rule of policy.affinity.rules) byRuleName[rule.rule_name] = 0;
  let unknown = 0;
  if (KV) {
    for (const key of await listAll(KV)) {
      const parsed = cacheKeyParts(key);
      if (!parsed || !Object.prototype.hasOwnProperty.call(byRuleName, parsed.ruleName)) { unknown++; continue; }
      byRuleName[parsed.ruleName]++;
    }
  }
  const total = Object.values(byRuleName).reduce((a, b) => a + b, 0) + unknown;
  return {
    ok: true,
    stats: {
      enabled: policy.affinity.enabled,
      total,
      unknown,
      by_rule_name: byRuleName,
      cache_capacity: policy.affinity.maxEntries,
      cache_algo: 'lru',
    },
  };
}

// Returns { ok, error?, deleted?, message? }. `all=true` clears everything
// under the prefix; `rule_name` clears only that rule. With neither, the Go
// controller returns 400.
export async function clearAffinityCache(KV, query) {
  const all = String(query.all ?? '').toLowerCase() === 'true';
  const ruleName = typeof query.rule_name === 'string' ? query.rule_name.trim() : '';
  if (!all && !ruleName) {
    // Exact message from upstream controller/channel_affinity_cache.go.
    return { ok: false, status: 400, error: 'Missing parameter rule_name, or use all=true to clear everything' };
  }
  if (!KV) return { ok: true, deleted: 0, message: 'no cache binding' };
  const keys = await listAll(KV);
  let deleted = 0;
  for (const key of keys) {
    const parsed = cacheKeyParts(key);
    if (all || (parsed && parsed.ruleName === ruleName)) {
      await KV.delete(key);
      deleted++;
    }
  }
  return { ok: true, deleted, message: all ? 'cleared all affinity cache' : `cleared affinity cache for rule ${ruleName}` };
}
