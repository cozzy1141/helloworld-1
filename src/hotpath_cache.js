// newapi · GAP-050 · KV hot-path cache primitives.
//
// Upstream new-api keeps token/user/channel state in process memory and
// invalidates it explicitly from the model layer. Workers have no shared
// in-process memory between isolates, so this build uses the existing KV
// binding as that shared layer. Rules kept deliberately simple:
//   * every cached value is an envelope ({__g050:1, v}) so a foreign value on
//     the same key is never mistaken for one of ours;
//   * a cache miss (or ANY KV error / unavailable binding) falls through to D1;
//   * every write path calls an invalidate* helper *after* its D1 write, so a
//     ban / token disable / config change is visible on the very next read;
//   * TTL is only a backstop for writers outside this build, not the primary
//     consistency mechanism.
//
// Keys are namespaced and never contain a plaintext API key: token keys use
// the same sha256 digest the tokens table stores.

// GAP-056: KV hit ratio is recorded as a sampled, in-memory counter only.
import * as dataOpsMetrics from './data_ops_metrics.js';

export const CACHE_PREFIX = 'g050:';
export const CACHE_TTL = 600;

// GAP-051: channel-affinity pins live in the same KV binding. The prefix is
// shared with option_affinity_cache.js so the inspection/clear API and the
// write-path invalidation always address the exact same keys.
export const AFFINITY_CACHE_PREFIX = 'affinity:cache:';

// A D1 binding is paired with one KV binding for the lifetime of a Worker
// invocation. Remembering that pairing lets deep write helpers (quota
// settlement, batch token updates) invalidate correctly without threading a
// new parameter through every legacy signature.
const kvByDB = new WeakMap();

export function bindKV(DB, KV) {
  if (DB && KV) kvByDB.set(DB, KV);
  return KV;
}

export function kvFor(DB, KV) {
  return KV || (DB ? kvByDB.get(DB) || null : null);
}

export const CACHE_KEYS = Object.freeze({
  token: (hash) => `${CACHE_PREFIX}token:${hash}`,
  tokenIds: (id) => `${CACHE_PREFIX}token:ids:${id}`,
  user: (id) => `${CACHE_PREFIX}user:${id}`,
  option: (key) => `${CACHE_PREFIX}option:${key}`,
  pricing: `${CACHE_PREFIX}pricing:config`,
  groupRatios: `${CACHE_PREFIX}options:group-ratios`,
  channels: `${CACHE_PREFIX}channels:routing`,
  // GAP-051: compiled channel-affinity setting; dropped together with the
  // option rows it was built from and with every derived affinity pin.
  affinityPolicy: `${CACHE_PREFIX}affinity:policy`,
  // GAP-021: session identity is cached for the hot path; revoked sessions
  // delete their entry on the write path (no per-request table scan).
  session: (sid) => `${CACHE_PREFIX}session:${sid}`,
});

export async function cacheGet(KV, key) {
  if (!KV || typeof KV.get !== 'function') return null;
  try {
    const raw = await KV.get(key, 'json');
    const hit = !!(raw && typeof raw === 'object' && raw.__g050 === 1 && raw.v !== undefined);
    dataOpsMetrics.recordOpsSample({ metric: 'kv_hit', dimension: 'global', success: hit });
    return hit ? raw.v : null;
  } catch {
    dataOpsMetrics.recordOpsSample({ metric: 'kv_hit', dimension: 'global', success: false });
    return null;
  }
}

export async function cachePut(KV, key, value, ttl = CACHE_TTL) {
  if (!KV || typeof KV.put !== 'function') return false;
  try {
    await KV.put(key, JSON.stringify({ __g050: 1, v: value }), { expirationTtl: ttl });
    return true;
  } catch {
    return false;
  }
}

export async function cacheDelete(KV, ...keys) {
  return deleteKeys(KV, keys, false);
}

// GAP-034 KVFIX: revocation is not allowed to report success when the
// invalidation itself failed. Ordinary cache writes keep the best-effort
// behaviour; only explicit revoke/delete paths opt into this variant.
export async function cacheDeleteStrict(KV, ...keys) {
  return deleteKeys(KV, keys, true);
}

// GAP-050 fix E: a strict KV.delete is retried a bounded number of times
// before it fails the revocation. The fail-closed contract is unchanged —
// a delete that still fails after the retries throws and the D1 write never
// runs — but a transient KV blip no longer turns a token delete into a hard
// `internal error` (the online backtest's `delete token success` failed
// exactly this way in 1 of 3 runs). The full underlying error is logged to
// the Worker console (retrievable via wrangler tail / dashboard) because the
// API only surfaces a truncated copy to callers. Non-strict deletes keep
// their best-effort single attempt.
const STRICT_DELETE_ATTEMPTS = 3;
const STRICT_DELETE_BACKOFF_MS = [50, 200];

