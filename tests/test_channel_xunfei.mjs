// GAP-007 remediation · Xunfei Spark (type 18), mocked WebSocket only.
// Covers the `appId|apiSecret|apiKey` key, HMAC auth query, version→domain
// mapping, system-role conversion, frame accumulation and OpenAI SSE rewrite.
//   node tests/test_channel_xunfei.mjs
import assert from 'node:assert/strict';
import {
  REGISTRY, adapterForRegisteredType, prepareRegisteredRequest,
  completeRegisteredInteraction, prepareRelayStream,
} from '../src/channels/gap007_registry.js';
import {
  xunfeiCredentials, xunfeiVersion, xunfeiDomain, xunfeiAuthUrl,
} from '../src/channels/xunfei.js';
import { suite, assertOpenAiChat, collectStream, deltaText, finishReasons } from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-007 · Xunfei Spark (type 18) native protocol');

const CHANNEL = {
  type: 18, key: 'app-1|secret-2|apikey-3', base_url: 'wss://spark.example.test',
};
const NOW = 1_700_000_000_000;
const FRAMES = [
  {
    header: { code: 0, sid: 'sid-9', status: 1 },
    payload: { choices: { status: 1, text: [{ content: '你好' }] } },
  },
  {
    header: { code: 0, sid: 'sid-9', status: 2 },
    payload: {
      choices: { status: 2, text: [{ content: '，世界' }] },
      usage: { text: { prompt_tokens: 5, completion_tokens: 3 } },
    },
  },
];

class FakeSocketError {
  constructor() { this.status = 403; }
}

class FakeSocket {
  constructor(frames = FRAMES) {
    this.frames = frames;
    this.listeners = new Map();
    this.sent = [];
    this.closed = false;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    this.listeners.set(type, list.filter((f) => f !== fn));
  }
  emit(type, event = {}) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
  }
  send(frame) {
    this.sent.push(frame);
    for (const f of this.frames) this.emit('message', { data: JSON.stringify(f) });
  }
  close() { this.closed = true; this.emit('close', {}); }
}

t('registration: type 18 resolves to the Spark (WebSocket) adapter', () => {
  const a = adapterForRegisteredType(18);
  assert.equal(a.id, 'xunfei');
  assert.equal(REGISTRY[18], a);
  assert.deepEqual(a.kinds, ['chat']);
  assert.equal(a.requiresPreparedRequest, true);
  assert.equal(typeof a.completeChat, 'function');
});

t('credentials + version/domain mapping follow upstream relay-xunfei.go', () => {
  assert.deepEqual(xunfeiCredentials(CHANNEL.key), {
    appId: 'app-1', apiSecret: 'secret-2', apiKey: 'apikey-3',
  });
  assert.throws(() => xunfeiCredentials('just-a-key'), /appId\|apiSecret\|apiKey/);
  assert.equal(xunfeiVersion('SparkDesk-v3.5'), 'v3.5');
  assert.equal(xunfeiVersion('SparkDesk', { api_version: 'v4.0' }), 'v4.0');
  assert.equal(xunfeiVersion('SparkDesk'), 'v1.1');
  assert.equal(xunfeiDomain('v1.1'), 'lite');
  assert.equal(xunfeiDomain('v2.1'), 'generalv2');
  assert.equal(xunfeiDomain('v3.1'), 'generalv3');
  assert.equal(xunfeiDomain('v3.5'), 'generalv3.5');
  assert.equal(xunfeiDomain('v4.0'), '4.0Ultra');
});

