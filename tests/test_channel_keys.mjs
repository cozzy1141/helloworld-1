// Unit tests for iteration 27 multi-key channel pools.
// Pure logic only (no Worker, no D1); `node tests/test_channel_keys.mjs`.
//
// Upstream references:
//   model/channel.go        — GetKeys / IsMultiKey / MultiKeyStatusList
//   controller/channel.go   — ManageMultiKeys (get/disable/enable/delete)
//   model/channel_cache.go  — GetNextEnabledKey (polling / random)
import assert from 'node:assert/strict';
import {
  MULTI_KEY_MODES, MAX_CHANNEL_KEYS, MAX_KEY_LENGTH, MAX_KEY_TEXT_LENGTH,
  KEY_STATUS_ENABLED, KEY_STATUS_MANUAL_DISABLED, KEY_STATUS_AUTO_DISABLED,
  parseKeyText, normalizeKeyText, validateMode, channelMode,
  parseKeyStatus, serializeKeyStatus, channelKeyPool, selectChannelKey,
  enabledKeyTargets, applyKeyStatus, enableAllKeys, disableAllKeys,
  deleteKeyAt, deleteDisabledKeys, previewKey, buildKeyStatusView,
} from '../src/channel_keys.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
function throwsError(result, pattern) {
  assert.ok(result && result.error, 'expected an error result, got ' + JSON.stringify(result));
  assert.match(result.error, pattern);
}

console.log('== normalizeKeyText (newline pool parsing) ==');
t('one key per line, trimmed, blank lines skipped', () => {
  const r = normalizeKeyText(' sk-a \r\n\nsk-b\n  \nsk-c  ');
  assert.equal(r.error, undefined);
  assert.deepEqual(r.keys, ['sk-a', 'sk-b', 'sk-c']);
  assert.equal(r.key, 'sk-a\nsk-b\nsk-c');
  assert.equal(r.count, 3);
});
t('empty and whitespace-only key is a legal empty channel', () => {
  assert.equal(normalizeKeyText('').key, '');
  assert.equal(normalizeKeyText(' \n \t ').count, 0);
  assert.equal(normalizeKeyText(undefined).count, 0);
});
t('single key keeps its exact value (backward compatible)', () => {
  assert.equal(normalizeKeyText('sk-single-key').key, 'sk-single-key');
});
t('control characters are rejected (header injection)', () => {
  throwsError(normalizeKeyText('sk-ok\nsk-bad\u0001key'), /控制字符/);
  throwsError(normalizeKeyText('sk-bad\u007f'), /控制字符/);
});
t('pool size and per-key length are bounded', () => {
  const tooMany = Array.from({ length: MAX_CHANNEL_KEYS + 1 }, (_, i) => 'k' + i).join('\n');
  throwsError(normalizeKeyText(tooMany), new RegExp(String(MAX_CHANNEL_KEYS)));
  const tooLongKey = 'k'.repeat(MAX_KEY_LENGTH + 1);
  throwsError(normalizeKeyText(tooLongKey), /过长/);
  const tooMuchText = 'k'.repeat(MAX_KEY_TEXT_LENGTH + 1);
  throwsError(normalizeKeyText(tooMuchText), /文本过长/);
});
t('CRLF is normalized to LF on write', () => {
  assert.equal(normalizeKeyText('a\r\nb').key, 'a\nb');
});

console.log('== mode validation ==');
t('random/polling only, case-insensitive; unknown falls back to random', () => {
  assert.deepEqual(MULTI_KEY_MODES, ['random', 'polling']);
  assert.equal(validateMode('polling'), 'polling');
  assert.equal(validateMode(' RANDOM '), 'random');
  assert.equal(validateMode('round-robin'), null);
  assert.equal(channelMode({}), 'random');
  assert.equal(channelMode({ multi_key_mode: 'broken' }), 'random');
  assert.equal(channelMode({ multi_key_mode: 'polling' }), 'polling');
});

