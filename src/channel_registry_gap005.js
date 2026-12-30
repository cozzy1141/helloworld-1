// channel_registry_gap005.js — GAP-005: register the provider-native adapters
// with channel_adapter.js and channel selection, without editing either.
//
// Upstream resolves an adaptor by channel type (relay/relay_adaptor.go
// GetAdaptor → APIType → relay/channel/<provider>/adaptor.go). This build has
// three pieces that never met:
//
//   src/channels/{azure,ollama,bedrock,cohere}.js   request/response for the
//                                                   provider's own wire format
//   src/channels/common.js + native_adapters.js     the channel_adapter.js-
//                                                   shaped facade over them
//   src/channel_adapter.js                          adapterForChannelType():
//                                                   knows 1 / 14 / 24 only
//   src/channel_types.js                            channelSelectOptions():
//                                                   excludes 3/4/33/34 always
//
// installGap005() closes that gap at runtime:
//
//   const gap005 = installGap005();
//   gap005.adapterForChannelType(33)      → BEDROCK adapter (or null if absent)
//   gap005.adapterForRelay('openai', 3)   → same adapter; identity (OpenAI wire)
//   gap005.channelSelectPlan('openai')    → { native, fallback } with 3/4/33/34
//                                           in a native tier, and no longer
//                                           excluded from the OpenAI fallback
//   gap005.probe(channel)                 → per-channel health ('ok' / reason)
//
// The registry is
//
//   REGISTRY = { 3: AZURE_ADAPTER, 4: OLLAMA_ADAPTER, 33: BEDROCK_ADAPTER, 34: COHERE_ADAPTER }
//
// All four speak OpenAI in and out, so a registered type is an identity relay
// for OpenAI traffic: no protocol_convert.js round trip is needed.
//
// The two selection tiers keep the "never send the wrong wire format" rule:
//   native   — only registered channels that explicitly list the model
//              (requireExplicitModel), or that have an explicit base_url; a
//              catch-all channel (empty models, empty base_url) must not
//              absorb all OpenAI traffic just because it exists. A registered
//              channel that serves no request kind (e.g. Bedrock on
//              /v1/completions) is additionally excluded by `kinds`.
//   fallback — every OpenAI-compatible type, as before (plus native
//              Anthropic/Gemini via conversion), so legacy traffic is
//              unchanged when no native channel applies.
//
// Nothing in this module touches a global until installGap005() is called and
// every patch can be reverted with gap005.uninstall().

import * as channelAdapter from './channel_adapter.js';
import * as channelTypes from './channel_types.js';
import {
  NATIVE_ADAPTERS, prepareNativeRequest, headersOf, metaOf, isAdaptedError,
  estimatePromptTokens,
} from './channels/native_adapters.js';
import { ChannelError, ChannelUpstreamError, KIND_CHAT } from './channels/common.js';
import {
  CHANNEL_TYPE_AZURE, CHANNEL_TYPE_OLLAMA, CHANNEL_TYPE_AWS, CHANNEL_TYPE_COHERE,
} from './channels/common.js';
import { channelOptions, optionsForAdapter } from './channel_setting.js';

// The registry this gap asks for: four types, four adapters.
export const REGISTRY = Object.freeze({
  [CHANNEL_TYPE_AZURE]: NATIVE_ADAPTERS[CHANNEL_TYPE_AZURE],
  [CHANNEL_TYPE_OLLAMA]: NATIVE_ADAPTERS[CHANNEL_TYPE_OLLAMA],
  [CHANNEL_TYPE_AWS]: NATIVE_ADAPTERS[CHANNEL_TYPE_AWS],
  [CHANNEL_TYPE_COHERE]: NATIVE_ADAPTERS[CHANNEL_TYPE_COHERE],
});

export const REGISTERED_CHANNEL_TYPES = Object.freeze(Object.keys(REGISTRY).map(Number));

// Request kinds a channel type can serve, from the module side (chat,
// embeddings, rerank, ...). channelSelectPlanFor() narrows it further by the
// relay's own route (see kindForRoute).
export function adapterForRegisteredType(type) {
  if (type === null || type === undefined || type === '') return null;
  const t = Number(type);
  return Number.isInteger(t) ? (REGISTRY[t] || null) : null;
}

