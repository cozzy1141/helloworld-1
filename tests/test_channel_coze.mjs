// GAP-007 batch 2 · Coze (扣子, type 49) native protocol, mocked upstream only.
// Coze chat is a three-step interaction (create → poll → message list) and its
// SSE uses event/data pairs; both paths are exercised here without a network.
//
//   node tests/test_channel_coze.mjs
import assert from 'node:assert/strict';
import {
  REGISTRY, adapterForRegisteredType, prepareRegisteredRequest,
  completeRegisteredInteraction, prepareRelayStream,
} from '../src/channels/gap007_registry.js';
import { suite, streamResponse, assertOpenAiChat, collectStream } from './helpers_gap005.mjs';

const { t, ta, done } = suite('GAP-007 · Coze (type 49) native protocol');

const BODY = {
  model: 'bot-42',
  messages: [
    { role: 'system', content: 'ignored by Coze' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'user', content: 'again' },
  ],
};
const CHANNEL = { type: 49, key: 'coze-token', base_url: '', other: JSON.stringify({ bot_id: 'bot-42' }) };

t('registration: type 49 resolves to the Coze adapter', () => {
  const a = adapterForRegisteredType(49);
  assert.equal(a.id, 'coze');
  assert.equal(REGISTRY[49], a);
  assert.deepEqual(a.kinds, ['chat']);
  assert.equal(a.streamPassthrough, false);
});

await ta('request mapping: bot_id, user messages and /v3/chat', async () => {
  const req = await prepareRegisteredRequest(CHANNEL, {
    apiKey: 'coze-token', model: 'bot-42', body: BODY,
  });
  assert.equal(req.url, 'https://api.coze.cn/v3/chat');
  assert.equal(req.headers.authorization, 'Bearer coze-token');
  const sent = JSON.parse(req.body);
  assert.equal(sent.bot_id, 'bot-42');
  assert.equal(sent.user_id, 'newapi-user');
  assert.equal(sent.stream, false);
  assert.deepEqual(sent.additional_messages, [
    { role: 'user', content: 'hello', content_type: 'text' },
    { role: 'user', content: 'again', content_type: 'text' },
  ]);
  assert.equal(req.meta.wire, 'coze');

  const streamReq = await prepareRegisteredRequest(CHANNEL, {
    baseUrl: 'https://coze.example.test/', apiKey: 'coze-token',
    model: 'bot-42', body: { ...BODY, user: 'u-7' }, stream: true,
  });
  assert.equal(streamReq.url, 'https://coze.example.test/v3/chat');
  assert.equal(streamReq.headers.accept, 'text/event-stream');
  assert.equal(JSON.parse(streamReq.body).user_id, 'u-7');
  assert.equal(JSON.parse(streamReq.body).stream, true);
});

await ta('response mapping: create → retrieve → answer list → OpenAI reply', async () => {
  const calls = [];
  const sleeps = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, body: init.body });
    if (url.endsWith('/v3/chat')) return new Response(JSON.stringify({
      code: 0, msg: '',
      data: {
        id: 'chat-9', conversation_id: 'conv-7', status: 'in_progress',
        usage: { token_count: 3, input_count: 2, output_count: 1 },
      },
    }));
    if (url.includes('/v3/chat/retrieve')) return new Response(JSON.stringify({
      code: 0, data: {
        id: 'chat-9', conversation_id: 'conv-7', status: 'completed',
        usage: { token_count: 14, input_count: 9, output_count: 5 },
      },
    }));
    if (url.includes('/v3/chat/message/list')) return new Response(JSON.stringify({
      code: 0, data: [
        { type: 'answer', content: 'Bonjour', created_at: 1700000003 },
        { type: 'follow_up', content: 'ignored' },
      ],
    }));
    throw new Error(`unexpected Coze URL ${url}`);
  };
  const result = await completeRegisteredInteraction(CHANNEL, {
    apiKey: 'coze-token', model: 'bot-42', body: BODY,
    fetch: fetchImpl, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
  });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://api.coze.cn/v3/chat');
  const retrieve = new URL(calls[1].url);
  assert.equal(retrieve.pathname, '/v3/chat/retrieve');
  assert.equal(retrieve.searchParams.get('chat_id'), 'chat-9');
  assert.equal(retrieve.searchParams.get('conversation_id'), 'conv-7');
  assert.equal(new URL(calls[2].url).pathname, '/v3/chat/message/list');
  assert.deepEqual(result.ids, { chatId: 'chat-9', conversationId: 'conv-7' });
  assertOpenAiChat(result.reply, { content: 'Bonjour', promptTokens: 9, completionTokens: 5 });
  assert.equal(result.reply.id, 'chat-9');
  assert.equal(sleeps.length, 0, 'a completed poll needs no injected wait');
});

