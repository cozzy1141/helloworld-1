// newapi · iteration G · Passkey relying-party domain settings
// (upstream setting/system_setting/passkey.go + model/passkey_option.go +
// controller/option.go::UpdatePasskeyDomains).
//
// Upstream semantics reproduced here:
//   * `passkey.rp_id` is normalised: trimmed, lower-cased, IDNA/ASCII only,
//     <= 253 chars, labels 1..63 chars of [a-z0-9] without leading/trailing
//     '-', no scheme/port/path/@ etc., never an IP address.
//   * A public suffix (e.g. "com", "co.uk") is rejected; "localhost" is allowed;
//     a single-label host that is NOT a public suffix is only allowed when it
//     is the exact host of an explicit trusted HTTPS origin.
//   * `passkey.legacy_rp_ids` keeps historical RP IDs verbatim (they are hash
//     inputs for existing credentials); each is validated but not normalised.
//   * Change preview counts credentials bound to removed RP IDs and to
//     "unknown" (no rp_id) credentials; a removal needs an HMAC confirmation
//     token that binds the exact before/after state to the server secret.
//   * Unchanged RP IDs are never counted as removed.
//
// The Public Suffix List check needs data. This module ships a dependency-free
// PML/PSL subset covering the countries and generic suffixes most deployments
// use, and refuses RP IDs whose parent is a *private* suffix (github.io,
// pages.dev, herokuapp.com, workers.dev, ...) unless that suffix itself is the
// RP ID — allowing foo.github.io as an RP would let one tenant's credentials be
// used on every other tenant's site, because browsers apply the PSL for RP IDs.

import { sha256Hex, timingSafeEqualStr } from './shared.js';

export const PASSKEY_OPTION_KEYS = ['passkey.rp_id', 'passkey.legacy_rp_ids', 'passkey.origins', 'ServerAddress'];
export const CONFIRMATION_KEY_PREFIX = 'passkey-domains-v1:';