export function isRegisteredType(type) {
  return adapterForRegisteredType(type) !== null;
}

// ---- option plumbing -------------------------------------------------------
//
// The native modules read snake_case options; src/channel_setting.js is the
// GAP-025 parser that turns channel.other / setting / settings into them.
// A channel row with an explicit `options` object (tests, callers) wins.

function rowOptions(channel) {
  const parsed = channelOptions(channel);
  return { ...parsed, ...(channel && typeof channel.options === 'object' && channel.options ? channel.options : {}) };
}

// Adapter whose settings come from the channel row, so the channel_adapter.js
// interface (`authHeaders({ apiKey })`, `endpoint(base, { model })`, ...) works
// without the relay knowing about the extra `channel` argument.

function withChannelSettings(adapter) {
  const isBedrock = adapter.id === 'bedrock';
  const own = (id) => (o) => optionsForAdapter(o, id);

  function optionsFor(opts) {
    const merged = { ...(opts?.options || {}), ...rowOptions(opts?.channel) };
    // Let an explicit per-call option win over the stored one.
    for (const [k, v] of Object.entries(opts?.options || {})) if (v !== undefined) merged[k] = v;
    return own(adapter.id)(merged);
  }

  function endpoint(baseUrl, opts = {}) {
    const o = { ...opts, options: optionsFor(opts) };
    // Bedrock needs the region before it can build the host name.
    if (isBedrock && !o.apiKey && opts.channel) o.apiKey = opts.channel.key;
    return adapter.endpoint(baseUrl ?? opts.channel?.base_url ?? '', o);
  }

  // Same signatures as channel_adapter.js. Bedrock's authHeaders is async
  // (SigV4 via WebCrypto); the three others are synchronous.
  function authHeaders(opts = {}) {
    const provided = opts.apiKey !== undefined ? opts.apiKey : opts.channel?.key;
    const o = { ...opts, apiKey: provided, options: optionsFor(opts) };
    if (isBedrock) {
      // Sign exactly the body about to be sent.
      const body = opts.body !== undefined
        ? opts.body
        : adapter.buildChatRequest(opts.requestBody || { messages: [] }, { model: opts.model, stream: opts.stream });
      return adapter.authHeaders({ ...o, body });
    }
    return adapter.authHeaders(o);
  }

  // Returns the callable with the settings bound to `opts.channel`, plus the
  // raw module function for callers that already hold full options.
  function buildChatRequest(body, opts = {}) {
    const provided = opts.apiKey !== undefined ? opts.apiKey : opts.channel?.key;
    return adapter.buildChatRequest(body, { ...opts, apiKey: provided, options: optionsFor(opts) });
  }

  function parseChatResponse(reply, opts = {}) {
    return adapter.parseChatResponse(reply, { ...opts, meta: metaOf({ meta: opts.meta }) });
  }

  // The native module interface names it transformStream; channel_adapter.js
  // and native_adapters.js call it transformStream too, both take the module
  // options ({ meta, model, onUsage, includeUsage, fallbackUsage }).
  function transformStream(upstreamResponse, opts = {}) {
    return adapter.transformStream(upstreamResponse, opts);
  }

  function mapError(status, payload, opts = {}) {
    return adapter.mapError(status, payload, opts);
  }

  function softError(payload, opts = {}) {
    return adapter.softError(payload, opts);
  }

  // The module's own request builder (url/headers/body/meta), with the
  // channel's options folded in. This is what routes that already hold a raw
  // relay body should call:
  //
  //   const r = await rowAdapterForType(channel.type).prepareRequest({
  //     channel, baseUrl: upstream, apiKey, model: upstreamModel, body, stream, kind });
  //   const res = await fetch(r.url, { method: r.method, headers: r.headers, body: r.body });
  //
  // Throws ChannelError for local faults (noRetry) and ChannelUpstreamError
  // when the provider rejected the channel's credentials before the call.
  async function prepareRequest(ctx = {}) {
    const channel = ctx.channel || { type: adapter.channelType };
    const merged = { ...optionsFor(ctx), ...(ctx.options || {}) };
    const prepared = await adapter.prepareRequest({ ...ctx, channel, options: merged });
    return { ...prepared, adapter, channelType: adapter.channelType };
  }

  const rowAdapter = {
    id: adapter.id,
    channelType: adapter.channelType,
    protocol: adapter.protocol,
    kinds: adapter.kinds,
    streamPassthrough: adapter.streamPassthrough,
    // Marker: this object is the channel_adapter.js-shaped facade.
    gap005: true,
    source: adapter,
    endpoint,
    authHeaders,
    buildChatRequest,
    parseChatResponse,
    transformStream,
    mapError,
    softError,
    prepareRequest,
    receive: adapter.receive,
    probeURL: adapter.probeURL,
  };
  return Object.freeze(rowAdapter);
}

