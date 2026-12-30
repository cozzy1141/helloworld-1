// Iteration 28: multi-key channel pools (upstream model/channel.go
// IsMultiKey / GetNextEnabledKey / controller.ManageMultiKeys).
//
// A channel stores one key per line in `channels.key`, exactly like upstream's
// `multi_to_single` create mode. Per-key state lives in the columns added with
// this iteration:
//   multi_key_mode           random | polling
//   multi_key_status         JSON {"1":{"status":2,"reason":"…","time":…}}
//   multi_key_polling_index  cursor of the next key for polling mode
//
// Everything here is pure (no D1, no network) so the routing rules are unit
// tested with an injected RNG/cursor; the Worker only persists the cursor and
// returns availability errors.
export const MULTI_KEY_MODES = ['random', 'polling'];
export const MAX_CHANNEL_KEYS = 100;
export const MAX_KEY_LENGTH = 2048;
export const MAX_KEY_TEXT_LENGTH = 20000;
export const MAX_KEY_STATUS_REASON = 200;
export const MAX_STATUS_PAGE_SIZE = 100;
export const DEFAULT_STATUS_PAGE_SIZE = 50;
// Balance refresh makes two upstream calls per key; a pool is summed but
// bounded so a 100-key channel cannot exhaust the Worker subrequest budget.
export const MAX_BALANCE_KEYS = 5;

export const KEY_STATUS_ENABLED = 1;
export const KEY_STATUS_MANUAL_DISABLED = 2;
export const KEY_STATUS_AUTO_DISABLED = 3;

// Upstream enforces the same split (\n, empty lines skipped). Keys themselves
// must not contain control characters: they go into HTTP headers, so a stray
// CR would be header injection.
export function parseKeyText(raw) {
  return String(raw ?? '')
    .split(/\r?\n/)
    .map((key) => key.trim())
    .filter(Boolean);
}

export function normalizeKeyText(raw) {
  const text = String(raw ?? '');
  if (text.length > MAX_KEY_TEXT_LENGTH) {
    return { error: `密钥文本过长（上限 ${MAX_KEY_TEXT_LENGTH} 字符）` };
  }
  const keys = parseKeyText(text);
  if (keys.length > MAX_CHANNEL_KEYS) {
    return { error: `单渠道最多 ${MAX_CHANNEL_KEYS} 个密钥` };
  }
  for (const key of keys) {
    if (key.length > MAX_KEY_LENGTH) {
      return { error: `单个密钥过长（上限 ${MAX_KEY_LENGTH} 字符）` };
    }
    if (/[\u0000-\u001f\u007f]/.test(key)) {
      return { error: '密钥包含非法控制字符' };
    }
  }
  return { keys, key: keys.join('\n'), count: keys.length };
}

export function validateMode(raw) {
  const mode = String(raw ?? '').trim().toLowerCase();
  return MULTI_KEY_MODES.includes(mode) ? mode : null;
}

export function channelMode(channel) {
  return validateMode(channel?.multi_key_mode) || 'random';
}

// Accept both the current object shape and legacy/upstream numeric maps
// ({"1":2}) so a row written by an older build still loads. Entries for
// out-of-range indices are dropped: they can only be stale state.
export function parseKeyStatus(raw, count = Number.POSITIVE_INFINITY) {
  let value = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return {};
    try { value = JSON.parse(raw); } catch { return {}; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [rawIndex, entry] of Object.entries(value)) {
    const index = Number(rawIndex);
    if (!Number.isInteger(index) || index < 0 || index >= count) continue;
    if (typeof entry === 'number') {
      if (entry === KEY_STATUS_MANUAL_DISABLED || entry === KEY_STATUS_AUTO_DISABLED) {
        out[index] = { status: entry, reason: '', time: 0 };
      }
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const status = Number(entry.status);
    if (status !== KEY_STATUS_MANUAL_DISABLED && status !== KEY_STATUS_AUTO_DISABLED) continue;
    out[index] = {
      status,
      reason: String(entry.reason ?? '').slice(0, MAX_KEY_STATUS_REASON),
      time: Math.max(0, Math.trunc(Number(entry.time) || 0)),
    };
  }
  return out;
}

export function serializeKeyStatus(statusMap) {
  const canonical = {};
  for (const index of Object.keys(statusMap || {}).map(Number)
    .filter((n) => Number.isInteger(n) && n >= 0)
    .sort((a, b) => a - b)) {
    const entry = statusMap[index];
    if (!entry) continue;
    const status = Number(entry.status);
    if (status !== KEY_STATUS_MANUAL_DISABLED && status !== KEY_STATUS_AUTO_DISABLED) continue;
    canonical[String(index)] = {
      status,
      reason: String(entry.reason ?? '').slice(0, MAX_KEY_STATUS_REASON),
      time: Math.max(0, Math.trunc(Number(entry.time) || 0)),
    };
  }
  return JSON.stringify(canonical);
}

export function keyStatusOf(statusMap, index) {
  const entry = statusMap?.[index];
  return entry && Number(entry.status) !== KEY_STATUS_ENABLED
    ? Number(entry.status)
    : KEY_STATUS_ENABLED;
}

// Resolve keys + state once; every selector and the admin view share it so a
// disabled key can never be considered by one code path and ignored by another.
export function channelKeyPool(channel) {
  const keys = parseKeyText(channel?.key);
  const statusMap = parseKeyStatus(channel?.multi_key_status, keys.length);
  const items = keys.map((key, index) => ({
    key,
    index,
    status: keyStatusOf(statusMap, index),
  }));
  const enabled = items.filter((item) => item.status === KEY_STATUS_ENABLED);
  return {
    keys,
    statusMap,
    items,
    enabled,
    count: keys.length,
    enabledCount: enabled.length,
    isMulti: keys.length > 1,
    mode: channelMode(channel),
    pollingIndex: normalizeCursor(channel?.multi_key_polling_index, keys.length),
  };
}

function normalizeCursor(raw, size) {
  if (!size) return 0;
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n) || n < 0) return 0;
  return n % size;
}

