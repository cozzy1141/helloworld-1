// newapi · iteration 022 · option-backed Passkey settings
// (upstream setting/system_setting/passkey.go: PasskeySettings + WithDefaults).
//
// The rest of the local Passkey code reads `PASSKEY_ENABLED` / `PASSKEY_DOMAINS`
// straight from the Worker env. Upstream keeps the switch in the options table
// so an administrator can enable Passkeys at runtime without redeploying. This
// module is the additive layer for that: it reads the same option keys the
// domain editor writes (`passkey.rp_id`, `passkey.legacy_rp_ids`,
// `passkey.origins`, `ServerAddress`) plus the scalar settings, applies
// upstream's default (`enabled = false`), validates every value, and returns
// both the settings object and the ceremony config shape consumed by
// `passkey.js` / `passkey_login_verification.js`.
//
// Nothing here writes options or routes requests; wiring calls
// loadPasskeySettings(env) once per request and passes the result to the
// ceremonies. Env variables remain an explicit override (useful for tests and
// for deployments that do not use the options table).

import { dbFirst, requireDb } from './shared.js';
import { normalizeRPID, parseLegacyRPIDs, parseOrigins, relyingPartyIDs, splitList, withDefaults } from './passkey_domains.js';

export const PASSKEY_SETTINGS_OPTION_KEYS = [
  'passkey',
  'passkey.enabled',
  'passkey.rp_id',
  'passkey.legacy_rp_ids',
  'passkey.origins',
  'passkey.rp_display_name',
  'passkey.allow_insecure_origin',
  'passkey.user_verification',
  'passkey.attachment_preference',
  'ServerAddress',
];

export const USER_VERIFICATION_VALUES = ['required', 'preferred', 'discouraged'];
export const ATTACHMENT_VALUES = ['', 'platform', 'cross-platform'];
export const SETTINGS_INVALID = 'PASSKEY_SETTINGS_INVALID';

export function defaultPasskeySettings() {
  // Upstream defaultPasskeySettings: disabled until an admin turns it on.
  return {
    enabled: false,
    rpDisplayName: 'NewAPI',
    rpId: '',
    legacyRpIds: '',
    origins: '',
    allowInsecureOrigin: false,
    userVerification: 'preferred',
    attachmentPreference: '',
  };
}

function boolOf(v, fallback = false) {
  if (v === true || v === 1) return true;
  if (v === false || v === 0 || v === null || v === undefined) return fallback;
  const s = String(v).trim().toLowerCase();
  if (['true', '1', 'on', 'yes'].includes(s)) return true;
  if (['false', '0', 'off', 'no', ''].includes(s)) return false;
  return fallback;
}

function strOf(v, fallback = '') {
  return v === null || v === undefined ? fallback : String(v);
}