await ta('prepared request: signed ws URL, upgrade headers, Spark first frame', async () => {
  const req = await prepareRegisteredRequest(CHANNEL, {
    model: 'SparkDesk-v3.5', body: {
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      temperature: 0.5,
    },
    options: { now: NOW },
    wsKey: 'dGVzdC1rZXk=',
  });
  const url = new URL(req.url);
  assert.equal(url.origin + url.pathname, 'wss://spark.example.test/v3.5/chat');
  assert.ok(url.searchParams.get('date'));
  assert.equal(url.searchParams.get('host'), 'spark.example.test');
  const directive = Buffer.from(url.searchParams.get('authorization'), 'base64').toString();
  assert.match(directive, /^hmac username="apikey-3", algorithm="hmac-sha256"/);
  assert.match(directive, /signature="/);
  assert.equal(req.headers.upgrade, 'websocket');
  assert.equal(req.headers['sec-websocket-key'], 'dGVzdC1rZXk=');
  assert.equal(req.meta.domain, 'generalv3.5');

  const frame = JSON.parse(req.body);
  assert.equal(frame.header.app_id, 'app-1');
  assert.equal(frame.parameter.chat.domain, 'generalv3.5');
  assert.equal(frame.parameter.chat.temperature, 0.5);
  // v3.5 keeps system role, older versions need a user/assistant pair.
  assert.deepEqual(frame.payload.message.text, [
    { role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' },
  ]);
  const legacy = await prepareRegisteredRequest(CHANNEL, {
    model: 'SparkDesk', body: { messages: [{ role: 'system', content: 'be brief' }] },
  });
  assert.deepEqual(JSON.parse(legacy.body).payload.message.text, [
    { role: 'user', content: 'be brief' }, { role: 'assistant', content: 'Okay' },
  ]);
});

await ta('auth URL: signature is deterministic for a fixed clock', async () => {
  const expected = await xunfeiAuthUrl(
    'wss://spark-api.xf-yun.com/v1.1/chat', 'apikey-3', 'secret-2', NOW,
  );
  const actual = await xunfeiAuthUrl(
    'wss://spark-api.xf-yun.com/v1.1/chat', 'apikey-3', 'secret-2', NOW,
  );
  assert.equal(actual, expected);
  assert.ok(new URL(actual).searchParams.get('authorization'));
});

await ta('completeChat: create → collect frames → OpenAI reply', async () => {
  const socket = new FakeSocket();
  const adapter = adapterForRegisteredType(18);
  const result = await completeRegisteredInteraction(CHANNEL, {
    model: 'SparkDesk-v3.5', body: { messages: [{ role: 'user', content: 'hi' }] },
    options: { now: NOW }, wsKey: 'dGVzdC1rZXk=',
    fetch: async () => ({ status: 101, webSocket: socket }),
  });
  assert.equal(result.status, 200);
  assertOpenAiChat(result.reply, { content: '你好，世界', promptTokens: 5, completionTokens: 3 });
  assert.equal(result.reply.id, 'sid-9');
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.closed, true);
});

await ta('completeChat: error frame and failed handshake are mapped', async () => {
  const adapter = adapterForRegisteredType(18);
  const bad = await completeRegisteredInteraction(CHANNEL, {
    model: 'SparkDesk', body: { messages: [{ role: 'user', content: 'hi' }] },
    wsKey: 'dGVzdC1rZXk=',
    fetch: async () => new FakeSocketError(),
  });
  assert.equal(bad.status, 502);
  assert.match(bad.errorText, /handshake failed/);

  const errSocket = new FakeSocket([{ header: { code: 10007, message: 'bad auth' }, payload: {} }]);
  const framed = await completeRegisteredInteraction(CHANNEL, {
    model: 'SparkDesk', body: { messages: [{ role: 'user', content: 'hi' }] },
    wsKey: 'dGVzdC1rZXk=',
    fetch: async () => ({ status: 101, webSocket: errSocket }),
  });
  assert.equal(framed.status, 502);
  assert.match(framed.errorText, /10007: bad auth/);
});

await ta('stream: Spark frames become OpenAI SSE chunks', async () => {
  const adapter = adapterForRegisteredType(18);
  const prepared = await prepareRegisteredRequest(CHANNEL, {
    model: 'SparkDesk-v3.5', body: { messages: [{ role: 'user', content: 'hi' }] }, stream: true,
  });
  const socket = new FakeSocket();
  const sse = prepareRelayStream(adapter, { webSocket: socket }, {
    model: 'SparkDesk-v3.5', body: prepared.body, includeUsage: true,
  });
  const frames = await collectStream(sse);
  assert.equal(deltaText(frames), '你好，世界');
  assert.deepEqual(finishReasons(frames), ['stop']);
  assert.ok(socket.closed);
});

done();
