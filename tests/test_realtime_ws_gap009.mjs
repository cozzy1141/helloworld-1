// GAP-009 acceptance — `/v1/realtime` WebSocket relay.
//   node tests/test_realtime_ws_gap009.mjs
//
// Every socket here is an in-process mock and every upstream dial is injected:
// no real realtime upstream, no network, no Wrangler required. The only real
// Worker call is the negative handshake auth path (missing / wrong key), driven
// through src/index.js with an in-memory D1 shim.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import worker from '../src/index.js';
import * as db from '../src/db.js';
import {
  CLIENT_EVENT_TYPES, SERVER_EVENT_TYPES, EVENT_ALIASES,
  createRealtimeSessionRegistry, createSession, countRealtimeTokens,
  handleRealtimeUpgrade, isWebSocketUpgrade, mapClientEvent, mapServerEvent,
  parseRealtimeEvent, realtimeErrorEvent, sessionCreatedEvent,
} from '../src/realtime_ws.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel) => readFileSync(join(here, '..', rel), 'utf8');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name}\n    ${e.stack.split('\n').slice(0, 8).join('\n    ')}`); }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const drain = async () => { for (let i = 0; i < 8; i++) await tick(); };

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
  // Linked-pair semantics mirroring Workers' WebSocketPair: events/writes on
  // the Worker-side server socket are delivered to the browser-facing
  // client socket (and test-driven client frames reach the server socket).
  data(value) {
    const message = { data: typeof value === 'string' ? value : JSON.stringify(value) };
    this.peer?.emit('message', message);
    this.emit('message', message);
  }
  send(value) { this.sent.push(String(value)); this.peer?.sent.push(String(value)); }
  close(code = 1000, reason = '') {
    const first = !this.closed;
    if (!first) return; // first close wins, like a real socket
    this.closed = { code, reason };
    if (this.peer && !this.peer.closed) this.peer.closed = { code, reason };
    this.emit('close', { code, reason });
    this.peer?.emit('close', { code, reason });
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

function mockServices(overrides = {}) {
  const calls = {
    select: [], reserve: [], settle: [], release: [], logs: [], quotas: [],
  };
  const services = {
    selectChannel: async (...args) => { calls.select.push(args); return {
      id: 7, name: 'rt', type: 1, base_url: 'https://upstream.test', model_mapping: '',
    }; },
    channelKeyForRelay: async () => ({ ok: true, key: 'sk-upstream', isMulti: false, index: 0 }),
    reserveForRelay: async (...args) => { calls.reserve.push(args); return { ok: true, reserved: 100 }; },
    settleForRelay: async (...args) => { calls.settle.push(args); },
    releaseForRelay: async (...args) => { calls.release.push(args); },
    addLog: async (...args) => { calls.logs.push(args); },
    computeQuota: (args) => { calls.quotas.push(args); return { quota: 42, usage: {} }; },
    isKnownModel: () => true,
    tokenAllowsModel: () => true,
    ...overrides,
  };
  return { services, calls };
}

function sessionEnv(overrides = {}) {
  const env = {
    DB: {}, UPSTREAM_BASE_URL: '', JWT_SECRET: 'dev-only-insecure-secret-change-me',
    ...overrides,
  };
  return env;
}

function sessionDeps({ registry, services, connect, pair = MockPair } = {}) {
  const pairResult = pair();
  const upstream = new MockSocket('upstream');
  const connects = [];
  return {
    pairFactory: () => pairResult,
    connectUpstream: connect || (async (url, headers, info) => {
      connects.push({ url, headers, info });
      return upstream;
    }),
    makeResponse: (ws) => {
      const response = new Response(null, { status: 200 });
      response.webSocket = ws; // Node's Response has no 101/webSocket option
      return response;
    },
    registry: registry || createRealtimeSessionRegistry(),
    services: services || mockServices().services,
    requestId: '20261128050000000000abc12345deadbeef',
    headers: {},
    token: { id: 3, name: 'rt-key', key: 'sk-client', model_limits: '' },
    user: { id: 4 },
    pricingCfg: {},
    groupCtx: { group: 'default', ratio: 1 },
    client: pairResult[0],
    server: pairResult[1],
    upstream,
    connects,
  };
}

const request = (url, { key, upgrade = false } = {}) => {
  const headers = {};
  if (key) headers.authorization = `Bearer ${key}`;
  if (upgrade) { headers.upgrade = 'websocket'; headers.connection = 'Upgrade'; }
  return new Request(url, { method: 'GET', headers });
};

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* skipped below */ }

