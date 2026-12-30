// channels/gap007_registry.js — GAP-007 vendor registry and relay helpers.
//
// The native adapters themselves live in channels/{dify,baidu,cloudflare,
// tencent,baidu_v2,coze,ali,xunfei,mokaai,xinference}.js and are exposed
// through the tracked channels/native_adapters.js registry.
// This thin module adds only the type→adapter lookup and request/response /
// stream helpers the per-vendor tests exercise. It deliberately does not
// import or modify GAP-005's registry (a parallel work stream owns that file).
//
//   channel { type, key, base_url, other|setting|settings }
//     → prepareRequest() → { url, method, headers, body, meta, adapter }
//     → completeResponse() / prepareStream() → OpenAI reply / chunk stream

import { nativeAdapterFor, isAdaptedError, estimatePromptTokens } from './native_adapters.js';
import { KIND_CHAT, optionsFromChannel } from './common.js';

// Baidu ERNIE, Dify, Cloudflare (batch 1); Tencent TC3, Qianfan v2, Coze (batch 2);
// Ali DashScope, Xunfei Spark, MokaAI, Xinference (remediation).
export const GAP007_CHANNEL_TYPES = Object.freeze([
  15, 17, 18, 23, 37, 39, 44, 46, 47, 49,
]);

// Upstream constant/channel.go: these vendors have NO chat `adaptor.go`; they
// are served by the task/video plugins (already wired in src/tasks and
// matched by src/tasks/routes_gap003.js). Listed here so GAP-007 coverage is
// explicit and the main entry can report them without routing chat to them.
// Replicate is included for registry coverage even where no task plugin is
// deployed: it is never eligible for the OpenAI chat relay.
export const GAP007_VIDEO_TASK_TYPES = Object.freeze({
  kling: 50, jimeng: 51, vidu: 52, doubaoVideo: 54, sora: 55, replicate: 56,
});
export const GAP007_VIDEO_TASK_CHANNEL_TYPES = Object.freeze(
  Object.values(GAP007_VIDEO_TASK_TYPES),
);

export function isGap007VideoTaskChannelType(type) {
  const t = Number(type);
  return Number.isInteger(t) && GAP007_VIDEO_TASK_CHANNEL_TYPES.includes(t);
}

export function gap007VideoTaskTypeForChannel(channel) {
  const t = Number(channel?.type);
  return Object.keys(GAP007_VIDEO_TASK_TYPES).find((k) => GAP007_VIDEO_TASK_TYPES[k] === t) || null;
}
export const REGISTRY = Object.freeze(Object.fromEntries(
  GAP007_CHANNEL_TYPES.map((type) => [type, nativeAdapterFor(type)]),
));

export function adapterForRegisteredType(type) {
  const t = Number(type);
  return Number.isInteger(t) && Object.hasOwn(REGISTRY, t) ? REGISTRY[t] : null;
}

// Alias used by the GAP-005-style per-vendor tests to stay readable.
export const adapterForChannelTypeEx = adapterForRegisteredType;

export async function prepareRegisteredRequest(channel, {
  baseUrl, apiKey, model, body, stream = false, kind = KIND_CHAT,
  fetch: fetchImpl, cache, options: extraOptions, ...extra
} = {}) {
  const adapter = adapterForRegisteredType(channel?.type);
  if (!adapter) throw new Error(`channel type ${channel?.type} has no GAP-007 native adapter`);
  const options = { ...optionsFromChannel(channel), ...(extraOptions || {}) };
  const request = await adapter.prepareRequest({
    ...extra,
    channel, options,
    baseUrl: baseUrl ?? channel?.base_url,
    apiKey: apiKey ?? channel?.key,
    model, body,
    stream: !!stream && String(kind) === KIND_CHAT,
    kind, fetch: fetchImpl, cache,
  });
  if (!request || typeof request.url !== 'string') {
    throw new Error(`adapter ${adapter.id} returned no fetch-ready URL`);
  }
  return { ...request, adapter };
}

// Multi-step native protocols (Coze create → poll → message list) need the
// injected fetch, unlike a single prepareRequest/completeResponse pair.
export async function completeRegisteredInteraction(channel, ctx = {}) {
  const adapter = adapterForRegisteredType(channel?.type);
  if (!adapter || typeof adapter.completeChat !== 'function') {
    throw new Error(`channel type ${channel?.type} has no multi-step GAP-007 helper`);
  }
  const options = { ...optionsFromChannel(channel), ...(ctx.options || {}) };
  const result = await adapter.completeChat({
    ...ctx, channel, options,
    baseUrl: ctx.baseUrl ?? channel?.base_url,
    apiKey: ctx.apiKey ?? channel?.key,
  });
  return { ...result, adapter };
}

export async function completeRegisteredResponse(adapter, res, {
  model, kind = KIND_CHAT, meta,
} = {}) {
  const raw = await res.text();
  let payload = raw;
  try { payload = raw ? JSON.parse(raw) : null; } catch { /* keep raw text */ }

  if (!res.ok) {
    const e = adapter.mapError(res.status, payload, { headers: res.headers, meta: meta || {} });
    if (isAdaptedError(e)) {
      return {
        status: e.status, reply: e.body, errorText: e.errorText,
        type: e.type, code: e.code,
      };
    }
    return {
      status: res.status, reply: payload,
      errorText: typeof payload === 'string' ? payload : (e?.errorText || 'upstream error'),
    };
  }

  const soft = adapter.softError(payload, { headers: res.headers, meta: meta || {} });
  if (soft) {
    return {
      status: soft.status, reply: soft.body, errorText: soft.errorText,
      softError: true, type: soft.type, code: soft.code,
    };
  }
  return {
    status: res.status,
    reply: adapter.parseChatResponse(payload, { model, kind, meta: meta || {} }),
  };
}

