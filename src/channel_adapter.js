// channel_adapter.js — unified channel adapter abstraction.
//
// Upstream new-api resolves an Adaptor by channel type and converts the relay
// request/response into that provider's wire format. The Cloudflare build used
// to hard-code OpenAI/Anthropic/Gemini header and URL construction at each
// relay call site. This module centralises that matrix so:
//
//   * a relay asks for an adapter by (source protocol, channel type);
//   * adapters own endpoint, auth headers, request shaping and response
//     parsing for their wire protocol;
//   * cross-protocol support is explicit: `conversionFor()` returns null until
//     a converter is registered, so a relay can refuse a channel instead of
//     silently sending the wrong wire format.
//
// Native adapters below are identity adapters (same protocol in/out). The
// OpenAI→Anthropic / Anthropic→OpenAI / Gemini conversions build on this
// registry in later iterations.

import {
  CHANNEL_TYPE_OPENAI,
  CHANNEL_TYPE_ANTHROPIC,
  CHANNEL_TYPE_GEMINI,
  CHANNEL_TYPE_VERTEX,
  isOpenAICompatibleChannelType,
  WIRE_OPENAI,
  WIRE_ANTHROPIC,
  WIRE_GEMINI,
  CONVERTERS,
  registerConverter,
} from './channel_types.js';
// GAP-005/GAP-006 static wiring. The registries expose channel_adapter-shaped
// facades; importing them here makes this module resolve registered channel
// types in every runtime (Node, workerd) without a Node loader hook. The
// registries import the *Base resolvers below for their fallbacks, so the
// cycle is one-way at call time and cannot recurse.
import {
  adapterForChannelTypeEx,
  adapterForRelayEx,
} from './channel_registry_gap005.js';
import {
  adapterForChannelType as vertexAdapterForChannelType,
  adapterForRelay as vertexAdapterForRelay,
} from './channel_registry_vertex.js';

// Re-exported for relays that already import the wire names from here.
export { WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI };

const KNOWN_PROTOCOLS = new Set([WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI]);

function trimBase(baseUrl) {
  return String(baseUrl || '').replace(/\/$/, '');
}

// ---------------------------------------------------------------------------
// Native adapters
// ---------------------------------------------------------------------------

const openaiAdapter = Object.freeze({
  id: 'openai',
  protocol: WIRE_OPENAI,
  chatPath: '/v1/chat/completions',

  endpoint(baseUrl) {
    return `${trimBase(baseUrl)}${this.chatPath}`;
  },

  authHeaders({ apiKey } = {}) {
    const h = { 'content-type': 'application/json' };
    if (apiKey) h.authorization = `Bearer ${apiKey}`;
    return h;
  },

  buildChatRequest(body, { model, stream } = {}) {
    const out = { ...body };
    if (model !== undefined) out.model = model;
    if (stream) out.stream = true;
    return out;
  },

  parseChatResponse(reply) {
    return reply;
  },
});

const anthropicAdapter = Object.freeze({
  id: 'anthropic',
  protocol: WIRE_ANTHROPIC,
  chatPath: '/v1/messages',

  endpoint(baseUrl) {
    return `${trimBase(baseUrl)}${this.chatPath}`;
  },

  authHeaders({ apiKey, anthropicVersion } = {}) {
    const h = {
      'content-type': 'application/json',
      'anthropic-version': anthropicVersion || '2023-06-01',
    };
    if (apiKey) h['x-api-key'] = apiKey;
    return h;
  },

  buildChatRequest(body, { model, stream } = {}) {
    const out = { ...body };
    if (model !== undefined) out.model = model;
    if (stream) out.stream = true;
    return out;
  },

  parseChatResponse(reply) {
    return reply;
  },
});

const geminiAdapter = Object.freeze({
  id: 'gemini',
  protocol: WIRE_GEMINI,

  // Gemini puts the model in the path and picks generateContent vs
  // streamGenerateContent; `action` preserves a caller-supplied action
  // (e.g. embedContent / countTokens).
  endpoint(baseUrl, { model, action, stream } = {}) {
    const actionName = action || (stream ? 'streamGenerateContent' : 'generateContent');
    const suffix = stream ? '?alt=sse' : '';
    return `${trimBase(baseUrl)}/v1beta/models/${encodeURIComponent(String(model || ''))}:${actionName}${suffix}`;
  },

  // Gemini SDKs use x-goog-api-key; some OpenAI-compatible gateways expect
  // Bearer, so send both when a key exists.
  authHeaders({ apiKey } = {}) {
    const h = { 'content-type': 'application/json' };
    if (apiKey) {
      h['x-goog-api-key'] = apiKey;
      h.authorization = `Bearer ${apiKey}`;
    }
    return h;
  },

  buildChatRequest(body, { model } = {}) {
    // Gemini carries the model in the URL, not the body.
    return { ...body };
  },

  parseChatResponse(reply) {
    return reply;
  },
});

const ADAPTERS = Object.freeze({
  [WIRE_OPENAI]: openaiAdapter,
  [WIRE_ANTHROPIC]: anthropicAdapter,
  [WIRE_GEMINI]: geminiAdapter,
});