async function deleteKeys(KV, keys, strict) {
  if (!KV) {
    if (strict) throw new Error('KV binding is required for token invalidation');
    return 0;
  }
  if (typeof KV.delete !== 'function') {
    if (strict) throw new Error('KV binding has no delete()');
    return 0;
  }
  let n = 0;
  for (const key of new Set(keys.filter(Boolean))) {
    if (!strict) {
      try { await KV.delete(key); n += 1; } catch { /* best-effort: fall through to D1 */ }
      continue;
    }
    let lastError = null;
    for (let attempt = 1; attempt <= STRICT_DELETE_ATTEMPTS; attempt += 1) {
      try { await KV.delete(key); n += 1; lastError = null; break; }
      catch (e) {
        lastError = e;
        if (attempt < STRICT_DELETE_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, STRICT_DELETE_BACKOFF_MS[attempt - 1] ?? 200));
        }
      }
    }
    if (lastError) {
      const detail = lastError?.message || String(lastError);
      console.error(`[hotpath] strict KV.delete failed for ${key} after ${STRICT_DELETE_ATTEMPTS} attempts: ${detail}`);
      throw new Error(`KV invalidation failed for ${key}: ${detail}`);
    }
  }
  return n;
}

export async function cacheGetOrLoad(KV, key, load, ttl = CACHE_TTL) {
  const hit = await cacheGet(KV, key);
  if (hit !== null) return hit;
  const value = await load();
  if (value !== null && value !== undefined) await cachePut(KV, key, value, ttl);
  return value;
}

// ---- option / pricing invalidation -------------------------------------
// Every option writer calls this (directly or through one of the helpers
// below). Pricing and group ratios are compiled views over the same rows, so
// they must be dropped together.
export async function invalidateOption(KV, key) {
  await cacheDelete(KV, CACHE_KEYS.option(key), CACHE_KEYS.pricing, CACHE_KEYS.groupRatios);
}

export async function invalidateOptions(KV, keys = []) {
  for (const key of keys) await invalidateOption(KV, key);
}

// Convenience for legacy writers that only hold a D1 handle.
export async function invalidateOptionForDB(DB, key) {
  await invalidateOption(kvFor(DB), key);
}
export async function invalidateUserForDB(DB, userId) {
  await invalidateUser(kvFor(DB), userId);
}

export async function getCachedOption(DB, KV, key) {
  return cacheGetOrLoad(KV, CACHE_KEYS.option(key), async () => {
    const row = await DB.prepare('SELECT value FROM options WHERE key = ?').bind(key).first();
    return row ? String(row.value) : null;
  });
}