console.log('== GAP-009 wiring + upstream parity ==');

await t('router upgrades only /v1/realtime and reuses handleV1 auth', () => {
  const index = src('src/index.js');
  assert.match(index, /import \{ handleRealtimeUpgrade, isWebSocketUpgrade \} from '\.\/realtime_ws\.js'/);
  const handleV1At = index.indexOf('async function handleV1(');
  const branch = index.indexOf("path === '/v1/realtime'");
  assert.ok(handleV1At > 0 && branch > handleV1At, 'no /v1/realtime branch in handleV1');
  const nextBranch = index.indexOf("path === '/v1/models' && request.method === 'GET'", branch);
  assert.ok(nextBranch > branch, 'realtime branch must precede the other /v1 handlers');
  assert.match(index.slice(branch, nextBranch), /handleRealtimeUpgrade\(request, env, ctx,/);
  assert.match(index.slice(branch, nextBranch), /requestId, headers, token, user, key, pricingCfg, groupCtx/);
  assert.match(index, /if \(response\?\.webSocket\) return response;/);
});

await t('no Node-only websocket library is introduced', () => {
  const index = src('src/index.js');
  const mod = src('src/realtime_ws.js');
  assert.doesNotMatch(mod, /from ['"]ws['"]|require\(['"]ws['"]\)/);
  assert.doesNotMatch(index, /from ['"]ws['"]/);
  assert.match(mod, /new WebSocketPair\(\)/);
  assert.match(mod, /\.webSocket\.accept\(\)/);
});

await t('event-type tables mirror upstream relaykit/dto/realtime.go', () => {
  for (const type of ['session.update', 'conversation.item.create', 'response.create', 'input_audio_buffer.append', 'error']) {
    assert.ok(CLIENT_EVENT_TYPES.has(type), type);
  }
  for (const type of ['session.created', 'session.updated', 'response.done', 'response.audio.delta',
    'response.audio_transcript.delta', 'response.function_call_arguments.delta', 'error']) {
    assert.ok(SERVER_EVENT_TYPES.has(type), type);
  }
  assert.equal(EVENT_ALIASES['response.completed'], 'response.done');
});

console.log('== handshake detection + event mapping ==');

await t('isWebSocketUpgrade requires GET and Upgrade: websocket', () => {
  assert.equal(isWebSocketUpgrade(request('http://gw/v1/realtime', { upgrade: true })), true);
  assert.equal(isWebSocketUpgrade(request('http://gw/v1/realtime')), false);
  assert.equal(isWebSocketUpgrade(new Request('http://gw/v1/realtime', {
    method: 'POST', headers: { upgrade: 'websocket' },
  })), false);
});

await t('parseRealtimeEvent handles text, binary and malformed frames', () => {
  assert.deepEqual(parseRealtimeEvent('{"type":"response.create"}'), { ok: true, event: { type: 'response.create' } });
  const bytes = new TextEncoder().encode('{"type":"session.update"}');
  assert.equal(parseRealtimeEvent(bytes).event.type, 'session.update');
  assert.equal(parseRealtimeEvent('not-json').ok, false);
  assert.equal(parseRealtimeEvent('{"foo":1}').ok, false);
  assert.equal(parseRealtimeEvent('[]').ok, false);
});

await t('session.update installs tools, model and audio formats into session state', () => {
  const session = createSession({ model: 'gpt-4o-realtime-preview', requestId: 'req-1' });
  const mapped = mapClientEvent({
    type: 'session.update',
    session: {
      model: 'gpt-4o-realtime-preview', input_audio_format: 'g711_ulaw',
      output_audio_format: 'g711_ulaw', instructions: 'be brief',
      tools: [{ type: 'function', name: 'weather' }],
    },
  }, session);
  assert.equal(mapped.type, 'session.update');
  assert.equal(session.config.input_audio_format, 'g711_ulaw');
  assert.equal(session.config.instructions, 'be brief');
  assert.equal(session.tools.length, 1);
  assert.match(session.id, /^sess_/);
  assert.match(sessionCreatedEvent(session).session.id, /^sess_/);
});

await t('client aliases are canonicalised before forwarding', () => {
  const session = createSession();
  assert.equal(mapClientEvent({ type: 'audio.append', audio: 'AAAA' }, session).type, 'input_audio_buffer.append');
  assert.equal(mapClientEvent({ type: 'session.config', session: { voice: 'alloy' } }, session).type, 'session.update');
  assert.equal(session.config.voice, 'alloy');
});

await t('server session events update state and response.done yields usage', () => {
  const session = createSession();
  const created = mapServerEvent({
    type: 'session.created',
    session: { id: 'sess-upstream', model: 'gpt-4o-realtime', input_audio_format: 'pcm16', output_audio_format: 'pcm16', tools: [] },
  }, session);
  assert.equal(session.id, 'sess-upstream');
  assert.equal(session.model, 'gpt-4o-realtime');
  const done = mapServerEvent({
    type: 'response.done', event_id: 'evt-1',
    response: {
      usage: {
        total_tokens: 90, input_tokens: 30, output_tokens: 60,
        input_token_details: { text_tokens: 10, audio_tokens: 15, cached_tokens: 5 },
        output_token_details: { text_tokens: 20, audio_tokens: 40 },
      },
    },
  }, session);
  assert.equal(created.event.type, 'session.created');
  assert.equal(done.type, 'response.done');
  assert.deepEqual(done.usage, {
    total: 90, input: 30, output: 60, inputText: 10, inputAudio: 15,
    inputCached: 5, outputText: 20, outputAudio: 40,
  });
});

await t('error events are mapped into session error state and error envelopes carry request ids', () => {
  const session = createSession();
  mapServerEvent({ type: 'error', error: { message: 'upstream boom' } }, session);
  assert.equal(session.error, 'upstream boom');
  const envelope = realtimeErrorEvent('bad key', { requestId: 'req-42', code: 'upstream_http_401' });
  assert.equal(envelope.type, 'error');
  assert.equal(envelope.error.code, 'upstream_http_401');
  assert.equal(envelope.error.message, 'bad key'); // invalid id is not reflected
});

await t('token counting follows upstream CountTokenRealtime event types', () => {
  const session = createSession();
  const sessionTokens = countRealtimeTokens({ type: 'session.update', session: { instructions: 'abcdabcd' } }, session);
  assert.equal(sessionTokens.text, 2);
  const transcript = countRealtimeTokens({ type: 'response.audio_transcript.delta', delta: 'abcdefgh' }, session);
  assert.equal(transcript.text, 2);
  const audio = countRealtimeTokens({ type: 'input_audio_buffer.append', audio: 'A'.repeat(9600) }, session);
  assert.ok(audio.audio > 0, 'pcm16 input audio must produce tokens');
  assert.equal(countRealtimeTokens({ type: 'response.created' }, session).audio, 0);
});

console.log('== handshake auth through the real Worker (in-memory D1) ==');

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
    const user = await db.createUser(DB, { username: 'rt-tester', password_hash: 'x', quota: 10_000_000 });
    const created = await db.createToken(DB, user.id, {
      name: 'rt', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
    });
    key = created.key;
    assert.ok(key);
  });
  const env = { DB, JWT_SECRET: 'dev-only-insecure-secret-change-me', UPSTREAM_BASE_URL: '' };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const call = (req) => worker.fetch(req, env, ctx);

  await t('WS upgrade without a key is rejected before any socket is created', async () => {
    const r = await call(request('http://gw.test/v1/realtime?model=gpt-4o-realtime', { upgrade: true }));
    assert.equal(r.status, 401);
    assert.match((await r.text()).toLowerCase(), /key/);
  });

  await t('WS upgrade with a wrong key is rejected', async () => {
    const r = await call(request('http://gw.test/v1/realtime?model=gpt-4o-realtime', {
      key: 'sk-wrong', upgrade: true,
    }));
    assert.equal(r.status, 401);
  });

  await t('authenticated GET without Upgrade returns 426, not a silent 404', async () => {
    const r = await call(request('http://gw.test/v1/realtime?model=gpt-4o-realtime', { key }));
    assert.equal(r.status, 426);
    assert.match((await r.text()).toLowerCase(), /upgrade/);
  });
}

console.log('== full mock-channel session ==');

await t('handshake dials an OpenAI-compatible upstream with bearer auth', async () => {
  const { services } = mockServices();
  const deps = sessionDeps({ services });
  const res = await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime'), sessionEnv(), {}, deps
  );
  assert.equal(res.webSocket, deps.client);
  assert.equal(deps.server.accepted, true);
  assert.equal(deps.connects.length, 1);
  assert.equal(deps.connects[0].url, 'wss://upstream.test/v1/realtime?model=gpt-4o-realtime');
  assert.equal(deps.connects[0].headers.get('authorization'), 'Bearer sk-upstream');
  assert.equal(deps.registry.size, 1);
});

await t('client events are mapped and forwarded; server events reach the client', async () => {
  const { services } = mockServices();
  const registry = createRealtimeSessionRegistry();
  const deps = sessionDeps({ services, registry });
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime-preview'), sessionEnv(), {}, deps
  );
  assert.equal(deps.connects[0].headers.get('openai-beta'), 'realtime=v1');

  deps.client.data({ type: 'session.update', session: {
    input_audio_format: 'g711_ulaw', tools: [{ type: 'function', name: 'lookup' }],
  } });
  deps.client.data({ type: 'audio.append', audio: 'A'.repeat(9600) });
  await drain();
  assert.deepEqual(deps.upstream.frames().map((f) => f.type), ['session.update', 'input_audio_buffer.append']);

  deps.upstream.data({ type: 'session.created', session: {
    id: 'sess-up', model: 'gpt-4o-realtime-preview', output_audio_format: 'g711_ulaw',
  } });
  deps.upstream.data({ type: 'response.audio.delta', delta: 'A'.repeat(9600), event_id: 'evt-a' });
  await drain();
  assert.deepEqual(deps.server.frames().map((f) => f.type), ['session.created', 'response.audio.delta']);
  assert.equal(deps.server.frames()[1].event_id, 'evt-a');
  const session = deps.registry.list()[0];
  assert.equal(session.id, 'sess-up');
  assert.equal(session.config.output_audio_format, 'g711_ulaw');
  assert.equal(session.tools.length, 1);
  assert.ok(session.usage.inputAudio > 0 && session.usage.outputAudio > 0);
  deps.client.close();
  await drain();
  assert.equal(deps.registry.size, 0);
});

