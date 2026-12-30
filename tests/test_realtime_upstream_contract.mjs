// newapi · D1 realtime prep · realtime upstream wire contract (offline).
//   node tests/test_realtime_upstream_contract.mjs
//
// Exercises `src/realtime_ws.js` against `tests/mocks/realtime_upstream.mjs`.
// The mock is not a simulator of OpenAI's behaviour; it is a contract recorder:
//
//   * the dial URL (OpenAI and Azure shapes), bearer auth, beta marker and
//     subprotocol list;
//   * client frames mapped to the upstream wire event names and forwarded;
//   * server frames passed to the client, including unknown event types;
//   * response.done usage -> quota/log and settle-once lifecycle;
//   * handshake failure status mapping.
//
// A real provider is still required to prove that the key is accepted and that
// the real event/usage shapes match. That is the minimal UPSTREAM_API_KEY list
// in reports/d1-realtime-true-key-checklist.json.

import assert from 'node:assert/strict';

import {
  handleRealtimeUpgrade, createRealtimeSessionRegistry,
} from '../src/realtime_ws.js';
import {
  REALTIME_UPSTREAM_CONTRACT, createMockRealtimeUpstream,
} from './mocks/realtime_upstream.mjs';

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const drain = async () => { for (let i = 0; i < 8; i++) await tick(); };

function pair() {
  const mk = (name) => {
    const listeners = new Map();
    const s = {
      name, accepted: false, sent: [], closed: null,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      accept() { s.accepted = true; },
      // Linked-pair (Workers WebSocketPair) delivery: a send is recorded on
      // both ends; test-driven data() reaches the peer listeners too.
      send(v) { s.sent.push(String(v)); s.peer?.sent.push(String(v)); },
      close(code = 1000, reason = '') {
        if (s.closed) return; // first close wins, like a real socket
        s.closed = { code, reason };
        if (s.peer && !s.peer.closed) s.peer.closed = { code, reason };
        s.emit('close', { code, reason }); s.peer?.emit('close', { code, reason });
      },
      emit(type, event = {}) { for (const fn of [...(listeners.get(type) || [])]) fn(event); },
      data(v) {
        const message = { data: typeof v === 'string' ? v : JSON.stringify(v) };
        s.peer?.emit('message', message);
        s.emit('message', message);
      },
      frames() { return s.sent.map((x) => JSON.parse(x)); },
    };
    return s;
  };
  const client = mk('client'); const server = mk('server');
  client.peer = server; server.peer = client;
  return [client, server];
}

