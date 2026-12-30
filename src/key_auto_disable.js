// key_auto_disable.js — per-key automatic disable for multi-key channel pools.
//
// Upstream parity: `model/channel.go handlerMultiKeyUpdate` is called from
// `UpdateChannelStatus(channelId, usingKey, status, reason)` when the channel is
// multi-key, and it disables *only the key that failed*
// (MultiKeyStatusList[keyIndex] = ChannelStatusAutoDisabled + reason + time),
// auto-disabling the whole channel only once every key is gone
// (`ChannelStatusReasonAllKeysDisabled`).
//
// The Cloudflare build (iteration 28) had the pool state but no automatic
// transition into it: a relay failure could only cool down / disable the WHOLE
// channel, which takes the healthy keys of the same pool offline with the bad
// one. That is strictly worse than upstream on a pool — it is the pool's point
// to keep serving on the remaining keys.
//
// Iteration 39 closes that gap. Everything is opt-in:
//   * `AutomaticDisableKeyEnabled` D1 option (admin, /api/option/) wins;
//   * `AUTO_DISABLE_KEY` env var is the fallback for a fresh deployment;
//   * default false, so an existing deployment sees byte-for-byte the same
//     behaviour (a disable-worthy fault only cools the channel down, as before).
//
// The pure decision helpers live here; the D1 writes are confined to
// `applyKeyAutoDisable` / `recordKeyAutoDisable` so the rules stay unit-testable.

import * as channelKeys from './channel_keys.js';
import * as db from './db.js';
import * as hotpath from './hotpath_cache.js';
import { shouldDisableChannel } from './retry_policy.js';

export const OPTION_AUTO_DISABLE_KEY = 'AutomaticDisableKeyEnabled';
export const AUTO_DISABLE_KEY_OPTION_KEYS = Object.freeze([OPTION_AUTO_DISABLE_KEY]);

function parseBooleanFlag(raw, fallback = false) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return fallback;
}

export function defaultKeyAutoDisableConfig() {
  return { enabled: false };
}

export function keyAutoDisableConfigFromEnv(env = {}) {
  return { enabled: parseBooleanFlag(env?.AUTO_DISABLE_KEY, false) };
}

export function normalizeKeyAutoDisableConfig(input = {}) {
  const cfg = defaultKeyAutoDisableConfig();
  const src = input && typeof input === 'object' ? input : {};
  cfg.enabled = parseBooleanFlag(src.enabled, false);
  return cfg;
}

// Strict parser for the admin PUT: a bad value must never silently flip the
// switch (an accidental "maybe" would otherwise keep whatever it was).
export function parseKeyAutoDisableOption(key, raw) {
  if (key !== OPTION_AUTO_DISABLE_KEY) return { ok: false, error: `不支持的配置项: ${key || '(empty)'}` };
  const value = parseBooleanFlag(raw, null);
  if (value === null) return { ok: false, error: '密钥自动禁用开关必须是 true 或 false' };
  return { ok: true, value };
}

export function serializeKeyAutoDisableOption(value) {
  return value ? 'true' : 'false';
}

export function keyAutoDisableOptionValue(config) {
  return serializeKeyAutoDisableOption(normalizeKeyAutoDisableConfig(config).enabled);
}

export function keyAutoDisableOptionRows(config) {
  return AUTO_DISABLE_KEY_OPTION_KEYS.map((key) => ({ key, value: keyAutoDisableOptionValue(config) }));
}

// D1 option wins over the env fallback, exactly like the other runtime options.
export async function loadKeyAutoDisableConfig(DB, env = {}) {
  const base = keyAutoDisableConfigFromEnv(env);
  if (!DB) return base;
  try {
    const row = await DB.prepare('SELECT value FROM options WHERE key = ?')
      .bind(OPTION_AUTO_DISABLE_KEY).first();
    if (!row) return base;
    const parsed = parseBooleanFlag(row.value, null);
    return parsed === null ? base : { enabled: parsed };
  } catch (e) {
    // A settings read must never break a relay: fall back to the env default.
    console.error('key auto disable config load failed', e);
    return base;
  }
}