console.log('== key status parsing/serialization ==');
t('object entries are sanitized and out-of-range indices dropped', () => {
  const map = parseKeyStatus(JSON.stringify({
    0: { status: 2, reason: 'manual', time: 12.9 },
    1: { status: 3, reason: 'auto', time: '5' },
    2: { status: 1 },
    3: { status: 9 },
    9: { status: 2 },
    bad: { status: 2 },
  }), 3);
  assert.deepEqual(Object.keys(map).sort(), ['0', '1']);
  assert.equal(map[0].status, KEY_STATUS_MANUAL_DISABLED);
  assert.equal(map[0].time, 12);
  assert.equal(map[1].reason, 'auto');
});
t('legacy/upstream numeric maps are accepted', () => {
  const map = parseKeyStatus({ 1: 2, 2: 3, 3: 1 }, 4);
  assert.equal(map[1].status, KEY_STATUS_MANUAL_DISABLED);
  assert.equal(map[2].status, KEY_STATUS_AUTO_DISABLED);
  assert.equal(map[3], undefined);
});
t('malformed JSON and non-objects are empty', () => {
  assert.deepEqual(parseKeyStatus('{not json', 3), {});
  assert.deepEqual(parseKeyStatus(null, 3), {});
  assert.deepEqual(parseKeyStatus([], 3), {});
});
t('serialization is sorted and drops enabled entries', () => {
  const json = serializeKeyStatus({
    2: { status: 3, reason: 'x', time: 2 },
    0: { status: 2, reason: 'y', time: 1 },
    1: { status: 1 },
  });
  assert.equal(json, '{"0":{"status":2,"reason":"y","time":1},"2":{"status":3,"reason":"x","time":2}}');
  assert.deepEqual(parseKeyStatus(json, 3), {
    0: { status: 2, reason: 'y', time: 1 },
    2: { status: 3, reason: 'x', time: 2 },
  });
});

console.log('== selection: single / fallback ==');
t('single key channel is not multi and selects index 0', () => {
  const sel = selectChannelKey({ key: 'sk-one', multi_key_mode: 'polling', multi_key_polling_index: 9 });
  assert.equal(sel.ok, true);
  assert.equal(sel.key, 'sk-one');
  assert.equal(sel.index, 0);
  assert.equal(sel.isMulti, false);
  assert.equal(sel.nextPollingIndex, null);
});
t('keyless channel preserves env-key fallback (ok with empty key)', () => {
  const sel = selectChannelKey({ key: '' });
  assert.equal(sel.ok, true);
  assert.equal(sel.key, '');
  assert.equal(sel.count, 0);
  assert.equal(sel.empty, true);
});

console.log('== selection: random mode ==');
t('random picks uniformly among enabled keys via injected RNG', () => {
  const ch = { key: 'a\nb\nc', multi_key_mode: 'random' };
  assert.equal(selectChannelKey(ch, { randomInt: () => 0 }).index, 0);
  assert.equal(selectChannelKey(ch, { randomInt: () => 1 }).index, 1);
  assert.equal(selectChannelKey(ch, { randomInt: () => 2 }).index, 2);
});
t('disabled keys never enter the random candidate set', () => {
  const ch = { key: 'a\nb\nc', multi_key_mode: 'random', multi_key_status: '{"0":{"status":2,"reason":"x","time":1}}' };
  assert.equal(selectChannelKey(ch, { randomInt: () => 0 }).index, 1);
  assert.equal(selectChannelKey(ch, { randomInt: () => 1 }).index, 2);
  const calls = [];
  selectChannelKey(ch, { randomInt: (max) => { calls.push(max); return 0; } });
  assert.deepEqual(calls, [2]);
});

