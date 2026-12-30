// newapi · D1 realtime impl · upstream-parity fixes (2026-12-06).
//   node tests/test_d1_realtime_impl.mjs
//
// Pins the implementation changes made against QuantumNous/new-api@185e1e5
// after the 3559 prep branch (which only recorded the current behaviour):
//   * openai/adaptor.go SetupRequestHeader/GetRequestURL: exclusive auth
//     shapes (subprotocol-bound key vs Authorization), legacy-beta handling,
//     Azure api-key + channel api-version/default, no Content-Type;
//   * channel model_mapping applied to the dial (upstream model name);
//   * service/token_counter.go CountTokenRealtime + service/audio.go
//     parseAudio: event-type switch, IsFirstRequest tool counting;
//   * relay_realtime.go no-usage response.done fallback billing;
//   * router middleware order: ModelRequestRateLimit before Distribute.

import assert from 'node:assert/strict';

import {
  handleRealtimeUpgrade, createRealtimeSessionRegistry, createSession,
  countRealtimeTokens, upstreamHeaders, upstreamRealtimeUrl, mappedUpstreamModel,
  defaultConnectUpstream,
} from '../src/realtime_ws.js';
import { createMockRealtimeUpstream } from './mocks/realtime_upstream.mjs';

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const drain = async () => { for (let i = 0; i < 10; i++) await tick(); };

function reqWith(subprotocol) {
  const headers = { upgrade: 'websocket' };
  if (subprotocol) headers['sec-websocket-protocol'] = subprotocol;
  return new Request('http://gw.test/v1/realtime', { method: 'GET', headers });
}
const chan = (over = {}) => ({ id: 7, name: 'rt', type: 1, base_url: 'https://upstream.test', model_mapping: '', ...over });

console.log('D1 realtime impl (upstream @185e1e5 parity)');

await t('no subprotocol, GA: Bearer only, no beta, no SWP, no Content-Type', async () => {
  const h = upstreamHeaders({ request: reqWith(null), channelKey: 'sk-c', model: 'gpt-4o-realtime', apiKey: 'sk-c', channel: chan() });
  assert.equal(h.get('authorization'), 'Bearer sk-c');
  assert.equal(h.get('openai-beta'), null);
  assert.equal(h.get('sec-websocket-protocol'), null);
  assert.equal(h.get('content-type'), null);
});

await t('no subprotocol, preview: Bearer + OpenAI-Beta realtime=v1', async () => {
  const h = upstreamHeaders({ request: reqWith(null), channelKey: 'sk-c', model: 'gpt-4o-realtime-preview', apiKey: 'sk-c', channel: chan() });
  assert.equal(h.get('authorization'), 'Bearer sk-c');
  assert.equal(h.get('openai-beta'), 'realtime=v1');
  assert.equal(h.get('sec-websocket-protocol'), null);
});

await t('subprotocol present, GA: SWP-bound key only (no Authorization, no beta header)', async () => {
  const h = upstreamHeaders({ request: reqWith('realtime'), channelKey: 'sk-c', model: 'gpt-4o-realtime', apiKey: 'sk-c', channel: chan() });
  assert.equal(h.get('authorization'), null);
  assert.equal(h.get('openai-beta'), null);
  assert.equal(h.get('sec-websocket-protocol'), 'realtime, openai-insecure-api-key.sk-c');
});

await t('Azure: api-key only even with a client subprotocol; bearer only via auth_mode', async () => {
  const azure = chan({ type: 3 });
  const h = upstreamHeaders({ request: reqWith('realtime'), channelKey: 'sk-a', model: 'gpt-4o-realtime', apiKey: 'sk-a', channel: azure });
  assert.equal(h.get('api-key'), 'sk-a');
  assert.equal(h.get('authorization'), null);
  assert.equal(h.get('sec-websocket-protocol'), null);
  const bearer = upstreamHeaders({
    request: reqWith(null), channelKey: 'sk-a', model: 'm', apiKey: 'sk-a',
    channel: chan({ type: 3, setting: JSON.stringify({ auth_mode: 'bearer' }) }),
  });
  assert.equal(bearer.get('authorization'), 'Bearer sk-a');
  assert.equal(bearer.get('api-key'), null);
});