// Upstream registers the whole struct under the config key "passkey"; older
// deployments may instead have written individual `passkey.*` keys. Support
// both, with the individual keys winning.
export function settingsFromValues(values = {}, env = {}) {
  const base = defaultPasskeySettings();
  const raw = values['passkey'];
  if (raw) {
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === 'object') {
        if ('enabled' in parsed) base.enabled = boolOf(parsed.enabled, base.enabled);
        if ('rp_display_name' in parsed) base.rpDisplayName = strOf(parsed.rp_display_name, base.rpDisplayName);
        if ('rp_id' in parsed) base.rpId = strOf(parsed.rp_id);
        if ('legacy_rp_ids' in parsed) base.legacyRpIds = strOf(parsed.legacy_rp_ids);
        if ('origins' in parsed) base.origins = strOf(parsed.origins);
        if ('allow_insecure_origin' in parsed) base.allowInsecureOrigin = boolOf(parsed.allow_insecure_origin);
        if ('user_verification' in parsed) base.userVerification = strOf(parsed.user_verification, base.userVerification);
        if ('attachment_preference' in parsed) base.attachmentPreference = strOf(parsed.attachment_preference);
      }
    } catch { /* an unreadable blob falls back to the defaults */ }
  }
  if (values['passkey.enabled'] !== null && values['passkey.enabled'] !== undefined) {
    base.enabled = boolOf(values['passkey.enabled'], base.enabled);
  }
  if (values['passkey.rp_id'] !== null && values['passkey.rp_id'] !== undefined) base.rpId = strOf(values['passkey.rp_id']);
  if (values['passkey.legacy_rp_ids'] !== null && values['passkey.legacy_rp_ids'] !== undefined) {
    base.legacyRpIds = strOf(values['passkey.legacy_rp_ids']);
  }
  if (values['passkey.origins'] !== null && values['passkey.origins'] !== undefined) base.origins = strOf(values['passkey.origins']);
  if (values['passkey.rp_display_name'] !== null && values['passkey.rp_display_name'] !== undefined) {
    base.rpDisplayName = strOf(values['passkey.rp_display_name'], base.rpDisplayName);
  }
  if (values['passkey.allow_insecure_origin'] !== null && values['passkey.allow_insecure_origin'] !== undefined) {
    base.allowInsecureOrigin = boolOf(values['passkey.allow_insecure_origin']);
  }
  if (values['passkey.user_verification'] !== null && values['passkey.user_verification'] !== undefined) {
    base.userVerification = strOf(values['passkey.user_verification'], base.userVerification);
  }
  if (values['passkey.attachment_preference'] !== null && values['passkey.attachment_preference'] !== undefined) {
    base.attachmentPreference = strOf(values['passkey.attachment_preference']);
  }

  // Explicit env overrides (tests, and deployments without the option table).
  if (env.PASSKEY_ENABLED !== undefined) base.enabled = boolOf(env.PASSKEY_ENABLED, base.enabled);
  if (env.PASSKEY_RP_NAME || env.APP_NAME) base.rpDisplayName = strOf(env.PASSKEY_RP_NAME || env.APP_NAME);
  if (env.PASSKEY_ORIGINS) base.origins = strOf(env.PASSKEY_ORIGINS);

  base.serverAddress = strOf(values['ServerAddress'] ?? env.SERVER_ADDRESS ?? '');
  return base;
}