function mockServices(overrides = {}) {
  const calls = { select: [], reserve: [], settle: [], release: [], logs: [], quotas: [] };
  const services = {
    selectChannel: async (...args) => {
      calls.select.push(args);
      return { id: 7, name: 'rt', type: 1, base_url: 'https://upstream.test', model_mapping: '' };
    },
    channelKeyForRelay: async () => ({ ok: true, key: 'sk-channel', isMulti: false, index: 0 }),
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

function depsFor(upstream, services) {
  const [client, server] = pair();
  return {
    pairFactory: () => [client, server],
    connectUpstream: (url, headers, info) => upstream.connect(url, headers, info),
    makeResponse: (ws) => {
      const response = new Response(null, { status: 200 });
      response.webSocket = ws;
      return response;
    },
    registry: createRealtimeSessionRegistry(),
    services,
    requestId: '20261206000000000000abc12345deadbeef',
    headers: {},
    token: { id: 3, name: 'rt-key', key: 'sk-client', model_limits: '' },
    user: { id: 4 },
    pricingCfg: {},
    groupCtx: { group: 'default', ratio: 1 },
    client,
    server,
  };
}

const request = (url, { key, upgrade = false, subprotocol } = {}) => {
  const headers = {};
  if (key) headers.authorization = `Bearer ${key}`;
  if (upgrade) { headers.upgrade = 'websocket'; headers.connection = 'Upgrade'; }
  if (subprotocol) headers['sec-websocket-protocol'] = subprotocol;
  return new Request(url, { method: 'GET', headers });
};

const env = { UPSTREAM_BASE_URL: '', UPSTREAM_API_KEY: 'sk-env', JWT_SECRET: 'dev-only-insecure-secret-change-me' };

console.log('Realtime upstream wire contract (offline mock)');

await t('GA model + client subprotocol: key bound into SWP, no Authorization/beta/Content-Type (upstream adaptor.go)', async () => {
  const upstream = createMockRealtimeUpstream();
  const { services } = mockServices();
  const deps = depsFor(upstream, services);
  const res = await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime', { subprotocol: 'realtime' }), env, {}, deps,
  );
  assert.equal(res.webSocket, deps.client);
  assert.equal(deps.server.accepted, true);
  assert.equal(upstream.dials.length, 1);
  const dial = upstream.dials[0];
  assert.equal(dial.url, `wss://upstream.test${REALTIME_UPSTREAM_CONTRACT.openaiPath}?model=gpt-4o-realtime`);
  // Upstream SetupRequestHeader realtime branch: when the client sent
  // Sec-WebSocket-Protocol the key rides in the subprotocol list and
  // neither Authorization nor OpenAI-Beta is set; a WS handshake GET has
  // no Content-Type either.
  assert.equal(dial.headers.get(REALTIME_UPSTREAM_CONTRACT.authHeader), null);
  assert.equal(dial.headers.get('content-type'), null);
  assert.equal(dial.headers.get(REALTIME_UPSTREAM_CONTRACT.betaHeader), null);
  const protocols = dial.headers.get('sec-websocket-protocol').split(',').map((s) => s.trim());
  assert.deepEqual(protocols, ['realtime', 'openai-insecure-api-key.sk-channel']);
});

await t('preview model + subprotocol: beta subprotocol present, beta/Authorization headers absent', async () => {
  const upstream = createMockRealtimeUpstream();
  const { services } = mockServices();
  const deps = depsFor(upstream, services);
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime-preview', { subprotocol: 'realtime' }), env, {}, deps,
  );
  const dial = upstream.dials[0];
  assert.equal(dial.headers.get(REALTIME_UPSTREAM_CONTRACT.betaHeader), null);
  assert.equal(dial.headers.get(REALTIME_UPSTREAM_CONTRACT.authHeader), null);
  const protocols = dial.headers.get('sec-websocket-protocol').split(',').map((s) => s.trim());
  assert.ok(protocols.includes('openai-beta.realtime-v1'));
});

await t('Azure channel type 3 uses the deployment/api-version query shape', async () => {
  const upstream = createMockRealtimeUpstream();
  const { services } = mockServices({
    selectChannel: async () => ({
      id: 8, name: 'azure', type: 3, base_url: 'https://azure.test/', model_mapping: '',
    }),
  });
  const deps = depsFor(upstream, services);
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime-preview'), env, {}, deps,
  );
  assert.equal(
    upstream.dials[0].url,
    `wss://azure.test${REALTIME_UPSTREAM_CONTRACT.azurePath}`
      + `?deployment=gpt-4o-realtime-preview&api-version=${REALTIME_UPSTREAM_CONTRACT.azureApiVersion}`,
  );
  // Azure early-return in upstream SetupRequestHeader: api-key, no Bearer.
  assert.equal(upstream.dials[0].headers.get('api-key'), 'sk-channel');
  assert.equal(upstream.dials[0].headers.get('authorization'), null);
});

await t('the first session.update supplies the model when the query string does not', async () => {
  const upstream = createMockRealtimeUpstream();
  const { services } = mockServices();
  const deps = depsFor(upstream, services);
  await handleRealtimeUpgrade(request('http://gw.test/v1/realtime'), env, {}, deps);
  assert.equal(upstream.dials.length, 0, 'no model yet: no dial');
  deps.client.data({ type: 'session.update', session: { model: 'gpt-4o-realtime' } });
  await drain();
  assert.equal(upstream.dials.length, 1);
  assert.equal(upstream.dials[0].url, 'wss://upstream.test/v1/realtime?model=gpt-4o-realtime');
  assert.equal(upstream.frames()[0].type, 'session.update');
});