await t('response.done charges quota, writes logs, and settles once on close', async () => {
  const { services, calls } = mockServices();
  const registry = createRealtimeSessionRegistry();
  const deps = sessionDeps({ services, registry });
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime'), sessionEnv(), {}, deps
  );
  deps.upstream.data({ type: 'response.done', response: { usage: {
    total_tokens: 90, input_tokens: 30, output_tokens: 60,
    input_token_details: { text_tokens: 10, audio_tokens: 20, cached_tokens: 0 },
    output_token_details: { text_tokens: 20, audio_tokens: 40 },
  } } });
  await drain();
  assert.equal(calls.quotas.length, 1);
  assert.equal(calls.quotas[0].usage.prompt_tokens, 30);
  assert.equal(calls.quotas[0].usage.completion_tokens, 60);
  assert.equal(calls.logs.length, 1);
  assert.equal(calls.logs[0][1].quota, 42);
  assert.match(calls.logs[0][1].content, /渠道: rt#7/);

  const session = deps.registry.list()[0];
  deps.client.close(1000, 'bye');
  const result = await session.finished;
  await drain();
  assert.equal(calls.settle.length, 1, 'exactly one final settlement');
  assert.equal(calls.settle[0][1].reserved, 100);
  assert.equal(calls.settle[0][1].actual, 42);
  assert.equal(calls.release.length, 0);
  assert.equal(deps.upstream.closed?.code, 1000, 'client close tears down the upstream socket');
  assert.equal(result.reason, 'client_closed');
});

