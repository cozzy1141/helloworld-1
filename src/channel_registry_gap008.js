// channel_registry_gap008.js — opt-in registry for the AdvancedCustom channel.
//
// GAP-005 keeps its own registry and its own install() mechanism untouched.
// This module deliberately does NOT patch a frozen ESM namespace: callers
// import these three resolvers directly and call registerAdvancedCustomAdapter()
// once at Worker load. Before that call `adapterForChannelType(58)` is null —
// exactly the GAP-005/base contract that tests rely on.

import * as channelAdapter from './channel_adapter.js';
import * as channelTypes from './channel_types.js';
import {
  ADVANCEDCUSTOM_ADAPTER, CHANNEL_TYPE_ADVANCEDCUSTOM, advancedCustomConfig,
  isPluginSourcedRoute, resolvePluginRoute,
} from './channels/advancedcustom.js';

export const REGISTRY = Object.freeze({
  [CHANNEL_TYPE_ADVANCEDCUSTOM]: ADVANCEDCUSTOM_ADAPTER,
});
export { CHANNEL_TYPE_ADVANCEDCUSTOM };

let registered = false;

/** Explicit opt-in. Idempotent; returns the registry handle. */
export function registerAdvancedCustomAdapter() {
  registered = true;
  return {
    registered: true,
    adapter: ADVANCEDCUSTOM_ADAPTER,
    channelType: CHANNEL_TYPE_ADVANCEDCUSTOM,
  };
}
export function isAdvancedCustomRegistered() { return registered; }

export function adapterForChannelType(type, directProtocol = channelAdapter.WIRE_OPENAI) {
  const t = Number(type);
  if (registered && Number.isInteger(t) && t === CHANNEL_TYPE_ADVANCEDCUSTOM) return ADVANCEDCUSTOM_ADAPTER;
  return channelAdapter.adapterForChannelType(type, directProtocol);
}

export function adapterForRelay(protocol, type) {
  const source = String(protocol || channelAdapter.WIRE_OPENAI).toLowerCase();
  if (registered && Number(type) === CHANNEL_TYPE_ADVANCEDCUSTOM) {
    // The declarative adapter speaks OpenAI at the relay boundary. Other
    // client protocols have no registered converter for type 58 yet.
    return source === channelAdapter.WIRE_OPENAI ? ADVANCEDCUSTOM_ADAPTER : null;
  }
  return channelAdapter.adapterForRelay(protocol, type);
}

/**
 * Channel-selection plan: add one native tier for type 58 after the existing
 * tiers (so GAP-005 Azure/Bedrock/Ollama/Cohere, when installed, keep their
 * priority). An AdvancedCustom channel must explicitly list the model; a
 * catch-all must not absorb every request.
 */
export function channelSelectPlanFor(protocol, options = {}) {
  const base = channelTypes.channelSelectPlan(protocol, options);
  if (!registered) return base;
  const p = String(protocol || '');
  if (p !== 'openai' && p !== 'responses') return base;
  // channel_types.channelSelectPlan().native is a single options object;
  // GAP-005's installed plan is an array. Support both shapes.
  const native = Array.isArray(base.native) ? [...base.native] : [base.native];
  if (native.some((tier) => Array.isArray(tier?.types) && tier.types.includes(CHANNEL_TYPE_ADVANCEDCUSTOM))) return base;
  native.push({
    types: [CHANNEL_TYPE_ADVANCEDCUSTOM],
    requireExplicitModel: true,
    adapterKind: 'chat',
  });
  return { ...base, native };
}

/**
 * Q6: the consumption-side gate for plugin routes.
 *
 * Upstream answers a plugin-owned path from the router, so the method/scope
 * mismatch faces are decided before any forwarding happens
 * (`router/plugin-router.go:434`, `router/plugin_router_test.go:122`). The
 * Workers edition has no global plugin path table (deviation D2), so the gate
 * runs where the request is bound to a channel: `requestInfo` carries the
 * client `{method, path}` and the face is returned to the handler instead of
 * an upstream call. Only plugin-sourced routes are gated, so a channel's own
 * advanced_custom routes keep their lenient forwarding (deviation D4).
 *
 * Returns null when the request may proceed.
 */