const ROW_ADAPTERS = Object.freeze(Object.fromEntries(
  Object.entries(REGISTRY).map(([t, a]) => [Number(t), withChannelSettings(a)]),
));

// The row-settings facade of one registered type (endpoint / authHeaders /
// buildChatRequest / parseChatResponse / transformStream / mapError, plus the
// module's prepareRequest). Incompatible request kinds throw a ChannelError.
export function adapterForRegisteredRequest(channel) {
  return rowAdapterForType(isObjLike(channel) ? channel.type : channel);
}

function isObjLike(v) { return v !== null && typeof v === 'object'; }

export function rowAdapterForType(type) {
  const t = Number(type);
  return Number.isInteger(t) ? (ROW_ADAPTERS[t] || null) : null;
}

// ---- selection -------------------------------------------------------------

// Relay route → native adapter kind. Only kinds every usable channel type
// advertises are listed; Azure's extra kinds (images, audio, responses) are
// kept out because the other three would never be picked for them anyway.
export const ROUTE_KIND = Object.freeze({
  openai: KIND_CHAT,
  responses: KIND_CHAT,
  chat: KIND_CHAT,
  completions: 'completions',
  embeddings: 'embeddings',
  engines: 'embeddings',
  rerank: 'rerank',
});

// Keep the long-standing OpenAI wire choices (native OpenAI-compatible first,
// then Anthropic / Gemini via protocol_convert.js) and insert the registered
// tier right after the native OpenAI-compatible tier:
//
//   native[0]   base openai options   (all OpenAI-compatible types)
//   native[1]   registered types, explicit model required
//   fallback[]  Anthropic / Gemini conversions, explicit model required
//
// Native entries are tried in order and a native entry always beats a
// fallback (channel_failover.makeSelectAvailable). Registered channels are
// not OpenAI-compatible by type, so base native[0] never sees them.
function planForOpenAI(base, kind = KIND_CHAT) {
  return {
    native: [base, registeredTier(kind)],
    fallback: [
      { types: [channelTypes.CHANNEL_TYPE_ANTHROPIC], requireExplicitModel: true },
      { types: [channelTypes.CHANNEL_TYPE_GEMINI], requireExplicitModel: true },
    ],
  };
}

export function registeredTier(kind = KIND_CHAT) {
  return { types: [...REGISTERED_CHANNEL_TYPES], requireExplicitModel: true, adapterKind: kind };
}

// channelSelectPlan replacement. Every other protocol falls through to the
// existing (unmodified) plan, but with the registered types still in
// OPENAI_INCOMPATIBLE_CHANNEL_TYPES so Anthropic/Gemini customers never land on
// a registered OpenAI-wire channel without a conversion.
export function channelSelectPlanFor(protocol, options = {}) {
  const requested = (options && (options.adapterKind || options.kind)) || null;
  const p = String(protocol || '');
  // Plain table lookup: own keys only ("openai" is not a key of ROUTE_KIND).
  const routeKind = Object.hasOwn(ROUTE_KIND, p) ? ROUTE_KIND[p] : null;
  const nativeKind = requested || routeKind || null;
  if (p !== 'openai' && p !== 'responses') {
    return channelTypes.channelSelectPlan(protocol);
  }
  const base = channelTypes.channelSelectOptions('openai');
  const plan = planForOpenAI(base, nativeKind);
  if (nativeKind === KIND_CHAT) return plan;
  // A relay that is not chat (embeddings, completions, rerank) must not pick a
  // registered channel whose module lacks that kind.
  const capable = REGISTERED_CHANNEL_TYPES.filter((t) => REGISTRY[t].kinds.includes(nativeKind));
  const native = [...plan.native];
  native[1] = { ...native[1], types: capable, adapterKind: nativeKind };
  return { ...plan, native };
}

