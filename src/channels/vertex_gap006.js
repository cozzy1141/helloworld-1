// channels/vertex_gap006.js — GAP-006 façade over the Vertex AI channel
// (upstream relay/channel/vertex/{adaptor,service_account,url_builder}.go).
//
// The request/reply wire work already lives in ./vertex.js (iteration C).
// This module is the narrow GAP-006 surface and adds only what the gap queue
// asks for:
//
//   1. service-account JWT — RS256 signed with WebCrypto importKey('pkcs8');
//      ./vertex.js owns the implementation, re-exported here so there is one
//      signer (no second crypto path to keep in sync).
//   2. OAuth access token in KV — TTL = expires_in - 60 (expirationTtl).
//      The cache binding is taken from ctx.cache, then ctx.env.KV, so a relay
//      that only has `env` still shares tokens across isolates.
//   3. publisher model URL — upstream BuildPublisherModelURL semantics,
//      including the us/eu multi-region hosts and a one-off API version.
//
// GAP-025 fields are read directly from the channel row (setting / settings /
// other); this module deliberately does not touch schema.sql, migrate.py or
// normalizeChannel().

import {
  parseVertexKey, buildServiceAccountJwt, vertexAccessToken, vertexEndpoint,
  prepareRequest as vertexPrepareRequest, vertexModelTarget, vertexRegion,
  __resetVertexTokenCacheForTests, VERTEX_TOKEN_TTL_MARGIN_SEC,
  GOOGLE_TOKEN_URI, VERTEX_SCOPE, VERTEX_DEFAULT_REGION,
  PUBLISHER_GOOGLE, PUBLISHER_ANTHROPIC,
} from './vertex.js';
import { isObj, requestError } from './common.js';

// The margin is exported by the signer/token module; 3600s → TTL 3540s.
export const VERTEX_GAP006_TTL_MARGIN_SEC = VERTEX_TOKEN_TTL_MARGIN_SEC;

// 1) JWT: reuse the single WebCrypto RS256/PKCS#8 implementation.
export const serviceAccountJwt = buildServiceAccountJwt;
// 2) OAuth token: reuse the single exchange + memory/KV cache implementation.
export const accessToken = vertexAccessToken;
export const resetTokenCache = __resetVertexTokenCacheForTests;
export { GOOGLE_TOKEN_URI, VERTEX_SCOPE };

// 3) Publisher model URL (`{base}/{version}[/projects/{p}/locations/{r}]
//    /publishers/{publisher}/models/{model}:{action}`). Express mode passes an
//    empty projectId, which upstream also does.
//
// `apiKey` is intentionally NOT appended as ?key=: this build sends the express
// key in x-goog-api-key so credentials never land in URLs or request logs.
export function publisherModelUrl(baseUrl, {
  region = VERTEX_DEFAULT_REGION,
  projectId = '',
  publisher = PUBLISHER_GOOGLE,
  model,
  action = 'generateContent',
  version = 'v1',
  sse,
} = {}) {
  if (!action || typeof action !== 'string') throw requestError('Vertex action is required');
  return vertexEndpoint(baseUrl, {
    region, projectId, publisher, model, action, version, sse,
  });
}

// GAP-025 row → adapter options. `setting` and `settings` are JSON objects,
// while `other` keeps upstream's bare-string form (the region for Vertex).
// Explicit ctx.options (already parsed by channel_setting.js when present)
// always win.
export function vertexRowOptions(channel, ctx = {}) {
  const out = {};
  const merge = (raw) => {
    if (isObj(raw)) { Object.assign(out, raw); return; }
    if (typeof raw !== 'string' || !raw.trim().startsWith('{')) return;
    try { const parsed = JSON.parse(raw); if (isObj(parsed)) Object.assign(out, parsed); } catch { /* ignore */ }
  };
  merge(channel?.setting);
  merge(channel?.settings);
  merge(channel?.other);
  if (typeof channel?.other === 'string' && channel.other.trim() && !String(channel.other).trim().startsWith('{')
      && out.region === undefined) {
    out.region = channel.other.trim();
  }
  return { ...out, ...(isObj(ctx.options) ? ctx.options : {}) };
}

// The full prepare step used by native_adapters.js. It folds in GAP-025
// project/region fields and finds the KV binding from either `cache` or `env`.
export async function prepareVertexRequest(ctx = {}) {
  const options = vertexRowOptions(ctx.channel, ctx);
  const prepared = await vertexPrepareRequest({
    ...ctx,
    options,
    cache: ctx.cache || ctx.env?.KV || null,
  });
  if (!prepared.meta?.projectId) {
    try {
      const creds = parseVertexKey(ctx.apiKey ?? ctx.channel?.key, options);
      if (creds.mode === 'service_account') prepared.meta.projectId = creds.projectId;
    } catch { /* prepareRequest already reported the bad key */ }
  }
  return prepared;
}

export { parseVertexKey, vertexModelTarget, vertexRegion, vertexEndpoint };