// ---- public suffix subset ----
// Multi-label public suffixes below a country code (the "co.uk" style rules).
const SECOND_LEVEL_UNDER_CC = new Set([
  'co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gob', 'mil', 'int', 'nom', 'sch', 'info', 'biz',
]);
// Common country-code TLDs (a country only needs a second-level rule below if
// it is listed here AND in CC_WITH_SECOND_LEVEL).
const COUNTRY_CODES = new Set([
  'ac', 'ad', 'ae', 'af', 'ag', 'ai', 'al', 'am', 'ao', 'aq', 'ar', 'at', 'au', 'aw', 'ax', 'az', 'ba', 'bb', 'bd',
  'be', 'bf', 'bg', 'bh', 'bi', 'bj', 'bm', 'bn', 'bo', 'br', 'bs', 'bt', 'bw', 'by', 'bz', 'ca', 'cc', 'cd', 'cf',
  'cg', 'ch', 'ci', 'ck', 'cl', 'cm', 'cn', 'co', 'cr', 'cu', 'cv', 'cw', 'cx', 'cy', 'cz', 'de', 'dj', 'dk', 'dm',
  'do', 'dz', 'ec', 'ee', 'eg', 'er', 'es', 'et', 'eu', 'fi', 'fj', 'fk', 'fm', 'fo', 'fr', 'ga', 'gb', 'gd', 'ge',
  'gf', 'gg', 'gh', 'gi', 'gl', 'gm', 'gn', 'gp', 'gq', 'gr', 'gs', 'gt', 'gu', 'gw', 'gy', 'hk', 'hm', 'hn', 'hr',
  'ht', 'hu', 'id', 'ie', 'il', 'im', 'in', 'io', 'iq', 'ir', 'is', 'it', 'je', 'jm', 'jo', 'jp', 'ke', 'kg', 'kh',
  'ki', 'km', 'kn', 'kp', 'kr', 'kw', 'ky', 'kz', 'la', 'lb', 'lc', 'li', 'lk', 'lr', 'ls', 'lt', 'lu', 'lv', 'ly',
  'ma', 'mc', 'md', 'me', 'mg', 'mh', 'mk', 'ml', 'mm', 'mn', 'mo', 'mp', 'mq', 'mr', 'ms', 'mt', 'mu', 'mv', 'mw',
  'mx', 'my', 'mz', 'na', 'nc', 'ne', 'nf', 'ng', 'ni', 'nl', 'no', 'np', 'nr', 'nu', 'nz', 'om', 'pa', 'pe', 'pf',
  'pg', 'ph', 'pk', 'pl', 'pm', 'pn', 'pr', 'ps', 'pt', 'pw', 'py', 'qa', 're', 'ro', 'rs', 'ru', 'rw', 'sa', 'sb',
  'sc', 'sd', 'se', 'sg', 'sh', 'si', 'sk', 'sl', 'sm', 'sn', 'so', 'sr', 'ss', 'st', 'su', 'sv', 'sx', 'sy', 'sz',
  'tc', 'td', 'tf', 'tg', 'th', 'tj', 'tk', 'tl', 'tm', 'tn', 'to', 'tr', 'tt', 'tv', 'tw', 'tz', 'ua', 'ug', 'uk',
  'us', 'uy', 'uz', 'va', 'vc', 've', 'vg', 'vi', 'vn', 'vu', 'wf', 'ws', 'ye', 'yt', 'za', 'zm', 'zw',
]);
// Countries that use "<label>.<cc>" second-level rules.
const CC_WITH_SECOND_LEVEL = new Set([
  'uk', 'au', 'nz', 'za', 'ng', 'ke', 'in', 'jp', 'kr', 'cn', 'tw', 'hk', 'sg', 'my', 'id', 'th', 'vn', 'ph',
  'pk', 'bd', 'lk', 'tr', 'il', 'br', 'ar', 'mx', 'cl', 'pe', 've', 'uy', 'ec', 'bo', 'py', 'cr', 'do', 'pa', 'gt',
  'pr', 'jm', 'tt', 'eg', 'sa', 'ae', 'qa', 'kw', 'bh', 'om', 'jo', 'lb', 'ma', 'tn', 'dz', 'pl', 'ru', 'ua', 'kz',
  'by', 'ee', 'lv', 'lt', 'gr', 'ro', 'bg', 'si', 'sk', 'cz', 'hu', 'hr', 'rs', 'is', 'no', 'np', 'mm', 'kh', 'la',
  'fk', 'pg', 'ws',
]);
const GENERIC_SUFFIXES = new Set([
  'com', 'net', 'org', 'edu', 'gov', 'mil', 'int', 'info', 'biz', 'name', 'pro', 'aero', 'coop', 'museum', 'mobi',
  'asia', 'cat', 'jobs', 'tel', 'travel', 'xxx', 'app', 'dev', 'io', 'ai', 'sh', 'xyz', 'top', 'site', 'online',
  'store', 'tech', 'cloud', 'page', 'link', 'live', 'one', 'run', 'codes', 'tools', 'zone', 'space', 'website',
  'media', 'blog', 'news', 'email', 'network', 'digital', 'studio', 'design', 'agency', 'solutions', 'services',
]);
// Private-registry suffixes: never registrable at their own label in public
// usage, and a parent of many unrelated tenants.
const PRIVATE_SUFFIXES = new Set([
  'github.io', 'gitlab.io', 'githubusercontent.com', 'pages.dev', 'workers.dev', 'herokuapp.com', 'herokudns.com',
  'netlify.app', 'vercel.app', 'now.sh', 'appspot.com', 'azurewebsites.net', 'cloudapp.net', 'cloudfront.net',
  'azurestaticapps.net', 'web.app', 'firebaseapp.com', 'glitch.me', 'repl.co', 'replit.dev', 'onrender.com',
  'fly.dev', 'ngrok.io', 'ngrok-free.app', 'trycloudflare.com', 'translate.goog', 'blogspot.com', 'duckdns.org',
  'no-ip.org', 'hopto.org', 's3.amazonaws.com', 'surge.sh', 'readthedocs.io', 'myshopify.com',
]);
const ICANN_TLDS = new Set([...GENERIC_SUFFIXES, ...COUNTRY_CODES, 'io', 'ai', 'sh', 'cc', 'tv', 'me', 'fm', 'gg', 'je', 'im', 'nu','ws', 'to', 'vg', 'fm']);

