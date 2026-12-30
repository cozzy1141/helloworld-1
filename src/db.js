// newapi · D1 data access helpers
import { nowSec, sha256Hex } from './lib.js';
import { textFilter } from './log_query.js';
import {
  ipForLog, normalizeLogIp, normalizeOther, normalizeUseTime, streamFlag,
} from './log_fields.js';
import { MAX_QUOTA_ROWS, MAX_FLOW_ROWS } from './usage_data.js';
// GAP-041: every wallet/token arithmetic statement is bounded by the shared
// safeQuota helpers, including atomic D1 increments via saturatingAddColumn().
import { safeQuota, safeQuotaSigned, saturatingAddColumn } from './billing/safe_quota.js';
// GAP-056: quota_data is updated in the same D1 batch as its source log.
import * as quotaAggregate from './quota_data.js';
import * as dataOpsMetrics from './data_ops_metrics.js';
import * as channelKeys from './channel_keys.js';
// GAP-050: KV-backed hot-path reads + explicit invalidation. All cache
// helpers are best-effort: a missing KV binding or KV error falls back to D1.
import * as hotpath from './hotpath_cache.js';
import * as abilityIndex from './ability_index.js';
// GAP-051: affinity is a soft preference applied after ability filtering;
// this module never imports selection back, so there is no cycle.
import * as channelAffinity from './channel_affinity.js';

export async function getUserById(DB, id, KV) {
  const kv = hotpath.bindKV(DB, KV);
  const row = await hotpath.cacheGetOrLoad(
    kv, hotpath.CACHE_KEYS.user(id),
    () => DB.prepare('SELECT * FROM users WHERE id = ? AND status = 1').bind(id).first(),
  );
  // A disabled user cached by getUserByIdAnyStatus must never satisfy the
  // status-filtered lookup.
  return row && Number(row.status) === 1 ? row : null;
}

// Direct D1 read for relay authentication and group resolution. Relay billing
// and admission must observe a user's latest group assignment immediately;
// this helper deliberately bypasses the eventually consistent KV snapshot.
export async function getUserByIdDirect(DB, id) {
  const row = await DB.prepare('SELECT * FROM users WHERE id = ? AND status = 1').bind(id).first();
  return row && Number(row.status) === 1 ? row : null;
}