await ta('error semantics: Coze code/msg and HTTP failures are preserved', async () => {
  await assert.rejects(
    completeRegisteredInteraction(CHANNEL, {
      apiKey: 'coze-token', model: 'bot-42', body: BODY,
      fetch: async () => new Response(JSON.stringify({ code: 700012400, msg: 'invalid bot' })),
    }),
    (err) => {
      assert.equal(err.name, 'ChannelUpstreamError');
      assert.match(err.mapped.errorText, /700012400: invalid bot/);
      assert.match(err.mapped.errorText, /^coze:/);
      return true;
    },
  );

  await assert.rejects(
    completeRegisteredInteraction(CHANNEL, {
      apiKey: 'coze-token', model: 'bot-42', body: BODY,
      fetch: async () => new Response(JSON.stringify({ msg: 'unauthorized' }), { status: 401 }),
    }),
    (err) => {
      assert.equal(err.status, 401);
      assert.match(err.mapped.errorText, /unauthorized/);
      return true;
    },
  );

  await assert.rejects(
    completeRegisteredInteraction(CHANNEL, {
      apiKey: 'coze-token', model: 'bot-42', body: BODY, maxPolls: 1,
      fetch: async (url) => url.endsWith('/v3/chat')
        ? new Response(JSON.stringify({ code: 0, data: { id: 'c', conversation_id: 'v', status: 'in_progress' } }))
        : new Response(JSON.stringify({ code: 0, data: { status: 'in_progress' } })),
    }),
    (err) => {
      assert.equal(err.status, 504);
      assert.match(err.mapped.message, /did not complete/);
      return true;
    },
  );
});

await ta('stream parsing: split event/data pairs → OpenAI deltas, finish and error', async () => {
  const a = adapterForRegisteredType(49);
  const sse = [
    'event:conversation.message.delta\n',
    'data:{"type":"answer","content":"Bon"}\n\n',
    'event: conversation.message.delta\r\n',
    'data: {"type":"answer","content":"jour"}\r\n\r\n',
    'event: conversation.chat.completed\n',
    'data: {"usage":{"input_count":8,"output_count":2}}\n\n',
  ].join('');
  const res = streamResponse([sse.slice(0, 37), sse.slice(37)]);
  const frames = await collectStream(prepareRelayStream(a, res, { model: 'bot-42', includeUsage: true }));
  const chunks = frames.filter((f) => f.object === 'chat.completion.chunk');
  assert.equal(chunks.map((c) => c.choices[0]?.delta?.content).filter(Boolean).join(''), 'Bonjour');
  assert.equal(chunks.find((c) => c.choices[0]?.finish_reason)?.choices[0].finish_reason, 'stop');
  assert.equal(frames.find((f) => f.usage)?.usage.prompt_tokens, 8);

  const broken = streamResponse([
    'event: error\ndata: {"code":500,"message":"coze failed"}\n\n',
  ]);
  const errorFrames = await collectStream(prepareRelayStream(a, broken, { model: 'bot-42' }));
  assert.equal(errorFrames.some((f) => String(f.error?.message || '').includes('coze failed')), true);
});

done();
