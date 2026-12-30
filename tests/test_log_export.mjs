// Unit tests for src/log_export.js + src/request_id.js (iteration 26).
// Pure logic only — no Worker runtime, no D1, no network.
// `node tests/test_log_export.mjs`.
import assert from 'node:assert/strict';
import { DEFAULT_MAX_RANGE_DAYS } from '../src/log_query.js';
import {
  NDJSON_CONTENT_TYPE, EXPORT_PAGE_SIZE, MAX_EXPORT_ROWS,
  parseMaxRangeDays, resolveExportRange, exportAllowed, normalizeLogFilters,
  exportLine, exportTrailer, nextPageCursor,
} from '../src/log_export.js';
import {
  REQUEST_ID_HEADER, newRequestId, timestamp14, isValidRequestId,
  upstreamRequestIdFromHeaders, withRequestId, messageWithRequestId, relayRequestId,
} from '../src/request_id.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const DAY = 86400;
const NOW = 1_800_000_000;

console.log('== parseMaxRangeDays (upstream LogSetting.MaxRangeDays) ==');
t('default when unset', () => assert.equal(parseMaxRangeDays(undefined), DEFAULT_MAX_RANGE_DAYS));
t('valid value kept', () => assert.equal(parseMaxRangeDays('30'), 30));
t('zero rejected', () => assert.equal(parseMaxRangeDays(0), DEFAULT_MAX_RANGE_DAYS));
t('negative rejected', () => assert.equal(parseMaxRangeDays(-7), DEFAULT_MAX_RANGE_DAYS));
t('over 3650 rejected', () => assert.equal(parseMaxRangeDays(3651), DEFAULT_MAX_RANGE_DAYS));
t('garbage rejected', () => assert.equal(parseMaxRangeDays('forever'), DEFAULT_MAX_RANGE_DAYS));
t('fraction truncated', () => assert.equal(parseMaxRangeDays(12.9), 12));
t('explicit fallback used', () => assert.equal(parseMaxRangeDays('nope', 90), 90));

console.log('== resolveExportRange (limitLogTimeRange, always enforced) ==');
t('no args -> rolling max window ending now', () => {
  const r = resolveExportRange({ now: NOW });
  assert.equal(r.error, undefined);
  assert.equal(r.end, 0);
  assert.equal(r.start, NOW - DEFAULT_MAX_RANGE_DAYS * DAY);
});
t('explicit end capped at now', () => {
  const r = resolveExportRange({ start: NOW - 100, end: NOW + 9999, now: NOW });
  assert.equal(r.error, undefined);
  assert.equal(r.start, NOW - 100);
});
t('range beyond max rejected with day count', () => {
  const r = resolveExportRange({ start: NOW - 400 * DAY, end: NOW, now: NOW });
  assert.match(r.error, /365/);
});
t('admin-style huge range still bounded', () => {
  const r = resolveExportRange({ start: 1, end: NOW, now: NOW, maxRangeDays: 30 });
  assert.match(r.error, /30/);
});
t('maxRangeDays=30 allows 20 days', () => {
  const r = resolveExportRange({ start: NOW - 20 * DAY, end: NOW, now: NOW, maxRangeDays: 30 });
  assert.equal(r.error, undefined);
  assert.equal(r.start, NOW - 20 * DAY);
});

console.log('== exportAllowed (UserExportEnabled) ==');
t('admin always allowed', () => assert.equal(exportAllowed({ role: 10, userExportEnabled: false }), true));
t('root always allowed', () => assert.equal(exportAllowed({ role: 100, userExportEnabled: false }), true));
t('user needs the setting', () => assert.equal(exportAllowed({ role: 1, userExportEnabled: true }), true));
t('user blocked when disabled', () => assert.equal(exportAllowed({ role: 1, userExportEnabled: false }), false));

console.log('== normalizeLogFilters ==');
t('empty input -> no filters', () => assert.deepEqual(normalizeLogFilters(), {}));
t('strings trimmed and empties dropped', () =>
  assert.deepEqual(normalizeLogFilters({ model_name: '  gpt-4o ', token_name: '' }), { model_name: 'gpt-4o' }));
t('positive ints kept, junk dropped', () =>
  assert.deepEqual(normalizeLogFilters({ type: '2', user_id: '3', channel: 0 }), { type: 2, user_id: 3 }));
t('negative/NaN ints dropped', () =>
  assert.deepEqual(normalizeLogFilters({ type: -1, user_id: 'x', channel: null }), {}));