export async function getUserByUsername(DB, username) {
  return DB.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
}
// Iteration 13: GitHub OAuth find-or-create. A github_id is the stable identity
// key; email is used only to link a pre-existing local account (upstream binds
// on both github_id and email). Never auto-links by username to avoid takeover.
export async function getUserByGithubId(DB, githubId) {
  if (!githubId) return null;
  return DB.prepare('SELECT * FROM users WHERE github_id = ? LIMIT 1').bind(String(githubId)).first();
}
export async function getUserByEmail(DB, email) {
  if (!email) return null;
  return DB.prepare('SELECT * FROM users WHERE email = ? AND email != ? LIMIT 1').bind(email, '').first();
}
export async function linkGithubId(DB, userId, githubId) {
  await DB.prepare('UPDATE users SET github_id = ?, updated_at = ? WHERE id = ?')
    .bind(String(githubId), nowSec(), userId).run();
}
export async function createGithubUser(DB, { username, email = '', githubId, affCode = '', quota = 500000 }) {
  const now = nowSec();
  const aff = affCode || ('GH' + crypto.getRandomValues(new Uint8Array(3)).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '').toUpperCase());
  await DB.prepare(
    `INSERT INTO users (username, password_hash, email, role, quota, aff_code, github_id, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)`
  ).bind(username, 'github-oauth', email, safeQuota(quota), aff, String(githubId), now, now).run();
  return getUserByUsername(DB, username);
}
export async function countUsers(DB) {
  const r = await DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  return r?.n ?? 0;
}
export async function createUser(DB, { username, password_hash, email = '', role = 1, aff_code = '', quota = 0 }) {
  const now = nowSec();
  await DB.prepare(
    `INSERT INTO users (username, password_hash, email, role, quota, aff_code, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(username, password_hash, email, role, safeQuota(quota), aff_code, now, now).run();
  return getUserByUsername(DB, username);
}
export async function updateUserQuota(DB, userId, deltaQuota, deltaUsed = 0, deltaRequests = 0) {
  // Positive wallet deltas (redemption, referral, check-in) saturate at the
  // ceiling; negative deltas keep their sign but cannot wrap past -MAX.
  const dq = safeQuotaSigned(deltaQuota);
  const du = safeQuota(deltaUsed);
  const dr = safeQuota(deltaRequests);
  const quotaExpr = dq > 0 ? saturatingAddColumn('quota') : 'quota + ?';
  await DB.prepare(
    `UPDATE users SET quota = ${quotaExpr}, used_quota = ${saturatingAddColumn('used_quota')},
       request_count = ${saturatingAddColumn('request_count')}, updated_at = ? WHERE id = ?`
  ).bind(dq, du, dr, nowSec(), userId).run();
  await hotpath.invalidateUser(hotpath.kvFor(DB), userId);
}
export async function setUserPassword(DB, userId, password_hash) {
  await DB.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
    .bind(password_hash, nowSec(), userId).run();
  await hotpath.invalidateUser(hotpath.kvFor(DB), userId);
}
// Iteration 8: redemption status follows upstream (1=enabled, 2=disabled,
// 3=used) and honours expired_time (0 = never). The compare-and-swap on
// status=1 keeps single-use atomic even under concurrent redemption.
export async function redeemCode(DB, code, userId) {
  const now = nowSec();
  const r = await DB.prepare('SELECT * FROM redemptions WHERE code = ?').bind(code).first();
  if (!r) return { ok: false, reason: 'invalid' };
  if (r.status !== 1) return { ok: false, reason: 'used' };
  if (r.expired_time && r.expired_time < now) return { ok: false, reason: 'expired' };
  const res = await DB.prepare(
    'UPDATE redemptions SET status = 3, redeemed_by = ?, redeemed_at = ? WHERE code = ? AND status = 1'
  ).bind(userId, now, code).run();
  if ((res.meta?.changes ?? 0) < 1) return { ok: false, reason: 'conflict' };
  const credited = safeQuota(r.quota);
  await updateUserQuota(DB, userId, credited, 0, 0);
  return { ok: true, quota: credited };
}

// ---- tokens ----
// GAP-034 soft delete is enforced in JS (not in SQL) so these helpers keep
// working against an unmigrated fixture/DB where `deleted_at` does not exist.
function isLive(row) { return !!row && row.deleted_at == null; }

// GAP-034 columns are added by migrate.py; older in-process fixtures (and a
// deployment that has not upgraded yet) may still lack them. Probe once per
// D1 handle so quota helpers stay usable in both worlds.
const tokenColumnsByDB = new WeakMap();
async function hasTokenColumn(DB, column) {
  let set = tokenColumnsByDB.get(DB);
  if (!set) {
    try {
      const r = await DB.prepare('PRAGMA table_info(tokens)').all();
      set = new Set((r.results || []).map((row) => row.name));
    } catch { set = new Set(); }
    tokenColumnsByDB.set(DB, set);
  }
  return set.has(column);
}

export async function listTokens(DB, userId) {
  const r = await DB.prepare('SELECT * FROM tokens WHERE user_id = ? ORDER BY id DESC').bind(userId).all();
  return (r.results || []).filter(isLive);
}
export async function getTokenById(DB, userId, id) {
  const row = await DB.prepare('SELECT * FROM tokens WHERE id = ? AND user_id = ?').bind(id, userId).first();
  return isLive(row) ? row : null;
}
// GAP-034 KVFIX: KV is an acceleration layer, never the authority for
// revocation. A delete (or disable) performed in another isolate can leave a
// live snapshot in the shared KV until TTL; re-check the authoritative D1 row
// before a cached token is allowed to authenticate. `undefined` means the
// pre-migration table has no deleted_at column and cannot be re-checked.
async function authoritativeTokenState(DB, hash) {
  try {
    return await DB.prepare('SELECT id, deleted_at, status FROM tokens WHERE key_hash = ?')
      .bind(hash).first();
  } catch { return undefined; }
}

export async function getTokenByKey(DB, key, KV) {
  const kv = hotpath.bindKV(DB, KV);
  const hash = await sha256Hex(key);
  const cacheKey = hotpath.CACHE_KEYS.token(hash);
  const cached = await hotpath.cacheGet(kv, cacheKey);
  // GAP-034 soft delete: a stale KV envelope must never revive a retired key.
  if (isLive(cached) && Number(cached.status) === 1) {
    const state = await authoritativeTokenState(DB, hash);
    if (state === undefined || (state && isLive(state) && Number(state.status) === 1)) return cached;
    await hotpath.invalidateTokenHash(kv, hash);
    return null;
  }
  const row = await DB.prepare('SELECT * FROM tokens WHERE key_hash = ? AND status = 1').bind(hash).first();
  if (isLive(row)) {
    await hotpath.cachePut(kv, cacheKey, row);
    await hotpath.rememberTokenHash(kv, row.id, hash);
    return row;
  }
  await hotpath.invalidateTokenHash(kv, hash);
  return null;
}

// Direct D1 relay lookup. Authentication and billing must use the current
// token fields (including group and quota-query settings), so no KV snapshot
// is consulted on this request path.
export async function getTokenByKeyDirect(DB, key) {
  const hash = await sha256Hex(key);
  const row = await DB.prepare('SELECT * FROM tokens WHERE key_hash = ? AND status = 1').bind(hash).first();
  return isLive(row) ? row : null;
}

// Read-only lookup equivalent that bypasses KV while retaining the raw lookup
// semantics needed to distinguish a disabled token from an invalid key.
export async function getTokenByKeyRawDirect(DB, fullKey) {
  const hash = await sha256Hex(fullKey);
  const row = await DB.prepare('SELECT * FROM tokens WHERE key_hash = ?').bind(hash).first();
  return isLive(row) ? row : null;
}

// Read-only lookup that does NOT filter by status, so callers can distinguish
// a disabled token (401) from an invalid key. Hashes the full sk- key, matching
// how createToken stores key_hash (sha256 of the complete 'sk-…' string).
export async function getTokenByKeyRaw(DB, fullKey, KV) {
  const kv = hotpath.bindKV(DB, KV);
  const hash = await sha256Hex(fullKey);
  const cacheKey = hotpath.CACHE_KEYS.token(hash);
  const cached = await hotpath.cacheGet(kv, cacheKey);
  if (cached !== null) {
    const state = await authoritativeTokenState(DB, hash);
    if (state === undefined) return cached; // legacy table: no deleted_at to check
    if (!isLive(state)) {
      await hotpath.invalidateTokenHash(kv, hash);
      return null;
    }
    if (Number(state.status) === Number(cached.status)) return cached;
    // Status changed in D1 behind the snapshot: never serve the stale copy.
    await hotpath.invalidateTokenHash(kv, hash);
  }
  const row = await DB.prepare('SELECT * FROM tokens WHERE key_hash = ?').bind(hash).first();
  if (!isLive(row)) return null;
  await hotpath.cachePut(kv, cacheKey, row);
  await hotpath.rememberTokenHash(kv, row.id, hash);
  return row;
}
export async function createToken(DB, userId, { name, remain_quota, unlimited_quota, model_limits, allow_ips, group_name = '', expired_time = -1, allow_user_quota_query = true }) {
  const key = 'sk-' + crypto.getRandomValues(new Uint8Array(24)).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '');
  const keyHash = await sha256Hex(key);
  const prefix = key.slice(0, 10) + '…' + key.slice(-4);
  const now = nowSec();
  const exp = Number.isFinite(Number(expired_time)) ? Number(expired_time) : -1;
  // Upstream tokens.allow_ips: store a trimmed string (newline/comma separated).
  const allow = Array.isArray(allow_ips) ? allow_ips.join('\n') : String(allow_ips || '');
  // Upstream: new tokens allow user-quota queries by default (controller/user.go
  // sets AllowUserQuotaQuery=true on create); legacy rows stay opted out via the
  // migration's DEFAULT 0. Persist an explicit 1/0 for every new token.
  const allowQ = allow_user_quota_query ? 1 : 0;
  await DB.prepare(
    `INSERT INTO tokens (user_id, name, key_hash, key_prefix, status, remain_quota, unlimited_quota, model_limits, allow_ips, group_name, expired_time, allow_user_quota_query, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(userId, name, keyHash, prefix, remain_quota, unlimited_quota ? 1 : 0, model_limits || '', allow, String(group_name || ''), exp, allowQ, now, now).run();
  const r = await DB.prepare('SELECT * FROM tokens WHERE key_hash = ?').bind(keyHash).first();
  return { record: r, key };
}
// GAP-034: upstream model.Token.Delete is a GORM soft delete. Retire the row
// (deleted_at + disabled status) instead of removing it: the audit trail,
// quota history and encrypted key copy stay for retention, while every token
// lookup filters `deleted_at IS NULL` and the KV cache is invalidated first.
export async function deleteToken(DB, userId, id, KV) {
  const existing = await DB.prepare('SELECT deleted_at FROM tokens WHERE id = ? AND user_id = ?').bind(id, userId).first();
  if (!isLive(existing)) return;
  // GAP-034 KVFIX: only the KV explicitly supplied by the caller is used.
  // A WeakMap binding left by an unrelated read in this isolate is not a
  // revocation channel (the delete request may be the first read-free one).
  const kv = KV || null;
  // Invalidate before the D1 write, and fail the write if KV.delete fails:
  // either the token is both retired and revoked, or neither happened.
  await hotpath.invalidateTokenById(DB, kv, id, [], { strict: !!kv });
  const now = nowSec();
  await DB.prepare(
    'UPDATE tokens SET deleted_at = ?, status = 2, updated_at = ? WHERE id = ? AND user_id = ?'
  ).bind(now, now, id, userId).run();
}
// Bulk variant used when an owner self-deletes: same retention contract as
// the single-token route (no physical rows removed).
export async function deleteTokensForUser(DB, userId, KV) {
  const kv = KV || null;
  const now = nowSec();
  const r = await DB.prepare(
    'UPDATE tokens SET deleted_at = ?, status = 2, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL'
  ).bind(now, now, userId).run();
  if (kv) {
    const rows = await DB.prepare('SELECT id, key_hash FROM tokens WHERE user_id = ? AND deleted_at = ?')
      .bind(userId, now).all().catch(() => ({ results: [] }));
    for (const row of rows.results || []) {
      await hotpath.invalidateTokenById(DB, kv, row.id, row?.key_hash ? [String(row.key_hash)] : [], { strict: true });
    }
  }
  return r;
}
export async function toggleToken(DB, userId, id, status, KV) {
  await DB.prepare('UPDATE tokens SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(status, nowSec(), id, userId).run();
  await hotpath.invalidateTokenById(DB, KV || null, id);
}
export async function updateTokenAllowIps(DB, userId, id, allowIps, KV) {
  const allow = Array.isArray(allowIps) ? allowIps.join('\n') : String(allowIps || '');
  await DB.prepare('UPDATE tokens SET allow_ips = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(allow, nowSec(), id, userId).run();
  await hotpath.invalidateTokenById(DB, KV || null, id);
}
export async function updateTokenAllowUserQuotaQuery(DB, userId, id, allowed, KV) {
  await DB.prepare('UPDATE tokens SET allow_user_quota_query = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(allowed ? 1 : 0, nowSec(), id, userId).run();
  await hotpath.invalidateTokenById(DB, KV || null, id);
}
// Iteration 21: token-level billing group (upstream tokens.group). Empty =
// inherit the owner's group. Validation happens in the route layer against
// the current group_ratio catalogue, not here.
export async function updateTokenGroup(DB, userId, id, groupName, KV) {
  await DB.prepare('UPDATE tokens SET group_name = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(String(groupName || ''), nowSec(), id, userId).run();
  await hotpath.invalidateTokenById(DB, KV || null, id);
}
export async function consumeTokenQuota(DB, tokenId, quota) {
  // GAP-034: upstream updates accessed_time on every quota mutation.
  const touched = await hasTokenColumn(DB, 'accessed_time') ? ', accessed_time = ?' : '';
  const cost = safeQuota(quota);
  await DB.prepare(`UPDATE tokens SET used_quota = ${saturatingAddColumn('used_quota')}, remain_quota = CASE WHEN remain_quota < 0 THEN remain_quota ELSE remain_quota - ? END${touched} WHERE id = ?`)
    .bind(cost, cost, ...(touched ? [nowSec()] : []), tokenId).run();
  await hotpath.invalidateTokenById(DB, hotpath.kvFor(DB), tokenId);
}

// ---------------- atomic quota reservation (iteration 20) ----------------
// Mirrors upstream PreConsumeTokenQuota / billing_session reserve: the
// conditional UPDATE is the concurrency guard, so N parallel requests can
// never reserve the same quota twice. Unlimited tokens keep remain_quota
// untouched (usually -1) but still track used_quota.
export async function reserveTokenQuota(DB, tokenId, quota) {
  const amount = safeQuota(quota);
  if (!(amount > 0)) return true;
  const now = nowSec();
  const touched = await hasTokenColumn(DB, 'accessed_time') ? ', accessed_time = ?' : '';
  const r = await DB.prepare(
    `UPDATE tokens SET remain_quota = CASE WHEN unlimited_quota = 1 THEN remain_quota ELSE remain_quota - ? END,
       used_quota = ${saturatingAddColumn('used_quota')}, updated_at = ?${touched}
     WHERE id = ? AND (unlimited_quota = 1 OR remain_quota >= ?)`
  ).bind(amount, amount, now, ...(touched ? [now] : []), tokenId, amount).run();
  if ((r.meta?.changes ?? 0) > 0) await hotpath.invalidateTokenById(DB, hotpath.kvFor(DB), tokenId);
  return (r.meta?.changes ?? 0) >= 1;
}

export async function reserveUserQuota(DB, userId, quota) {
  const amount = safeQuota(quota);
  if (!(amount > 0)) return true;
  const r = await DB.prepare(
    'UPDATE users SET quota = quota - ?, updated_at = ? WHERE id = ? AND quota >= ?'
  ).bind(amount, nowSec(), userId, amount).run();
  if ((r.meta?.changes ?? 0) > 0) await hotpath.invalidateUser(hotpath.kvFor(DB), userId);
  return (r.meta?.changes ?? 0) >= 1;
}

// Roll back a token hold that never reached settlement (wallet reserve failed).
export async function releaseTokenQuota(DB, tokenId, quota) {
  const amount = safeQuota(quota);
  if (!(amount > 0)) return;
  const now = nowSec();
  const touched = await hasTokenColumn(DB, 'accessed_time') ? ', accessed_time = ?' : '';
  await DB.prepare(
    `UPDATE tokens SET remain_quota = CASE WHEN unlimited_quota = 1 THEN remain_quota ELSE ${saturatingAddColumn('remain_quota')} END,
       used_quota = CASE WHEN used_quota >= ? THEN used_quota - ? ELSE 0 END, updated_at = ?${touched}
     WHERE id = ?`
  ).bind(amount, amount, amount, now, ...(touched ? [now] : []), tokenId).run();
  await hotpath.invalidateTokenById(DB, hotpath.kvFor(DB), tokenId);
}

// Roll back a whole reservation (token + wallet) for failed requests.
export async function releaseQuotaReservation(DB, { tokenId, userId, amount }) {
  const a = safeQuota(amount);
  if (!(a > 0)) return;
  const now = nowSec();
  const touched = await hasTokenColumn(DB, 'accessed_time') ? ', accessed_time = ?' : '';
  await DB.batch([
    DB.prepare(
      `UPDATE tokens SET remain_quota = CASE WHEN unlimited_quota = 1 THEN remain_quota ELSE ${saturatingAddColumn('remain_quota')} END,
         used_quota = CASE WHEN used_quota >= ? THEN used_quota - ? ELSE 0 END, updated_at = ?${touched}
       WHERE id = ?`
    ).bind(a, a, a, now, ...(touched ? [now] : []), tokenId),
    DB.prepare(`UPDATE users SET quota = ${saturatingAddColumn('quota')}, updated_at = ? WHERE id = ?`)
      .bind(a, now, userId),
  ]);
  const kv = hotpath.kvFor(DB);
  await hotpath.invalidateTokenById(DB, kv, tokenId);
  await hotpath.invalidateUser(kv, userId);
}

// Apply the settlement delta to token + wallet in one D1 transaction.
// delta = actual - reserved, so negative values refund the unused hold.
// countRequest=false is used by the GAP-002 task refund: reversing a charge is
// not a new billable request (upstream keeps request_count unchanged).
export async function settleQuotaAtomically(DB, { tokenId, userId, delta, actual, countRequest = true }) {
  const d = safeQuotaSigned(delta);
  const cost = safeQuota(actual);
  const now = nowSec();
  const touched = await hasTokenColumn(DB, 'accessed_time') ? ', accessed_time = ?' : '';
  await DB.batch([
    DB.prepare(
      `UPDATE tokens SET remain_quota = CASE WHEN unlimited_quota = 1 THEN remain_quota ELSE ${saturatingAddColumn('remain_quota')} END,
         used_quota = ${saturatingAddColumn('used_quota')}, updated_at = ?${touched}
       WHERE id = ?`
    ).bind(-d, d, now, ...(touched ? [now] : []), tokenId),
    // A settlement refund only returns quota that was reserved from this
    // same wallet, so `quota - d` cannot push it above MaxWalletQuota once
    // all credits saturate. Keeping the literal subtraction preserves the
    // GAP-002 refund invariant (no ad-hoc quota credit).
    DB.prepare(
      `UPDATE users SET quota = quota - ?, used_quota = ${saturatingAddColumn('used_quota')},
         request_count = ${saturatingAddColumn('request_count')}, updated_at = ? WHERE id = ?`
    ).bind(d, cost, countRequest ? 1 : 0, now, userId),
  ]);
  const kv = hotpath.kvFor(DB);
  await hotpath.invalidateTokenById(DB, kv, tokenId);
  await hotpath.invalidateUser(kv, userId);
}

// ---- logs ----
// Iteration 17: consume logs also carry the upstream `channel_id` so spend can
// be audited/aggregated per upstream channel. Before this the channel lived
// only inside the free-form `content` string and was unfilterable.
// GAP-056: one statement builder shared by addLog and manual adjustments so
// every detail log is written with the exact same normalization.
export function insertLogStatement(DB, log, createdAt) {
  const channelId = Math.trunc(Number(log.channel_id));
  const cacheRead = Math.max(0, Math.trunc(Number(log.cache_read_tokens)) || 0);
  const cacheCreate = Math.max(0, Math.trunc(Number(log.cache_creation_tokens)) || 0);
  const requestId = String(log.request_id || '').slice(0, 64);
  const upstreamRequestId = String(log.upstream_request_id || '').slice(0, 128);
  const useTime = normalizeUseTime(log.use_time);
  const isStream = streamFlag(log.is_stream);
  const ip = log.ip === undefined
    ? ipForLog({ request: log.request, headers: log.headers, user: log.user })
    : normalizeLogIp(log.ip);
  const other = normalizeOther(log.other);
  return DB.prepare(
    `INSERT INTO logs (user_id, token_id, token_name, model_name, type, content, quota, prompt_tokens, completion_tokens, created_at, group_name, channel_id, cache_read_tokens, cache_creation_tokens, request_id, upstream_request_id, use_time, is_stream, ip, other)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(log.user_id, log.token_id ?? null, log.token_name || '', log.model_name || '', log.type ?? 2,
    log.content || '', log.quota || 0, log.prompt_tokens || 0, log.completion_tokens || 0, createdAt,
    log.group_name || 'default', Number.isFinite(channelId) && channelId > 0 ? channelId : 0,
    cacheRead, cacheCreate, requestId, upstreamRequestId, useTime, isStream, ip, other);
}

export async function addLog(DB, log) {
  const createdAt = nowSec();
  const statements = [insertLogStatement(DB, log, createdAt)];
  // Consume/refund/manual-adjustment logs move quota_data in the same
  // transaction. A failed batch rolls the log back with the aggregate, so a
  // dashboard read can never silently disagree with the detail table.
  if (quotaAggregate.quotaAppliesToLog(log)) {
    await quotaAggregate.ensureQuotaDataSchema(DB);
    statements.push(quotaAggregate.quotaUpsertStatement(
      DB, quotaAggregate.quotaEntryFromLog(log, createdAt),
    ));
    // One sampled channel outcome per billable log. No I/O on the hot path.
    dataOpsMetrics.recordOpsSample({
      metric: 'channel_success', dimension: String(Number(log.channel_id) || 0),
      success: Number(log.type) === quotaAggregate.LOG_TYPE_CONSUME,
    });
  }
  await DB.batch(statements);
}
export async function listLogs(DB, userId, {
  page = 1, page_size = 10, type, model_name, token_name, request_id, start_ts, end_ts,
} = {}) {
  const where = ['user_id = ?'];
  const args = [userId];
  if (type) { where.push('type = ?'); args.push(Number(type)); }
  if (model_name) { where.push('model_name LIKE ?'); args.push(`%${model_name}%`); }
  if (token_name) { where.push('token_name LIKE ?'); args.push(`%${token_name}%`); }
  // Iteration 26: exact correlation lookup (upstream GetLogs request_id filter).
  if (request_id) { where.push('request_id = ?'); args.push(String(request_id).slice(0, 64)); }
  if (start_ts) { where.push('created_at >= ?'); args.push(Number(start_ts)); }
  if (end_ts) { where.push('created_at <= ?'); args.push(Number(end_ts)); }
  const clause = where.join(' AND ');
  const total = (await DB.prepare(`SELECT COUNT(*) AS n FROM logs WHERE ${clause}`).bind(...args).first())?.n ?? 0;
  const offset = (page - 1) * page_size;
  const rows = await DB.prepare(`SELECT * FROM logs WHERE ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .bind(...args, page_size, offset).all();
  return { total, items: rows.results || [] };
}

// ---- consumption statistics (iteration 13, generalised in iteration 17) ----
// Mirrors upstream model.SumUsedQuota + controller.GetLogsStat/GetLogsSelfStat:
//   quota = SUM(quota) of consume logs (type=2) matching filters + time range
//   rpm   = count of matching consume logs within the last 60 seconds
//   tpm   = SUM(prompt_tokens)+SUM(completion_tokens) in the last 60 seconds
// Upstream's rpm/tpm window is a rolling 60s window that ignores the
// start/end timestamps (but shares the text filters); `type` is always consume.
// `user_id` scopes the query to one account (self stat); leaving it out gives
// the administrator-wide stat. Text filters use upstream's explicit semantics:
// exact match unless the value contains '%' (then a LIKE pattern).
export async function sumLogUsage(DB, {
  user_id, username, model_name, token_name, group, channel, request_id, start_ts, end_ts,
} = {}) {
  const now = Math.floor(Date.now() / 1000);
  let base = 'type = 2';
  const baseArgs = [];
  if (Number(user_id) > 0) { base += ' AND user_id = ?'; baseArgs.push(Number(user_id)); }
  if (username) {
    base += ' AND user_id IN (SELECT id FROM users WHERE username = ?)';
    baseArgs.push(String(username).slice(0, 64));
  }
  base += textFilter('model_name', model_name, baseArgs);
  base += textFilter('token_name', token_name, baseArgs);
  base += textFilter('group_name', group, baseArgs);
  if (Number(channel) > 0) { base += ' AND channel_id = ?'; baseArgs.push(Number(channel)); }
  if (request_id) { base += ' AND request_id = ?'; baseArgs.push(String(request_id).slice(0, 64)); }

  // quota over the whole (optionally time-bounded) range
  let qWhere = base;
  const qArgs = [...baseArgs];
  if (start_ts) { qWhere += ' AND created_at >= ?'; qArgs.push(Number(start_ts)); }
  if (end_ts) { qWhere += ' AND created_at <= ?'; qArgs.push(Number(end_ts)); }
  const qRow = await DB.prepare(
    `SELECT COALESCE(SUM(quota), 0) AS quota FROM logs WHERE ${qWhere}`
  ).bind(...qArgs).first();

  // rolling 60s rpm/tpm — no start/end, but same text filters
  const rWhere = `${base} AND created_at >= ?`;
  const rArgs = [...baseArgs, now - 60];
  const rRow = await DB.prepare(
    `SELECT COUNT(*) AS rpm,
            COALESCE(SUM(prompt_tokens), 0) + COALESCE(SUM(completion_tokens), 0) AS tpm
     FROM logs WHERE ${rWhere}`
  ).bind(...rArgs).first();

  return {
    quota: qRow?.quota ?? 0,
    rpm: rRow?.rpm ?? 0,
    tpm: rRow?.tpm ?? 0,
  };
}

// Backwards-compatible wrapper used by GET /api/log/self/stat.
export async function getLogStats(DB, userId, opts = {}) {
  return sumLogUsage(DB, { ...opts, user_id: userId });
}

// ---- dashboard usage data (iteration 25) ----
// Upstream materialises a `quota_data` table (model/usedata.go) that is
// refreshed from an in-process cache every DataExportInterval minutes. A
// Worker has no such goroutine and the relay path must not pay an extra D1
// write per request, so the same aggregates are computed on demand from the
// consume logs (type=2). `created_at` is returned in upstream's hour buckets
// (`ts - ts % 3600`), which is what web/src/features/dashboard sums into
// hours/days/weeks. Every query is bounded by the caller's resolved time range
// and a hard row cap so a dashboard call can never return unbounded data.
const QUOTA_HOUR_EXPR = 'l.created_at - (l.created_at % 3600)';
const QUOTA_SUMS = `COUNT(*) AS count,
       COALESCE(SUM(l.quota), 0) AS quota,
       COALESCE(SUM(l.prompt_tokens), 0) + COALESCE(SUM(l.completion_tokens), 0) AS token_used,
       COALESCE(SUM(l.cache_read_tokens), 0) AS cache_read_tokens,
       COALESCE(SUM(l.cache_creation_tokens), 0) AS cache_creation_tokens`;

function quotaBaseWhere({ start_ts, end_ts }) {
  return {
    where: 'l.type = 2 AND l.created_at >= ? AND l.created_at <= ?',
    args: [Number(start_ts) || 0, Number(end_ts) || 0],
  };
}

function quotaUsernameFilter(username, where, args) {
  if (!username) return where;
  args.push(String(username).slice(0, 64));
  return `${where} AND l.user_id IN (SELECT id FROM users WHERE username = ?)`;
}

// GET /api/data/ — upstream GetAllQuotaDates: per model + hour bucket, whole
// instance (or one username for root users).
export async function quotaDataByModel(DB, { start_ts, end_ts, username } = {}) {
  const base = quotaBaseWhere({ start_ts, end_ts });
  const args = [...base.args];
  const where = quotaUsernameFilter(username, base.where, args);
  const rows = await DB.prepare(
    `SELECT l.model_name AS model_name, ${QUOTA_HOUR_EXPR} AS created_at, ${QUOTA_SUMS}
       FROM logs l WHERE ${where}
      GROUP BY l.model_name, ${QUOTA_HOUR_EXPR}
      ORDER BY created_at ASC, quota DESC, model_name ASC
      LIMIT ${MAX_QUOTA_ROWS}`
  ).bind(...args).all();
  return rows.results || [];
}

// GET /api/data/users — upstream GetQuotaDataGroupByUser: per user + hour.
export async function quotaDataByUser(DB, { start_ts, end_ts } = {}) {
  const base = quotaBaseWhere({ start_ts, end_ts });
  const rows = await DB.prepare(
    `SELECT l.user_id AS user_id, COALESCE(u.username, '') AS username,
            ${QUOTA_HOUR_EXPR} AS created_at, ${QUOTA_SUMS}
       FROM logs l LEFT JOIN users u ON u.id = l.user_id
      WHERE ${base.where}
      GROUP BY l.user_id, u.username, ${QUOTA_HOUR_EXPR}
      ORDER BY created_at ASC, quota DESC
      LIMIT ${MAX_QUOTA_ROWS}`
  ).bind(...base.args).all();
  return rows.results || [];
}

// GET /api/data/self — upstream GetQuotaDataByUserId: one account, per model.
export async function quotaDataByUserId(DB, { user_id, start_ts, end_ts } = {}) {
  const base = quotaBaseWhere({ start_ts, end_ts });
  const args = [Number(user_id) || 0, ...base.args];
  const rows = await DB.prepare(
    `SELECT l.user_id AS user_id, COALESCE(u.username, '') AS username,
            l.model_name AS model_name, ${QUOTA_HOUR_EXPR} AS created_at, ${QUOTA_SUMS}
       FROM logs l LEFT JOIN users u ON u.id = l.user_id
      WHERE l.user_id = ? AND ${base.where}
      GROUP BY l.user_id, u.username, l.model_name, ${QUOTA_HOUR_EXPR}
      ORDER BY created_at ASC, quota DESC, model_name ASC
      LIMIT ${MAX_QUOTA_ROWS}`
  ).bind(...args).all();
  return rows.results || [];
}

// GET /api/data/flow and /api/data/flow/self — upstream GetFlowQuotaData:
// consumption grouped by token/group/model/channel. Token and channel names
// are joined in the same query (upstream resolves them with follow-up lookups
// and intentionally leaves deleted ones blank).
export async function quotaFlowData(DB, { start_ts, end_ts, user_id, username } = {}) {
  const base = quotaBaseWhere({ start_ts, end_ts });
  const args = [...base.args];
  let where = base.where;
  if (Number(user_id) > 0) {
    where += ' AND l.user_id = ?';
    args.push(Number(user_id));
  }
  where = quotaUsernameFilter(username, where, args);
  const rows = await DB.prepare(
    `SELECT l.user_id AS user_id, COALESCE(u.username, '') AS username,
            COALESCE(l.token_id, 0) AS token_id,
            -- Prefer the live token name; fall back to the name snapshot stored on
            -- the log row so usage of deleted tokens still renders in the UI
            -- (upstream leaves those blank because it only joins the live table).
            MAX(COALESCE(NULLIF(t.name, ''), l.token_name, '')) AS token_name,
            l.group_name AS use_group, l.channel_id AS channel_id,
            COALESCE(c.name, '') AS channel_name, l.model_name AS model_name,
            COALESCE(SUM(l.prompt_tokens), 0) + COALESCE(SUM(l.completion_tokens), 0) AS token_used,
            COUNT(*) AS count, COALESCE(SUM(l.quota), 0) AS quota
       FROM logs l
       LEFT JOIN users u ON u.id = l.user_id
       LEFT JOIN tokens t ON t.id = l.token_id
       LEFT JOIN channels c ON c.id = l.channel_id
      WHERE ${where}
      GROUP BY l.user_id, u.username, l.token_id, l.group_name, l.channel_id, c.name, l.model_name
      ORDER BY quota DESC, l.model_name ASC
      LIMIT ${MAX_FLOW_ROWS}`
  ).bind(...args).all();
  return rows.results || [];
}

// ---- admin log audit (iteration 17) ----
// Mirrors upstream model.GetAllLogs: paginated cross-user listing with the
// upstream filter set (type / username / token_name / model_name / group /
// channel / time range). `username` resolves through a sub-select so the count
// query keeps using the logs indexes instead of joining every row; the page
// query joins users only for the LIMIT-sized result.
export async function listAllLogs(DB, {
  page = 1, page_size = 10, type, user_id, username,
  model_name, token_name, group, channel, request_id, start_ts, end_ts,
} = {}) {
  let where = '1 = 1';
  const args = [];
  if (Number(type) > 0) { where += ' AND l.type = ?'; args.push(Number(type)); }
  if (Number(user_id) > 0) { where += ' AND l.user_id = ?'; args.push(Number(user_id)); }
  if (username) {
    where += ' AND l.user_id IN (SELECT id FROM users WHERE username = ?)';
    args.push(String(username).slice(0, 64));
  }
  where += textFilter('l.model_name', model_name, args);
  where += textFilter('l.token_name', token_name, args);
  where += textFilter('l.group_name', group, args);
  if (Number(channel) > 0) { where += ' AND l.channel_id = ?'; args.push(Number(channel)); }
  if (request_id) { where += ' AND l.request_id = ?'; args.push(String(request_id).slice(0, 64)); }
  if (start_ts) { where += ' AND l.created_at >= ?'; args.push(Number(start_ts)); }
  if (end_ts) { where += ' AND l.created_at <= ?'; args.push(Number(end_ts)); }

  const total = (await DB.prepare(
    `SELECT COUNT(*) AS n FROM logs l WHERE ${where}`
  ).bind(...args).first())?.n ?? 0;
  const offset = (page - 1) * page_size;
  const rows = await DB.prepare(
    `SELECT l.*, u.username AS username FROM logs l
       LEFT JOIN users u ON u.id = l.user_id
      WHERE ${where} ORDER BY l.id DESC LIMIT ? OFFSET ?`
  ).bind(...args, page_size, offset).all();
  return { total, items: rows.results || [] };
}

// Iteration 26: keyset-paginated scan for the NDJSON export. `id < lastId`
// (newest first) avoids OFFSET so a large export stays O(rows) and each D1
// statement is independent of how many pages were already streamed. Filters
// mirror listAllLogs; `userId > 0` scopes a self export to its owner.
const EXPORT_COLUMNS =
  'l.id, l.user_id, u.username AS username, l.token_id, l.token_name, l.model_name, ' +
  'l.type, l.content, l.quota, l.prompt_tokens, l.completion_tokens, l.created_at, ' +
  'l.group_name, l.channel_id, l.request_id, l.upstream_request_id, ' +
  'l.use_time, l.is_stream, l.ip, l.other';

export async function exportLogsPage(DB, filters = {}, {
  userId = 0, lastId = 0, limit = 1000,
} = {}) {
  const args = [];
  let where = '1 = 1';
  if (Number(userId) > 0) { where += ' AND l.user_id = ?'; args.push(Number(userId)); }
  if (Number(lastId) > 0) { where += ' AND l.id < ?'; args.push(Number(lastId)); }
  if (Number(filters.type) > 0) { where += ' AND l.type = ?'; args.push(Number(filters.type)); }
  if (Number(filters.user_id) > 0) { where += ' AND l.user_id = ?'; args.push(Number(filters.user_id)); }
  if (filters.username) {
    where += ' AND l.user_id IN (SELECT id FROM users WHERE username = ?)';
    args.push(String(filters.username).slice(0, 64));
  }
  where += textFilter('l.model_name', filters.model_name, args);
  where += textFilter('l.token_name', filters.token_name, args);
  where += textFilter('l.group_name', filters.group, args);
  if (Number(filters.channel) > 0) { where += ' AND l.channel_id = ?'; args.push(Number(filters.channel)); }
  if (filters.request_id) { where += ' AND l.request_id = ?'; args.push(String(filters.request_id).slice(0, 64)); }
  const start = Math.trunc(Number(filters.start_ts));
  const end = Math.trunc(Number(filters.end_ts));
  if (Number.isFinite(start) && start > 0) { where += ' AND l.created_at >= ?'; args.push(start); }
  if (Number.isFinite(end) && end > 0) { where += ' AND l.created_at <= ?'; args.push(end); }

  const n = Math.min(Math.max(Math.trunc(Number(limit)) || 1000, 1), 1000);
  const rows = await DB.prepare(
    `SELECT ${EXPORT_COLUMNS} FROM logs l
       LEFT JOIN users u ON u.id = l.user_id
      WHERE ${where} ORDER BY l.id DESC LIMIT ?`
  ).bind(...args, n).all();
  return rows.results || [];
}

// One export per user at a time (upstream AcquireLogExportLock). The conditional
// upsert is atomic in D1: a live lock is never stolen, an expired one is.
// Returns {ok:true, token} on acquisition; callers must release with the token
// so a slow request cannot delete a lock that was re-acquired by someone else.
export async function acquireLogExportLock(DB, userId, ttlSeconds = 120) {
  const now = nowSec();
  const ttl = Math.max(1, Math.trunc(Number(ttlSeconds)) || 120);
  const token = [...crypto.getRandomValues(new Uint8Array(8))]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  const res = await DB.prepare(
    `INSERT INTO log_export_locks (user_id, token, acquired_at, expires_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       token = excluded.token, acquired_at = excluded.acquired_at,
       expires_at = excluded.expires_at
     WHERE log_export_locks.expires_at <= ?`
  ).bind(userId, token, now, now + ttl, now).run();
  if ((res.meta?.changes ?? 0) < 1) return { ok: false };
  return { ok: true, token };
}

export async function releaseLogExportLock(DB, userId, token) {
  if (!token) return;
  await DB.prepare('DELETE FROM log_export_locks WHERE user_id = ? AND token = ?')
    .bind(userId, token).run();
}

export async function cleanupExpiredLogExportLocks(DB, now = nowSec()) {
  const res = await DB.prepare('DELETE FROM log_export_locks WHERE expires_at <= ?')
    .bind(Math.trunc(Number(now)) || nowSec()).run();
  return res.meta?.changes ?? 0;
}

// Upstream model.GetLogByTokenId: the most recent MaxRecentItems logs of one
// token, used by GET /api/log/token (API-key authenticated).
export async function listLogsByToken(DB, tokenId, limit = 1000) {
  const n = Math.min(Math.max(Math.trunc(Number(limit)) || 1000, 1), 1000);
  const rows = await DB.prepare(
    'SELECT * FROM logs WHERE token_id = ? ORDER BY id DESC LIMIT ?'
  ).bind(tokenId, n).all();
  return rows.results || [];
}

// ---- log retention (iteration 17) ----
// Mirrors upstream system_task log cleanup: CountOldLog + DeleteOldLogBatch.
// D1 deletes are batched by id so each statement stays small and the caller
// can loop within one Worker request.
export async function countLogsBefore(DB, targetTs) {
  const row = await DB.prepare('SELECT COUNT(*) AS n FROM logs WHERE created_at < ?')
    .bind(Math.trunc(Number(targetTs))).first();
  return row?.n ?? 0;
}

export async function deleteLogsBefore(DB, targetTs, limit = 500) {
  const n = Math.min(Math.max(Math.trunc(Number(limit)) || 500, 1), 1000);
  const res = await DB.prepare(
    'DELETE FROM logs WHERE id IN (SELECT id FROM logs WHERE created_at < ? ORDER BY id LIMIT ?)'
  ).bind(Math.trunc(Number(targetTs)), n).run();
  return res?.meta?.changes ?? 0;
}

// ---- admin: user management (iteration 4) ----
// Fetch a user regardless of status (admin needs to see disabled accounts too).
export async function getUserByIdAnyStatus(DB, id, KV) {
  const kv = hotpath.bindKV(DB, KV);
  return hotpath.cacheGetOrLoad(
    kv, hotpath.CACHE_KEYS.user(id),
    () => DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first(),
  );
}

// Direct D1 read for the admin GET /api/user/:id path. The cached variant
// above can serve a pre-update row for up to ~60s on another colo (KV is
// only eventually consistent), so an admin read-after-write — e.g. the
// online backtest's `updated email persisted` check — sees stale data.
// Admin inspection is low-volume and must reflect the latest write, so it
// bypasses the KV user cache entirely. Same row shape as the cached read
// (SELECT *), so accountAlive / adminUserView behave identically.
export async function getUserByIdAnyStatusDirect(DB, id) {
  return DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
}

// Paginated user listing with optional filters, mirroring upstream GetAllUsers /
// SearchUsers. `select` never includes password_hash — sensitive data must not
// leave the Worker even for administrators.
const ADMIN_USER_COLUMNS =
  'id, username, email, role, status, group_name, quota, used_quota, request_count, ' +
  'aff_code, aff_count, aff_quota, aff_history_quota, github_id, created_at, updated_at';

export async function listUsersAdmin(DB, {
  page = 1, page_size = 10, keyword = '', role, status,
  sort_by = 'id', sort_order = 'desc',
} = {}) {
  const where = [];
  const args = [];
  if (keyword) { where.push('(username LIKE ? OR email LIKE ? OR aff_code LIKE ?)'); const k = `%${keyword}%`; args.push(k, k, k); }
  if (role !== undefined && role !== null && role !== '') { where.push('role = ?'); args.push(Number(role)); }
  if (status !== undefined && status !== null && status !== '') { where.push('status = ?'); args.push(Number(status)); }
  const clause = where.length ? ' WHERE ' + where.join(' AND ') : '';

  // Whitelist sortable columns to avoid arbitrary SQL injection via sort_by.
  const sortable = new Set(['id', 'username', 'role', 'status', 'quota', 'used_quota', 'request_count', 'created_at', 'updated_at']);
  const col = sortable.has(sort_by) ? sort_by : 'id';
  const dir = String(sort_order).toLowerCase() === 'asc' ? 'ASC' : 'DESC';

  const total = (await DB.prepare(`SELECT COUNT(*) AS n FROM users${clause}`).bind(...args).first())?.n ?? 0;
  const ps = Math.min(Math.max(Number(page_size) || 10, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const rows = await DB.prepare(
    `SELECT ${ADMIN_USER_COLUMNS} FROM users${clause} ORDER BY ${col} ${dir} LIMIT ? OFFSET ?`
  ).bind(...args, ps, (pg - 1) * ps).all();
  return { page: pg, page_size: ps, total, items: rows.results || [] };
}

// Create a user from the admin console. role/quota are validated by the caller.
export async function createUserAdmin(DB, {
  username, password_hash, email = '', role = 1, quota = 0, aff_code = '', group_name = 'default',
}) {
  const now = nowSec();
  const aff = aff_code || ('ADM' + crypto.getRandomValues(new Uint8Array(3)).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '').toUpperCase());
  await DB.prepare(
    `INSERT INTO users (username, password_hash, email, role, status, group_name, quota, aff_code, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`
  ).bind(username, password_hash, email, role, group_name || 'default', safeQuota(quota), aff, now, now).run();
  return getUserByIdAnyStatus(DB, (await DB.prepare('SELECT last_insert_rowid() AS id').first()).id, hotpath.kvFor(DB));
}

// Update a set of whitelisted user columns. `fields` keys are pre-validated by
// the router; we keep a second whitelist here as defence in depth.
const ADMIN_UPDATABLE = new Set([
  'username', 'email', 'role', 'status', 'group_name', 'quota', 'aff_code',
]);
export async function updateUserAdmin(DB, id, fields) {
  const entries = Object.entries(fields).filter(([k]) => ADMIN_UPDATABLE.has(k));
  if (!entries.length) return getUserByIdAnyStatus(DB, id);
  const sets = entries.map(([k]) => `${k} = ?`).join(', ');
  await DB.prepare(`UPDATE users SET ${sets}, updated_at = ? WHERE id = ?`)
    .bind(...entries.map(([, v]) => v), nowSec(), id).run();
  const kv = hotpath.kvFor(DB);
  // A ban / group change must be visible to the next authenticated request,
  // including one using a token cached before this write.
  await hotpath.invalidateUserAndTokens(DB, kv, id);
  return getUserByIdAnyStatus(DB, id, kv);
}

// Shared log + aggregate statements for a manual wallet change (admin
// add/subtract/override). Upstream LogTypeManage: a manual wallet change is
// a signed quota delta with no request/token usage. Writing it and its
// aggregate in the same batch keeps /api/data/* consistent with admin
// adjustments. The delta must be the amount actually written, not the
// amount requested.
async function quotaManageLogStatements(DB, id, delta, user, mode, requestId, now) {
  await quotaAggregate.ensureQuotaDataSchema(DB);
  const log = {
    user_id: id, token_id: null, token_name: '', model_name: '',
    type: quotaAggregate.LOG_TYPE_MANAGE, quota: delta,
    content: `额度调整: mode=${mode || 'override'} value=${delta}`.slice(0, 900),
    group_name: user.group_name || 'default',
    request_id: String(requestId || '').slice(0, 64),
  };
  return [
    insertLogStatement(DB, log, now),
    quotaAggregate.quotaUpsertStatement(DB, quotaAggregate.quotaEntryFromLog(log, now)),
  ];
}

// Set an absolute quota value (used by manage add_quota / override).
export async function setUserQuotaAbsolute(DB, id, quota, opts = {}) {
  const now = nowSec();
  const next = safeQuota(quota);
  const delta = Number.isFinite(opts.delta) ? safeQuotaSigned(opts.delta) : null;
  const statements = [DB.prepare('UPDATE users SET quota = ?, updated_at = ? WHERE id = ?')
    .bind(next, now, id)];
  if (delta !== null && opts.user) {
    statements.push(...await quotaManageLogStatements(DB, id, delta, opts.user, opts.mode, opts.requestId, now));
  }
  if (statements.length === 1) await statements[0].run();
  else await DB.batch(statements);
  await hotpath.invalidateUser(hotpath.kvFor(DB), id);
}

// GAP-050 fix D: atomic admin quota adjustment (add/subtract). The old
// read-modify-write path computed the new absolute value from the KV-cached
// user row, so a subtract running on a colo the previous add's invalidation
// had not reached overwrote D1 with a stale base and silently lost the add
// (online backtest: add +5000 then subtract 234 landed at 1000 = 1234-234
// instead of 6000 = 6234-234). The delta is applied by the UPDATE itself —
// saturating MIN() for credits, a conditional `quota >= ?` for debits (same
// patterns as saturatingAddColumn / deductUserQuota) — so no read is needed
// for correctness and concurrent adjustments cannot lose each other.
// `base` (a D1-direct read, audit only) lets the signed delta actually
// applied be computed exactly; the returned quota is re-read from D1.
// Override keeps setUserQuotaAbsolute: it writes an absolute value and does
// not depend on the current balance.
export async function adjustUserQuotaAtomic(DB, id, { mode, value, base, user, requestId } = {}) {
  const now = nowSec();
  const v = Math.trunc(Number(value));
  if (!Number.isFinite(v) || v <= 0) return { ok: false, reason: 'invalid-amount' };
  if (mode !== 'add' && mode !== 'subtract') return { ok: false, reason: 'invalid-amount' };
  const current = safeQuota(base);
  let res;
  if (mode === 'add') {
    res = await DB.prepare(
      `UPDATE users SET quota = ${saturatingAddColumn('quota')}, updated_at = ? WHERE id = ?`,
    ).bind(v, now, id).run();
  } else {
    res = await DB.prepare(
      'UPDATE users SET quota = quota - ?, updated_at = ? WHERE id = ? AND quota >= ?',
    ).bind(v, now, id, v).run();
  }
  if ((res.meta?.changes ?? 0) === 0) {
    // Nothing was written: either the row is gone or (subtract) the balance
    // dropped below the amount between validation and the write. Re-read to
    // tell the two apart; never log a delta that did not happen.
    const row = await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(id).first();
    if (!row) return { ok: false, reason: 'not-found' };
    return { ok: false, reason: 'insufficient', quota: safeQuota(row.quota) };
  }
  const after = await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(id).first();
  const next = safeQuota(after?.quota ?? 0);
  const applied = safeQuotaSigned(next - current);
  if (user) {
    await DB.batch(await quotaManageLogStatements(DB, id, applied, user, mode, requestId, now));
  }
  await hotpath.invalidateUser(hotpath.kvFor(DB), id);
  return { ok: true, quota: next, applied };
}

// Admin hard-deletes the user row, but GAP-034 token rows keep the same
// GORM-style soft-delete/retention contract as every other token path.
export async function deleteUserAdmin(DB, id) {
  const kv = hotpath.kvFor(DB);
  if (kv) await hotpath.invalidateUserAndTokens(DB, kv, id);
  await deleteTokensForUser(DB, id, kv);
  await DB.prepare('DELETE FROM logs WHERE user_id = ?').bind(id).run();
  await DB.prepare('UPDATE redemptions SET redeemed_by = NULL WHERE redeemed_by = ?').bind(id).run();
  return DB.prepare('DELETE FROM users WHERE id = ?').bind(id).run();
}

// Append-only admin operation audit trail.
export async function addAdminAudit(DB, { operator_id, operator_role, action, target_id, detail = '' }) {
  await DB.prepare(
    `INSERT INTO admin_audit (operator_id, operator_role, action, target_id, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(operator_id, operator_role, action, target_id ?? null, detail, nowSec()).run();
}
export async function listAdminAudit(DB, { page = 1, page_size = 20 } = {}) {
  const total = (await DB.prepare('SELECT COUNT(*) AS n FROM admin_audit').first())?.n ?? 0;
  const ps = Math.min(Math.max(Number(page_size) || 20, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const rows = await DB.prepare('SELECT * FROM admin_audit ORDER BY id DESC LIMIT ? OFFSET ?')
    .bind(ps, (pg - 1) * ps).all();
  return { page: pg, page_size: ps, total, items: rows.results || [] };
}

// ---- daily check-in (iteration 5) ----
// Returns true only when this (user, date) row was newly inserted. The
// UNIQUE(user_id, checkin_date) constraint makes this concurrency-safe: a
// second simultaneous check-in gets changes=0 and is refused the award.
export async function insertCheckin(DB, userId, date, quotaAwarded) {
  const res = await DB.prepare(
    `INSERT OR IGNORE INTO checkins (user_id, checkin_date, quota_awarded, created_at)
     VALUES (?, ?, ?, ?)`
  ).bind(userId, date, quotaAwarded, nowSec()).run();
  return (res.meta?.changes ?? 0) >= 1;
}

export async function hasCheckedInOn(DB, userId, date) {
  const r = await DB.prepare(
    'SELECT 1 FROM checkins WHERE user_id = ? AND checkin_date = ? LIMIT 1'
  ).bind(userId, date).first();
  return !!r;
}

// Month-scoped records plus all-time aggregates, mirroring upstream
// GetUserCheckinStats. Records never expose id/user_id.
export async function getCheckinStats(DB, userId, month) {
  const start = `${month}-01`;
  const end = `${month}-31`;
  const rows = await DB.prepare(
    `SELECT checkin_date, quota_awarded FROM checkins
     WHERE user_id = ? AND checkin_date >= ? AND checkin_date <= ?
     ORDER BY checkin_date DESC`
  ).bind(userId, start, end).all();
  const agg = await DB.prepare(
    'SELECT COUNT(*) AS n, COALESCE(SUM(quota_awarded), 0) AS q FROM checkins WHERE user_id = ?'
  ).bind(userId).first();
  return {
    records: rows.results || [],
    checkin_count: (rows.results || []).length,
    total_checkins: agg?.n ?? 0,
    total_quota: agg?.q ?? 0,
  };
}

// ---- two-factor authentication (iteration 7) ----
export async function getTwoFA(DB, userId) {
  return DB.prepare('SELECT * FROM twofa WHERE user_id = ? AND is_enabled = 1').bind(userId).first();
}
export async function upsertTwoFA(DB, userId, secret, backupCodes) {
  await DB.prepare(
    `INSERT INTO twofa (user_id, secret, is_enabled, backup_codes, failed_attempts, locked_until, created_at, updated_at)
     VALUES (?, ?, 0, ?, 0, NULL, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       secret=excluded.secret, is_enabled=0, backup_codes=excluded.backup_codes,
       failed_attempts=0, locked_until=NULL, updated_at=excluded.updated_at`
  ).bind(userId, secret, JSON.stringify(backupCodes), nowSec(), nowSec()).run();
}
export async function enableTwoFA(DB, userId) {
  await DB.prepare('UPDATE twofa SET is_enabled = 1, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE user_id = ?')
    .bind(nowSec(), userId).run();
}
export async function disableTwoFA(DB, userId) {
  await DB.prepare('DELETE FROM twofa WHERE user_id = ?').bind(userId).run();
}
export async function upsertBackupCodes(DB, userId, codes) {
  await DB.prepare('UPDATE twofa SET backup_codes = ?, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE user_id = ? AND is_enabled = 1')
    .bind(JSON.stringify(codes), nowSec(), userId).run();
}
export async function getBackupCodes(DB, userId) {
  const r = await DB.prepare('SELECT backup_codes FROM twofa WHERE user_id = ? AND is_enabled = 1').bind(userId).first();
  if (!r) return [];
  try { return JSON.parse(r.backup_codes || '[]'); } catch { return []; }
}
export async function countUnusedBackupCodes(DB, userId) {
  const codes = await getBackupCodes(DB, userId);
  return codes.filter((c) => !c.used).length;
}
export async function consumeBackupCode(DB, userId, normalized) {
  // Atomic-ish: read, locate unused match, persist used flag. D1 single-writer
  // makes this safe enough; a duplicate use finds the code already consumed.
  const r = await DB.prepare('SELECT backup_codes FROM twofa WHERE user_id = ? AND is_enabled = 1').bind(userId).first();
  if (!r) return false;
  let codes;
  try { codes = JSON.parse(r.backup_codes || '[]'); } catch { return false; }
  const hash = await sha256Hex(normalized);
  const idx = codes.findIndex((c) => !c.used && c.hash === hash);
  if (idx < 0) return false;
  codes[idx].used = true;
  codes[idx].used_at = nowSec();
  await DB.prepare('UPDATE twofa SET backup_codes = ?, updated_at = ? WHERE user_id = ?')
    .bind(JSON.stringify(codes), nowSec(), userId).run();
  return true;
}
export async function twoFARecordAny(DB, userId) {
  return DB.prepare('SELECT * FROM twofa WHERE user_id = ?').bind(userId).first();
}
export async function bumpTwoFAFailure(DB, userId, lockedUntil) {
  await DB.prepare('UPDATE twofa SET failed_attempts = failed_attempts + 1, locked_until = ?, updated_at = ? WHERE user_id = ?')
    .bind(lockedUntil, nowSec(), userId).run();
}
export async function resetTwoFAFailure(DB, userId) {
  await DB.prepare('UPDATE twofa SET failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE user_id = ?')
    .bind(nowSec(), userId).run();
}

// ---- admin: redemption-code management (iteration 8) ----
// Mirrors upstream controller/redemption.go + model/redemption.go. Fields never
// include secrets beyond the code itself; pagination shape matches upstream
// PageInfo (total + items inside data).
const REDEMPTION_COLUMNS =
  'id, name, code, quota, status, expired_time, user_id, redeemed_by, redeemed_at, created_at';

function redemptionView(r) {
  return {
    id: r.id, name: r.name, key: r.code, quota: r.quota, status: r.status,
    expired_time: r.expired_time ?? 0, user_id: r.user_id ?? 0,
    used_user_id: r.redeemed_by ?? 0, redeemed_time: r.redeemed_at ?? 0,
    created_time: r.created_at,
  };
}

// Build the WHERE clause for list/search. Status semantics follow upstream:
// '' (all), 'expired' (enabled but past expiry), '1' (enabled & not expired),
// '2' (disabled), '3' (used). keyword: numeric -> id OR name prefix, else name prefix.
function redemptionFilter(keyword, status, now) {
  const where = [];
  const args = [];
  if (keyword) {
    if (/^\d+$/.test(String(keyword))) {
      where.push('(id = ? OR name LIKE ?)');
      args.push(Number(keyword), `${keyword}%`);
    } else {
      where.push('name LIKE ?');
      args.push(`${keyword}%`);
    }
  }
  if (status === 'expired') {
    where.push('status = 1 AND expired_time != 0 AND expired_time < ?');
    args.push(now);
  } else if (status === '1') {
    where.push('status = 1 AND (expired_time = 0 OR expired_time >= ?)');
    args.push(now);
  } else if (status === '2' || status === '3') {
    where.push('status = ?');
    args.push(Number(status));
  }
  return { clause: where.length ? ' WHERE ' + where.join(' AND ') : '', args };
}

export async function listRedemptionsAdmin(DB, {
  page = 1, page_size = 10, keyword = '', status = '',
} = {}) {
  const now = nowSec();
  const { clause, args } = redemptionFilter(keyword, status, now);
  const total = (await DB.prepare(`SELECT COUNT(*) AS n FROM redemptions${clause}`).bind(...args).first())?.n ?? 0;
  const ps = Math.min(Math.max(Number(page_size) || 10, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const rows = await DB.prepare(
    `SELECT ${REDEMPTION_COLUMNS} FROM redemptions${clause} ORDER BY id DESC LIMIT ? OFFSET ?`
  ).bind(...args, ps, (pg - 1) * ps).all();
  return { page: pg, page_size: ps, total, items: (rows.results || []).map(redemptionView) };
}

export async function getRedemptionAdmin(DB, id) {
  const r = await DB.prepare(`SELECT ${REDEMPTION_COLUMNS} FROM redemptions WHERE id = ?`).bind(id).first();
  return r ? redemptionView(r) : null;
}

// Generate `count` codes in one batch. Caller validates all fields. Keys are
// 32-hex UUID-like strings (upstream uses common.GetUUID()); returned once.
export async function createRedemptionsAdmin(DB, { name, count, quota, expired_time = 0, user_id = 0 }) {
  const now = nowSec();
  const keys = [];
  for (let i = 0; i < count; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const code = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    await DB.prepare(
      `INSERT INTO redemptions (name, code, quota, status, expired_time, user_id, created_at)
       VALUES (?, ?, ?, 1, ?, ?, ?)`
    ).bind(name, code, quota, expired_time, user_id, now).run();
    keys.push(code);
  }
  return keys;
}

// statusOnly=true mirrors upstream ?status_only= (flip enabled/disabled only).
export async function updateRedemptionAdmin(DB, { id, name, quota, expired_time, status, statusOnly }) {
  if (statusOnly) {
    await DB.prepare('UPDATE redemptions SET status = ? WHERE id = ?').bind(status, id).run();
  } else {
    await DB.prepare(
      'UPDATE redemptions SET name = ?, quota = ?, expired_time = ?, status = ? WHERE id = ?'
    ).bind(name, quota, expired_time, status, id).run();
  }
  return getRedemptionAdmin(DB, id);
}

export async function deleteRedemptionAdmin(DB, id) {
  const r = await DB.prepare('DELETE FROM redemptions WHERE id = ?').bind(id).run();
  return r.meta?.changes ?? 0;
}

// ids are validated by the caller (1..1000, all positive integers).
export async function deleteRedemptionsBatch(DB, ids) {
  let n = 0;
  for (const id of ids) {
    n += await deleteRedemptionAdmin(DB, id);
  }
  return n;
}

// Upstream DeleteInvalidRedemptions: delete used/disabled, plus enabled-but-expired.
export async function deleteInvalidRedemptions(DB) {
  const now = nowSec();
  const r = await DB.prepare(
    'DELETE FROM redemptions WHERE status IN (2, 3) OR (status = 1 AND expired_time != 0 AND expired_time < ?)'
  ).bind(now).run();
  return r.meta?.changes ?? 0;
}


// ---- channels: multi-upstream relay (iteration 9) ----
// Columns returned to admin API — `key` is intentionally masked by the router
// (channelView), never exposed in plaintext here or over the wire.
// Iteration 23 adds the upstream health telemetry columns (channel-test.go /
// channel-billing.go): test_model/tested_at/response_time and balance*.
// Iteration 28 adds the multi-key pool state (mode/status/cursor).
// GAP-025 adds the upstream Channel fields; used_quota/test_time are read
// here so the admin view and accounting can see them, but the router never
// accepts them as editable input.
const CHANNEL_COLUMNS =
  'id, name, type, key, base_url, models, group_name, weight, priority, status, ' +
  'model_mapping, remark, test_model, tested_at, response_time, balance, ' +
  'balance_updated_at, balance_error, multi_key_mode, multi_key_status, ' +
  'multi_key_polling_index, created_at, updated_at, ' +
  'tag, setting, settings, other, auto_ban, status_code_mapping, ' +
  'param_override, header_override, other_info, channel_info, used_quota, ' +
  'openai_organization, test_time';

export async function getChannelById(DB, id) {
  return DB.prepare(`SELECT ${CHANNEL_COLUMNS} FROM channels WHERE id = ?`).bind(id).first();
}

export async function listChannels(DB, {
  page = 1, page_size = 10, keyword = '', status, group_name,
  sort_by = 'id', sort_order = 'desc',
} = {}) {
  const where = [];
  const args = [];
  if (keyword) {
    where.push('(name LIKE ? OR models LIKE ? OR base_url LIKE ?)');
    const k = `%${keyword}%`; args.push(k, k, k);
  }
  if (status !== undefined && status !== null && status !== '') { where.push('status = ?'); args.push(Number(status)); }
  if (group_name !== undefined && group_name !== null && group_name !== '') { where.push('group_name = ?'); args.push(String(group_name)); }
  const clause = where.length ? ' WHERE ' + where.join(' AND ') : '';

  // Whitelist sortable columns to prevent SQL injection via sort_by.
  const sortable = new Set(['id', 'name', 'type', 'weight', 'priority', 'status', 'created_at', 'updated_at']);
  const col = sortable.has(sort_by) ? sort_by : 'id';
  const dir = String(sort_order).toLowerCase() === 'asc' ? 'ASC' : 'DESC';

  const total = (await DB.prepare(`SELECT COUNT(*) AS n FROM channels${clause}`).bind(...args).first())?.n ?? 0;
  const ps = Math.min(Math.max(Number(page_size) || 10, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const rows = await DB.prepare(
    `SELECT ${CHANNEL_COLUMNS} FROM channels${clause} ORDER BY priority DESC, ${col} ${dir} LIMIT ? OFFSET ?`
  ).bind(...args, ps, (pg - 1) * ps).all();
  return { page: pg, page_size: ps, total, items: rows.results || [] };
}

export async function createChannel(DB, c) {
  const now = nowSec();
  await DB.prepare(
    `INSERT INTO channels (name, type, key, base_url, models, group_name, weight, priority, status, model_mapping, remark, multi_key_mode, multi_key_status, multi_key_polling_index, created_at, updated_at, tag, setting, settings, other, auto_ban, status_code_mapping, param_override, header_override, other_info, channel_info, used_quota, openai_organization, test_time)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    c.name, c.type, c.key, c.base_url, c.models, c.group_name,
    c.weight, c.priority, c.status, c.model_mapping, c.remark,
    c.multi_key_mode || 'random', c.multi_key_status || '{}',
    Number(c.multi_key_polling_index) || 0, now, now,
    // GAP-025: defaults mirror the new columns; normalizeChannel validates
    // every value before it reaches this layer.
    c.tag ?? '', c.setting ?? '{}', c.settings ?? '{}', c.other ?? '',
    c.auto_ban ?? 1, c.status_code_mapping ?? '',
    c.param_override ?? '', c.header_override ?? '',
    c.other_info ?? '', c.channel_info ?? '{}', c.used_quota ?? 0,
    c.openai_organization ?? '', c.test_time ?? 0
  ).run();
  const r = await DB.prepare('SELECT last_insert_rowid() AS id').first();
  const row = await getChannelById(DB, r.id);
  await abilityIndex.syncChannelAbilities(DB, row);
  await hotpath.invalidateChannels(hotpath.kvFor(DB));
  await hotpath.invalidateAffinityForChannel(DB, row?.id);
  return row;
}

// Whitelisted update — keys are pre-validated by the router; second whitelist
// here is defence in depth.
const CHANNEL_UPDATABLE = new Set([
  'name', 'type', 'key', 'base_url', 'models', 'group_name',
  'weight', 'priority', 'status', 'model_mapping', 'remark',
  'multi_key_mode', 'multi_key_status', 'multi_key_polling_index',
  // GAP-025: upstream Channel writable fields. used_quota / test_time are
  // server-managed (upstream channelReadOnlyFields) and are deliberately NOT
  // here; addChannelUsedQuota() owns the atomic accumulator.
  'tag', 'setting', 'settings', 'other', 'auto_ban', 'status_code_mapping',
  'param_override', 'header_override', 'other_info', 'channel_info',
  'openai_organization',
]);
export async function updateChannel(DB, id, fields) {
  const entries = Object.entries(fields).filter(([k]) => CHANNEL_UPDATABLE.has(k));
  if (!entries.length) return getChannelById(DB, id);
  const sets = entries.map(([k]) => `${k} = ?`).join(', ');
  await DB.prepare(`UPDATE channels SET ${sets}, updated_at = ? WHERE id = ?`)
    .bind(...entries.map(([, v]) => v), nowSec(), id).run();
  const row = await getChannelById(DB, id);
  await abilityIndex.syncChannelAbilities(DB, row);
  await hotpath.invalidateChannels(hotpath.kvFor(DB));
  await hotpath.invalidateAffinityForChannel(DB, id);
  return row;
}

export async function setChannelStatus(DB, id, status) {
  await DB.prepare('UPDATE channels SET status = ?, updated_at = ? WHERE id = ?')
    .bind(status, nowSec(), id).run();
  const row = await getChannelById(DB, id);
  await abilityIndex.syncChannelAbilities(DB, row);
  await hotpath.invalidateChannels(hotpath.kvFor(DB));
  // A disabled channel must not keep serving stale affinity pins.
  await hotpath.invalidateAffinityForChannel(DB, id);
}

// Iteration 41: channel priority ordering (upstream GetChannelPriorityOrder /
// ReorderChannelPriority). Return a minimal {id, priority} snapshot ordered by
// id — the canonical shape the revision hash and planner consume. `priority`
// stays as stored (INTEGER), null never occurs in this schema but the pure
// planner treats it as zero for upstream parity.
export async function listChannelPriorities(DB) {
  const rows = await DB.prepare('SELECT id, priority FROM channels ORDER BY id ASC').all();
  return (rows.results || []).map((c) => ({ id: Number(c.id), priority: c.priority }));
}

// Atomically apply a set of priority changes in one D1 batch. Each statement is
// guarded by the observed `previous` value: if a concurrent writer changed the
// row between the snapshot read and this write, that UPDATE matches zero rows
// and the whole batch is still applied for the others. Callers pass a fresh
// snapshot + revision to planMove, so this guard is defence in depth; the
// documented CF concurrency model is the optimistic revision check in the
// Worker handler (read -> verify -> write within one isolate invocation).
export async function applyChannelPriorityChanges(DB, changes) {
  const list = Array.isArray(changes) ? changes : [];
  if (!list.length) return 0;
  const now = nowSec();
  const statements = list.map((ch) => {
    const prev = ch.previous === null || ch.previous === undefined ? null : Number(ch.previous);
    const next = Number(ch.priority);
    // Null previous is stored as 0 in this schema; use a NULL-safe comparison.
    if (prev === null || prev === 0) {
      return DB.prepare('UPDATE channels SET priority = ?, updated_at = ? WHERE id = ? AND (priority IS NULL OR priority = 0)')
        .bind(next, now, ch.id);
    }
    return DB.prepare('UPDATE channels SET priority = ?, updated_at = ? WHERE id = ? AND priority = ?')
      .bind(next, now, ch.id, prev);
  });
  const results = await DB.batch(statements);
  let changed = 0;
  for (let i = 0; i < list.length; i++) {
    if ((results?.[i]?.changes ?? 0) < 1) continue;
    changed += 1;
    await abilityIndex.syncChannelAbilities(DB, await getChannelById(DB, list[i].id));
  }
  if (changed) {
    await hotpath.invalidateChannels(hotpath.kvFor(DB));
    for (const ch of list) await hotpath.invalidateAffinityForChannel(DB, ch.id);
  }
  return list.reduce((n, _ch, i) => n + (results?.[i]?.changes ?? 0), 0);
}
// Relay-only cursor write. It deliberately does not touch updated_at: polling a
// key is not a configuration change and must not reorder admin listings.
export async function touchChannelPollingIndex(DB, id, index) {
  await DB.prepare('UPDATE channels SET multi_key_polling_index = ? WHERE id = ?')
    .bind(Math.trunc(Number(index) || 0), id).run();
  // The cursor is part of the cached routing row: drop it immediately so the
  // next request never reuses a stale key position.
  await hotpath.invalidateChannels(hotpath.kvFor(DB));
}
export async function deleteChannel(DB, id) {
  await abilityIndex.deleteChannelAbilities(DB, id);
  const res = await DB.prepare('DELETE FROM channels WHERE id = ?').bind(id).run();
  await hotpath.invalidateChannels(hotpath.kvFor(DB));
  await hotpath.invalidateAffinityForChannel(DB, id);
  return res;
}
export async function countChannels(DB) {
  const r = await DB.prepare('SELECT COUNT(*) AS n FROM channels').first();
  return r?.n ?? 0;
}

// Iteration 23: persist the outcome of a connectivity probe. Only telemetry
// columns are written; the channel config and status are owned by the caller
// (it may additionally auto-disable/auto-enable).
export async function recordChannelTest(DB, id, { testedAt, responseTime, testModel, testTime } = {}) {
  // GAP-025: upstream writes TestTime on every probe; tested_at stays as the
  // legacy alias so old dashboards keep working.
  await DB.prepare(
    'UPDATE channels SET tested_at = ?, test_time = ?, response_time = ?, test_model = ?, updated_at = ? WHERE id = ?'
  ).bind(
    Math.trunc(Number(testedAt) || 0),
    Math.trunc(Number(testTime ?? testedAt) || 0),
    Math.max(0, Math.trunc(Number(responseTime) || 0)),
    String(testModel || ''),
    nowSec(),
    id
  ).run();
}

export async function recordChannelBalance(DB, id, { balance, error = '', updatedAt }) {
  const b = Number(balance);
  await DB.prepare(
    'UPDATE channels SET balance = ?, balance_error = ?, balance_updated_at = ?, updated_at = ? WHERE id = ?'
  ).bind(
    Number.isFinite(b) ? b : 0,
    String(error || '').slice(0, 500),
    Math.trunc(Number(updatedAt) || 0),
    nowSec(),
    id
  ).run();
}

// Channels that can be probed: a test needs a real upstream URL. Disabled and
// auto-disabled channels are included so an operator can verify a fix before
// re-enabling it (upstream behaves the same way). `ids` narrows the batch to an
// explicit selection (still bounded by `limit`).
export async function listChannelsForHealth(DB, limit = 10, ids = null) {
  const n = Math.max(1, Math.min(Math.trunc(Number(limit) || 10), 50));
  const wanted = Array.isArray(ids)
    ? ids.map(Number).filter((v) => Number.isInteger(v) && v > 0).slice(0, n)
    : [];
  if (wanted.length) {
    const placeholders = wanted.map(() => '?').join(',');
    const rows = await DB.prepare(
      `SELECT ${CHANNEL_COLUMNS} FROM channels WHERE base_url != '' AND id IN (${placeholders}) ORDER BY id ASC`
    ).bind(...wanted).all();
    return rows.results || [];
  }
  const rows = await DB.prepare(
    `SELECT ${CHANNEL_COLUMNS} FROM channels WHERE base_url != '' ORDER BY id ASC LIMIT ?`
  ).bind(n).all();
  return rows.results || [];
}

// Select an upstream channel for a model, faithfully simplifying upstream
// GetRandomSatisfiedChannel (model/channel_cache.go):
//   1) candidates = enabled channels that (models empty OR contain model) and
//      (group matches the token group OR group is 'default' as a catch-all).
//   2) keep only the highest-priority tier (priority is tried from high to low
//      only on retries; the first attempt always uses the top tier).
//   3) weighted random within that tier; weight 0 => equal weight 100, and a
//      small average weight is smoothed by x100 (matches upstream constants).
// Returns null when no channel is available, so the caller can fall back to the
// legacy single UPSTREAM / local echo (backward compatible).
// Iteration 36: channel types whose wire format is not the OpenAI chat
// protocol. A native Gemini channel (upstream constant.ChannelTypeGemini = 24)
// speaks /v1beta, so this build (no adaptor translation layer) must never route
// an OpenAI/Anthropic/Responses request to it. It is opted in explicitly by the
// /v1beta relay through `types`.
export const NATIVE_ONLY_CHANNEL_TYPES = [24];

// GAP-050: hydrate only the channel ids returned by the ability index. The
// KV entry is an id -> row map so a cache hit needs no D1 channel query at all
// and a miss queries only the candidate ids (never the whole channels table).
async function loadRoutingChannelsByIDs(DB, KV, ids) {
  const kv = hotpath.bindKV(DB, KV);
  const wanted = [...new Set((ids || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (!wanted.length) return new Map();
  const cached = (await hotpath.cacheGet(kv, hotpath.CACHE_KEYS.channels)) || {};
  const byId = new Map();
  for (const [key, row] of Object.entries(cached)) {
    if (row && Number.isInteger(Number(key))) byId.set(Number(key), row);
  }
  const missing = wanted.filter((id) => !byId.has(id));
  if (missing.length) {
    for (let i = 0; i < missing.length; i += 80) {
      const chunk = missing.slice(i, i + 80);
      const rows = await DB.prepare(
        `SELECT ${CHANNEL_COLUMNS} FROM channels WHERE id IN (${chunk.map(() => '?').join(',')})`
      ).bind(...chunk).all();
      for (const row of (rows.results || [])) byId.set(Number(row.id), row);
    }
    // Bound the map so long-lived KV entries cannot grow without limit.
    const trimmed = [...byId.entries()].slice(-500);
    await hotpath.cachePut(kv, hotpath.CACHE_KEYS.channels, Object.fromEntries(trimmed));
  }
  return byId;
}

// GAP-051 wrapper: resolve a request-local affinity pin once, ask the normal
// GAP-050 selector to honour it as a priority-tier preference, then record the
// hit/fallback outcome. The inner selector remains the single authority for
// enabled/group/model/type/priority/weight/key-pool filtering.
export async function selectChannel(DB, model, group = 'default', excludeIds = null, opts = {}) {
  const KV = opts?.KV || opts?.env?.KV || null;
  const excluded = excludeIds instanceof Set ? excludeIds
    : (Array.isArray(excludeIds) ? new Set(excludeIds) : null);
  const firstPick = !excluded || excluded.size === 0;
  const affinityCtx = opts?.affinity;
  let state = affinityCtx?.__g051Affinity || null;
  if (!state && firstPick && affinityCtx) {
    try {
      state = await channelAffinity.resolveAffinity({ DB, KV, model, group, context: affinityCtx });
    } catch { state = null; } // affinity must never break routing
  }
  const selectOpts = state?.channelId ? { ...opts, preferChannelId: state.channelId } : opts;
  const channel = await selectChannelBase(DB, model, group, excludeIds, selectOpts);
  if (state && affinityCtx && !affinityCtx.__g051Observed) {
    affinityCtx.__g051Observed = true;
    try {
      await channelAffinity.observeAffinity({
        DB, KV, state, channel, usage: affinityCtx.usage,
      });
    } catch { /* stats/cache are best-effort */ }
  }
  return channel;
}

async function selectChannelBase(DB, model, group = 'default', excludeIds = null, opts = {}) {
  // GAP-050: indexed ability lookup replaces the per-request full table scan.
  // Optional KV can be supplied via opts (relay callers pass env.KV); the
  // DB->KV binding registered by auth reads is used as a fallback.
  const KV = opts?.KV || opts?.env?.KV || null;
  const abilities = await abilityIndex.queryAbilityCandidates(DB, group, model);
  // Legacy fixtures without an abilities table keep the original code path.
  if (abilities === null) return legacySelectChannel(DB, model, group, excludeIds, opts);
  const channels = await loadRoutingChannelsByIDs(DB, KV, abilities.map((a) => Number(a.channel_id)));
  const types = Array.isArray(opts?.types) ? opts.types.map(Number) : null;
  const excludeTypes = Array.isArray(opts?.excludeTypes)
    ? opts.excludeTypes.map(Number)
    : (types ? [] : NATIVE_ONLY_CHANNEL_TYPES);
  const excluded = excludeIds instanceof Set ? excludeIds : (Array.isArray(excludeIds) ? new Set(excludeIds) : null);
  const candidates = new Map();
  for (const a of abilities) {
    const id = Number(a.channel_id);
    if (excluded && excluded.has(id)) continue;
    const c = channels.get(id);
    if (!c) continue;
    const t = Number(c.type) || 0;
    if (types && !types.includes(t)) continue;
    if (excludeTypes.includes(t)) continue;
    const explicit = a.model !== abilityIndex.WILDCARD_MODEL;
    if (opts?.requireExplicitModel && !explicit) continue;
    const candidate = {
      row: c, priority: Number(a.priority) || 0,
      weight: Math.max(0, Number(a.weight) || 0), explicit,
    };
    const prev = candidates.get(id);
    if (!prev || (!prev.explicit && candidate.explicit)) candidates.set(id, candidate);
  }
  if (candidates.size === 0) return null;

  // Iteration 28: a pool whose keys are all disabled must not shadow healthy
  // lower-priority channels. If every candidate is exhausted return a marker so
  // the relay fails closed (503) instead of falling back to the env key.
  const usable = [...candidates.values()].filter(({ row }) => {
    const pool = channelKeys.channelKeyPool(row);
    return pool.count === 0 || pool.enabledCount > 0;
  });
  if (usable.length === 0) {
    return { ...candidates.values().next().value.row, key: '', pool_exhausted: true };
  }

  let topPriority = -Infinity;
  for (const c of usable) topPriority = Math.max(topPriority, c.priority);
  const tier = usable.filter((c) => c.priority === topPriority);
  // GAP-051: a pin is only consulted inside the winning priority tier. A
  // disabled/excluded/lower-priority channel can never be pinned into service.
  const prefer = Number(opts?.preferChannelId) || 0;
  if (prefer) {
    const pinned = tier.find((c) => Number(c.row.id) === prefer);
    if (pinned) return pinned.row;
  }
  if (tier.length === 1) return tier[0].row;

  const weights = tier.map((c) => c.weight);
  const sum = weights.reduce((a, b) => a + b, 0);
  let factor = 1, adjust = 0, effectiveSum = sum;
  if (sum === 0) { effectiveSum = tier.length * 100; adjust = 100; }
  else if (sum / tier.length < 10) { factor = 100; }
  const total = effectiveSum * factor;
  if (total <= 0) return tier[0].row;

  // Unbiased uint32 in [0, total) via WebCrypto rejection sampling.
  const limit = Math.floor(0x100000000 / total) * total;
  const buf = new Uint32Array(1);
  let r;
  do { crypto.getRandomValues(buf); r = buf[0]; } while (r >= limit);
  let pick = r % total;
  for (let i = 0; i < tier.length; i++) {
    pick -= weights[i] * factor + adjust;
    if (pick < 0) return tier[i].row;
  }
  return tier[tier.length - 1].row;
}

// Pre-GAP-050 fallback for databases without the abilities table. Kept
// byte-for-byte equivalent to the original selection rules.
async function legacySelectChannel(DB, model, group, excludeIds, opts) {
  const rows = await DB.prepare(
    'SELECT id, name, type, key, base_url, models, priority, weight, group_name, model_mapping, multi_key_mode, multi_key_status, multi_key_polling_index FROM channels WHERE status = 1'
  ).all();
  const types = Array.isArray(opts?.types) ? opts.types.map(Number) : null;
  const excludeTypes = Array.isArray(opts?.excludeTypes)
    ? opts.excludeTypes.map(Number)
    : (types ? [] : NATIVE_ONLY_CHANNEL_TYPES);
  const excluded = excludeIds instanceof Set ? excludeIds : (Array.isArray(excludeIds) ? new Set(excludeIds) : null);
  const candidates = (rows.results || []).filter((c) => {
    if (excluded && excluded.has(c.id)) return false;
    const t = Number(c.type) || 0;
    if (types && !types.includes(t)) return false;
    if (excludeTypes.includes(t)) return false;
    const g = c.group_name || 'default';
    if (g !== 'default' && g !== group) return false;
    const models = String(c.models || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (opts?.requireExplicitModel && models.length === 0) return false;
    if (models.length === 0) return true;
    return models.includes(model);
  });
  if (candidates.length === 0) return null;
  const usable = candidates.filter((c) => {
    const pool = channelKeys.channelKeyPool(c);
    return pool.count === 0 || pool.enabledCount > 0;
  });
  if (usable.length === 0) return { ...candidates[0], key: '', pool_exhausted: true };
  let topPriority = -Infinity;
  for (const c of usable) topPriority = Math.max(topPriority, Number(c.priority) || 0);
  const tier = usable.filter((c) => (Number(c.priority) || 0) === topPriority);
  const prefer = Number(opts?.preferChannelId) || 0;
  if (prefer) {
    const pinned = tier.find((c) => Number(c.id) === prefer);
    if (pinned) return pinned;
  }
  if (tier.length === 1) return tier[0];
  const weights = tier.map((c) => Math.max(0, Number(c.weight) || 0));
  const sum = weights.reduce((a, b) => a + b, 0);
  let factor = 1, adjust = 0, effectiveSum = sum;
  if (sum === 0) { effectiveSum = tier.length * 100; adjust = 100; }
  else if (sum / tier.length < 10) { factor = 100; }
  const total = effectiveSum * factor;
  if (total <= 0) return tier[0];
  const limit = Math.floor(0x100000000 / total) * total;
  const buf = new Uint32Array(1);
  let r;
  do { crypto.getRandomValues(buf); r = buf[0]; } while (r >= limit);
  let pick = r % total;
  for (let i = 0; i < tier.length; i++) {
    pick -= weights[i] * factor + adjust;
    if (pick < 0) return tier[i];
  }
  return tier[tier.length - 1];
}

// ---- email verification codes / password recovery (iteration 15) ----
// Codes are stored only as SHA-256 hashes. The compare-and-swap on `used=0`
// makes each code strictly single-use even under concurrent requests.
export async function createVerificationCode(DB, { email, codeHash, purpose, expiresAt }) {
  await DB.prepare(
    `INSERT INTO verification_codes (email, code_hash, purpose, expires_at, used, created_at)
     VALUES (?, ?, ?, ?, 0, ?)`
  ).bind(email, codeHash, purpose, expiresAt, nowSec()).run();
}

// Consume a matching, unused, unexpired code. `codeHash` is SHA-256 of the
// submitted code; purpose binds the code to its intent (register vs reset).
export async function consumeVerificationCode(DB, { email, codeHash, purpose }) {
  const now = nowSec();
  const row = await DB.prepare(
    `SELECT id, expires_at FROM verification_codes
     WHERE email = ? AND code_hash = ? AND purpose = ? AND used = 0
     ORDER BY id DESC LIMIT 1`
  ).bind(email, codeHash, purpose).first();
  if (!row) return { ok: false, reason: 'invalid' };
  if (row.expires_at < now) return { ok: false, reason: 'expired' };
  const res = await DB.prepare(
    'UPDATE verification_codes SET used = 1 WHERE id = ? AND used = 0'
  ).bind(row.id).run();
  if ((res.meta?.changes ?? 0) < 1) return { ok: false, reason: 'conflict' };
  return { ok: true };
}

// Rate limiting: count codes issued to an email within a window (anti-abuse,
// mirrors upstream CriticalRateLimit). Used to throttle send endpoints.
export async function countRecentCodes(DB, email, sinceTs) {
  const r = await DB.prepare(
    'SELECT COUNT(*) AS n FROM verification_codes WHERE email = ? AND created_at >= ?'
  ).bind(email, sinceTs).first();
  return r?.n ?? 0;
}

export async function deleteVerificationCodesForEmail(DB, email) {
  await DB.prepare('DELETE FROM verification_codes WHERE email = ?').bind(email).run();
}

// ---- authentication failure rate limiting (iteration 19) ----
// One row per (scope, IP, identifier). The upsert is atomic in D1's single
// primary; an expired window restarts at 1, otherwise the count increments.
export async function getAuthFailure(DB, key) {
  return DB.prepare(
    'SELECT window_start, count FROM auth_failures WHERE key = ?'
  ).bind(key).first();
}

export async function recordAuthFailure(DB, key, now, duration) {
  const ts = Math.trunc(now);
  const cutoff = ts - Math.trunc(duration);
  await DB.prepare(
    `INSERT INTO auth_failures (key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN auth_failures.window_start <= ? THEN 1
                    ELSE auth_failures.count + 1 END,
       window_start = CASE WHEN auth_failures.window_start <= ? THEN ?
                           ELSE auth_failures.window_start END`
  ).bind(key, ts, cutoff, cutoff, ts).run();
}

export async function clearAuthFailure(DB, key) {
  await DB.prepare('DELETE FROM auth_failures WHERE key = ?').bind(key).run();
}

export async function cleanupAuthFailures(DB, beforeTs) {
  const r = await DB.prepare(
    'DELETE FROM auth_failures WHERE window_start < ?'
  ).bind(Math.trunc(beforeTs)).run();
  return r.meta?.changes ?? 0;
}