export async function setCachedOption(DB, KV, key, value) {
  await DB.prepare(
    'INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).bind(key, String(value)).run();
  await invalidateOption(KV, key);
}

// ---- token / user invalidation -----------------------------------------
// Token rows are cached by key hash (never by the plaintext key). A secondary
// id -> [hash] index lets the admin "disable token #N" paths invalidate the
// right entry even when they only know the numeric id.
export async function rememberTokenHash(KV, tokenId, hash) {
  if (!KV || !hash || tokenId === undefined || tokenId === null) return;
  const key = CACHE_KEYS.tokenIds(tokenId);
  const list = (await cacheGet(KV, key)) || [];
  if (Array.isArray(list) && list.includes(hash)) return;
  const next = Array.isArray(list) ? [...new Set([...list, hash])] : [hash];
  await cachePut(KV, key, next.slice(-32));
}

export async function invalidateTokenHash(KV, hash, strict = false) {
  if (hash) await (strict ? cacheDeleteStrict : cacheDelete)(KV, CACHE_KEYS.token(hash));
}

// `hashes` is an optional pre-read list for rows that are about to be deleted
// (D1 can no longer answer "what was the hash of id N?" afterwards).
// `strict` is set only by token revocation paths: a KV.delete error must fail
// the write instead of leaving a live snapshot behind until TTL.
export async function invalidateTokenById(DB, KV, id, hashes = [], { strict = false } = {}) {
  if (!KV) {
    if (strict) throw new Error('KV binding is required for token invalidation');
    return;
  }
  const found = new Set(Array.isArray(hashes) ? hashes.filter(Boolean) : []);
  if (DB && typeof DB.prepare === 'function' && id !== undefined && id !== null) {
    try {
      const row = await DB.prepare('SELECT key_hash FROM tokens WHERE id = ?').bind(id).first();
      if (row?.key_hash) found.add(String(row.key_hash));
    } catch { /* table may not exist in a unit fixture */ }
  }
  const fromIndex = id === undefined || id === null
    ? null : await cacheGet(KV, CACHE_KEYS.tokenIds(id));
  if (Array.isArray(fromIndex)) for (const h of fromIndex) found.add(h);
  for (const h of found) await invalidateTokenHash(KV, h, strict);
  if (id !== undefined && id !== null) {
    await (strict ? cacheDeleteStrict : cacheDelete)(KV, CACHE_KEYS.tokenIds(id));
  }
}

export async function invalidateUser(KV, userId) {
  if (userId !== undefined && userId !== null) await cacheDelete(KV, CACHE_KEYS.user(userId));
}

// A user write can also change what a cached token resolves to (ban/status,
// group, quota). `tokenIds` lets us drop those entries without leaking hashes.
export async function invalidateUserAndTokens(DB, KV, userId) {
  await invalidateUser(KV, userId);
  if (!KV || userId === undefined || userId === null) return;
  await invalidateTokenById(DB, KV, userId);
  // Tokens whose hash was never cached still need their entry dropped when
  // the owning user is banned: the D1 lookup above only knows token ids.
  try {
    const rows = await DB.prepare('SELECT id, key_hash FROM tokens WHERE user_id = ?')
      .bind(userId).all();
    for (const row of (rows.results || [])) {
      if (row?.key_hash) await invalidateTokenHash(KV, String(row.key_hash));
    }
  } catch { /* no tokens table in a unit fixture */ }
}

// ---- channel / ability invalidation -----------------------------------
export async function invalidateChannels(KV) {
  await cacheDelete(KV, CACHE_KEYS.channels);
}

// ---- channel-affinity invalidation (GAP-051) ----------------------------
// Affinity is a derived routing view, just like the GAP-050 routing row: a
// write to a channel or to the rule configuration deletes the derived KV key
// in the same request. TTL is only a backstop; nothing waits for expiry.
export async function listAffinityCacheKeys(KV) {
  const keys = [];
  if (!KV || typeof KV.list !== 'function') return keys;
  let cursor;
  do {
    const page = await KV.list({ prefix: AFFINITY_CACHE_PREFIX, cursor, limit: 1000 });
    keys.push(...(page.keys || []).map((k) => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

async function readAffinityValue(KV, key) {
  if (!KV || typeof KV.get !== 'function') return null;
  try {
    let raw = await KV.get(key, 'json');
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { return null; }
    }
    return raw && typeof raw === 'object' ? raw : null;
  } catch { return null; }
}

// Delete all affinity pins, one rule's pins, or only pins naming one channel.
// `channelId` needs a value read because the id is inside the cached entry.
export async function invalidateAffinity(KV, { ruleName, channelId, all = false } = {}) {
  const keys = await listAffinityCacheKeys(KV);
  let deleted = 0;
  for (const key of keys) {
    const parts = key.slice(AFFINITY_CACHE_PREFIX.length).split(':');
    const name = parts[0] ? safeDecode(parts[0]) : '';
    let match = all === true;
    if (!match && ruleName) match = name === String(ruleName);
    if (!match && channelId !== undefined && channelId !== null) {
      const value = await readAffinityValue(KV, key);
      match = Number(value?.channel_id) === Number(channelId);
    }
    if (!match) continue;
    deleted += (await cacheDelete(KV, key));
  }
  return deleted;
}

function safeDecode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

export async function invalidateAffinityForChannel(DB, id) {
  return invalidateAffinity(kvFor(DB), { channelId: id });
}

// Rule writes change what the key means itself, so every pin must be dropped.
export async function invalidateAffinityForOptions(DB, keys = []) {
  const affected = (Array.isArray(keys) ? keys : [keys]).some(
    (key) => String(key || '').startsWith('channel_affinity_setting.')
      || ['ChannelAffinityEnabled', 'ChannelAffinityRules', 'ChannelAffinitySessionMode'].includes(String(key)),
  );
  if (!affected) return 0;
  const kv = kvFor(DB);
  await invalidateOptions(kv, keys);
  await cacheDelete(kv, CACHE_KEYS.affinityPolicy);
  return invalidateAffinity(kv, { all: true });
}