// Unbiased index in [0, max) through WebCrypto rejection sampling; injectable
// so polling/random selection is deterministic in tests.
export function cryptoRandomInt(max) {
  const n = Math.trunc(Number(max));
  if (!Number.isFinite(n) || n <= 1) return 0;
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  let value;
  do { crypto.getRandomValues(buf); value = buf[0]; } while (value >= limit);
  return value % n;
}

// Select the key a relay request must use.
//   - single/legacy channel: key 0 (or '' when unset, preserving the env-key
//     fallback that predates channels);
//   - multi-key: only enabled keys are eligible;
//   - random: uniform among enabled keys;
//   - polling: scan forward from the persisted cursor and return the next
//     cursor to persist. Disabled keys are skipped, so the cursor advances by
//     one *selected* position but stays aligned with the full key array.
export function selectChannelKey(channel, { randomInt = cryptoRandomInt } = {}) {
  const pool = channelKeyPool(channel);
  if (pool.count === 0) {
    return {
      ok: true, key: '', index: 0, count: 0, isMulti: false,
      mode: pool.mode, nextPollingIndex: null, empty: true,
    };
  }
  if (pool.enabledCount === 0) {
    return {
      ok: false, reason: 'no_enabled_key', count: pool.count,
      isMulti: pool.isMulti, mode: pool.mode,
    };
  }
  if (pool.count === 1) {
    return {
      ok: true, key: pool.keys[0], index: 0, count: 1, isMulti: false,
      mode: pool.mode, nextPollingIndex: null, empty: false,
    };
  }
  if (pool.mode === 'polling') {
    for (let step = 0; step < pool.count; step += 1) {
      const index = (pool.pollingIndex + step) % pool.count;
      if (keyStatusOf(pool.statusMap, index) === KEY_STATUS_ENABLED) {
        return {
          ok: true, key: pool.keys[index], index, count: pool.count,
          isMulti: true, mode: 'polling',
          nextPollingIndex: (index + 1) % pool.count, empty: false,
        };
      }
    }
    // Unreachable: enabledCount > 0 was checked above.
    return { ok: false, reason: 'no_enabled_key', count: pool.count, isMulti: true, mode: 'polling' };
  }
  const picked = pool.enabled[randomInt(pool.enabledCount)];
  return {
    ok: true, key: picked.key, index: picked.index, count: pool.count,
    isMulti: true, mode: 'random', nextPollingIndex: null, empty: false,
  };
}

// Every enabled key, used by the balance refresh (upstream sums a pool's
// balances). A channel with no key is kept as one anonymous target so a
// keyless upstream (or the local echo) still behaves as before.
export function enabledKeyTargets(channel) {
  const pool = channelKeyPool(channel);
  if (pool.count === 0) return [{ index: 0, key: '' }];
  return pool.enabled.map((item) => ({ index: item.index, key: item.key }));
}

