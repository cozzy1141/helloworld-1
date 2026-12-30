// channels/registry.js — lookup for the native channel adapters (iteration C).
//
// Kept apart from channel_adapter.js / channel_types.js on purpose: those
// modules own the OpenAI / Anthropic / Gemini wire matrix and are wired into
// the relay already. This registry is the single import the relay needs to
// add the five provider-native channel types; nothing here runs until a
// caller asks for an adapter.

import { AZURE_ADAPTER } from './azure.js';
import { OLLAMA_ADAPTER } from './ollama.js';
import { BEDROCK_ADAPTER } from './bedrock.js';
import { COHERE_ADAPTER } from './cohere.js';
import { VERTEX_ADAPTER } from './vertex.js';
import { ChannelError, optionsFromChannel, isObj, KIND_CHAT } from './common.js';

export {
  AZURE_ADAPTER, OLLAMA_ADAPTER, BEDROCK_ADAPTER, COHERE_ADAPTER, VERTEX_ADAPTER,
};

const ADAPTERS = Object.freeze([
  AZURE_ADAPTER, OLLAMA_ADAPTER, BEDROCK_ADAPTER, COHERE_ADAPTER, VERTEX_ADAPTER,
]);

const BY_TYPE = new Map(ADAPTERS.map((a) => [a.channelType, a]));
const BY_ID = new Map(ADAPTERS.map((a) => [a.id, a]));

// Channel type ids served by a native adapter: 3, 4, 33, 34, 41.
export const NATIVE_CHANNEL_TYPES = Object.freeze(ADAPTERS.map((a) => a.channelType));

export function nativeAdapterForChannelType(type) {
  if (type === null || type === undefined || type === '') return null;
  const t = Number(type);
  return Number.isInteger(t) ? (BY_TYPE.get(t) || null) : null;
}

export function nativeAdapterById(id) {
  return BY_ID.get(String(id || '')) || null;
}

export function isNativeChannelType(type) {
  return nativeAdapterForChannelType(type) !== null;
}

// Whether a native channel can serve one request kind ('chat', 'embeddings',
// 'rerank', ...). Lets channel selection skip, say, an Ollama channel for a
// rerank request instead of failing after the channel was picked.
export function nativeChannelSupports(type, kind = KIND_CHAT) {
  const adapter = nativeAdapterForChannelType(type);
  return !!adapter && adapter.kinds.includes(String(kind || KIND_CHAT));
}

// One-call request preparation for a selected channel row.
//
//   channel   the D1 channel row (only `type` and the optional settings
//             columns are read here)
//   ctx       adapter.prepareRequest context; pass the values resolved by
//             channel_failover.channelContext(): { baseUrl: ctx.upstream,
//             apiKey: <selected key>, model: ctx.upstreamModel, body, stream }
//
// Returns { adapter, request } where request = { url, method, headers, body,
// meta }. Throws ChannelError for a local fault and ChannelUpstreamError when
// the provider rejected the channel's credentials (see common.js).
export async function prepareNativeRequest(channel, ctx = {}) {
  const adapter = nativeAdapterForChannelType(channel?.type);
  if (!adapter) {
    throw new ChannelError(`channel type ${channel?.type} has no native adapter`, {
      status: 500, type: 'channel_error', code: 'channel_type_unsupported',
    });
  }
  const options = { ...optionsFromChannel(channel), ...(isObj(ctx.options) ? ctx.options : {}) };
  const request = await adapter.prepareRequest({ ...ctx, options });
  return { adapter, request };
}