t('request_id kept (exact lookup)', () =>
  assert.equal(normalizeLogFilters({ request_id: ' 20251118083601abc ' }).request_id, '20251118083601abc'));
t('over-long values truncated', () => {
  const f = normalizeLogFilters({ model_name: 'm'.repeat(500), request_id: 'r'.repeat(200) });
  assert.equal(f.model_name.length, 200);
  assert.equal(f.request_id.length, 64);
});
t('unknown keys dropped', () => assert.deepEqual(normalizeLogFilters({ nope: 'x' }), {}));

console.log('== exportLine (upstream Log JSON per line) ==');
t('one newline-terminated JSON object', () => {
  const line = exportLine({ id: 7, user_id: 1, username: 'admin', token_id: 3, token_name: 'k', model_name: 'gpt-4o', type: 2, content: 'hi', quota: 12, prompt_tokens: 1, completion_tokens: 2, created_at: 111, group_name: 'default', channel_id: 4, request_id: 'rid' });
  assert.ok(line.endsWith('\n'));
  assert.equal(line.indexOf('\n'), line.length - 1);
  const row = JSON.parse(line);
  assert.equal(row.id, 7);
  assert.equal(row.channel, 4);
  assert.equal(row.request_id, 'rid');
  assert.equal(row.username, 'admin');
});
t('missing/negative channel -> 0', () => {
  const row = JSON.parse(exportLine({ id: 1, channel_id: -5 }));
  assert.equal(row.channel, 0);
  assert.equal(row.channel_id, 0);
});
t('token_id null preserved', () => {
  assert.equal(JSON.parse(exportLine({ id: 1, token_id: null })).token_id, null);
});
t('content newlines are escaped (no broken NDJSON)', () => {
  const line = exportLine({ id: 1, content: 'a\nb' });
  assert.equal(line.split('\n').length, 2);
  assert.equal(JSON.parse(line).content, 'a\nb');
});
t('request_id truncated to column width', () => {
  assert.equal(JSON.parse(exportLine({ id: 1, request_id: 'x'.repeat(100) })).request_id.length, 64);
});

console.log('== exportTrailer ==');
t('success trailer carries count', () => {
  const trailer = JSON.parse(exportTrailer({ count: 12 }));
  assert.deepEqual(trailer, { success: true, message: '', data: { count: 12, truncated: false } });
});
t('truncation is reported', () => {
  const trailer = JSON.parse(exportTrailer({ count: MAX_EXPORT_ROWS, truncated: true }));
  assert.equal(trailer.data.truncated, true);
  assert.equal(trailer.data.count, MAX_EXPORT_ROWS);
});
t('mid-stream failure reported as success:false', () => {
  const trailer = JSON.parse(exportTrailer({ count: 3, error: 'boom' }));
  assert.equal(trailer.success, false);
  assert.equal(trailer.message, 'boom');
});
t('negative count clamps to 0', () => assert.equal(JSON.parse(exportTrailer({ count: -4 })).data.count, 0));

console.log('== nextPageCursor (keyset paging) ==');
t('empty page -> 0', () => assert.equal(nextPageCursor([], 0), 0));
t('returns tail id', () => assert.equal(nextPageCursor([{ id: 9 }, { id: 4 }], 9), 4));
t('missing id -> 0', () => assert.equal(nextPageCursor([{ id: 'x' }], 9), 0));
t('page size constant matches budget divisor', () =>
  assert.equal(EXPORT_PAGE_SIZE, 1000));
t('ndjson content type', () => assert.match(NDJSON_CONTENT_TYPE, /^application\/x-ndjson/));

console.log('== request id ==');
t('format is 14 timestamp + 9 sub-second + 8 prefix + 8 random', () => {
  const id = newRequestId(Date.UTC(2025, 10, 18, 8, 36, 1, 123));
  assert.equal(id.length, 39);
  assert.match(id, /^20251118083601[0-9]{9}[0-9a-f]{8}[0-9a-f]{8}$/);
});
t('timestamp14 is UTC', () => {
  assert.equal(timestamp14(Date.UTC(2025, 0, 2, 3, 4, 5)), '20250102030405');
});
t('ids are unique under load', () => {
  const seen = new Set();
  for (let i = 0; i < 2000; i++) seen.add(newRequestId());
  assert.equal(seen.size, 2000);
});
t('isValidRequestId bounds', () => {
  assert.equal(isValidRequestId(newRequestId()), true);
  assert.equal(isValidRequestId('short'), false);
  assert.equal(isValidRequestId(''), false);
  assert.equal(isValidRequestId('a'.repeat(65)), false);
});