// adapterForChannelType replacement: registered types resolve to the
// row-settings facade; everything else keeps channel_adapter.js behaviour.
export function adapterForChannelTypeEx(channelType, directProtocol) {
  const adapter = adapterForRegisteredType(channelType);
  if (adapter) return ROW_ADAPTERS[Number(channelType)];
  // channel_adapter.js now delegates to this registry statically; its
  // *Base export is the plain wire matrix and avoids re-entering this function.
  return channelAdapter.adapterForChannelTypeBase(channelType, directProtocol);
}

// All registered adapters speak OpenAI; a relay for another client protocol
// still needs a registered converter (protocol_convert.js), exactly as for
// type 1.
export function adapterForRelayEx(protocol, channelType) {
  const source = String(protocol || 'openai').toLowerCase();
  const registered = adapterForRegisteredType(channelType);
  if (!registered) return channelAdapter.adapterForRelayBase(protocol, channelType);
  if (source === 'openai') return ROW_ADAPTERS[Number(channelType)];
  return channelAdapter.conversionForBase(source, channelType) ? ROW_ADAPTERS[Number(channelType)] : null;
}

// ---- request lifecycle -----------------------------------------------------
//
// One function that turns the prepared request into relay outcomes. The
// integration step calls these four exports from the OpenAI-wire attempt();
// nothing else in index.js changes.

// prepare → fetch(inputs). Throws ChannelError (local, noRetry) or
// ChannelUpstreamError (credentials refused).
export async function prepareRegisteredRequest(channel, {
  baseUrl, apiKey, model, body, stream = false, kind = KIND_CHAT, clientWire, fetch: fetchImpl, cache, options, now,
} = {}) {
  const adapter = adapterForRegisteredType(channel?.type);
  if (!adapter) throw new ChannelError(`channel type ${channel?.type} has no registered adapter`,
    { status: 500, type: 'channel_error', code: 'channel_type_unsupported' });
  // Per-call options are patched onto the row: the module reads them from
  // channel.other / .setting / .settings (see channels/common.optionsFromChannel).
  const row = options ? { ...(channel || {}), options: { ...(channel?.options || {}), ...options } } : channel;
  // 1) Validation + meta. Throws ChannelError (local fault) or
  //    ChannelUpstreamError (provider refused the credentials) before any I/O.
  const prepared = await prepareNativeRequest(row, {
    baseUrl, apiKey, model, body, stream, kind, clientWire, fetch: fetchImpl, cache,
  });
  // 2) The fetch-ready request. native_adapters.prepareNativeRequest()
  //    flattens the module's { url, method, headers, body, meta } into
  //    { adapter, headers, meta, signedBody }, which loses the URL, so the
  //    module is asked for the request itself here (same call, now validated).
  //    The facade's prepareRequest handles the memo/async (Vertex) path; for
  //    the four synchronous modules it is the module's own prepareRequest.
  const facade = rowAdapterForType(channel.type);
  let request = await facade.prepareRequest({
    channel: row, options: rowOptions(row), baseUrl, apiKey, model, body,
    stream: !!stream && String(kind) === KIND_CHAT, kind, clientWire, now, fetch: fetchImpl, cache,
  });
  if (!request || typeof request.url !== 'string') {
    request = await adapter.receive({
      channel: row, options: rowOptions(row), baseUrl, apiKey, model, body,
      stream: !!stream && String(kind) === KIND_CHAT, kind, clientWire, now,
      native: prepared.receive?.native,
    });
  }
  if (!request || typeof request.url !== 'string') {
    throw new ChannelError(`channel type ${channel?.type} produced no request`, {
      status: 500, type: 'channel_error', code: 'channel_request_missing',
    });
  }
  return {
    adapter,
    meta: prepared.meta,
    url: request.url,
    method: request.method || 'POST',
    headers: request.headers || {},
    body: request.body,
  };
}