await t('Azure URL: default version, channel other version, /openai suffix, remove_dots', async () => {
  assert.equal(
    upstreamRealtimeUrl({ base: 'https://azure.test/', model: 'dep-1', channel: chan({ type: 3 }) }),
    'wss://azure.test/openai/realtime?deployment=dep-1&api-version=2025-04-01-preview',
  );
  assert.equal(
    upstreamRealtimeUrl({ base: 'https://azure.test/openai', model: 'dep.1', channel: chan({ type: 3, other: '2025-01-01-preview' }) }),
    'wss://azure.test/openai/realtime?deployment=dep.1&api-version=2025-01-01-preview',
  );
  assert.equal(
    upstreamRealtimeUrl({
      base: 'https://azure.test', model: 'dep.1',
      channel: chan({ type: 3, setting: JSON.stringify({ remove_dots: true }) }),
    }),
    'wss://azure.test/openai/realtime?deployment=dep1&api-version=2025-04-01-preview',
  );
});

await t('model_mapping: hit, miss, malformed, non-string; URL uses upstream model', async () => {
  const c = chan({ model_mapping: JSON.stringify({ 'gpt-4o-realtime': 'gpt-4o-realtime-mini' }) });
  assert.equal(mappedUpstreamModel(c, 'gpt-4o-realtime'), 'gpt-4o-realtime-mini');
  assert.equal(mappedUpstreamModel(c, 'other'), 'other');
  assert.equal(mappedUpstreamModel(chan({ model_mapping: '{bad' }), 'gpt-4o-realtime'), 'gpt-4o-realtime');
  assert.equal(mappedUpstreamModel(chan({ model_mapping: '{"m":42}' }), 'm'), 'm');
  assert.equal(
    upstreamRealtimeUrl({ base: 'https://upstream.test', model: 'gpt-4o-realtime', channel: c, upstreamModel: 'gpt-4o-realtime-mini' }),
    'wss://upstream.test/v1/realtime?model=gpt-4o-realtime-mini',
  );
});

await t('CountTokenRealtime parity: session.update needs a session; item.created counts input_text only', async () => {
  const s = createSession();
  assert.equal(countRealtimeTokens({ type: 'session.update' }, s).text, 0);
  assert.equal(countRealtimeTokens({ type: 'session.update', session: { instructions: 'abcdabcd' } }, s).text, 2);
  const created = countRealtimeTokens({
    type: 'conversation.item.created',
    item: { type: 'message', content: [{ type: 'input_text', text: 'abcdefgh' }, { type: 'input_audio', audio: 'AAAA' }] },
  }, s);
  assert.deepEqual(created, { text: 2, audio: 0 });
  assert.equal(countRealtimeTokens({
    type: 'conversation.item.created', item: { type: 'function_call', content: [{ type: 'input_text', text: 'abcdefgh' }] },
  }, s).text, 0);
  assert.deepEqual(countRealtimeTokens({
    type: 'conversation.item.create', item: { type: 'message', content: [{ type: 'input_text', text: 'abcdefgh' }] },
  }, s), { text: 0, audio: 0 });
});

await t('CountTokenRealtime parity: tools counted only when !isFirstRequest', async () => {
  const s = createSession();
  s.tools = [{ type: 'function', name: 'lookup' }];
  assert.equal(countRealtimeTokens({ type: 'response.done' }, s).text, 0);
  s.isFirstRequest = false;
  const expected = 8 + Math.ceil(JSON.stringify(s.tools[0]).length / 4);
  assert.equal(countRealtimeTokens({ type: 'response.done' }, s).text, expected);
});