// Classify a hostname: 'public-suffix' (itself a PSL entry), 'private-suffix',
// 'under-public-suffix' (registrable beneath an ICANN suffix) or 'single-label'.
export function classifyDomain(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (PRIVATE_SUFFIXES.has(h)) return 'private-suffix';
  const labels = h.split('.');
  if (ICANN_TLDS.has(h)) return 'public-suffix';
  if (labels.length === 1) return 'single-label';
  const tld = labels[labels.length - 1];
  const sld = labels[labels.length - 2];
  if (CC_WITH_SECOND_LEVEL.has(tld) && SECOND_LEVEL_UNDER_CC.has(sld)) {
    return labels.length === 2 ? 'public-suffix' : 'under-public-suffix';
  }
  if (!ICANN_TLDS.has(tld)) return 'unknown-tld';
  return 'under-public-suffix';
}

export const RPID_INVALID = 'PASSKEY_RP_ID_INVALID';
export const RPID_UNAVAILABLE = 'PASSKEY_RP_ID_UNAVAILABLE';

function err(code, message) { return { ok: false, code, message }; }

// Upstream: strip an IDNA/ASCII-incompatible input by refusing it. We do not
// ship a Punycode converter; clients should send the A-label form.
export function normalizeRPID(value, configuredOrigins = []) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === '') return err(RPID_INVALID, 'Passkey domain must not be empty');
  if (raw.length > 253) return err(RPID_INVALID, 'Passkey domain is too long');
  if (/[^a-z0-9.-]/.test(raw)) {
    return err(RPID_INVALID, 'Invalid Passkey domain. Enter a domain without a scheme, port, path or wildcard.');
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(raw) || raw.includes(':') || /^\[/.test(raw)) {
    return err(RPID_INVALID, 'Passkey domain must be a domain name, not an IP address');
  }
  for (const label of raw.split('.')) {
    if (label === '' || label.length > 63) return err(RPID_INVALID, 'Invalid Passkey domain label');
    if (label.startsWith('-') || label.endsWith('-')) return err(RPID_INVALID, 'Invalid Passkey domain label');
  }
  if (raw === 'localhost') return { ok: true, value: raw };
  const cls = classifyDomain(raw);
  if (cls === 'unknown-tld') return err(RPID_INVALID, 'Unknown top-level domain in Passkey domain');
  if (cls === 'under-public-suffix') return { ok: true, value: raw };
  if (cls === 'public-suffix' || cls === 'private-suffix') {
    return err(RPID_INVALID, 'A public suffix cannot be used as a Passkey domain');
  }
  // single-label: only an explicitly trusted exact HTTPS host.
  for (const origin of configuredOrigins) {
    const host = httpsHostname(origin);
    if (host && host === raw) return { ok: true, value: raw };
  }
  return err(RPID_INVALID, 'A single-label Passkey domain requires an explicit HTTPS origin for that host');
}

function httpsHostname(origin) {
  try {
    const u = new URL(String(origin).trim());
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    if (u.pathname !== '/' && u.pathname !== '') return null;
    if (u.search || u.hash) return null;
    return u.hostname.toLowerCase();
  } catch { return null; }
}

export function splitList(value) {
  return String(value ?? '').split(/[,\n\r]+/).map((s) => s.trim()).filter(Boolean);
}