await t('full session: client/server frames, usage billing and settle-once close', async () => {
  const upstream = createMockRealtimeUpstream();
  const { services, calls } = mockServices();
  const deps = depsFor(upstream, services);
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime'), env, {}, deps,
  );

  deps.client.data({ type: 'session.update', session: { instructions: 'be brief' } });
  deps.client.data({ type: 'response.create' });
  await drain();
  assert.deepEqual(upstream.frames().map((f) => f.type), ['session.update', 'response.create']);

  upstream.serverFrame({ type: 'session.created', session: { id: 'sess-real', model: 'gpt-4o-realtime' } });
  upstream.serverFrame({
    type: 'response.done',
    response: { usage: {
      total_tokens: 90, input_tokens: 30, output_tokens: 60,
      input_token_details: { text_tokens: 10, audio_tokens: 20, cached_tokens: 0 },
      output_token_details: { text_tokens: 20, audio_tokens: 40 },
    } },
  });
  await drain();
  assert.deepEqual(deps.server.frames().map((f) => f.type), ['session.created', 'response.done']);
  assert.equal(calls.quotas.length, 1);
  assert.equal(calls.quotas[0].usage.prompt_tokens, 30);
  assert.equal(calls.quotas[0].usage.completion_tokens, 60);
  assert.equal(calls.logs.length, 1);
  assert.equal(calls.logs[0][1].quota, 42);

  deps.client.close(1000, 'bye');
  await drain();
  assert.equal(calls.settle.length, 1);
  assert.equal(calls.release.length, 0);
  assert.equal(upstream.socket.closed?.code, 1000);
  assert.equal(deps.registry.size, 0);
});

await t('unknown event types pass through in both directions', async () => {
  const upstream = createMockRealtimeUpstream();
  const { services } = mockServices();
  const deps = depsFor(upstream, services);
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime'), env, {}, deps,
  );
  deps.client.data({ type: 'vendor.client_ext', payload: { n: 1 } });
  await drain();
  assert.deepEqual(upstream.frames()[0], { type: 'vendor.client_ext', payload: { n: 1 } });

  upstream.serverFrame({ type: 'vendor.server_ext', payload: { n: 2 } });
  await drain();
  assert.deepEqual(deps.server.frames()[0], { type: 'vendor.server_ext', payload: { n: 2 } });
});

await t('an upstream handshake 401 is surfaced as upstream_http_401 and releases the reservation', async () => {
  const upstream = createMockRealtimeUpstream();
  const { services, calls } = mockServices();
  const deps = depsFor(upstream, services);
  deps.connectUpstream = async () => {
    const e = new Error('bad key');
    e.status = 401;
    throw e;
  };
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime'), env, {}, deps,
  );
  await drain();
  const errorFrame = deps.server.frames().find((f) => f.type === 'error');
  assert.ok(errorFrame, JSON.stringify(deps.server.frames()));
  assert.equal(errorFrame.error.code, 'upstream_http_401');
  assert.equal(calls.release.length, 1);
  assert.equal(calls.settle.length, 0);
  assert.equal(deps.registry.size, 0);
});

await t('a malformed client frame is rejected locally and never forwarded', async () => {
  const upstream = createMockRealtimeUpstream();
  const { services } = mockServices();
  const deps = depsFor(upstream, services);
  await handleRealtimeUpgrade(
    request('http://gw.test/v1/realtime?model=gpt-4o-realtime'), env, {}, deps,
  );
  deps.client.data('{not json');
  await drain();
  assert.equal(upstream.frames().length, 0);
  const errorFrame = deps.server.frames().find((f) => f.type === 'error');
  assert.ok(errorFrame);
  assert.equal(errorFrame.error.code, 'invalid_event');
});

console.log(`\nRealtime upstream wire contract: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