export function advancedCustomRouteGate(channel, pluginRoutes = [], requestInfo = {}) {
  const path = String(requestInfo?.path ?? '').trim();
  if (!path) return null;
  const routes = advancedCustomConfig(channel, { plugin_routes: pluginRoutes }).routes || [];
  if (!routes.some(isPluginSourcedRoute)) return null;
  const resolved = resolvePluginRoute(
    { routes: routes.filter(isPluginSourcedRoute) },
    { path, method: requestInfo?.method, model: requestInfo?.model, kind: requestInfo?.kind },
  );
  return resolved.face || null;
}

/**
 * Bind a channel row + the enabled plugin route snapshot to the adapter.
 * `relayChannelBinding()` in index.js calls this for type 58; the generic
 * attempt path needs no further changes.
 *
 * `requestInfo` is the client `{method, path}`; it is threaded into every
 * route resolution so an upstream-shaped plugin route (`method` + `path`) is
 * consumed exactly like upstream's router does it (Q6).
 */
export function bindAdvancedCustomChannel(channel, pluginRoutes = [], requestInfo = {}) {
  const config = advancedCustomConfig(channel, { plugin_routes: pluginRoutes });
  const routes = config.routes || [];
  const clientPath = String(requestInfo?.path ?? '').trim();
  const clientMethod = String(requestInfo?.method ?? '').trim();
  const clientModel = String(requestInfo?.model ?? '').trim();
  let last = {};
  const withRoutes = (opts = {}) => ({
    ...opts,
    channel,
    routes,
    // Route matching needs a path: the generic relay calls endpoint() with no
    // options, so remember the path/kind used by buildChatRequest. The client
    // path/method from the request win over the remembered fallback (Q6).
    path: opts.path ?? last.path ?? clientPath,
    method: opts.method ?? last.method ?? clientMethod,
    kind: opts.kind ?? last.kind ?? 'chat',
    // The route's `models` scope is matched against the client-requested
    // model (upstream: the canonical top-level body model), so the request
    // model is the fallback when the caller passes none (chat relay calls
    // endpoint()/authHeaders() before buildChatRequest()).
    model: opts.model ?? last.model ?? clientModel,
    upstreamModel: opts.upstreamModel ?? opts.model ?? last.upstreamModel ?? last.model,
    apiKey: opts.apiKey ?? last.apiKey,
    body: opts.body ?? last.body,
  });
  const adapter = {
    ...ADVANCEDCUSTOM_ADAPTER,
    endpoint(baseUrl, opts = {}) {
      const merged = withRoutes(opts);
      return ADVANCEDCUSTOM_ADAPTER.endpoint(baseUrl, merged);
    },
    authHeaders(opts = {}) {
      const merged = withRoutes(opts);
      last.apiKey = merged.apiKey;
      return ADVANCEDCUSTOM_ADAPTER.authHeaders(merged);
    },
    buildChatRequest(body, opts = {}) {
      const merged = withRoutes({ ...opts, body });
      last = { ...last, ...merged, body };
      return ADVANCEDCUSTOM_ADAPTER.buildChatRequest(body, merged);
    },
    parseChatResponse(reply, opts = {}) {
      return ADVANCEDCUSTOM_ADAPTER.parseChatResponse(reply, withRoutes(opts));
    },
    parseResponse(reply, opts = {}) {
      return ADVANCEDCUSTOM_ADAPTER.parseResponse(reply, withRoutes(opts));
    },
    prepareRequest(ctx = {}) {
      return ADVANCEDCUSTOM_ADAPTER.prepareRequest(withRoutes(ctx));
    },
  };
  return Object.freeze(adapter);
}