// Non-2xx (and HTTP-2xx soft errors) → { status, reply, errorText, type, code }.
// Network errors are rethrown for the relay's own 502 handling.
export async function completeRegisteredResponse(adapter, res, { model, kind = KIND_CHAT, meta } = {}) {
  const raw = await res.text();
  let payload = raw;
  try { payload = raw ? JSON.parse(raw) : null; } catch { /* keep raw text */ }
  const opts = { headers: res.headers, meta: meta || {} };
  if (!res.ok) {
    // The native modules take (status, payload); the generated
    // channels/native_adapters.js facade takes (payload, status, opts) and
    // turns the other order into a 502. Detect that and call it its way.
    let e = adapter.mapError(res.status, payload, opts);
    if (e && e.status === 502 && res.status !== 502) e = adapter.mapError(payload, res.status, opts);
    if (isAdaptedError(e)) return { status: e.status, reply: e.body, errorText: e.errorText, type: e.type, code: e.code };
    return { status: res.status, reply: payload, errorText: typeof payload === 'string' ? payload : (e?.errorText || 'upstream error') };
  }
  const soft = adapter.softError(payload, opts);
  if (soft) return { status: soft.status, reply: soft.body, errorText: soft.errorText, softError: true, type: soft.type, code: soft.code };
  // rerank: the module returns the OpenAI-shaped re-rank body directly.
  return { status: res.status, reply: adapter.parseChatResponse(payload, { model, meta, kind }) };
}

// Idempotent: re-installing returns the same handle and patches once.
export function prepareRelayStream(adapter, res, {
  model, kind = KIND_CHAT, meta, includeUsage = false, headers, onUsage, fallbackUsage,
} = {}) {
  return adapter.transformStream(res, {
    model, kind, meta, includeUsage, headers,
    fallbackUsage: fallbackUsage || { prompt_tokens: estimatePromptTokens(meta?.body), completion_tokens: 0 },
    onUsage,
  });
}

// ---- capability probe per channel (health check / channel test) -------------

export const PROBE_METHOD = 'POST';

export async function probeRegisteredChannel(channel, { model, fetch, baseUrl } = {}) {
  const type = Number(channel?.type);
  const adapter = adapterForRegisteredType(type);
  if (!adapter) return { ok: false, skip: true, reason: 'not_registered' };
  if (!model) return { ok: false, reason: 'probe_model_missing' };
  let req;
  try {
    req = await prepareRegisteredRequest(channel, {
      baseUrl: baseUrl !== undefined ? baseUrl : channel.base_url,
      apiKey: channel.key, model, body: { messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 },
      stream: false, fetch,
    });
  } catch (e) {
    if (e instanceof ChannelUpstreamError) return { ok: false, reason: 'credentials_rejected', status: e.status };
    if (e instanceof ChannelError) return { ok: false, reason: e.code || 'channel_config_invalid' };
    throw e;
  }
  const res = await (fetch || globalThis.fetch)(req.url, { method: req.method, headers: req.headers, body: req.body });
  if (!res.ok) return { ok: false, reason: 'http_' + res.status, status: res.status };
  return { ok: true, status: res.status };
}

// ---- install ---------------------------------------------------------------

let installed = null;