await t('disconnect with no billable usage releases the reservation', async () => {
  const { services, calls } = mockServices();
  const deps = sessionDeps({ services });
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime'), sessionEnv(), {}, deps
  );
  deps.upstream.close(1006, 'upstream gone');
  await drain();
  assert.equal(deps.server.closed?.code, 1000);
  assert.equal(calls.release.length, 1);
  assert.equal(calls.settle.length, 0);
  assert.equal(deps.registry.size, 0);
});

await t('upstream error frames pass through verbatim', async () => {
  const { services } = mockServices();
  const deps = sessionDeps({ services });
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime'), sessionEnv(), {}, deps
  );
  deps.upstream.data({ type: 'error', event_id: 'evt-err', error: {
    type: 'invalid_request_error', message: 'upstream rejected session', code: 'bad_session',
  } });
  await drain();
  const frames = deps.server.frames();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, 'error');
  assert.equal(frames[0].error.message, 'upstream rejected session');
  assert.equal(deps.registry.list()[0].error, 'upstream rejected session');
});

await t('malformed client frames get an error event and are not forwarded', async () => {
  const { services } = mockServices();
  const deps = sessionDeps({ services });
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime'), sessionEnv(), {}, deps
  );
  deps.client.data('{broken json');
  await drain();
  assert.equal(deps.server.frames()[0].type, 'error');
  assert.equal(deps.server.frames()[0].error.code, 'invalid_event');
  assert.equal(deps.upstream.sent.length, 0);
});