export function prepareRelayStream(adapter, res, {
  model, kind = KIND_CHAT, meta, includeUsage = false, headers, onUsage, fallbackUsage,
} = {}) {
  return adapter.transformStream(res, {
    model, kind, meta, includeUsage, headers, onUsage,
    fallbackUsage: fallbackUsage || {
      prompt_tokens: estimatePromptTokens(meta?.body), completion_tokens: 0,
    },
  });
}

// ---- production entry integration -----------------------------------------
//
// Unlike GAP-005, this install does NOT patch module namespaces: it returns a
// stable handle whose resolvers src/index.js calls from its own wrappers.
// That keeps parallel GAP work streams independent and works in both Node and
// workerd. Video/task types are deliberately absent from REGISTRY — they are
// served by the already-wired task plugins, not by a chat adapter.

function withChannelSettings(adapter) {
  const optsFor = (opts = {}) => ({
    ...opts,
    options: { ...optionsFromChannel(opts.channel), ...(opts.options || {}) },
    apiKey: opts.apiKey !== undefined ? opts.apiKey : opts.channel?.key,
  });
  return Object.freeze({
    ...adapter,
    endpoint(baseUrl, opts = {}) {
      return adapter.endpoint(baseUrl ?? opts.channel?.base_url ?? '', optsFor(opts));
    },
    authHeaders(opts = {}) { return adapter.authHeaders(optsFor(opts)); },
    buildChatRequest(body, opts = {}) { return adapter.buildChatRequest(body, optsFor(opts)); },
    parseChatResponse(reply, opts = {}) { return adapter.parseChatResponse(reply, optsFor(opts)); },
    transformStream(res, opts = {}) { return adapter.transformStream(res, optsFor(opts)); },
    mapError(status, payload, opts = {}) { return adapter.mapError(status, payload, optsFor(opts)); },
    softError(payload, opts = {}) { return adapter.softError(payload, optsFor(opts)); },
    prepareRequest(ctx = {}) { return adapter.prepareRequest(optsFor(ctx)); },
    completeChat(ctx = {}) { return adapter.completeChat(optsFor(ctx)); },
  });
}

const ROW_ADAPTERS = Object.freeze(Object.fromEntries(
  GAP007_CHANNEL_TYPES.map((type) => [type, withChannelSettings(REGISTRY[type])]),
));

// 17/44/47 are already OpenAI-compatible by type; only the four originally
// excluded native types need a selection tier. requireExplicitModel prevents a
// catch-all channel from absorbing all traffic.
export const GAP007_SELECT_TYPES = Object.freeze([15, 18, 23, 37, 39, 46, 49]);

export function adapterForGap007Type(type) {
  const t = Number(type);
  return Number.isInteger(t) && Object.hasOwn(ROW_ADAPTERS, t) ? ROW_ADAPTERS[t] : null;
}

export function isGap007Type(type) {
  const t = Number(type);
  return Number.isInteger(t) && (Object.hasOwn(ROW_ADAPTERS, t) || isGap007VideoTaskChannelType(t));
}

export function adapterForGap007Relay(protocol, type) {
  const source = String(protocol || KIND_CHAT).toLowerCase();
  const adapter = adapterForGap007Type(type);
  if (!adapter) return null;
  // GAP-007 adapters speak OpenAI on both sides. Like GAP-005's registered
  // tier, non-OpenAI clients fail closed instead of implicitly converting.
  return source === 'openai' ? adapter : null;
}

export function gap007SelectPlan(protocol = KIND_CHAT, options = {}) {
  const p = String(protocol || KIND_CHAT);
  if (p !== 'openai' && p !== 'responses') return { native: [], fallback: [] };
  const kind = options?.adapterKind || options?.kind || KIND_CHAT;
  const capable = GAP007_SELECT_TYPES.filter((t) => {
    const a = REGISTRY[t];
    return !a?.kinds || a.kinds.includes(kind) || kind === KIND_CHAT;
  });
  return {
    native: [{ types: capable, requireExplicitModel: true, adapterKind: kind, gap007: true }],
    fallback: [],
  };
}

let gap007Installed = null;

export function installGap007() {
  if (gap007Installed) return gap007Installed;
  gap007Installed = Object.freeze({
    installed: true,
    via: 'entry-resolvers',
    REGISTRY: ROW_ADAPTERS,
    REGISTERED_CHANNEL_TYPES: GAP007_CHANNEL_TYPES,
    SELECT_TYPES: GAP007_SELECT_TYPES,
    VIDEO_TASK_CHANNEL_TYPES: GAP007_VIDEO_TASK_CHANNEL_TYPES,
    adapterForChannelType: adapterForGap007Type,
    adapterForRelay: adapterForGap007Relay,
    channelSelectPlan: gap007SelectPlan,
    isRegisteredType: isGap007Type,
  });
  return gap007Installed;
}
