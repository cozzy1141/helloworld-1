// Generic `PUT /api/option/` writes to `passkey.*` keys — upstream
// controller/option.go:415-424 calls model.UpdatePasskeyDomainOptions, which
// applies the same domain validation and removal-confirmation rules as the
// dedicated `PUT /api/option/passkey/domains` endpoint. Reuse the existing
// passkey domain module instead of duplicating that logic.
import { applyDomainChange } from './auth/passkey_domains.js';
import * as hotpath from './hotpath_cache.js';
import { jwtSecret } from './jwt_secret.js';

const PATCH_FIELD = Object.freeze({
  'passkey.rp_id': 'rp_id',
  'passkey.legacy_rp_ids': 'legacy_rp_ids',
  'passkey.origins': 'origins',
});

export function isPasskeyOptionKey(key) { return Object.prototype.hasOwnProperty.call(PATCH_FIELD, String(key || '')); }

async function readOptions(DB) {
  const out = {};
  try {
    const res = await DB.prepare("SELECT key, value FROM options WHERE key IN ('passkey.rp_id','passkey.legacy_rp_ids','passkey.origins','ServerAddress')").all();
    for (const row of res.results || []) out[row.key] = String(row.value ?? '');
  } catch { /* defaults are fine */ }
  return out;
}

export async function updatePasskeyOptionFromRoot(DB, env, key, rawValue, confirmation = '') {
  const current = await readOptions(DB);
  const res = await applyDomainChange(DB, {
    rpId: current['passkey.rp_id'] || '',
    legacyRpIds: current['passkey.legacy_rp_ids'] || '',
    origins: current['passkey.origins'] || '',
  }, current.ServerAddress || '', {
    [PATCH_FIELD[String(key)]]: String(rawValue ?? ''),
  }, { secret: jwtSecret(env), confirmation: String(confirmation || '') });
  if (!res.ok) return { ok: false, status: res.status || 400, code: res.code, error: res.message, change: res.change };
  for (const [column, value] of [
    ['passkey.rp_id', res.values.rpId],
    ['passkey.legacy_rp_ids', res.values.legacyRpIds],
    ['passkey.origins', res.values.origins],
  ]) {
    await DB.prepare('INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(column, value).run();
    await hotpath.invalidateOptionForDB(DB, column);
  }
  return { ok: true, change: res.change, value: String(rawValue ?? '') };
}