console.log('== selection: polling mode ==');
t('polling advances the persisted cursor over the full array', () => {
  assert.equal(selectChannelKey({
    key: 'a\nb\nc', multi_key_mode: 'polling', multi_key_polling_index: 0,
  }).index, 0);
  const second = selectChannelKey({
    key: 'a\nb\nc', multi_key_mode: 'polling', multi_key_polling_index: 1,
  });
  assert.equal(second.index, 1);
  assert.equal(second.nextPollingIndex, 2);
  const wrapped = selectChannelKey({
    key: 'a\nb\nc', multi_key_mode: 'polling', multi_key_polling_index: 2,
  });
  assert.equal(wrapped.index, 2);
  assert.equal(wrapped.nextPollingIndex, 0);
});
t('polling skips disabled keys and still advances by one position', () => {
  const ch = {
    key: 'a\nb\nc', multi_key_mode: 'polling', multi_key_polling_index: 1,
    multi_key_status: '{"1":{"status":2,"reason":"manual","time":1}}',
  };
  const sel = selectChannelKey(ch);
  assert.equal(sel.index, 2);
  assert.equal(sel.nextPollingIndex, 0);
});
t('stale/negative cursor is clamped into range', () => {
  assert.equal(selectChannelKey({
    key: 'a\nb\nc', multi_key_mode: 'polling', multi_key_polling_index: 9,
  }).index, 0);
  assert.equal(selectChannelKey({
    key: 'a\nb\nc', multi_key_mode: 'polling', multi_key_polling_index: -4,
  }).index, 0);
  assert.equal(selectChannelKey({
    key: 'a\nb\nc', multi_key_mode: 'polling', multi_key_polling_index: '1',
  }).index, 1);
});
t('all keys disabled fails closed', () => {
  const ch = {
    key: 'a\nb', multi_key_mode: 'polling',
    multi_key_status: '{"0":{"status":2},"1":{"status":2}}',
  };
  const sel = selectChannelKey(ch);
  assert.equal(sel.ok, false);
  assert.equal(sel.reason, 'no_enabled_key');
  assert.equal(selectChannelKey({ key: 'a\nb', ...ch }).isMulti, true);
});
t('single key disabled also fails closed (no env fallback)', () => {
  const sel = selectChannelKey({ key: 'a', multi_key_status: '{"0":{"status":3}}' });
  assert.equal(sel.ok, false);
  assert.equal(sel.reason, 'no_enabled_key');
});

console.log('== enabled targets for balance refresh ==');
t('returns enabled key/index pairs, bounded by caller', () => {
  const ch = {
    key: 'a\nb\nc', multi_key_status: '{"1":{"status":2}}',
  };
  assert.deepEqual(enabledKeyTargets(ch), [{ index: 0, key: 'a' }, { index: 2, key: 'c' }]);
});
t('keyless channel stays one anonymous target (legacy balance request)', () => {
  assert.deepEqual(enabledKeyTargets({ key: '' }), [{ index: 0, key: '' }]);
});

console.log('== status mutations ==');
t('disable/enable a key with reason + timestamp', () => {
  const ch = { key: 'a\nb' };
  const disabled = applyKeyStatus(ch, 1, KEY_STATUS_MANUAL_DISABLED, { reason: 'bad', now: 42 });
  assert.equal(disabled.status, '{"1":{"status":2,"reason":"bad","time":42}}');
  const enabled = applyKeyStatus({ ...ch, multi_key_status: disabled.status }, 1, KEY_STATUS_ENABLED);
  assert.equal(enabled.status, '{}');
});
t('invalid index/status are rejected', () => {
  throwsError(applyKeyStatus({ key: 'a' }, 1, KEY_STATUS_MANUAL_DISABLED), /超出范围/);
  throwsError(applyKeyStatus({ key: 'a' }, -1, KEY_STATUS_MANUAL_DISABLED), /超出范围/);
  throwsError(applyKeyStatus({ key: 'a' }, 'x', KEY_STATUS_MANUAL_DISABLED), /超出范围/);
  throwsError(applyKeyStatus({ key: 'a' }, 0, 7), /无效/);
});
t('enable_all clears the whole map', () => {
  const r = enableAllKeys({ key: 'a\nb', multi_key_status: '{"0":{"status":2},"1":{"status":3}}' });
  assert.equal(r.status, '{}');
  assert.equal(r.size, 2);
});
t('disable_all only flips enabled keys and keeps prior reasons', () => {
  const r = disableAllKeys({
    key: 'a\nb\nc', multi_key_status: '{"1":{"status":3,"reason":"auto","time":7}}',
  }, { reason: 'manual', now: 9 });
  assert.equal(r.disabled, 2);
  const map = parseKeyStatus(r.status, 3);
  assert.equal(map[0].status, KEY_STATUS_MANUAL_DISABLED);
  assert.equal(map[1].status, KEY_STATUS_AUTO_DISABLED);
  assert.equal(map[1].reason, 'auto');
  assert.equal(map[2].status, KEY_STATUS_MANUAL_DISABLED);
});
t('disable_all with nothing enabled is an error', () => {
  throwsError(disableAllKeys({ key: 'a', multi_key_status: '{"0":{"status":2}}' }), /没有可禁用/);
});