console.log('== upstream request id extraction ==');
t('prefers x-oneapi-request-id', () => {
  const h = new Headers({ 'x-oneapi-request-id': 'up-1', 'x-request-id': 'up-2' });
  assert.equal(upstreamRequestIdFromHeaders(h), 'up-1');
});
t('falls back to x-request-id', () => {
  assert.equal(upstreamRequestIdFromHeaders(new Headers({ 'x-request-id': 'req-abc' })), 'req-abc');
});
t('missing -> empty', () => assert.equal(upstreamRequestIdFromHeaders(new Headers()), ''));
t('control characters rejected', () => {
  // Headers itself rejects CR/LF, so model a hostile provider with a stub.
  const stub = { get: (n) => (n === 'x-request-id' ? 'bad\nvalue' : null) };
  assert.equal(upstreamRequestIdFromHeaders(stub), '');
});
t('over-long id truncated', () => {
  const v = upstreamRequestIdFromHeaders(new Headers({ 'x-request-id': 'x'.repeat(500) }));
  assert.equal(v.length, 128);
});
t('null headers tolerated', () => assert.equal(upstreamRequestIdFromHeaders(null), ''));

console.log('== withRequestId (response decoration) ==');
await ta('adds the header and keeps status', async () => {
  const res = withRequestId(new Response('body', { status: 201 }), 'rid-123');
  assert.equal(res.status, 201);
  assert.equal(res.headers.get(REQUEST_ID_HEADER), 'rid-123');
  assert.equal(await res.text(), 'body');
});
await ta('does not overwrite a provider id', async () => {
  const res = withRequestId(
    new Response('x', { headers: { [REQUEST_ID_HEADER]: 'provider' } }), 'ours');
  assert.equal(res.headers.get(REQUEST_ID_HEADER), 'provider');
});
await ta('streaming body stays readable', async () => {
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('a')); c.enqueue(new TextEncoder().encode('b')); c.close(); },
  });
  const res = withRequestId(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), 'rid');
  assert.equal(await res.text(), 'ab');
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
});
await ta('null response returned as-is', async () => {
  assert.equal(withRequestId(null, 'rid'), null);
});

// Iteration 38: the correlation id must also be readable from the error *body*
// (upstream common.MessageWithRequestId), because SDKs surface the parsed body
// and drop unknown headers.
console.log('== messageWithRequestId (upstream common/utils.go) ==');
t('appends the upstream suffix verbatim', () => {
  const rid = newRequestId();
  assert.equal(messageWithRequestId('insufficient quota', rid), `insufficient quota (request id: ${rid})`);
});
t('no id -> message untouched', () => {
  assert.equal(messageWithRequestId('boom', ''), 'boom');
  assert.equal(messageWithRequestId('boom', undefined), 'boom');
});
t('ids that are not ours are refused', () => {
  // A provider id (or a forged value) must never be quoted back to the client
  // as if it were our support handle.
  assert.equal(messageWithRequestId('boom', 'req-abc'), 'boom');
  assert.equal(messageWithRequestId('boom', 'a'.repeat(65)), 'boom');
  assert.equal(messageWithRequestId('boom', 'bad\nvalue'), 'boom');
});
t('idempotent under repeated wrapping', () => {
  const rid = newRequestId();
  const once = messageWithRequestId('boom', rid);
  assert.equal(messageWithRequestId(once, rid), once);
});
t('non-string messages coerced', () => {
  assert.equal(messageWithRequestId(undefined, ''), '');
  assert.match(messageWithRequestId(42, newRequestId()), /^42 \(request id: [0-9a-f]{39}\)$/);
});

console.log('== relayRequestId (body id resolution) ==');
t('reads the id the relay attached to the header bag', () => {
  const rid = newRequestId();
  assert.equal(relayRequestId({ [REQUEST_ID_HEADER]: rid }), rid);
});
t('missing / malformed ids yield empty', () => {
  assert.equal(relayRequestId({}), '');
  assert.equal(relayRequestId(undefined), '');
  assert.equal(relayRequestId(null), '');
  assert.equal(relayRequestId({ [REQUEST_ID_HEADER]: 'upstream-id-1' }), '');
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