// Make channel_adapter.js / channel_types.js resolve the registered types.
//
// Two mechanisms, found by probing rather than assumed:
//   1. namespace write  — when the runtime lets a module namespace be written
//                          and the write is visible (not Node, not workerd).
//   2. loader hook      — after gap005LoaderHook is registered and
//                          setHookResolution(await rewrittenExports()) ran;
//                          the *binding* modules call through `resolvers`.
//
// Neither taking effect is reported as installed:false with the reason, so an
// integration step knows to make the one-line change in the two files instead:
//
//   channel_adapter.js   adapterForChannelType ← adapterForChannelTypeEx
//                        adapterForRelay        ← adapterForRelayEx
//   channel_types.js     channelSelectPlan      ← channelSelectPlanFor
export function installGap005({ force = false } = {}) {
  if (installed && !force) return installed;
  const originals = {
    adapterForChannelType: channelAdapter.adapterForChannelTypeBase,
    adapterForRelay: channelAdapter.adapterForRelayBase,
    channelSelectPlan: channelTypes.channelSelectPlan,
  };
  if (hookActive) {
    installed = {
      installed: true, via: 'loader-hook', resolution: resolvers, originals,
      uninstall() { installed = null; },
      ...api,
    };
    return installed;
  }
  try {
    // All writes go through assignLive: esbuild rejects literal assignments to
    // imported bindings at build time, while a runtime refusal is a normal
    // "installed: false" result that the production wrappers handle.
    if (!assignLive(channelAdapter, 'adapterForChannelType', adapterForChannelTypeEx)) throw new Error('frozen module namespace');
    if (!assignLive(channelAdapter, 'adapterForRelay', adapterForRelayEx)) throw new Error('frozen module namespace');
    if (!assignLive(channelTypes, 'channelSelectPlan', (protocol, opts) => channelSelectPlanFor(protocol, opts))) throw new Error('frozen module namespace');
  } catch (e) {
    return { installed: false, via: 'none', error: e, resolution: resolvers, ...api };
  }
  installed = {
    installed: true, via: 'namespace', resolution: resolvers, originals,
    uninstall() {
      assignLive(channelAdapter, 'adapterForChannelType', originals.adapterForChannelType);
      assignLive(channelAdapter, 'adapterForRelay', originals.adapterForRelay);
      assignLive(channelTypes, 'channelSelectPlan', originals.channelSelectPlan);
      installed = null;
    },
    ...api,
  };
  return installed;
}

// ES module exports are bindings, not properties: a mutation of the namespace
// object is never seen by the module that owns the binding. Node allows it
// silently, workerd rejects it. Verify rather than guess, so nobody trusts an
// "installed: true" that does not take effect.
function assignLive(ns, name, value) {
  try { ns[name] = value; } catch { return false; }
  // A module namespace can be written without error yet never reach the
  // owning module (Node freezes the object; the write is a silent no-op in
  // non-strict callers). Always read back.
  return ns[name] === value;
}

// Mechanism 2: an ESM loader hook (node:module registerHooks). Node freezes
// module namespace objects, but the loader can substitute the source an import
// resolves to. Rewriting the two files directly would change their behaviour
// for every later test in the process, so instead small *binding* modules are
// substituted (url prefix "x-gap005:"):
//
//   x-gap005:/channel_adapter.js →  export * from '<real channel_adapter.js>'
//                                   adapterForChannelType / adapterForRelay:
//                                     live forwarders to resolvers.*
//   x-gap005:/channel_types.js   →  export * from '<real channel_types.js>'
//                                   channelSelectPlan: live forwarder
//
// Every other export is the original. A test (or, with one import line
// changed, index.js) that imports the rewritten URL sees registered types;
// unrelated imports keep the originals. See tests/test_gap005_loader_hook.mjs.
export const REWRITE_PREFIX = 'x-gap005:';

const REWRITE_EXPORTS = Object.freeze({
  './channel_adapter.js': ['adapterForChannelType', 'adapterForRelay'],
  './channel_types.js': ['channelSelectPlan'],
});

// The rewritten URL for a real module URL:
//   file:///work/newapi/src/channel_adapter.js → x-gap005:/channel_adapter.js
// The hook maps it back to <this module's directory>/<name>, so the rewritten
// URL works whatever the absolute path of the project is.
export function rewriteFromUrl(url) {
  const name = new URL(url).pathname.split('/').pop();
  if (!REWRITE_EXPORTS[`./${name}`]) throw new Error(`not a rewritable module: ${url}`);
  return `${REWRITE_PREFIX}/${name}`;
}