console.log('== key deletion + reindexing ==');
t('delete_key reindexes status and cursor', () => {
  const ch = {
    key: 'a\nb\nc', multi_key_polling_index: 2,
    multi_key_status: '{"0":{"status":2,"reason":"m","time":1},"2":{"status":3,"reason":"a","time":2}}',
  };
  const r = deleteKeyAt(ch, 1);
  assert.equal(r.key, 'a\nc');
  assert.equal(r.size, 2);
  assert.equal(r.pollingIndex, 1);
  const map = parseKeyStatus(r.status, 2);
  assert.equal(map[0].status, 2);
  assert.equal(map[1].status, 3);
  assert.equal(map[1].reason, 'a');
});
t('delete_key cannot remove the last key or use a bad index', () => {
  throwsError(deleteKeyAt({ key: 'a' }, 0), /最后一个/);
  throwsError(deleteKeyAt({ key: 'a\nb' }, 2), /超出范围/);
  throwsError(deleteKeyAt({ key: 'a\nb' }, 'x'), /超出范围/);
});
t('delete_disabled_keys removes auto-disabled only and resets cursor', () => {
  const ch = {
    key: 'a\nb\nc\nd', multi_key_polling_index: 3,
    multi_key_status: '{"0":{"status":3,"reason":"auto","time":1},"2":{"status":2,"reason":"manual","time":2}}',
  };
  const r = deleteDisabledKeys(ch);
  assert.equal(r.deleted, 1);
  assert.equal(r.key, 'b\nc\nd');
  assert.equal(r.pollingIndex, 0);
  const map = parseKeyStatus(r.status, 3);
  assert.equal(map[0], undefined);
  assert.equal(map[1].status, 2);
  assert.equal(map[1].reason, 'manual');
});
t('delete_disabled_keys refuses when nothing (or everything) is auto-disabled', () => {
  throwsError(deleteDisabledKeys({ key: 'a\nb' }), /没有自动禁用/);
  throwsError(deleteDisabledKeys({
    key: 'a\nb', multi_key_status: '{"0":{"status":3},"1":{"status":3}}',
  }), /最后一个/);
});

console.log('== admin view ==');
t('preview never exposes the full key', () => {
  assert.equal(previewKey(''), '');
  assert.equal(previewKey('short'), 's…');
  const long = 'sk-1234567890abcdef';
  const preview = previewKey(long);
  assert.notEqual(preview, long);
  assert.ok(preview.startsWith('sk-123'));
  assert.ok(!preview.includes('7890abcdef'));
});
t('status view paginates + filters while counts cover every key', () => {
  const keys = Array.from({ length: 60 }, (_, i) => 'sk-key-' + i + '-' + 'x'.repeat(10));
  const ch = {
    key: keys.join('\n'),
    multi_key_mode: 'polling',
    multi_key_status: JSON.stringify({
      0: { status: 2, reason: 'm', time: 1 },
      1: { status: 3, reason: 'a', time: 2 },
      2: { status: 2, reason: 'm', time: 3 },
    }),
  };
  const view = buildKeyStatusView(ch, { page: 1, pageSize: 10 });
  assert.equal(view.total, 60);
  assert.equal(view.total_pages, 6);
  assert.equal(view.keys.length, 10);
  assert.equal(view.enabled_count, 57);
  assert.equal(view.manual_disabled_count, 2);
  assert.equal(view.auto_disabled_count, 1);
  assert.equal(view.mode, 'polling');
  assert.equal(view.size, 60);
  assert.ok(!JSON.stringify(view).includes(keys[0]));
  const filtered = buildKeyStatusView(ch, { page: 1, pageSize: 1, status: 2 });
  assert.equal(filtered.total, 2);
  assert.equal(filtered.keys.length, 1);
  assert.equal(filtered.keys[0].status, 2);
  assert.equal(filtered.enabled_count, 57);
});
t('status view clamps page/page_size and tolerates no filter', () => {
  const ch = { key: 'a\nb\nc' };
  const view = buildKeyStatusView(ch, { page: 99, pageSize: 1000, status: null });
  assert.equal(view.page, 1);
  assert.equal(view.page_size, 100);
  assert.equal(view.total, 3);
});

console.log('== Cloudflare Workers bounds ==');
t('pool limits stay inside header/CPU/memory budgets', () => {
  assert.ok(MAX_CHANNEL_KEYS > 0 && MAX_CHANNEL_KEYS <= 100, String(MAX_CHANNEL_KEYS));
  assert.ok(MAX_KEY_LENGTH <= 4096, String(MAX_KEY_LENGTH));
  assert.ok(MAX_KEY_TEXT_LENGTH <= 32768, String(MAX_KEY_TEXT_LENGTH));
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
