// GAP-010 acceptance — `/v1/responses` WebSocket mode.
//   node tests/test_gap010_responses_ws.mjs
//
// Every socket here is an in-process mock and every upstream dial is injected:
// no network, no Wrangler required. The only real Worker calls are the negative
// handshake auth paths, driven through src/index.js with an in-memory D1 shim.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import worker from '../src/index.js';
import * as db from '../src/db.js';
import {
  RESPONSES_WS_TERMINAL_TYPES, buildResponsesWsCreateFrame,
  createResponsesWsSession, handleResponsesUpgrade, isResponsesWebSocketUpgrade,
  normalizeResponsesWsCreate, parseResponsesWsEvent, responsesWsErrorEvent,
} from '../src/responses_ws.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel) => readFileSync(join(here, '..', rel), 'utf8');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name}\n    ${e.stack.split('\n').slice(0, 8).join('\n    ')}`); }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const drain = async () => { for (let i = 0; i < 12; i++) await tick(); };

class MockSocket {
  constructor(name) {
    this.name = name;
    this.listeners = new Map();
    this.sent = [];
    this.closed = null;
    this.accepted = false;
  }
  accept() { this.accepted = true; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  emit(type, event = {}) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
  }
  // A pair emulates Workers' WebSocketPair: writes/events on the Worker-side
  // server socket are delivered to the browser-facing client socket.
  data(value) {
    const message = { data: typeof value === 'string' ? value : JSON.stringify(value) };
    this.peer?.emit('message', message);
    this.emit('message', message);
  }
  send(value) {
    this.sent.push(String(value));
    this.peer?.sent.push(String(value));
  }
  close(code = 1000, reason = '') {
    const first = !this.closed;
    this.closed = { code, reason };
    if (this.peer) this.peer.closed = { code, reason };
    if (first) {
      this.emit('close', { code, reason });
      this.peer?.emit('close', { code, reason });
    }
  }
  frames() { return this.sent.map((s) => JSON.parse(s)); }
}

function MockPair() {
  const client = new MockSocket('client');
  const server = new MockSocket('server');
  client.peer = server;
  server.peer = client;
  return [client, server];
}

function sessionDeps({ services, admit, connect, pair = MockPair, registry } = {}) {
  const pairResult = pair();
  const upstream = new MockSocket('upstream');
  const calls = {
    select: [], reserve: [], settle: [], release: [], logs: [], quotas: [],
    admits: [], leases: [],
  };
  const svc = services || {
    selectChannel: async (...args) => {
      calls.select.push(args);
      return { id: 7, name: 'rws', type: 1, base_url: 'https://upstream.test', model_mapping: '' };
    },
    channelKeyForRelay: async () => ({ ok: true, key: 'sk-upstream', isMulti: false, index: 0 }),
    reserveForRelay: async (...args) => { calls.reserve.push(args); return { ok: true, reserved: 100 }; },
    settleForRelay: async (...args) => { calls.settle.push(args); },
    releaseForRelay: async (...args) => { calls.release.push(args); },
    addLog: async (...args) => { calls.logs.push(args); },
    computeQuota: (args) => { calls.quotas.push(args); return { quota: 42, usage: {} }; },
    isKnownModel: () => true,
    tokenAllowsModel: () => true,
  };
  const lease = () => ({
    commit: () => calls.leases.push('commit'),
    fail: async () => { calls.leases.push('fail'); },
  });
  return {
    calls,
    pairFactory: () => pairResult,
    connectUpstream: connect || (async (url, headers, info) => {
      calls.connects = calls.connects || [];
      calls.connects.push({ url, headers, info });
      return upstream;
    }),
    makeResponse: (ws) => {
      const response = new Response(null, { status: 200 });
      response.webSocket = ws; // Node's Response has no 101/webSocket option
      return response;
    },
    registry: registry || {
      entries: [],
      register(s) { this.entries.push({ s }); },
      unregister() { this.entries = []; },
      get size() { return this.entries.length; },
      list() { return this.entries.map((e) => e.s); },
      close: () => false,
    },
    services: svc,
    admitModelRequest: admit || (async (args) => {
      calls.admits.push(args);
      return { allowed: true, lease: lease() };
    }),
    requestId: '20261128170000000000abc12345deadbeef',
    headers: {},
    token: { id: 3, name: 'rws-key', key: 'sk-client', model_limits: '' },
    user: { id: 4 },
    pricingCfg: {},
    groupCtx: { group: 'default', ratio: 1 },
    client: pairResult[0],
    server: pairResult[1],
    upstream,
  };
}

