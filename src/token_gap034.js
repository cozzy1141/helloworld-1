// newapi · GAP-034 · token supplement (upstream controller/token.go @185e1e5).
//
import * as hotpath from './hotpath_cache.js';
import { tokenKeySecret } from './jwt_secret.js';

// Pure-ish D1 helpers for the five token routes the CF build was missing plus
// the full-update contract. Everything here takes an explicit DB handle (no
// env) so it can be unit-tested against tests/auth_fake_db.mjs; index.js owns
// routing, group validation and response envelopes.
//
// Upstream anchors:
//   GetAllTokens        controller/token.go:132  -> listTokensPage
//   SearchTokens        controller/token.go:146  -> searchTokens (+ sanitizeLikePattern)
//   GetToken            controller/token.go:163  -> getTokenById
//   GetTokenAutoGroups  controller/token.go:178  -> tokenAutoGroups
//   GetTokenKey         controller/token.go:190  -> tokenFullKey / getTokenKeysBatch
//   GetTokenKeysBatch   controller/token.go:544
//   DeleteTokenBatch    controller/token.go:518  -> deleteTokensBatch
//   UpdateToken         controller/token.go:402  -> updateTokenFull
//   TokenOperationAudit middleware/audit.go      -> auditToken
//
// Differences from upstream that matter:
//   * Upstream persists the plaintext key; the CF build historically stored
//     only sha256(key). GAP-034 remediation keeps a *sealed* AES-GCM copy in
//     `key_full` (never plaintext) so the two key routes can still answer;
//     the domain-separated AES key is derived from TOKEN_KEY_SECRET/JWT_SECRET.
//     Exact key search uses the existing sha256 index, wildcard search uses a
//     short displayed-prefix column, so no ciphertext is ever pattern-matched.
//     Legacy plaintext rows are re-sealed on first retrieval.
//   * `group:"auto"` keeps its cross_group_retry intent flag, but scheduling is
//     GAP-052; the stored group stays '' (= inherit owner group).

export const SEARCH_HARD_LIMIT = 100;
// D1/SQLite refuse LIKE patterns longer than this (workerd returns
// "LIKE or GLOB pattern too complex" instead of a row).
export const LIKE_PATTERN_MAX = 50;
export const BATCH_KEY_LIMIT = 100;
export const BATCH_DELETE_CHUNK = 90;
export const DEFAULT_MAX_TOKEN_AUTO_GROUPS = 5;
export const TOKEN_NAME_MAX = 50;
export const DEFAULT_AUTO_GROUPS = ['default'];

// Quota ceiling: upstream maxTokenQuota() = 1e9 * QuotaPerUnit.
const QUOTA_PER_DOLLAR = 500000;
export const MAX_TOKEN_QUOTA = 1_000_000_000 * QUOTA_PER_DOLLAR;

export function nowSec() { return Math.floor(Date.now() / 1000); }

// ---- key sealing (GAP-034 remediation) -----------------------------------
// Upstream Token.Key is plaintext. We keep the two key-recovery endpoints but
// store an authenticated-encrypted copy instead. The AES-GCM key is derived
// from an existing Worker secret via HMAC (domain-separated), so no new secret
// rotation is required; TOKEN_KEY_SECRET can override JWT_SECRET in prod.
const SEALED_PREFIX = 'enc:v1:';
const SEARCH_PREFIX_LEN = 20;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const cipherCache = new Map();

export function keySecret(env) {
  return tokenKeySecret(env);
}