export async function setKeyAutoDisableOption(DB, value) {
  const serialized = serializeKeyAutoDisableOption(value === true || String(value).toLowerCase() === 'true');
  await DB.prepare(
    'INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).bind(OPTION_AUTO_DISABLE_KEY, serialized).run();
  await hotpath.invalidateOptionForDB(DB, OPTION_AUTO_DISABLE_KEY);
  return serialized;
}

// Is this upstream failure a key fault? Transport exceptions and the disable
// status codes / keywords are (upstream ShouldDisableChannel); a locally
// generated 4xx never is — the request may not even have reached the upstream.
export function isKeyFault({ status, errorText, isException = false, keywords } = {}) {
  return shouldDisableChannel({
    status, errorText, local: false, channelError: isException === true, keywords,
  });
}

// Human/machine readable reason recorded next to the key, mirroring upstream
// (which stores err.Error()). Control characters are stripped because the value
// is echoed back through the JSON admin view.
export function keyDisableReason({ status, errorText } = {}) {
  const text = String(errorText || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const head = Number.isFinite(Number(status)) ? `HTTP ${Number(status)}` : '上游异常';
  const reason = text ? `${head}: ${text}` : head;
  return reason.slice(0, channelKeys.MAX_KEY_STATUS_REASON);
}

// Persist the key-level decision. Reads the channel row fresh (the layout may
// have changed since selection — an admin edit, another request's disable) so a
// read-modify-write never resurrects a key someone else just turned off.
//
// Returns { disabled, allDisabled, remaining, reason, skipped }.
// D1 failures are swallowed: a pool must never fail a request because the
// bookkeeping write failed.
export async function applyKeyAutoDisable(DB, channelId, keyIndex, { reason = '', now = 0 } = {}) {
  const skipped = (why) => ({ disabled: false, allDisabled: false, remaining: null, reason: why });
  if (!DB || channelId === undefined || channelId === null || channelId === 'direct') {
    return skipped('no_channel');
  }
  try {
    const fresh = await db.getChannelById(DB, channelId);
    if (!fresh) return skipped('channel_missing');
    const result = channelKeys.autoDisableKey(fresh, keyIndex, { reason, now });
    if (result.error) return skipped(result.error);
    if (!result.changed) {
      return {
        disabled: false,
        allDisabled: result.allDisabled === true,
        remaining: result.remaining,
        reason: result.reason || 'unchanged',
      };
    }
    await db.updateChannel(DB, channelId, { multi_key_status: result.status });
    // Upstream flips the channel itself to auto-disabled once no key is left,
    // with reason `all_keys_disabled`; then no relay can select the channel and
    // an operator sees it in the usual disabled list.
    if (result.allDisabled) {
      await db.setChannelStatus(DB, channelId, 3);
    }
    return {
      disabled: true,
      allDisabled: result.allDisabled === true,
      remaining: result.remaining,
      reason: result.reason || reason,
    };
  } catch (e) {
    console.error('key auto disable write failed', e);
    return skipped('write_failed');
  }
}

// End-to-end helper used by the relay: decide + persist in one call.
export async function recordKeyAutoDisable(DB, channel, {
  keyIndex, status, errorText, isException = false, now = 0, keywords,
} = {}) {
  if (keyIndex === undefined || keyIndex === null) {
    return { disabled: false, allDisabled: false, remaining: null, reason: 'no_key_index' };
  }
  if (!isKeyFault({ status, errorText, isException, keywords })) {
    return { disabled: false, allDisabled: false, remaining: null, reason: 'fault_not_key_scoped' };
  }
  return applyKeyAutoDisable(DB, channel?.id, keyIndex, {
    reason: keyDisableReason({ status, errorText }), now,
  });
}