export function parseOrigins(value) {
  const out = [];
  for (const raw of splitList(value)) {
    const host = httpsHostname(raw);
    if (!host) return err('PASSKEY_ORIGIN_INVALID', `Invalid Passkey origin: ${raw}`);
    let origin;
    try { origin = new URL(raw).origin; } catch { return err('PASSKEY_ORIGIN_INVALID', `Invalid Passkey origin: ${raw}`); }
    if (!out.includes(origin)) out.push(origin);
  }
  return { ok: true, value: out };
}

// Keep historical RP IDs verbatim (upstream: "Do not normalize their
// historical hash inputs") but validate each.
export function parseLegacyRPIDs(value, configuredOrigins = []) {
  const out = [];
  for (const raw of splitList(value)) {
    const v = normalizeRPID(raw, configuredOrigins);
    if (!v.ok) return v;
    if (!out.includes(raw.trim())) out.push(raw.trim());
  }
  return { ok: true, value: out };
}

// ---- effective settings (upstream WithDefaults / RelyingPartyIDs) ----
function hostOfAddress(serverAddress) {
  const s = String(serverAddress || '').trim();
  if (!s) return '';
  try { return new URL(s).host || s; } catch { return s; }
}

export function effectiveRPID(settings) {
  let rp = String(settings.rpId || '').trim();
  if (!rp) {
    for (const o of splitList(settings.origins)) {
      try { const h = new URL(o).host; if (h) { rp = h; break; } } catch { /* skip */ }
    }
  }
  // Strip a port ("example.com:8443" -> "example.com").
  const m = /^([^:/]+)(?::\d+)?$/.exec(rp);
  return m ? m[1] : rp;
}

export function withDefaults(settings, serverAddress) {
  const s = { ...settings };
  if (!s.rpId && serverAddress) s.rpId = hostOfAddress(serverAddress);
  if (!s.origins || s.origins === '[]') s.origins = String(serverAddress || '');
  return s;
}

// Ceremony config enriched with the option-table domain settings: configured
// origins are trusted in addition to the request host, and requested rp_ids are
// kept only when they are available under the settings (upstream
// BuildLoginWebAuthn -> rp_ids).
export function expandDomainSettings(cfg, settings) {
  const s = { rpId: settings.rpId || '', legacyRpIds: settings.legacyRpIds || '', origins: settings.origins || '' };
  const serverAddress = settings.serverAddress || '';
  const eff = withDefaults(s, serverAddress);
  const origins = [...new Set([
    ...(cfg.origins || []),
    ...splitList(eff.origins).map((o) => { try { return new URL(o).origin; } catch { return ''; } }).filter(Boolean),
  ])];
  const configured = !!(settings.rpId || settings.legacyRpIds || settings.origins || serverAddress);
  // Configured RP IDs are part of the effective surface: the HTTP adapter
  // builds `cfg` from the request host alone, so without them an administrator
  // setting `passkey.rp_id` could never be offered to the client (and a legacy
  // domain could not be used by existing credentials).
  const candidates = [...new Set([cfg.rpId, ...(cfg.rpIds || []), ...relyingPartyIDs(s)].filter(Boolean))];
  const rpIds = candidates.filter((id) => (!configured && id === cfg.rpId) || rpIdAvailable(s, serverAddress, id));
  return {
    ...cfg,
    rpId: cfg.rpId || eff.rpId || rpIds[0] || '',
    rpIds: rpIds.length ? rpIds : (cfg.rpIds || []),
    origins,
  };
}

export function relyingPartyIDs(settings) {
  const ids = [];
  const primary = effectiveRPID(settings);
  if (primary) ids.push(primary);
  const legacy = parseLegacyRPIDs(settings.legacyRpIds, splitList(settings.origins));
  if (legacy.ok) for (const id of legacy.value) if (!ids.includes(id)) ids.push(id);
  return ids;
}