function aesKey(secret) {
  if (!cipherCache.has(secret)) {
    const promise = (async () => {
      const hmac = await crypto.subtle.importKey(
        'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const derived = await crypto.subtle.sign('HMAC', hmac, encoder.encode('newapi/gap034/key_full/v1'));
      return crypto.subtle.importKey('raw', derived, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    })();
    cipherCache.set(secret, promise);
  }
  return cipherCache.get(secret);
}

function toBase64(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export async function sealKey(fullKey, env) {
  const key = String(fullKey || '');
  if (!key) return '';
  const cipher = await aesKey(keySecret(env));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cipher, encoder.encode(key));
  const packed = new Uint8Array(iv.length + ciphertext.byteLength);
  packed.set(iv, 0);
  packed.set(new Uint8Array(ciphertext), iv.length);
  return SEALED_PREFIX + toBase64(packed);
}

// Rows written before remediation may carry plaintext; accept them for a
// transition window and let the caller re-seal (see resealLegacyKey).
export async function openKey(stored, env) {
  const value = String(stored || '');
  if (!value) return '';
  if (!value.startsWith(SEALED_PREFIX)) return value;
  const cipher = await aesKey(keySecret(env));
  const packed = fromBase64(value.slice(SEALED_PREFIX.length));
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: packed.slice(0, 12) }, cipher, packed.slice(12));
  return decoder.decode(plaintext);
}

export function isSealedKey(stored) {
  return String(stored || '').startsWith(SEALED_PREFIX);
}

