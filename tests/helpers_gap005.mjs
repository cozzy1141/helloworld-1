// Shared harness for the GAP-005 per-channel tests (Azure / Ollama / Bedrock /
// Cohere). Each test exercises the REAL integration path:
//
//   channel_registry_gap005.prepareRequest(channel, ctx)   → url/headers/body
//   completeResponse(adapter, mockUpstreamResponse)         → OpenAI reply / error
//   prepareStream(adapter, mockUpstreamResponse)            → OpenAI SSE
//
// `mockUpstream(route)` is a fetch stand-in: it records every request, asserts
// nothing by itself, and answers with the route's scripted response. That is
// how the tests check URL, headers and body at the exact boundary the Worker
// would hit the provider on.
import assert from 'node:assert/strict';
import { suite, streamResponse, data, enc, parseSse, deltaText, finishReasons } from './helpers_channels_c.mjs';

export { suite, streamResponse, data, parseSse, deltaText, finishReasons };

// route(request) → { status?, headers?, json?, text?, body?: chunks[] }
export function mockUpstream(route) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: { ...(init.headers || {}) }, body: init.body });
    const spec = (await route({ url: String(url), method: init.method, headers: init.headers || {}, body: init.body })) || {};
    if (spec.body) {
      return streamResponse(spec.body, { status: spec.status || 200, contentType: spec.contentType || 'text/event-stream' });
    }
    const text = spec.text !== undefined ? spec.text : JSON.stringify(spec.json ?? {});
    return new Response(text, {
      status: spec.status || 200,
      headers: { 'content-type': 'application/json', ...(spec.headers || {}) },
    });
  };
  return { fetchImpl, calls, last: () => calls[calls.length - 1] };
}

export function jsonBody(call) {
  return JSON.parse(call.body);
}

// Run a reply body through an adapter stream and collect the OpenAI frames.
export async function collectStream(response) {
  const text = await response.text();
  return parseSse(text);
}

export function assertOpenAiChat(reply, { content, promptTokens, completionTokens } = {}) {
  assert.equal(reply.object, 'chat.completion');
  assert.equal(reply.choices[0].message.role, 'assistant');
  if (content !== undefined) assert.equal(reply.choices[0].message.content, content);
  if (promptTokens !== undefined) assert.equal(reply.usage.prompt_tokens, promptTokens);
  if (completionTokens !== undefined) assert.equal(reply.usage.completion_tokens, completionTokens);
  assert.equal(reply.usage.total_tokens, reply.usage.prompt_tokens + reply.usage.completion_tokens);
}

export const bytes = (s) => enc.encode(s);

export function base64(s) {
  return Buffer.from(s, 'utf8').toString('base64');
}