export function applyKeyStatus(channel, index, status, { reason = '', now = 0 } = {}) {
  const pool = channelKeyPool(channel);
  const i = Math.trunc(Number(index));
  if (!Number.isInteger(i) || i < 0 || i >= pool.count) {
    return { error: '密钥索引超出范围' };
  }
  if (status !== KEY_STATUS_ENABLED
      && status !== KEY_STATUS_MANUAL_DISABLED
      && status !== KEY_STATUS_AUTO_DISABLED) {
    return { error: '无效的密钥状态' };
  }
  const next = { ...pool.statusMap };
  if (status === KEY_STATUS_ENABLED) {
    delete next[i];
  } else {
    next[i] = {
      status,
      reason: String(reason || '').slice(0, MAX_KEY_STATUS_REASON),
      time: Math.max(0, Math.trunc(Number(now) || 0)),
    };
  }
  return { statusMap: next, status: serializeKeyStatus(next), size: pool.count };
}

// Iteration 39: automatic per-key disable after a disable-worthy upstream fault
// (upstream model/channel.go handlerMultiKeyUpdate writes
// MultiKeyStatusList[keyIndex] = ChannelStatusAutoDisabled with reason/time).
// Only the offending key is touched, so the remaining keys keep serving — that
// is the whole point of a pool. A manual disable is never overwritten (upstream
// keeps an admin's decision), and a single-key channel is not handled here:
// there is nothing finer to disable, the caller falls back to channel cooldown.
export function autoDisableKey(channel, index, { reason = '', now = 0 } = {}) {
  const pool = channelKeyPool(channel);
  const i = Math.trunc(Number(index));
  if (!Number.isInteger(i) || i < 0 || i >= pool.count) {
    return { error: '密钥索引超出范围' };
  }
  if (!pool.isMulti) return { error: '非多密钥渠道', notMulti: true };
  const current = keyStatusOf(pool.statusMap, i);
  const rest = (statusMap) => pool.items
    .filter((item) => item.index !== i && keyStatusOf(statusMap, item.index) === KEY_STATUS_ENABLED)
    .length;
  if (current === KEY_STATUS_MANUAL_DISABLED) {
    return {
      changed: false, reason: 'manual_disabled', statusMap: pool.statusMap,
      status: serializeKeyStatus(pool.statusMap), size: pool.count,
      enabledCount: pool.enabledCount, remaining: rest(pool.statusMap), allDisabled: false,
    };
  }
  if (current === KEY_STATUS_AUTO_DISABLED) {
    return {
      changed: false, reason: 'already_auto_disabled', statusMap: pool.statusMap,
      status: serializeKeyStatus(pool.statusMap), size: pool.count,
      enabledCount: pool.enabledCount, remaining: rest(pool.statusMap),
      allDisabled: rest(pool.statusMap) === 0,
    };
  }
  const next = {
    ...pool.statusMap,
    [i]: {
      status: KEY_STATUS_AUTO_DISABLED,
      reason: String(reason || '').slice(0, MAX_KEY_STATUS_REASON),
      time: Math.max(0, Math.trunc(Number(now) || 0)),
    },
  };
  const remaining = rest(next);
  return {
    changed: true, reason: '', statusMap: next, status: serializeKeyStatus(next),
    size: pool.count, enabledCount: remaining, remaining,
    allDisabled: remaining === 0,
  };
}

export function enableAllKeys(channel) {
  return { statusMap: {}, status: '{}', size: channelKeyPool(channel).count };
}

// Upstream's "disable all" only flips keys that are currently enabled; an
// already manually/auto-disabled key keeps its reason and timestamp.
export function disableAllKeys(channel, { reason = '', now = 0 } = {}) {
  const pool = channelKeyPool(channel);
  if (pool.enabledCount === 0) return { error: '没有可禁用的密钥', disabled: 0 };
  const next = { ...pool.statusMap };
  for (const item of pool.enabled) {
    next[item.index] = {
      status: KEY_STATUS_MANUAL_DISABLED,
      reason: String(reason || '').slice(0, MAX_KEY_STATUS_REASON),
      time: Math.max(0, Math.trunc(Number(now) || 0)),
    };
  }
  return {
    statusMap: next,
    status: serializeKeyStatus(next),
    size: pool.count,
    disabled: pool.enabledCount,
  };
}

function reindexStatus(statusMap, keepIndex) {
  const next = {};
  for (const [rawIndex, entry] of Object.entries(statusMap)) {
    const oldIndex = Number(rawIndex);
    if (oldIndex === keepIndex.removed) continue;
    const newIndex = oldIndex > keepIndex.removed ? oldIndex - 1 : oldIndex;
    next[newIndex] = entry;
  }
  return next;
}