const env = () => ({ DB: {}, UPSTREAM_BASE_URL: '', JWT_SECRET: 'dev-only-insecure-secret-change-me' });
const wsRequest = (url = 'http://gw.test/v1/responses', { key, upgrade = true } = {}) => {
  const headers = {};
  if (key) headers.authorization = `Bearer ${key}`;
  if (upgrade) { headers.upgrade = 'websocket'; headers.connection = 'Upgrade'; }
  return new Request(url, { method: 'GET', headers });
};
const createEvent = (overrides = {}) => ({
  type: 'response.create', event_id: 'evt-1', stream_id: 's1',
  model: 'gpt-4o-mini', input: 'hi', ...overrides,
});
const terminalEvent = (overrides = {}) => ({
  type: 'response.completed',
  response: {
    id: 'resp-1', status: 'completed',
    usage: { input_tokens: 30, output_tokens: 20, total_tokens: 50 },
  },
  ...overrides,
});

console.log('== GAP-010 wiring + upstream parity ==');

await t('responses WebSocket suite is wired into npm test:unit', () => {
  const pkg = JSON.parse(src('package.json'));
  const unit = pkg.scripts?.['test:unit'] || '';
  assert.match(unit, /node tests\/test_gap010_responses_ws\.mjs/);
});

await t('router upgrades /v1/responses in handleV1 before the POST branch', () => {
  const index = src('src/index.js');
  assert.match(index, /import \{ handleResponsesUpgrade, isResponsesWebSocketUpgrade \} from '\.\/responses_ws\.js'/);
  const handleV1At = index.indexOf('async function handleV1(');
  assert.ok(handleV1At > 0);
  const branch = index.indexOf("if (path === '/v1/responses')", handleV1At);
  const post = index.indexOf("isResponses && request.method === 'POST'", branch);
  assert.ok(branch > handleV1At && post > branch, 'GET branch must be inside handleV1 before POST');
  const slice = index.slice(branch, post);
  assert.match(slice, /request\.method === 'GET' && isResponsesWebSocketUpgrade\(request\)/);
  assert.match(slice, /handleResponsesUpgrade\(request, env, ctx,/);
  assert.match(slice, /requestId, headers, token, user, key, pricingCfg, groupCtx/);
  assert.match(slice, /WS_UPGRADE_REQUIRED/);
});

await t('WS GET is claimed before the GAP-003 task protocol router', () => {
  const index = src('src/index.js');
  const taskRouterAt = index.indexOf('routeTaskProtocolRequest(request.clone()');
  assert.ok(taskRouterAt > 0);
  assert.match(index.slice(taskRouterAt - 1200, taskRouterAt), /isResponsesWebSocketUpgrade\(request\)/);
  assert.match(index, /if \(response\?\.webSocket\) return response;/);
});

await t('module reuses Workers primitives, not a Node websocket library', () => {
  const mod = src('src/responses_ws.js');
  assert.doesNotMatch(mod, /from ['"]ws['"]|require\(['"]ws['"]\)/);
  assert.match(mod, /pairFactory \|\| \(\(\) => new WebSocketPair\(\)\)/);
  assert.match(mod, /buildResponseStream/);
  assert.match(mod, /createRealtimeSessionRegistry/);
  assert.match(mod, /defaultConnectUpstream/);
  assert.match(mod, /convertStream/);
  assert.ok(RESPONSES_WS_TERMINAL_TYPES.has('response.completed'));
  assert.ok(RESPONSES_WS_TERMINAL_TYPES.has('response.cancelled'));
});

console.log('== handshake detection + event normalization ==');

await t('isResponsesWebSocketUpgrade requires GET Upgrade on /v1/responses', () => {
  assert.equal(isResponsesWebSocketUpgrade(wsRequest()), true);
  assert.equal(isResponsesWebSocketUpgrade(wsRequest('http://gw/v1/responses', { upgrade: false })), false);
  assert.equal(isResponsesWebSocketUpgrade(wsRequest('http://gw/v1/realtime')), false);
  assert.equal(isResponsesWebSocketUpgrade(new Request('http://gw/v1/responses', {
    method: 'POST', headers: { upgrade: 'websocket' },
  })), false);
});

await t('parse + normalize strips the WS envelope from response.create', () => {
  assert.deepEqual(parseResponsesWsEvent('{"type":"response.create"}'), {
    ok: true, event: { type: 'response.create' },
  });
  assert.equal(parseResponsesWsEvent('{broken').ok, false);
  const n = normalizeResponsesWsCreate(createEvent());
  assert.deepEqual(n.payload, { model: 'gpt-4o-mini', input: 'hi' });
  assert.equal(n.streamId, 's1');
  assert.equal(n.eventId, 'evt-1');
  const wrapped = normalizeResponsesWsCreate({
    type: 'response.create', event_id: 'e2', stream_id: 's2',
    response: { model: 'm', input: 'hi', stream_id: 's2' },
  });
  assert.deepEqual(wrapped.payload, { model: 'm', input: 'hi' });
  assert.equal(wrapped.streamId, 's2');
});

await t('upstream create frame preserves the Responses wire and stream ids', () => {
  const frame = buildResponsesWsCreateFrame(normalizeResponsesWsCreate(createEvent()), {
    model: 'gpt-4o-mini',
  });
  assert.deepEqual(frame, {
    model: 'gpt-4o-mini', input: 'hi', type: 'response.create',
    event_id: 'evt-1', stream_id: 's1',
  });
  const bridge = buildResponsesWsCreateFrame(normalizeResponsesWsCreate(createEvent()), {
    model: 'claude-3', wire: 'anthropic',
  });
  assert.equal(bridge.type, 'response.create');
  assert.equal(Array.isArray(bridge.messages), true);
});

await t('error events keep request ids and stream correlation', () => {
  const event = responsesWsErrorEvent('bad', {
    requestId: 'bad-id', code: 'invalid_event', eventId: 'evt-e', streamId: 's1',
  });
  assert.equal(event.type, 'error');
  assert.equal(event.error.code, 'invalid_event');
  assert.equal(event.stream_id, 's1');
  assert.equal(event.error.message, 'bad'); // invalid request id is not echoed
  const session = createResponsesWsSession({ model: 'm', requestId: 'r' });
  assert.match(session.id, /^rws_/);
});

console.log('== handshake auth through the real Worker (in-memory D1) ==');

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* skipped below */ }

function makeD1(sqlite) {
  const statement = (sql, args = []) => ({
    bind: (...a) => statement(sql, a),
    async first() {
      const row = sqlite.prepare(sql).get(...args);
      return row === undefined ? null : { ...row };
    },
    async all() { return { results: sqlite.prepare(sql).all(...args).map((r) => ({ ...r })) }; },
    async run() {
      const info = sqlite.prepare(sql).run(...args);
      return { meta: { changes: Number(info.changes) } };
    },
  });
  return {
    prepare: (sql) => statement(sql),
    async batch(stmts) {
      const out = [];
      sqlite.exec('BEGIN');
      try { for (const s of stmts) out.push(await s.run()); sqlite.exec('COMMIT'); }
      catch (e) { sqlite.exec('ROLLBACK'); throw e; }
      return out;
    },
  };
}

if (!DatabaseSync) {
  console.log('  SKIP - node:sqlite is unavailable');
} else {
  let DB, key;
  await t('seed a user + token from schema.sql', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(src('schema.sql'));
    DB = makeD1(sqlite);
    const user = await db.createUser(DB, { username: 'rws-tester', password_hash: 'x', quota: 10_000_000 });
    const created = await db.createToken(DB, user.id, {
      name: 'rws', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
    });
    key = created.key;
    assert.ok(key);
  });
  const call = (req) => worker.fetch(req, { DB, JWT_SECRET: 'dev-only-insecure-secret-change-me', UPSTREAM_BASE_URL: '' },
    { waitUntil() {}, passThroughOnException() {} });

  await t('upgrade without a key is rejected before a socket is created', async () => {
    const r = await call(wsRequest());
    assert.equal(r.status, 401);
    assert.match((await r.text()).toLowerCase(), /key/);
  });

  await t('upgrade with a wrong key is rejected', async () => {
    const r = await call(wsRequest('http://gw.test/v1/responses', { key: 'sk-wrong' }));
    assert.equal(r.status, 401);
  });

  await t('authenticated GET without Upgrade returns 426', async () => {
    const r = await call(wsRequest('http://gw.test/v1/responses', { key, upgrade: false }));
    assert.equal(r.status, 426);
    assert.match((await r.text()).toLowerCase(), /upgrade/);
  });
}

console.log('== full mock-channel sessions ==');

await t('no channel is selected until the first response.create', async () => {
  const deps = sessionDeps();
  await handleResponsesUpgrade(wsRequest(), env(), {}, deps);
  assert.equal(deps.server.accepted, true);
  assert.equal(deps.calls.select.length, 0);
  assert.equal(deps.calls.connects?.length || 0, 0);
  assert.equal(deps.calls.admits.length, 0);
  deps.client.data(createEvent());
  await drain();
  assert.equal(deps.calls.select.length, 1);
  assert.equal(deps.calls.admits.length, 1);
  assert.equal(deps.calls.connects.length, 1);
  assert.equal(deps.calls.connects[0].url, 'wss://upstream.test/v1/responses');
  assert.equal(deps.calls.connects[0].headers.get('authorization'), 'Bearer sk-upstream');
});

await t('create + terminal frames relay Responses events and bill once', async () => {
  const deps = sessionDeps();
  deps.registry = { register() {}, unregister() {}, get size() { return 0; }, list: () => [], close: () => false };
  await handleResponsesUpgrade(wsRequest(), env(), {}, deps);
  deps.client.data(createEvent());
  await drain();
  assert.equal(deps.upstream.frames()[0].stream_id, 's1');
  deps.upstream.data({ type: 'response.output_text.delta', delta: 'he', item_id: 'msg_1' });
  deps.upstream.data(terminalEvent());
  await drain();
  assert.deepEqual(deps.server.frames().map((f) => f.type), [
    'response.output_text.delta', 'response.completed',
  ]);
  assert.equal(deps.calls.quotas.length, 1);
  assert.equal(deps.calls.quotas[0].usage.prompt_tokens, 30);
  assert.equal(deps.calls.quotas[0].usage.completion_tokens, 20);
  assert.equal(deps.calls.logs.length, 1);
  assert.match(deps.calls.logs[0][1].content, /responses-ws/);
  assert.equal(deps.calls.settle.length, 1);
  assert.deepEqual(deps.calls.leases, ['commit']);
});

await t('a second create reuses the pinned upstream socket and bills again', async () => {
  const deps = sessionDeps();
  deps.registry = { register() {}, unregister() {}, get size() { return 0; }, list: () => [], close: () => false };
  await handleResponsesUpgrade(wsRequest(), env(), {}, deps);
  for (const streamId of ['bt1', 'bt2']) {
    deps.client.data(createEvent({ event_id: 'evt-' + streamId, stream_id: streamId }));
    await drain();
    deps.upstream.data({
      type: 'response.output_text.delta', delta: 'he', stream_id: streamId,
    });
    deps.upstream.data(terminalEvent({ response: {
      id: 'resp-' + streamId, status: 'completed',
      usage: { input_tokens: 30, output_tokens: 20, total_tokens: 50 },
    }, stream_id: streamId }));
    await drain();
  }
  assert.equal(deps.calls.connects.length, 1, 'one upstream socket per connection');
  assert.equal(deps.calls.admits.length, 2, 'one rate-limit admission per create');
  assert.equal(deps.calls.settle.length, 2);
  const wsLogs = deps.calls.logs.filter((l) => String(l[1].content).includes('responses-ws'));
  assert.ok(wsLogs.length >= 2, 'consume logs record the websocket protocol');
});

await t('disconnect before a terminal event bills accumulated usage and closes both sockets', async () => {
  const deps = sessionDeps();
  const registry = { entries: [], register(s) { this.entries.push({ s }); }, unregister() { this.entries = []; },
    get size() { return this.entries.length; }, list() { return this.entries.map((e) => e.s); }, close: () => false };
  deps.registry = registry;
  await handleResponsesUpgrade(wsRequest(), env(), {}, deps);
  deps.client.data(createEvent());
  await drain();
  deps.upstream.data({ type: 'response.output_text.delta', delta: 'delivered text' });
  await drain();
  deps.upstream.close(1006, 'upstream gone');
  const session = registry.list()[0];
  const result = await (session ? session.finished : Promise.resolve(null));
  await drain();
  assert.equal(deps.calls.release.length, 0);
  assert.equal(deps.calls.settle.length, 1);
  assert.equal(deps.calls.logs.length, 1);
  assert.deepEqual(deps.calls.leases, ['commit']);
  assert.equal(deps.upstream.closed?.code, 1000);
  assert.equal(result.reason, 'upstream_closed');
});

await t('disconnect with no delivered frames still bills the estimated prompt', async () => {
  const deps = sessionDeps();
  deps.registry = { register() {}, unregister() {}, get size() { return 0; }, list: () => [], close: () => false };
  await handleResponsesUpgrade(wsRequest(), env(), {}, deps);
  deps.client.data(createEvent());
  await drain();
  deps.upstream.close(1006, 'gone before generation');
  await drain();
  assert.equal(deps.calls.release.length, 0);
  assert.equal(deps.calls.settle.length, 1);
  assert.equal(deps.calls.logs.length, 1);
  assert.deepEqual(deps.calls.leases, ['commit']);
});

await t('rate-limited create sends an error event and does not select a channel', async () => {
  let n = 0;
  const deps = sessionDeps({ admit: async () => {
    n++;
    return n === 1
      ? { allowed: false, reason: 'total', limits: { total: 1 }, config: { duration_minutes: 1 } }
      : { allowed: true, lease: { commit() {}, fail: async () => {} } };
  } });
  deps.registry = { register() {}, unregister() {}, get size() { return 0; }, list: () => [], close: () => false };
  await handleResponsesUpgrade(wsRequest(), env(), {}, deps);
  deps.client.data(createEvent());
  await drain();
  assert.equal(deps.server.frames()[0].type, 'error');
  assert.equal(deps.server.frames()[0].error.code, 'rate_limit_exceeded');
  assert.equal(deps.calls.select.length, 0);
  deps.client.data(createEvent({ stream_id: 's2', event_id: 'evt-2' }));
  await drain();
  assert.equal(deps.calls.select.length, 1);
});

await t('creating a second model on the same socket is rejected', async () => {
  const deps = sessionDeps();
  deps.registry = { register() {}, unregister() {}, get size() { return 0; }, list: () => [], close: () => false };
  await handleResponsesUpgrade(wsRequest(), env(), {}, deps);
  deps.client.data(createEvent());
  await drain();
  deps.upstream.data(terminalEvent());
  await drain();
  deps.client.data(createEvent({ model: 'other-model' }));
  await drain();
  const errors = deps.server.frames().filter((f) => f.type === 'error');
  assert.equal(errors.length, 1);
  assert.match(errors[0].error.message, /locked to model/);
  assert.equal(deps.calls.admits.length, 1);
});

await t('response.cancel is forwarded to the pinned upstream socket', async () => {
  const deps = sessionDeps();
  deps.registry = { register() {}, unregister() {}, get size() { return 0; }, list: () => [], close: () => false };
  await handleResponsesUpgrade(wsRequest(), env(), {}, deps);
  deps.client.data(createEvent());
  await drain();
  deps.client.data({ type: 'response.cancel', event_id: 'evt-c', response_id: 'resp-1' });
  await drain();
  assert.deepEqual(deps.upstream.frames().map((f) => f.type), ['response.create', 'response.cancel']);
});

await t('malformed client frames are answered with an error event', async () => {
  const deps = sessionDeps();
  deps.registry = { register() {}, unregister() {}, get size() { return 0; }, list: () => [], close: () => false };
  await handleResponsesUpgrade(wsRequest(), env(), {}, deps);
  deps.client.data('{broken');
  await drain();
  assert.equal(deps.server.frames()[0].type, 'error');
  assert.equal(deps.server.frames()[0].error.code, 'invalid_event');
  assert.equal(deps.calls.select.length, 0);
});

await t('registry close (channel disabled) tears down both sockets', async () => {
  const deps = sessionDeps();
  let closeHook;
  deps.registry = { register(s, hook) { this.s = s; closeHook = hook; }, unregister() {},
    get size() { return 1; }, list() { return [this.s]; }, close: () => false };
  await handleResponsesUpgrade(wsRequest(), env(), {}, deps);
  closeHook('channel disabled');
  await drain();
  assert.equal(deps.server.closed?.code, 1008);
});

await t('offline echo builds Responses frames and bills without an upstream', async () => {
  const deps = sessionDeps({ connect: async () => ({}) });
  deps.registry = { register() {}, unregister() {}, get size() { return 0; }, list: () => [], close: () => false };
  deps.services.selectChannel = async () => ({ id: 0, name: 'direct', type: 1, base_url: '', model_mapping: '' });
  await handleResponsesUpgrade(wsRequest(), env(), {}, deps);
  deps.client.data(createEvent());
  await drain();
  assert.equal(deps.calls.connects?.length || 0, 0);
  const types = deps.server.frames().map((f) => f.type);
  assert.ok(types.includes('response.output_text.delta'), types.join(','));
  assert.ok(types.includes('response.completed'), types.join(','));
  assert.ok(!types.includes('[DONE]'));
  assert.equal(deps.calls.settle.length, 1);
});

await t('cross-wire channels reuse convertStream for upstream event conversion', async () => {
  const deps = sessionDeps();
  deps.registry = { register() {}, unregister() {}, get size() { return 0; }, list: () => [], close: () => false };
  deps.services.selectChannel = async () => ({
    id: 9, name: 'claude', type: 14, base_url: 'https://upstream.test', model_mapping: '',
  });
  await handleResponsesUpgrade(wsRequest(), env(), {}, deps);
  deps.client.data(createEvent({ model: 'claude-3-haiku' }));
  await drain();
  assert.equal(deps.upstream.frames()[0].type, 'response.create');
  assert.ok(Array.isArray(deps.upstream.frames()[0].messages));
  deps.upstream.data({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'abc' } });
  deps.upstream.data({ type: 'message_stop' });
  await drain();
  const types = deps.server.frames().map((f) => f.type);
  assert.ok(types.includes('response.output_text.delta'), types.join(','));
  assert.ok(types.includes('response.completed'), types.join(','));
});

console.log(`\nGAP-010 unit suite: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