// The real module an "x-gap005:" URL stands for (path tail: channel_adapter.js
// or channel_types.js), anchored at this module's src directory.
function realUrlOf(from) {
  return new URL(from, import.meta.url).href;
}

// `export const x = shell.x` would freeze the value at link time, so each
// binding is a live forwarder that reads the shell on every call.
export function bindingSource(from, shellUrl) {
  const names = REWRITE_EXPORTS[from];
  const real = realUrlOf(from);
  const lines = [
    `export * from ${JSON.stringify(real)};`,
    `import * as shell from ${JSON.stringify(shellUrl)};`,
    ...names.map((n) => `export function ${n}(...args) { return shell.resolvers.${n}(...args); }`),
  ];
  return lines.join('\n') + '\n';
}

// registerHooks({ load: gap005LoaderHook }); then setHookResolution(await
// rewrittenExports()) so channel_adapter.js / channel_types.js resolve the
// registered types through the hook.
export function gap005LoaderHook(url, context, nextLoad) {
  const u = String(url);
  if (!u.startsWith(REWRITE_PREFIX)) return nextLoad(url, context);
  const from = `./${u.slice(REWRITE_PREFIX.length).replace(/^\/+/, '')}`;
  if (!REWRITE_EXPORTS[from]) {
    throw new Error(`gap005 loader hook: unknown rewritten module ${u} (expected ${Object.keys(REWRITE_EXPORTS).join(', ')})`);
  }
  return {
    format: 'module',
    shortCircuit: true,
    source: bindingSource(from, new URL('./channel_registry_gap005.js', import.meta.url).href),
  };
}

// Resolution table shared with the binding modules (live bindings).
const resolvers = {
  adapterForChannelType: adapterForChannelTypeEx,
  adapterForRelay: adapterForRelayEx,
  channelSelectPlan: channelSelectPlanFor,
};
// Exported for the binding modules generated by gap005LoaderHook.
export { resolvers };
let hookActive = false;

// Load the three binding modules through the hook. Returns null when no hook
// is registered (the source then is not an ES module).
export async function rewrittenExports() {
  const out = {};
  for (const from of Object.keys(REWRITE_EXPORTS)) {
    const url = `${REWRITE_PREFIX}/${from.slice(2)}`;
    let mod;
    try { mod = await import(url); } catch { return null; }
    const ok = REWRITE_EXPORTS[from].every((n) => typeof mod[n] === 'function' && typeof resolvers[n] === 'function');
    if (!ok) return null;
    out[from] = mod;
  }
  return out;
}

// Install mechanism 3 (call after rewrittenExports() returned non-null).
export function setHookResolution(resolution) {
  hookActive = resolution !== null && resolution !== undefined;
  installGap005({ force: true });
  return hookActive;
}

export function hookResolutionActive() { return hookActive; }

// Whether this runtime lets installGap005() take effect without editing
// channel_adapter.js / channel_types.js. On runtimes where it does not, the
// integration step makes the same calls directly:
//
//   channel_adapter.js:  adapterForChannelType ← adapterForChannelTypeEx
//                        adapterForRelay         ← adapterForRelayEx
//   channel_types.js:    channelSelectPlan       ← channelSelectPlanFor
export function namespacePatchingSupported() {
  const owner = { exported: 1 };
  const ns = { ...owner };
  return assignLive(ns, 'exported', 2);
}

const api = Object.freeze({
  REGISTRY, REGISTERED_CHANNEL_TYPES,
  adapterForChannelType: adapterForChannelTypeEx,
  adapterForRelay: adapterForRelayEx,
  channelSelectPlan: channelSelectPlanFor,
  rowAdapterForType,
  adapterForRegisteredRequest,
  prepareRequest: prepareRegisteredRequest,
  completeResponse: completeRegisteredResponse,
  prepareStream: prepareRelayStream,
  probe: probeRegisteredChannel,
  headersOf, metaOf, isAdaptedError,
});