export function validatePasskeySettings(settings) {
  const s = { ...settings };
  s.rpDisplayName = String(s.rpDisplayName || '').trim();
  if (s.rpDisplayName.length === 0 || s.rpDisplayName.length > 128) {
    return { ok: false, code: SETTINGS_INVALID, message: 'Passkey display name must be 1-128 characters' };
  }
  if (!USER_VERIFICATION_VALUES.includes(s.userVerification)) {
    return { ok: false, code: SETTINGS_INVALID, message: `user_verification must be one of ${USER_VERIFICATION_VALUES.join(', ')}` };
  }
  if (!ATTACHMENT_VALUES.includes(s.attachmentPreference)) {
    return { ok: false, code: SETTINGS_INVALID, message: `attachment_preference must be one of ${ATTACHMENT_VALUES.join(', ') || '(empty)'}` };
  }
  const origins = parseOrigins(s.origins || '');
  if (!origins.ok) return { ok: false, code: origins.code, message: origins.message };
  // Upstream allows http origins only behind the explicit allow_insecure_origin
  // flag; parseOrigins enforces https, so a configured http origin is rejected
  // here unless the flag is on.
  if (s.allowInsecureOrigin && splitList(s.origins).some((o) => /^http:\/\//i.test(o))) {
    return { ok: false, code: SETTINGS_INVALID, message: 'allow_insecure_origin cannot be combined with http origins in this edition' };
  }
  // Validate only an *explicit* RP ID. A value derived from ServerAddress is
  // allowed to be an IP or an insecure host during initial setup (upstream:
  // "Restrict explicit RP IDs, not that URL").
  if (String(s.rpId || '').trim() !== '') {
    const rp = normalizeRPID(s.rpId, origins.value);
    if (!rp.ok) return { ok: false, code: rp.code, message: rp.message };
    s.rpId = rp.value;
  }
  const legacy = parseLegacyRPIDs(s.legacyRpIds || '', origins.value);
  if (!legacy.ok) return { ok: false, code: legacy.code, message: legacy.message };
  s.legacyRpIds = legacy.value.join(',');
  s.origins = origins.value.join(',');
  return { ok: true, value: s };
}

// Pure form used by tests and by wiring that already has the option rows.
export function resolvePasskeySettings(values = {}, env = {}) {
  const settings = settingsFromValues(values, env);
  return validatePasskeySettings(settings);
}

// Reads the option rows from D1. `store` may be an optionStore-like object
// ({ get(key) }) so a caller that already batched the lookups can reuse it.
export async function loadPasskeySettings(env = {}, store = null) {
  let get = store && typeof store.get === 'function' ? (k) => store.get(k) : null;
  if (!get) {
    let DB;
    try { DB = requireDb(env); } catch { return { ok: false, code: 'DB_UNAVAILABLE' }; }
    get = async (k) => {
      const row = await dbFirst(DB, 'SELECT value FROM options WHERE key = ?', k);
      return row ? row.value : null;
    };
  }
  const values = {};
  await Promise.all(PASSKEY_SETTINGS_OPTION_KEYS.map(async (k) => {
    values[k] = await get(k);
  }));
  const resolved = resolvePasskeySettings(values, env);
  if (!resolved.ok) return { ...resolved, values };
  return { ok: true, value: resolved.value, values };
}

// The shape passkey.js's loadPasskeyConfig() returns, enriched with the option
// settings. Wiring: const cfg = passkeyRouteConfig(settings, { host }).
export function passkeyRouteConfig(settings, { host = '', request = null } = {}) {
  const s = settings || defaultPasskeySettings();
  const eff = withDefaults(
    { rpId: s.rpId || '', legacyRpIds: s.legacyRpIds || '', origins: s.origins || '' },
    s.serverAddress || '',
  );
  let requestHost = String(host || '').toLowerCase();
  if (!requestHost && request) {
    try { requestHost = new URL(request.url).hostname.toLowerCase(); } catch { /* no url */ }
  }
  const rpIds = relyingPartyIDs(eff);
  const origins = parseOrigins(eff.origins || '').value || [];
  const rpId = (requestHost && rpIds.includes(requestHost)) ? requestHost : (eff.rpId || rpIds[0] || requestHost || '');
  return {
    enabled: s.enabled !== false,
    rpId,
    rpIds: rpIds.length ? rpIds : (rpId ? [rpId] : []),
    rpName: s.rpDisplayName || 'NewAPI',
    origins,
    allowInsecureOrigin: !!s.allowInsecureOrigin,
    userVerification: s.userVerification || 'preferred',
    attachmentPreference: s.attachmentPreference || '',
  };
}

// Whether an administrator/deployment explicitly configured the switch.
// Upstream defaults to disabled, but this Worker historically enabled Passkeys
// unless PASSKEY_ENABLED=false; keep that default when neither the option
// table nor the environment says otherwise. Returns null when unset.
export function explicitPasskeyEnabled(values = {}, env = {}) {
  if (env.PASSKEY_ENABLED !== undefined && env.PASSKEY_ENABLED !== null) return boolOf(env.PASSKEY_ENABLED);
  if (values['passkey.enabled'] !== undefined && values['passkey.enabled'] !== null) {
    return boolOf(values['passkey.enabled']);
  }
  const raw = values['passkey'];
  if (raw) {
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === 'object' && 'enabled' in parsed) return boolOf(parsed.enabled);
    } catch { /* unreadable blob: fall through to the caller's default */ }
  }
  return null;
}

export function isPasskeyEnabled(env = {}, store = null) {
  return loadPasskeySettings(env, store).then((r) => !!(r.ok && r.value.enabled));
}