export function keySearchPrefix(fullKey) {
  return String(fullKey || '').slice(0, SEARCH_PREFIX_LEN);
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(value)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function toInt(value, fallback = 0) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function dbFirst(DB, sql, ...args) {
  return DB.prepare(sql).bind(...args).first();
}
function dbAll(DB, sql, ...args) {
  return DB.prepare(sql).bind(...args).all().then((r) => r?.results || []);
}

// ---- pagination (upstream common.GetPageQuery: page/page_size, default 1/10) ----
export function parsePage(url, { maxPageSize = 100 } = {}) {
  const qp = url?.searchParams;
  const page = Math.max(1, toInt(qp?.get('page') || qp?.get('p'), 1));
  const raw = toInt(qp?.get('page_size'), 10);
  const pageSize = Math.min(maxPageSize, Math.max(1, raw || 10));
  return { page, page_size: pageSize, offset: (page - 1) * pageSize };
}

// ---- LIKE sanitising (model/token.go:124) ----
// `!` is the ESCAPE character, then `_` becomes a literal underscore. Wildcards
// are capped so a token list cannot be walked with `%%%%`.
export function sanitizeLikePattern(input) {
  let value = String(input ?? '');
  value = value.replaceAll('!', '!!').replaceAll('_', '!_');
  if (value.includes('%%')) {
    return { ok: false, message: '搜索模式不能包含连续的 % 通配符' };
  }
  const wildcards = (value.match(/%/g) || []).length;
  if (wildcards > 2) {
    return { ok: false, message: '搜索模式最多包含 2 个 % 通配符' };
  }
  if (wildcards > 0 && value.replaceAll('%', '').length < 2) {
    return { ok: false, message: '模糊搜索关键词至少需要 2 个字符' };
  }
  return { ok: true, pattern: value };
}

// ---- list (GetAllTokens) ----
export async function listTokensPage(DB, userId, url) {
  const info = parsePage(url);
  const where = 'user_id = ? AND deleted_at IS NULL';
  const total = await dbFirst(DB, `SELECT COUNT(*) AS n FROM tokens WHERE ${where}`, userId);
  const rows = await dbAll(DB,
    `SELECT * FROM tokens WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    userId, info.page_size, info.offset);
  return { page: info.page, page_size: info.page_size, total: Number(total?.n || 0), rows };
}

// ---- search (SearchTokens) ----
// upstream: token="" skips the key filter; the "sk-" prefix is trimmed before
// LIKE. key_full is ciphertext now, so exact keys are matched through the
// existing sha256(key_hash) index and wildcards through the short, already
// displayed key_search_prefix/key_prefix. No LIKE runs against ciphertext.
export async function searchTokens(DB, userId, url, env = {}) {
  const info = parsePage(url);
  const keyword = String(url?.searchParams?.get('keyword') || '');
  const rawToken = String(url?.searchParams?.get('token') || '').trim();

  const where = ['user_id = ?', 'deleted_at IS NULL'];
  const args = [userId];
  if (keyword !== '') {
    const p = sanitizeLikePattern(keyword);
    if (!p.ok) return { ok: false, message: p.message };
    // D1 caps a LIKE pattern at 50 characters (SQLITE_MAX_LIKE_PATTERN_LENGTH),
    // so an oversized pattern is a client error, not an internal 500.
    if (p.pattern.length > LIKE_PATTERN_MAX) return { ok: false, message: '搜索关键词过长' };
    where.push("name LIKE ? ESCAPE '!'");
    args.push(p.pattern);
  }
  if (rawToken !== '') {
    const p = sanitizeLikePattern(rawToken);
    if (!p.ok) return { ok: false, message: p.message };
    if (p.pattern.includes('%')) {
      // Wildcards: match the key body without its sk- prefix (upstream trims
      // the prefix for the same reason) so the pattern stays under the cap.
      const body = p.pattern.startsWith('sk-') ? p.pattern.slice(3) : p.pattern;
      if (body.length > LIKE_PATTERN_MAX) return { ok: false, message: '搜索关键词过长' };
      where.push("(substr(key_search_prefix, 4) LIKE ? ESCAPE '!' OR key_prefix LIKE ? ESCAPE '!')");
      args.push(body, p.pattern);
    } else {
      // Exact key: the sha256 index avoids the LIKE length cap entirely (a
      // full sk- key is 51 characters) and works on sealed rows.
      const full = p.pattern.startsWith('sk-') ? p.pattern : `sk-${p.pattern}`;
      where.push('(key_hash = ? OR key_prefix = ?)');
      args.push(await sha256Hex(full), p.pattern);
    }
  }
  const clause = where.join(' AND ');
  const total = await dbFirst(DB, `SELECT COUNT(*) AS n FROM tokens WHERE ${clause}`, ...args);
  const rows = await dbAll(DB,
    `SELECT * FROM tokens WHERE ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
    ...args, info.page_size, info.offset);
  return { ok: true, page: info.page, page_size: info.page_size, total: Number(total?.n || 0), rows };
}

// ---- single row (GetToken / GetTokenKey / UpdateToken) ----
export async function getTokenById(DB, userId, id) {
  const tokenId = toInt(id);
  if (tokenId <= 0) return null;
  return dbFirst(DB, 'SELECT * FROM tokens WHERE id = ? AND user_id = ? AND deleted_at IS NULL', tokenId, userId);
}

// ---- full key (upstream Token.GetFullKey) ----
// New rows carry a sealed key_full; rows created before the 034b migration only
// have a masked prefix, so they answer '' (the caller reports 不可找回).
export async function fullKeyOf(row, env = {}) {
  return openKey(row?.key_full, env);
}

// One-way transition helper: rewrite a legacy plaintext row (or a row sealed
// with a different secret) using the current secret. Best-effort by design.
export async function resealLegacyKey(DB, row, fullKey, env = {}) {
  const stored = String(row?.key_full || '');
  if (!stored || isSealedKey(stored)) return false;
  try {
    await DB.prepare('UPDATE tokens SET key_full = ?, key_search_prefix = ? WHERE id = ? AND key_full = ?')
      .bind(await sealKey(fullKey, env), keySearchPrefix(fullKey), row.id, stored).run();
    return true;
  } catch (e) {
    console.warn('[gap034] legacy key re-seal skipped:', e?.message || e);
    return false;
  }
}

export function maskedKeyOf(row) {
  const prefix = String(row?.key_prefix || '');
  if (!prefix) return '';
  return `${prefix}********`;
}

// ---- auto groups (GetTokenAutoGroups) ----
// `maps` is src/groups.js getRatioMaps() output; usable groups are filtered the
// same way token creation validates them.
export async function tokenAutoGroups(DB, userGroup, maps, usableGroupsFn) {
  const rows = await dbAll(DB, "SELECT key, value FROM options WHERE key IN ('AutoGroups', 'MaxTokenAutoGroups')");
  let groups = DEFAULT_AUTO_GROUPS.slice();
  let maxCount = DEFAULT_MAX_TOKEN_AUTO_GROUPS;
  for (const row of rows) {
    if (row.key === 'AutoGroups' && row.value) {
      try {
        const parsed = JSON.parse(row.value);
        if (Array.isArray(parsed)) groups = parsed.map(String);
      } catch { /* keep defaults */ }
    } else if (row.key === 'MaxTokenAutoGroups' && row.value) {
      const n = toInt(row.value, DEFAULT_MAX_TOKEN_AUTO_GROUPS);
      if (n > 0) maxCount = n;
    }
  }
  const usable = typeof usableGroupsFn === 'function'
    ? usableGroupsFn(userGroup || 'default', maps || { groupRatio: {}, groupGroupRatio: {} })
    : null;
  const out = [];
  const seen = new Set();
  for (const g of groups) {
    if (usable && !Object.prototype.hasOwnProperty.call(usable, g)) continue;
    if (seen.has(g)) continue;
    seen.add(g);
    if (out.length >= maxCount) break;
    out.push(g);
  }
  return { groups: out, max_count: maxCount };
}

// ---- batch keys (GetTokenKeysBatch) ----
export async function getTokenKeysBatch(DB, userId, ids, env = {}) {
  const list = normalizeIds(ids);
  if (!list.ok) return list;
  if (list.ids.length > BATCH_KEY_LIMIT) {
    return { ok: false, message: `批量请求条目过多，上限为 ${BATCH_KEY_LIMIT}` };
  }
  const keys = {};
  const missing = [];
  const rows = await dbAll(DB,
    `SELECT id, key_full FROM tokens WHERE user_id = ? AND deleted_at IS NULL AND id IN (${list.ids.map(() => '?').join(',')})`,
    userId, ...list.ids);
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  for (const id of list.ids) {
    const row = byId.get(id);
    const key = row ? await fullKeyOf(row, env) : '';
    if (key) {
      keys[id] = key;
      await resealLegacyKey(DB, row, key, env);
    } else missing.push(id);
  }
  return { ok: true, keys, missing };
}

// ---- batch delete (DeleteTokenBatch) ----
export async function deleteTokensBatch(DB, userId, ids, KV) {
  const list = normalizeIds(ids);
  if (!list.ok) return list;
  // GAP-034 KVFIX: the route passes env.KV explicitly; never rely on a
  // WeakMap binding that only exists if this isolate previously read a
  // cached token. Missing KV still fails closed via D1 revalidation.
  const kv = KV || null;
  let count = 0;
  for (let i = 0; i < list.ids.length; i += BATCH_DELETE_CHUNK) {
    const chunk = list.ids.slice(i, i + BATCH_DELETE_CHUNK);
    // The cache is keyed by SHA-256 of the *full key*. Capture the stored
    // key_hash rows before retiring, otherwise the stale entry would survive.
    const stored = kv
      ? (await DB.prepare(`SELECT key_hash FROM tokens WHERE user_id = ? AND deleted_at IS NULL AND id IN (${chunk.map(() => '?').join(',')})`)
        .bind(userId, ...chunk).all()).results || []
      : [];
    // Invalidate before the D1 write; a failed KV.delete throws and aborts
    // the deletion instead of leaving a live snapshot behind.
    if (kv) {
      for (const id of chunk) {
        await hotpath.invalidateTokenById(DB, kv, id, stored.map((r) => r.key_hash), { strict: true });
      }
    }
    // GAP-034: upstream BatchDeleteTokens is a GORM soft delete. Retire rows
    // (deleted_at + status 2) so quota history / audit / sealed key metadata
    // stay, and keep the same returned deleted-count contract.
    const now = nowSec();
    const res = await DB.prepare(
      `UPDATE tokens SET deleted_at = ?, status = 2, updated_at = ?
        WHERE user_id = ? AND deleted_at IS NULL AND id IN (${chunk.map(() => '?').join(',')})`
    ).bind(now, now, userId, ...chunk).run();
    count += Number(res?.meta?.changes || 0);
  }
  return { ok: true, count };
}

function normalizeIds(input) {
  const raw = Array.isArray(input) ? input : [];
  const ids = [...new Set(raw.map((v) => toInt(v)).filter((v) => v > 0))];
  if (!ids.length) return { ok: false, message: '无效的参数' };
  return { ok: true, ids };
}

// ---- create bookkeeping ----
// db.createToken() only writes the historical columns; this fills the four
// 034b columns. A missing column (unmigrated deployment) must not fail the
// create, so the write is best-effort and reported as `skipped`.
export async function recordNewToken(DB, userId, tokenId, { key, model_limits, cross_group_retry } = {}, now = nowSec(), env = {}) {
  const limits = typeof model_limits === 'string' ? model_limits : String(model_limits ?? '');
  const enabled = limits.trim() === '' ? 0 : 1;
  try {
    await DB.prepare(
      `UPDATE tokens SET key_full = ?, key_search_prefix = ?, accessed_time = ?, model_limits_enabled = ?, cross_group_retry = ?
       WHERE id = ? AND user_id = ? AND deleted_at IS NULL`
    ).bind(await sealKey(key, env), keySearchPrefix(key), now, enabled,
      cross_group_retry ? 1 : 0, toInt(tokenId), userId).run();
    await hotpath.invalidateTokenById(DB, env.KV || null, toInt(tokenId));
    return { ok: true };
  } catch (e) {
    console.warn('[gap034] token column backfill skipped:', e?.message || e);
    return { ok: false, message: e?.message || String(e) };
  }
}

// ---- full update (UpdateToken, controller/token.go:402) ----
// `opts.resolveGroup(raw)` is supplied by index.js (src/groups.js validation) and
// must return {ok, group} | {ok:false, error}. `statusOnly` mirrors `?status_only=`.
export async function updateTokenFull(DB, userId, body = {}, opts = {}) {
  const id = toInt(body.id);
  if (id <= 0) return { ok: false, message: '无效的参数' };
  const row = await getTokenById(DB, userId, id);
  if (!row) return { ok: false, status: 404, message: '令牌不存在' };

  const statusOnly = !!opts.statusOnly;
  const requestedStatus = body.status === undefined ? null : normalizeStatus(body.status);
  const has = (k) => body[k] !== undefined && body[k] !== null;

  // ---- validation (order mirrors upstream) ----
  if (!statusOnly && has('name')) {
    const name = String(body.name || '').trim();
    if (!name) return { ok: false, message: '令牌名称不能为空' };
    if (name.length > TOKEN_NAME_MAX) return { ok: false, message: '令牌名称过长' };
  }
  const unlimited = !statusOnly && has('unlimited_quota') ? !!body.unlimited_quota : !!row.unlimited_quota;
  if (!statusOnly && !unlimited && has('remain_quota')) {
    const remain = toInt(body.remain_quota);
    if (remain < 0) return { ok: false, message: '额度不能为负数' };
    if (remain > MAX_TOKEN_QUOTA) return { ok: false, message: `额度超出有效范围，最大为 ${MAX_TOKEN_QUOTA}` };
  }
  if (requestedStatus === 1) {
    if (Number(row.status) === 3 && Number(row.expired_time) !== -1 && Number(row.expired_time) <= nowSec()) {
      return { ok: false, message: '令牌已过期，无法启用。请修改过期时间或设为永不过期' };
    }
    if (Number(row.status) === 4 && Number(row.remain_quota) <= 0 && !Number(row.unlimited_quota)) {
      return { ok: false, message: '令牌额度已用尽，无法启用。请修改剩余额度或设为无限额度' };
    }
  }

  const next = { ...row };
  const changed = [];
  const set = (field, value) => {
    if (String(next[field] ?? '') !== String(value ?? '')) changed.push(field);
    next[field] = value;
  };

  if (statusOnly) {
    if (requestedStatus !== null) set('status', requestedStatus);
  } else {
    if (has('name')) set('name', String(body.name || '').trim());
    if (has('expired_time')) set('expired_time', toInt(body.expired_time, -1));
    set('unlimited_quota', unlimited ? 1 : 0);
    set('remain_quota', unlimited ? -1 : (has('remain_quota') ? toInt(body.remain_quota) : toInt(row.remain_quota)));
    if (has('model_limits')) {
      set('model_limits', Array.isArray(body.model_limits) ? body.model_limits.join(',') : String(body.model_limits || ''));
    }
    if (has('model_limits_enabled') || has('model_limits')) {
      const enabled = has('model_limits_enabled')
        ? !!body.model_limits_enabled
        : String(next.model_limits || '').trim() !== '';
      set('model_limits_enabled', enabled ? 1 : 0);
    }
    if (has('allow_ips')) {
      const ips = Array.isArray(body.allow_ips) ? body.allow_ips.join('\n') : String(body.allow_ips || '');
      set('allow_ips', ips);
    }
    if (has('allow_user_quota_query')) set('allow_user_quota_query', body.allow_user_quota_query ? 1 : 0);
    if (has('group') || has('group_name')) {
      const rawGroup = body.group ?? body.group_name;
      if (!opts.resolveGroup) return { ok: false, message: '内部错误：缺少分组校验器' };
      const g = await opts.resolveGroup(rawGroup);
      if (!g || !g.ok) return { ok: false, message: g?.error || '令牌分组不可用' };
      set('group_name', g.group || '');
      const isAuto = String(rawGroup || '').trim() === 'auto';
      set('cross_group_retry', isAuto && body.cross_group_retry ? 1 : 0);
    }
    if (requestedStatus !== null) set('status', requestedStatus);
  }

  if (!changed.length) return { ok: true, row, changed_fields: [] };

  next.updated_at = nowSec();
  await DB.prepare(
    `UPDATE tokens SET name = ?, expired_time = ?, remain_quota = ?, unlimited_quota = ?,
       model_limits_enabled = ?, model_limits = ?, allow_ips = ?, allow_user_quota_query = ?,
       group_name = ?, cross_group_retry = ?, status = ?, updated_at = ?
     WHERE id = ? AND user_id = ? AND deleted_at IS NULL`
  ).bind(
    next.name, next.expired_time, next.remain_quota, next.unlimited_quota ? 1 : 0,
    next.model_limits_enabled ? 1 : 0, next.model_limits || '', next.allow_ips || '',
    next.allow_user_quota_query ? 1 : 0, next.group_name || '', next.cross_group_retry ? 1 : 0,
    next.status, next.updated_at, id, userId,
  ).run();
  await hotpath.invalidateTokenById(DB, opts.KV || null, id);
  const after = await getTokenById(DB, userId, id);
  return { ok: true, row: after, previous: row, changed_fields: changed };
}

export function normalizeStatus(value) {
  const n = Number(value);
  if (n === 3 || n === 4) return n;
  if (n === 2) return 2;
  return value === false || value === 0 ? 2 : 1;
}

// ---- audit (upstream middleware/audit.go:TokenOperationAudit) ----
// Upstream writes a dedicated audit table with category/content/params/status;
// this build folds the same payload into admin_audit.detail (one audit surface,
// already queryable through /api/audit).
export async function auditToken(DB, user, action, detail = {}, request) {
  try {
    const payload = {
      category: 'security',
      content: detail.content || action,
      name: detail.name || '',
      params: detail.params || {},
      success: true,
      status: 200,
      ip: clientIp(request),
    };
    await DB.prepare(
      'INSERT INTO admin_audit (operator_id, operator_role, action, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(
      Number(user?.id) || 0, Number(user?.role) || 0, action,
      detail.target_id === undefined ? null : detail.target_id,
      JSON.stringify(payload), nowSec(),
    ).run();
  } catch (e) {
    console.warn('[gap034] token audit failed:', e?.message || e);
  }
}

export function clientIp(request) {
  const raw = request?.headers?.get?.('cf-connecting-ip') || request?.headers?.get?.('x-forwarded-for') || '';
  return String(raw).split(',')[0].trim();
}

// Plain `{success,message,data}` envelope used by the new token routes; the
// legacy ones keep using index.js ok()/fail().
export function maskedTokenView(row, base = {}) {
  return {
    ...base,
    key: maskedKeyOf(row),
    accessed_time: Number(row?.accessed_time) || 0,
    model_limits_enabled: !!Number(row?.model_limits_enabled),
    cross_group_retry: !!Number(row?.cross_group_retry),
  };
}