await t('audio tokens follow upstream parseAudio (pcm16 / g711 / default, padding-aware)', async () => {
  const s = createSession();
  const append = (audio, format) => {
    s.config.input_audio_format = format;
    return countRealtimeTokens({ type: 'input_audio_buffer.append', audio }, s).audio;
  };
  // 9600 b64 chars -> 7200 bytes. pcm16: 3600 samples/24000 = 0.15s -> 4.
  assert.equal(append('A'.repeat(9600), 'pcm16'), 4);
  // g711_ulaw: 7200/8000 = 0.9s -> 25. Unknown format hits the same default.
  assert.equal(append('A'.repeat(9600), 'g711_ulaw'), 25);
  assert.equal(append('A'.repeat(9600), 'pcm24'), 25);
  // Padded payload: 'QQ==' decodes to 1 byte -> 1/2 sample pcm16 -> 0 tokens.
  assert.equal(append('QQ==', 'pcm16'), 0);
});

// --- full-session harness (mirrors tests/test_realtime_upstream_contract.mjs) ---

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
      // Linked-pair (Workers WebSocketPair) delivery, as in the other suites.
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
  const calls = { select: [], settle: [], release: [], logs: [], quotas: [] };
  const services = {
    selectChannel: async (...args) => { calls.select.push(args); return chan(); },
    channelKeyForRelay: async () => ({ ok: true, key: 'sk-channel', isMulti: false, index: 0 }),
    reserveForRelay: async () => ({ ok: true, reserved: 100 }),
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

function depsFor(upstream, services, extra = {}) {
  const [client, server] = pair();
  return {
    pairFactory: () => [client, server],
    connectUpstream: (url, headers, info) => upstream.connect(url, headers, info),
    makeResponse: (ws) => { const r = new Response(null, { status: 200 }); r.webSocket = ws; return r; },
    registry: createRealtimeSessionRegistry(),
    services,
    requestId: '20261206000000000000abc12345deadbeef',
    headers: {},
    token: { id: 3, name: 'rt-key', key: 'sk-client', model_limits: '' },
    user: { id: 4 },
    pricingCfg: {},
    groupCtx: { group: 'default', ratio: 1 },
    client, server,
    ...extra,
  };
}
const env = { UPSTREAM_BASE_URL: '', UPSTREAM_API_KEY: 'sk-env' };
const ureq = (url) => new Request(url, { method: 'GET', headers: { upgrade: 'websocket' } });

await t('dial uses mapped upstream model; billing keeps the requested (origin) model', async () => {
  const upstream = createMockRealtimeUpstream();
  const { services, calls } = mockServices({
    selectChannel: async () => chan({ model_mapping: JSON.stringify({ 'gpt-4o-realtime': 'gpt-4o-realtime-mini' }) }),
  });
  const deps = depsFor(upstream, services);
  await handleRealtimeUpgrade(ureq('http://gw.test/v1/realtime?model=gpt-4o-realtime'), env, {}, deps);
  assert.equal(upstream.dials[0].url, 'wss://upstream.test/v1/realtime?model=gpt-4o-realtime-mini');
  upstream.serverFrame({ type: 'session.created', session: { id: 'sess-x', model: 'gpt-4o-realtime-mini' } });
  upstream.serverFrame({
    type: 'response.done',
    response: { usage: { total_tokens: 3, input_tokens: 1, output_tokens: 2, input_token_details: {}, output_token_details: {} } },
  });
  await drain();
  assert.equal(calls.quotas[0].model, 'gpt-4o-realtime');
  assert.equal(calls.logs[0][1].model_name, 'gpt-4o-realtime');
});

await t('response.done without usage bills local counters (upstream fallback), tools from 2nd done', async () => {
  const upstream = createMockRealtimeUpstream();
  const { services, calls } = mockServices();
  const deps = depsFor(upstream, services);
  await handleRealtimeUpgrade(ureq('http://gw.test/v1/realtime?model=gpt-4o-realtime'), env, {}, deps);

  deps.client.data({
    type: 'session.update',
    session: { instructions: 'abcdabcd', tools: [{ type: 'function', name: 'lookup' }] },
  });
  deps.client.data({ type: 'input_audio_buffer.append', audio: 'A'.repeat(9600) });
  await drain();
  upstream.serverFrame({ type: 'response.audio_transcript.delta', delta: 'abcdefgh' });
  upstream.serverFrame({ type: 'response.done', response: {} });
  await drain();
  assert.equal(calls.quotas.length, 1);
  // prompt = instructions(2) + input audio(4); completion = transcript(2). Tools not counted (first request).
  assert.equal(calls.quotas[0].usage.prompt_tokens, 6);
  assert.equal(calls.quotas[0].usage.completion_tokens, 2);
  assert.equal(calls.logs.length, 1);

  upstream.serverFrame({ type: 'response.audio_transcript.delta', delta: 'abcdefgh' });
  upstream.serverFrame({ type: 'response.done', response: {} });
  await drain();
  assert.equal(calls.quotas.length, 2);
  const toolTokens = 8 + Math.ceil(JSON.stringify({ type: 'function', name: 'lookup' }).length / 4);
  assert.equal(calls.quotas[1].usage.prompt_tokens, toolTokens);
  assert.equal(calls.quotas[1].usage.completion_tokens, 2);

  deps.client.close(1000, 'bye');
  await drain();
  assert.equal(calls.settle.length, 1);
  assert.equal(calls.release.length, 0);
});

await t('model rate limit: refusal sends rate_limit_exceeded and never selects a channel', async () => {
  const upstream = createMockRealtimeUpstream();
  const { services, calls } = mockServices();
  const deps = depsFor(upstream, services, {
    admitModelRequest: async () => ({
      allowed: false, reason: 'total',
      limits: { total: 3, success: 1000 }, config: { duration_minutes: 5 },
    }),
  });
  await handleRealtimeUpgrade(ureq('http://gw.test/v1/realtime?model=gpt-4o-realtime'), env, {}, deps);
  await drain();
  const frame = deps.server.frames().find((f) => f.type === 'error');
  assert.ok(frame, JSON.stringify(deps.server.frames()));
  assert.equal(frame.error.code, 'rate_limit_exceeded');
  assert.equal(calls.select.length, 0);
  assert.equal(upstream.dials.length, 0);
  assert.equal(deps.registry.size, 0);
});

await t('model rate limit lease: commit on dial success, fail on dial failure / invalid model', async () => {
  const mkLease = () => {
    const state = { settled: false, committed: false, failed: false };
    return {
      state,
      isSettled: () => state.settled,
      commit() { state.settled = true; state.committed = true; },
      async fail() { state.settled = true; state.failed = true; },
    };
  };
  // success path
  {
    const upstream = createMockRealtimeUpstream();
    const { services } = mockServices();
    const lease = mkLease();
    const deps = depsFor(upstream, services, { admitModelRequest: async () => ({ allowed: true, lease }) });
    await handleRealtimeUpgrade(ureq('http://gw.test/v1/realtime?model=gpt-4o-realtime'), env, {}, deps);
    assert.equal(lease.state.committed, true);
    assert.equal(lease.state.failed, false);
  }
  // dial failure path
  {
    const upstream = createMockRealtimeUpstream();
    const { services } = mockServices();
    const lease = mkLease();
    const deps = depsFor(upstream, services, { admitModelRequest: async () => ({ allowed: true, lease }) });
    deps.connectUpstream = async () => { const e = new Error('nope'); e.status = 401; throw e; };
    await handleRealtimeUpgrade(ureq('http://gw.test/v1/realtime?model=gpt-4o-realtime'), env, {}, deps);
    await drain();
    assert.equal(lease.state.failed, true);
    assert.equal(lease.state.committed, false);
  }
  // invalid model path
  {
    const upstream = createMockRealtimeUpstream();
    const { services } = mockServices({ isKnownModel: () => false });
    const lease = mkLease();
    const deps = depsFor(upstream, services, { admitModelRequest: async () => ({ allowed: true, lease }) });
    await handleRealtimeUpgrade(ureq('http://gw.test/v1/realtime?model=nope'), env, {}, deps);
    await drain();
    assert.equal(lease.state.failed, true);
  }
});

await t('unpriced model: admitted only when the selected channel explicitly claims it (PXRFIX parity)', async () => {
  // Claimed: GA realtime names are unpriced (audio-completion map only);
  // a channel listing the model serves it.
  {
    const upstream = createMockRealtimeUpstream();
    const { services } = mockServices({
      isKnownModel: () => false,
      selectChannel: async () => chan({ models: 'gpt-4o-realtime,' }),
    });
    const deps = depsFor(upstream, services);
    await handleRealtimeUpgrade(ureq('http://gw.test/v1/realtime?model=gpt-4o-realtime'), env, {}, deps);
    assert.equal(upstream.dials.length, 1, 'claimed unpriced model dials upstream');
    deps.client.data({ type: 'response.create' });
    await drain();
    deps.client.close(1000);
    await drain();
  }
  // Unclaimed: channel does not list the model -> invalid_request_error, no dial.
  {
    const upstream = createMockRealtimeUpstream();
    const { services } = mockServices({
      isKnownModel: () => false,
      selectChannel: async () => chan({ models: 'some-other-model' }),
    });
    const deps = depsFor(upstream, services);
    await handleRealtimeUpgrade(ureq('http://gw.test/v1/realtime?model=gpt-4o-realtime'), env, {}, deps);
    await drain();
    assert.equal(upstream.dials.length, 0, 'unclaimed unpriced model never dials');
    const frames = deps.server.frames();
    assert.equal(frames[0].type, 'error');
    assert.equal(frames[0].error.code, 'invalid_request_error');
    assert.equal(deps.registry.size, 0);
  }
});

await t('defaultConnectUpstream: fetch refusal (ws:// scheme) falls back to WebSocket ctor with SWP key; HTTP 401 surfaces without retry', async () => {
  const made = [];
  class FakeWS {
    constructor(url, protocols) {
      this.url = url; this.protocols = protocols; this.listeners = new Map();
      made.push(this);
      queueMicrotask(() => this.emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    emit(type, ev) { for (const fn of [...(this.listeners.get(type) || [])]) fn(ev); }
    close() {}
  }
  let statusSeen = null;
  const ws = await defaultConnectUpstream(
    'ws://127.0.0.1:18951/v1/realtime?model=gpt-4o-realtime',
    new Headers({ 'sec-websocket-protocol': 'realtime, openai-insecure-api-key.sk-channel' }),
    {
      fetchImpl: async () => { throw new TypeError('Fetch API cannot load: ws://127.0.0.1:18951/v1/realtime'); },
      webSocketFactory: FakeWS,
      onStatus: (s) => { statusSeen = s; },
    },
  );
  assert.equal(ws, made[0]);
  assert.equal(made[0].url, 'ws://127.0.0.1:18951/v1/realtime?model=gpt-4o-realtime');
  assert.deepEqual(made[0].protocols, ['realtime', 'openai-insecure-api-key.sk-channel']);
  assert.equal(statusSeen, 101);

  made.length = 0;
  await assert.rejects(
    defaultConnectUpstream('wss://upstream.test/v1/realtime', new Headers(), {
      fetchImpl: async () => new Response('unauthorized', { status: 401 }),
      webSocketFactory: FakeWS,
    }),
    (e) => e.status === 401,
  );
  assert.equal(made.length, 0, 'HTTP handshake failure is not retried via the WS constructor');

  // Plain ws:// target: constructor errors before open -> fetch leg runs
  // and its HTTP result (401) is what surfaces.
  class DeadWS {
    constructor() { queueMicrotask(() => this.emit?.('error', {})); }
    addEventListener(type, fn) { this['on_' + type] = fn; }
    emit(type, ev) { this['on_' + type]?.(ev); }
    close() {}
  }
  await assert.rejects(
    defaultConnectUpstream('ws://127.0.0.1:18951/v1/realtime', new Headers(), {
      fetchImpl: async () => new Response('unauthorized', { status: 401 }),
      webSocketFactory: DeadWS,
    }),
    (e) => e.status === 401,
  );
});

console.log(`\nD1 realtime impl: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