await t('failed upstream handshake sends an error frame and cleans up', async () => {
  const { services, calls } = mockServices();
  const connect = async () => {
    const error = new Error('handshake denied');
    error.status = 502;
    throw error;
  };
  const deps = sessionDeps({ services, connect });
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime'), sessionEnv(), {}, deps
  );
  await drain();
  assert.equal(deps.server.frames()[0].type, 'error');
  assert.equal(deps.server.frames()[0].error.code, 'upstream_http_502');
  assert.equal(deps.registry.size, 0);
  assert.equal(calls.release.length, 1, 'a reservation taken before the failed dial is released');
});

await t('registry close (channel disabled) tears down both sockets', async () => {
  const { services } = mockServices();
  const registry = createRealtimeSessionRegistry();
  const deps = sessionDeps({ services, registry });
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime'), sessionEnv(), {}, deps
  );
  const id = registry.list()[0].id;
  assert.equal(registry.close(id, 'channel disabled'), true);
  await drain();
  assert.equal(deps.server.closed?.code, 1008);
  assert.equal(deps.upstream.closed?.code, 1008);
  assert.equal(registry.size, 0);
  assert.equal(registry.close(id), false);
});

await t('missing model buffers nothing and fails the handshake cleanly', async () => {
  const { services } = mockServices();
  const deps = sessionDeps({ services });
  await handleRealtimeUpgrade(request('http://gw.test/v1/realtime'), sessionEnv(), {}, deps);
  assert.equal(deps.connects.length, 0);
  deps.client.data({ type: 'response.create' });
  await drain();
  assert.equal(deps.server.frames()[0].error.code, 'invalid_request_error');
  assert.equal(deps.registry.size, 0);
});

console.log(`\nGAP-009 unit suite: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