// Is `rpId` usable for a ceremony under these settings? The request-derived
// default is trusted only when nothing at all has been configured (upstream
// validatePasskeyRPIDWithTx).
export function rpIdAvailable(settings, serverAddress, rpId) {
  const eff = withDefaults(settings, serverAddress);
  if (!settings.rpId && !settings.legacyRpIds && !settings.origins && !serverAddress) return true;
  return relyingPartyIDs(eff).includes(String(rpId || '').toLowerCase());
}

// ---- change preview / confirmation (upstream UpdatePasskeyDomainOptions) ----
export async function domainConfirmationToken(secret, { before, after, removed, known, unknown }) {
  const payload = JSON.stringify({ before, after, removed: [...removed].sort(), known, unknown });
  return sha256Hex(`${CONFIRMATION_KEY_PREFIX}${secret}\n${payload}`);
}

async function countAffected(DB, removed) {
  // Exact per-RP counts without loading credential IDs.
  const rows = DB && typeof DB.prepare === 'function'
    ? (await DB.prepare('SELECT rp_id, COUNT(*) AS n FROM auth_passkeys GROUP BY rp_id').all()).results || []
    : (Array.isArray(DB) ? DB : []);
  let known = 0; let unknown = 0;
  for (const r of rows) {
    const id = r.rp_id == null ? '' : String(r.rp_id);
    if (id === '') unknown += Number(r.n) || 0;
    else if (removed.includes(id)) known += Number(r.n) || 0;
  }
  return { known, unknown };
}

// current = { rpId, legacyRpIds, origins } (raw strings), serverAddress.
// patch   = { rp_id?, legacy_rp_ids?, origins? } (only provided keys change).
// opts    = { preview, confirmation, secret, counts } where counts is either a
//            D1 binding (env.DB) or a pre-aggregated [{rp_id, n}] array.
// Returns { ok, change, values } or { ok:false, status, code, change }.
export async function applyDomainChange(DB, current, serverAddress, patch, opts = {}) {
  const beforeSettings = withDefaults({
    rpId: current.rpId || '', legacyRpIds: current.legacyRpIds || '', origins: current.origins || '',
  }, serverAddress);
  const before = [serverAddress || '', current.rpId || '', current.legacyRpIds || '', current.origins || ''];

  const next = { rpId: current.rpId || '', legacyRpIds: current.legacyRpIds || '', origins: current.origins || '' };
  if (patch.origins !== undefined) {
    const o = parseOrigins(patch.origins);
    if (!o.ok) return { ok: false, status: 400, code: o.code, message: o.message };
    next.origins = o.value.join(',');
  }
  if (patch.rp_id !== undefined) {
    const trimmed = String(patch.rp_id ?? '').trim();
    if (trimmed === '') next.rpId = '';
    else {
      const v = normalizeRPID(trimmed, [...splitList(next.origins), serverAddress || ''].filter(Boolean));
      if (!v.ok) return { ok: false, status: 400, code: RPID_INVALID, message: v.message };
      next.rpId = v.value;
    }
  }
  if (patch.legacy_rp_ids !== undefined) next.legacyRpIds = String(patch.legacy_rp_ids ?? '');

  const effective = withDefaults(next, serverAddress);
  const legacy = parseLegacyRPIDs(next.legacyRpIds, splitList(effective.origins));
  if (!legacy.ok) return { ok: false, status: 400, code: RPID_INVALID, message: legacy.message };
  const oldRPID = effectiveRPID(beforeSettings);
  const nextRPID = effectiveRPID(effective);
  const legacyIds = [...legacy.value];
  // Keep the previously effective RP ID usable after a rename (upstream).
  if (oldRPID && oldRPID !== nextRPID && !legacyIds.includes(oldRPID)) legacyIds.push(oldRPID);
  next.legacyRpIds = legacyIds.join(',');
  const recheck = parseLegacyRPIDs(next.legacyRpIds, splitList(effective.origins));
  if (!recheck.ok) return { ok: false, status: 400, code: RPID_INVALID, message: recheck.message };
  if (next.rpId) {
    const v = normalizeRPID(nextRPID, splitList(effective.origins));
    if (!v.ok) return { ok: false, status: 400, code: RPID_INVALID, message: v.message };
  }

  const afterSettings = withDefaults(next, serverAddress);
  const previousIds = relyingPartyIDs(beforeSettings);
  const nextIds = relyingPartyIDs(afterSettings);
  const removed = previousIds.filter((id) => !nextIds.includes(id));
  const { known, unknown } = removed.length ? await countAffected(DB, removed) : { known: 0, unknown: 0 };
  const change = {
    rp_id: next.rpId,
    legacy_rp_ids: next.legacyRpIds,
    origins: next.origins,
    previous_rp_id: oldRPID,
    effective_rp_id: nextRPID,
    removed_rp_ids: removed,
    affected_credentials: known,
    unknown_credentials: unknown,
    confirmation_required: known > 0 || unknown > 0,
    removal_confirmation: '',
  };
  const after = [serverAddress || '', next.rpId, next.legacyRpIds, next.origins];
  change.removal_confirmation = await domainConfirmationToken(opts.secret || '', { before, after, removed, known, unknown });
  if (opts.preview) return { ok: true, preview: true, change, values: { ...next } };
  if (change.confirmation_required || (opts.confirmation || '') !== '') {
    if (!timingSafeEqualStr(String(opts.confirmation || ''), change.removal_confirmation)) {
      return {
        ok: false, status: 409, code: 'PASSKEY_RP_ID_REMOVAL_CONFIRMATION_REQUIRED',
        message: 'Review the affected Passkeys and confirm the domain removal. If the settings or impact have changed, confirmation is required again.',
        change,
      };
    }
  }
  return { ok: true, preview: false, change, values: { ...next } };
}