function nextCursorAfterRemoval(cursor, removed, newSize) {
  if (!newSize) return 0;
  let next = Number(cursor) || 0;
  if (next > removed) next -= 1;
  if (next >= newSize) next = 0;
  return next;
}

export function deleteKeyAt(channel, index) {
  const pool = channelKeyPool(channel);
  const i = Math.trunc(Number(index));
  if (!Number.isInteger(i) || i < 0 || i >= pool.count) {
    return { error: '密钥索引超出范围' };
  }
  if (pool.count <= 1) return { error: '不能删除最后一个密钥' };
  const keys = pool.keys.filter((_, idx) => idx !== i);
  const statusMap = reindexStatus(pool.statusMap, { removed: i });
  return {
    keys,
    key: keys.join('\n'),
    statusMap,
    status: serializeKeyStatus(statusMap),
    pollingIndex: nextCursorAfterRemoval(pool.pollingIndex, i, keys.length),
    size: keys.length,
  };
}

// Mirrors upstream delete_disabled_keys: only auto-disabled keys are removed;
// enabled and manually disabled keys stay (manual disables may be deliberate).
export function deleteDisabledKeys(channel) {
  const pool = channelKeyPool(channel);
  const removable = pool.items
    .filter((item) => item.status === KEY_STATUS_AUTO_DISABLED)
    .map((item) => item.index);
  if (removable.length === 0) return { error: '没有自动禁用的密钥可删除' };
  if (removable.length >= pool.count) return { error: '不能删除最后一个密钥' };

  const removeSet = new Set(removable);
  const keys = pool.keys.filter((_, idx) => !removeSet.has(idx));
  const statusMap = {};
  let newIndex = 0;
  for (let oldIndex = 0; oldIndex < pool.count; oldIndex += 1) {
    if (removeSet.has(oldIndex)) continue;
    const entry = pool.statusMap[oldIndex];
    if (entry) statusMap[newIndex] = entry;
    newIndex += 1;
  }
  // The cursor may point at a removed key; restarting at 0 is deterministic
  // and avoids skipping a key after a bulk deletion.
  return {
    keys,
    key: keys.join('\n'),
    statusMap,
    status: serializeKeyStatus(statusMap),
    pollingIndex: 0,
    size: keys.length,
    deleted: removable.length,
  };
}

export function previewKey(key) {
  const value = String(key ?? '');
  if (!value) return '';
  if (value.length <= 8) return value.slice(0, 1) + '…';
  return value.slice(0, 6) + '…' + value.slice(-4);
}

// Admin get_key_status view (upstream KeyStatus / MultiKeyStatusResponse).
// Counts cover every key; filtering/pagination only affect `keys`.
export function buildKeyStatusView(channel, { page = 1, pageSize = DEFAULT_STATUS_PAGE_SIZE, status } = {}) {
  const pool = channelKeyPool(channel);
  const all = pool.items.map((item) => {
    const entry = pool.statusMap[item.index];
    return {
      index: item.index,
      status: item.status,
      disabled_time: item.status === KEY_STATUS_ENABLED ? 0 : Math.trunc(Number(entry?.time) || 0),
      reason: item.status === KEY_STATUS_ENABLED ? '' : String(entry?.reason || ''),
      key_preview: previewKey(item.key),
    };
  });
  const stats = {
    enabled: all.filter((item) => item.status === KEY_STATUS_ENABLED).length,
    manual_disabled: all.filter((item) => item.status === KEY_STATUS_MANUAL_DISABLED).length,
    auto_disabled: all.filter((item) => item.status === KEY_STATUS_AUTO_DISABLED).length,
  };
  const hasFilter = status !== undefined && status !== null && status !== '';
  const wanted = Number(status);
  const filtered = hasFilter && [KEY_STATUS_ENABLED, KEY_STATUS_MANUAL_DISABLED, KEY_STATUS_AUTO_DISABLED].includes(wanted)
    ? all.filter((item) => item.status === wanted)
    : all;
  const size = Math.min(Math.max(Math.trunc(Number(pageSize) || DEFAULT_STATUS_PAGE_SIZE), 1), MAX_STATUS_PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil(filtered.length / size));
  const pg = Math.min(Math.max(Math.trunc(Number(page) || 1), 1), totalPages);
  const start = (pg - 1) * size;
  return {
    keys: filtered.slice(start, start + size),
    total: filtered.length,
    page: pg,
    page_size: size,
    total_pages: totalPages,
    enabled_count: stats.enabled,
    manual_disabled_count: stats.manual_disabled,
    auto_disabled_count: stats.auto_disabled,
    size: pool.count,
    mode: pool.mode,
  };
}