export const OPENAI_ADAPTER = openaiAdapter;
export const ANTHROPIC_ADAPTER = anthropicAdapter;
export const GEMINI_ADAPTER = geminiAdapter;

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export function adapterForProtocol(protocol) {
  return ADAPTERS[String(protocol || WIRE_OPENAI)] || null;
}

// The adapter for a channel's own wire protocol.
//
// A channel without a concrete row (legacy env UPSTREAM_BASE_URL / offline
// echo) is treated as speaking `directProtocol` natively.
// The original wire matrix only (no registries). Kept exported so the
// GAP-005 registry can fall back without re-entering the public resolver.
export function adapterForChannelTypeBase(channelType, directProtocol = WIRE_OPENAI) {
  if (channelType === null || channelType === undefined || channelType === '' || channelType === 'direct') {
    return adapterForProtocol(directProtocol);
  }

  const t = Number(channelType);
  if (!Number.isInteger(t)) return null;

  if (t === CHANNEL_TYPE_ANTHROPIC) return anthropicAdapter;
  if (t === CHANNEL_TYPE_GEMINI) return geminiAdapter;
  if (isOpenAICompatibleChannelType(t)) return openaiAdapter;
  return null;
}

// Production resolution: registered providers (GAP-005/006) first, the
// OpenAI/Anthropic/Gemini matrix last. No loader hook or namespace patch is
// needed: both registries are ordinary static imports.
export function adapterForChannelType(channelType, directProtocol = WIRE_OPENAI) {
  const t = Number(channelType);
  if (Number.isInteger(t) && t === CHANNEL_TYPE_VERTEX) {
    return vertexAdapterForChannelType(channelType, directProtocol);
  }
  return adapterForChannelTypeEx(channelType, directProtocol);
}

// Resolve the adapter for a relay request.
//
//   protocol    the client-facing wire protocol (openai/anthropic/gemini)
//   channelType channels.type, or null/undefined for the direct upstream
//
// Returns an adapter only when the channel can serve `protocol`. Native
// channels of a different protocol would need conversion; until a converter is
// registered, this returns null so the relay can fail closed rather than send
// the wrong wire format.
export function adapterForRelayBase(protocol, channelType) {
  const source = String(protocol || WIRE_OPENAI).toLowerCase();
  if (!KNOWN_PROTOCOLS.has(source)) return null;

  const adapter = adapterForChannelTypeBase(channelType, source);
  if (!adapter) return null;
  if (adapter.protocol === source) return adapter;
  return CONVERTERS.has(`${source}->${adapter.protocol}`) ? adapter : null;
}

export function adapterForRelay(protocol, channelType) {
  const source = String(protocol || WIRE_OPENAI).toLowerCase();
  if (!KNOWN_PROTOCOLS.has(source)) return null;
  if (Number(channelType) === CHANNEL_TYPE_VERTEX) {
    return vertexAdapterForRelay(protocol, channelType);
  }
  return adapterForRelayEx(protocol, channelType);
}

// True when no wire-format conversion is needed.
export function isIdentityRelay(protocol, adapter) {
  return !!adapter && adapter.protocol === String(protocol || WIRE_OPENAI).toLowerCase();
}

// Explicit conversion registry (state lives in channel_types.js to keep the
// static GAP-005 import graph acyclic). registerConverter is re-exported for
// protocol_convert.js / test callers that import it from this module.
export { registerConverter };

export function hasConverter(from, to) {
  return CONVERTERS.has(`${String(from).toLowerCase()}->${String(to).toLowerCase()}`);
}

function conversionForAdapter(source, adapter) {
  if (!adapter) return null;
  if (adapter.protocol === source) {
    return { identity: true, from: source, to: source, converter: null };
  }
  const converter = CONVERTERS.get(`${source}->${adapter.protocol}`);
  if (!converter) return null;
  return { identity: false, from: source, to: adapter.protocol, converter };
}

// Plain (unregistered) matrix only — used by the GAP-005 registry so it can
// fail closed on cross-wire requests without re-entering the public resolver.
export function conversionForBase(protocol, channelType) {
  const source = String(protocol || WIRE_OPENAI).toLowerCase();
  return conversionForAdapter(source, adapterForRelayBase(source, channelType));
}

export function conversionFor(protocol, channelType) {
  const source = String(protocol || WIRE_OPENAI).toLowerCase();
  return conversionForAdapter(source, adapterForRelay(source, channelType));
}

export function supportedConversions() {
  return [...CONVERTERS.keys()];
}

// Channel types that speak `protocol` natively (no conversion needed).
export function nativeChannelTypesForProtocol(protocol) {
  switch (String(protocol || WIRE_OPENAI)) {
    case WIRE_OPENAI: return [CHANNEL_TYPE_OPENAI];
    case WIRE_ANTHROPIC: return [CHANNEL_TYPE_ANTHROPIC];
    case WIRE_GEMINI: return [CHANNEL_TYPE_GEMINI];
    default: return [];
  }
}