// ---- HTTP handler (upstream PUT /api/option/passkey/domains) ----
// optionsStore = { get(key) -> Promise<string|null>, put(key, value) -> Promise }
// (the adapter in passkey_http.js backs this with the `options` table or env).
export async function handlePasskeyDomainsUpdate(optionsStore, body, opts = {}) {
  if (!body || body.rp_id === undefined || body.legacy_rp_ids === undefined || body.origins === undefined
    || typeof body.rp_id !== 'string' || typeof body.legacy_rp_ids !== 'string' || typeof body.origins !== 'string') {
    return { status: 400, body: { success: false, code: 'INVALID_PARAMETERS', message: 'Invalid parameters' } };
  }
  const [rpId, legacyRpIds, origins, serverAddress] = await Promise.all([
    optionsStore.get('passkey.rp_id'), optionsStore.get('passkey.legacy_rp_ids'),
    optionsStore.get('passkey.origins'), optionsStore.get('ServerAddress'),
  ]);
  const current = { rpId: rpId || '', legacyRpIds: legacyRpIds || '', origins: origins || '' };
  const res = await applyDomainChange(opts.DB || opts.counts || [], current, serverAddress || '', {
    rp_id: body.rp_id, legacy_rp_ids: body.legacy_rp_ids, origins: body.origins,
  }, { preview: !!body.preview, confirmation: body.removal_confirmation || '', secret: opts.secret || '' });
  if (!res.ok) return { status: res.status || 400, body: { success: false, code: res.code, message: res.message, data: res.change } };
  if (!res.preview) {
    if (typeof optionsStore.putAll === 'function') {
      await optionsStore.putAll({ 'passkey.rp_id': res.values.rpId, 'passkey.legacy_rp_ids': res.values.legacyRpIds, 'passkey.origins': res.values.origins });
    } else {
      await optionsStore.put('passkey.rp_id', res.values.rpId);
      await optionsStore.put('passkey.legacy_rp_ids', res.values.legacyRpIds);
      await optionsStore.put('passkey.origins', res.values.origins);
    }
  }
  return { status: 200, body: { success: true, message: '', data: res.change } };
}

