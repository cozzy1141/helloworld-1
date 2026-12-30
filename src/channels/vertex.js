// channels/vertex.js — Google Vertex AI native channel (channel type 41).
//
// Upstream: relay/channel/vertex/{adaptor,service_account,relay-vertex,dto}.go.
//
// Vertex serves several publishers behind one endpoint and authenticates with
// a short-lived OAuth access token minted from a service-account key:
//
//   google     …/publishers/google/models/{model}:generateContent
//              …/publishers/google/models/{model}:streamGenerateContent?alt=sse
//              Gemini generateContent wire format
//   anthropic  …/publishers/anthropic/models/{model}:rawPredict
//              …/publishers/anthropic/models/{model}:streamRawPredict
//              Anthropic Messages body with `anthropic_version:
//              vertex-2023-10-16` and no `model` field; SSE stream
//
//   root       https://{region}-aiplatform.googleapis.com/v1/projects/{project}
//              /locations/{region}          (region `global` → no host prefix)
//
// Channel key:
//   * a service-account JSON document (`client_email`, `private_key`,
//     `project_id`): a JWT signed with RS256 (WebCrypto) is exchanged at
//     Google's token endpoint for an access token, cached until shortly
//     before it expires
//   * any other string: a Vertex API key ("express mode"), Google models only
//
// Options (ctx.options, see common.optionsFromChannel):
//   region          a region, or a map { "default": "...", "<model>": "..." };
//                   a bare-string `other` column is the region (upstream).
//                   Default: `global`.
//   project_id      overrides the service account's project
//   anthropic_beta  beta flags sent as the `anthropic-beta` header
//
// ctx.clientWire = 'anthropic' (Claude) / 'gemini' (Google models) passes the
// client body through natively; reply, stream and usage stay in that dialect.

import { fromChatRequest, toChatReply } from '../protocol_convert.js';
import { usageFromGeminiMetadata, mergeGeminiUsageMetadata } from '../gemini.js';
import {
  CHANNEL_TYPE_VERTEX, WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI, KIND_CHAT,
  ChannelUpstreamError, configError, requestError, isObj, num, trimBase, encodeRfc3986,
  base64ToBytes, bytesToBase64Url, sha256Hex,
  extractErrorMessage, errorTypeForStatus, mappedError, hasErrorEnvelope,
  pumpFramed, lineSplitter, sseDataFrame, fallbackChatUsage,
  relayStreamAsOpenAi, relayAnthropicStream, makeAnthropicEventReader,
} from './common.js';

export const VERTEX_KINDS = Object.freeze([KIND_CHAT]);
export const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16';
export const VERTEX_DEFAULT_REGION = 'global';
export const VERTEX_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
export const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';

export const PUBLISHER_GOOGLE = 'google';
export const PUBLISHER_ANTHROPIC = 'anthropic';

const te = new TextEncoder();

function optionString(options, ...names) {
  for (const name of names) {
    const v = options?.[name];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

// ---------------------------------------------------------------------------
// Channel key
// ---------------------------------------------------------------------------

// → { mode: 'service_account', clientEmail, privateKey, privateKeyId, projectId, tokenUri }
//   { mode: 'api_key', apiKey }
export function parseVertexKey(apiKey, options = {}) {
  const raw = String(apiKey || '').trim();
  if (!raw) throw configError('Vertex channel requires a service-account JSON key or an API key');
  const forcedApiKey = optionString(options, 'vertex_key_type', 'vertexKeyType') === 'api_key';
  if (!raw.startsWith('{') || forcedApiKey) return { mode: 'api_key', apiKey: raw };

  let sa;
  try { sa = JSON.parse(raw); } catch { sa = null; }
  // Never echo key material back in the message.
  if (!isObj(sa)) throw configError('Vertex channel key is not valid service-account JSON');
  const clientEmail = typeof sa.client_email === 'string' ? sa.client_email.trim() : '';
  const privateKey = typeof sa.private_key === 'string' ? sa.private_key : '';
  const projectId = optionString(options, 'project_id', 'projectId')
    || (typeof sa.project_id === 'string' ? sa.project_id.trim() : '');
  if (!clientEmail || !privateKey) {
    throw configError('Vertex service-account key needs client_email and private_key');
  }
  if (!projectId) throw configError('Vertex service-account key needs project_id');
  return {
    mode: 'service_account',
    clientEmail,
    privateKey,
    privateKeyId: typeof sa.private_key_id === 'string' ? sa.private_key_id : '',
    projectId,
    tokenUri: safeTokenUri(sa.token_uri),
  };
}

// The token endpoint comes from operator-supplied JSON; only Google's own
// hosts are accepted so a crafted key cannot point the Worker (and a signed
// assertion) at an arbitrary URL.
function safeTokenUri(value) {
  if (typeof value !== 'string' || !value) return GOOGLE_TOKEN_URI;
  try {
    const u = new URL(value);
    if (u.protocol === 'https:' && (u.hostname === 'googleapis.com' || u.hostname.endsWith('.googleapis.com'))) {
      return u.toString();
    }
  } catch { /* fall through */ }
  return GOOGLE_TOKEN_URI;
}

// ---------------------------------------------------------------------------
// Service-account OAuth
// ---------------------------------------------------------------------------

function pemToPkcs8(pem) {
  // A key pasted through several JSON layers may carry literal "\n".
  const text = String(pem || '').replace(/\\n/g, '\n');
  if (/BEGIN RSA PRIVATE KEY/.test(text)) {
    throw configError('Vertex private_key must be PKCS#8 ("BEGIN PRIVATE KEY")');
  }
  const b64 = text
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '');
  if (!b64) throw configError('Vertex private_key is empty');
  try { return base64ToBytes(b64); } catch { throw configError('Vertex private_key is not valid PEM'); }
}

function b64urlJson(obj) {
  return bytesToBase64Url(te.encode(JSON.stringify(obj)));
}

// RS256 JWT bearer assertion (RFC 7523) for the service account.
export async function buildServiceAccountJwt(creds, { now = Date.now(), scope = VERTEX_SCOPE, lifetimeSec = 3600 } = {}) {
  const iat = Math.floor(Number(now) / 1000);
  const header = { alg: 'RS256', typ: 'JWT', ...(creds.privateKeyId ? { kid: creds.privateKeyId } : {}) };
  const claims = {
    iss: creds.clientEmail,
    scope,
    aud: creds.tokenUri || GOOGLE_TOKEN_URI,
    iat,
    exp: iat + lifetimeSec,
  };
  const signingInput = `${b64urlJson(header)}.${b64urlJson(claims)}`;
  let key;
  try {
    key = await crypto.subtle.importKey(
      'pkcs8', pemToPkcs8(creds.privateKey),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
    );
  } catch (e) {
    if (e && e.local) throw e;
    throw configError('Vertex private_key could not be imported as an RSA PKCS#8 key');
  }
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, te.encode(signingInput));
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

// Refresh this long before the real expiry, so a token handed to a long
// streaming request is still valid when the request starts. GAP-006 stores
// the token in KV with TTL = expires_in - 60.
export const VERTEX_TOKEN_TTL_MARGIN_SEC = 60;
const TOKEN_SKEW_SEC = VERTEX_TOKEN_TTL_MARGIN_SEC;
// Per-isolate caches: resolved tokens and in-flight exchanges (so a burst of
// requests on a cold isolate performs one exchange, not one each).
const memoryTokens = new Map();
const pendingTokens = new Map();

export function __resetVertexTokenCacheForTests() {
  memoryTokens.clear();
  pendingTokens.clear();
}

async function tokenCacheKey(creds) {
  // A digest only: the cache key must never contain key material.
  return `vertex:tok:${await sha256Hex(`${creds.clientEmail}\n${creds.privateKeyId}\n${creds.privateKey}`)}`;
}

async function exchangeToken(creds, { fetchImpl, now }) {
  const assertion = await buildServiceAccountJwt(creds, { now });
  const tokenUri = creds.tokenUri || GOOGLE_TOKEN_URI;
  let res;
  try {
    res = await fetchImpl(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=${encodeRfc3986('urn:ietf:params:oauth:grant-type:jwt-bearer')}`
        + `&assertion=${encodeRfc3986(assertion)}`,
    });
  } catch (e) {
    throw new ChannelUpstreamError(mappedError({
      status: 502,
      message: `token exchange failed: ${e && e.message ? e.message : e}`,
      provider: 'vertex',
    }));
  }
  let payload = null;
  try { payload = await res.json(); } catch { payload = null; }
  if (!res.ok || !isObj(payload) || typeof payload.access_token !== 'string' || !payload.access_token) {
    // Google answers a revoked / malformed key with 400 invalid_grant. That is
    // a credential fault of this channel, so report it as 401: retry_policy
    // then fails over and auto-disables exactly as for a rejected API key.
    const rejected = res.status >= 400 && res.status < 500;
    throw new ChannelUpstreamError(mappedError({
      status: rejected ? 401 : (res.status >= 500 ? res.status : 502),
      message: `service account token exchange failed: ${extractErrorMessage(payload) || `HTTP ${res.status}`}`,
      type: rejected ? 'authentication_error' : 'api_error',
      code: isObj(payload) && typeof payload.error === 'string' ? payload.error : null,
      provider: 'vertex',
    }));
  }
  const expiresIn = num(payload.expires_in, 3600) || 3600;
  return { token: payload.access_token, exp: Math.floor(Number(now) / 1000) + expiresIn };
}

// Access token for a service account.
//
//   fetch   injectable fetch (tests)
//   cache   optional KV-shaped store ({ get(key), put(key, value, { expirationTtl }) })
//           shared across isolates; failures are ignored (best effort)
//   now     injectable clock (ms)
export async function vertexAccessToken(creds, {
  fetch: fetchImpl, cache, now = Date.now(), skewSec = TOKEN_SKEW_SEC,
} = {}) {
  if (!creds || creds.mode !== 'service_account') throw configError('Vertex access token needs a service account');
  const doFetch = fetchImpl || ((...args) => fetch(...args));
  const key = await tokenCacheKey(creds);
  const nowSec = Math.floor(Number(now) / 1000);
  const fresh = (entry) => entry && typeof entry.token === 'string' && entry.exp - skewSec > nowSec;

  const cached = memoryTokens.get(key);
  if (fresh(cached)) return cached.token;

  if (cache) {
    try {
      const raw = await cache.get(key);
      const entry = raw ? JSON.parse(raw) : null;
      if (fresh(entry)) {
        memoryTokens.set(key, entry);
        return entry.token;
      }
    } catch { /* cache unavailable: exchange */ }
  }

  if (pendingTokens.has(key)) return (await pendingTokens.get(key)).token;
  const pending = exchangeToken(creds, { fetchImpl: doFetch, now });
  pendingTokens.set(key, pending);
  let entry;
  try {
    entry = await pending;
  } finally {
    pendingTokens.delete(key);
  }
  memoryTokens.set(key, entry);
  if (cache) {
    const ttl = entry.exp - nowSec - skewSec;
    // KV rejects a TTL under 60 seconds.
    if (ttl >= 60) {
      try { await cache.put(key, JSON.stringify(entry), { expirationTtl: ttl }); } catch { /* best effort */ }
    }
  }
  return entry.token;
}

// ---------------------------------------------------------------------------
// Model / region / endpoint
// ---------------------------------------------------------------------------

// Anthropic names whose Vertex id is not simply `<name>@<date>`.
const VERTEX_CLAUDE_MODELS = Object.freeze({
  'claude-3-5-sonnet-20241022': 'claude-3-5-sonnet-v2@20241022',
});

// `claude-3-5-sonnet-20240620` → `claude-3-5-sonnet@20240620`.
export function vertexClaudeModel(model) {
  const name = String(model || '');
  if (name.includes('@')) return name;
  if (VERTEX_CLAUDE_MODELS[name]) return VERTEX_CLAUDE_MODELS[name];
  const m = /^(claude-.+)-(\d{8})$/.exec(name);
  return m ? `${m[1]}@${m[2]}` : name;
}

// → { publisher, model }. A fully qualified `publishers/{p}/models/{m}` name
// is honoured; otherwise Claude names go to Anthropic and the rest to Google.
export function vertexModelTarget(model) {
  let name = String(model || '').trim();
  if (!name) throw requestError('model is required');
  const explicit = /^(?:.*\/)?publishers\/([^/]+)\/models\/([^/:]+)$/.exec(name);
  if (explicit) {
    const publisher = explicit[1];
    return {
      publisher,
      model: publisher === PUBLISHER_ANTHROPIC ? vertexClaudeModel(explicit[2]) : explicit[2],
    };
  }
  while (name.startsWith('models/')) name = name.slice('models/'.length);
  if (/^claude/i.test(name)) return { publisher: PUBLISHER_ANTHROPIC, model: vertexClaudeModel(name) };
  return { publisher: PUBLISHER_GOOGLE, model: name };
}

const REGION_RE = /^[a-z][a-z0-9-]{1,30}$/;

// Upstream url_builder.go: `global`, the `us` / `eu` multi-regions and
// regional endpoints do not share one host pattern.
export function vertexRegionHost(region) {
  const r = String(region || '').trim() || VERTEX_DEFAULT_REGION;
  if (!REGION_RE.test(r)) throw configError('Vertex channel has an invalid region');
  if (r === 'global') return 'aiplatform.googleapis.com';
  if (r === 'us' || r === 'eu') return `aiplatform.${r}.rep.googleapis.com`;
  return `${r}-aiplatform.googleapis.com`;
}

// Region for one model: `options.region` may be a string or a per-model map
// (upstream stores either in the channel's `other` column).
export function vertexRegion(model, options = {}) {
  let raw = options.region ?? options.value;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try { raw = JSON.parse(raw); } catch { /* keep the string; validated below */ }
  }
  let region = '';
  if (isObj(raw)) {
    const names = Array.isArray(model) ? model : [model];
    for (const n of names) {
      if (typeof raw[n] === 'string' && raw[n].trim()) { region = raw[n].trim(); break; }
    }
    if (!region && typeof raw.default === 'string') region = raw.default.trim();
  } else if (typeof raw === 'string') {
    region = raw.trim();
  }
  region = region || VERTEX_DEFAULT_REGION;
  // The region becomes part of the host name.
  if (!REGION_RE.test(region)) throw configError('Vertex channel has an invalid region');
  return region;
}

export function vertexAction(publisher, stream) {
  if (publisher === PUBLISHER_ANTHROPIC) return stream ? 'streamRawPredict' : 'rawPredict';
  return stream ? 'streamGenerateContent' : 'generateContent';
}

export function vertexEndpoint(baseUrl, {
  region = VERTEX_DEFAULT_REGION, projectId = '', publisher = PUBLISHER_GOOGLE, model,
  stream = false, version = 'v1', action, sse: sseOpt,
} = {}) {
  const root = trimBase(baseUrl) || `https://${vertexRegionHost(region)}`;
  if (!/^https?:\/\//i.test(root)) throw configError('Vertex channel base_url must be an http(s) URL');
  const v = String(version || '').trim().replace(/^\/+|\/+$/g, '');
  // Upstream appends the API version once; a base URL already ending in that
  // version (e.g. a regional proxy) must not produce `/v1/v1/...`.
  const versionPath = v && !root.endsWith(`/${v}`) ? `/${v}` : '';
  // Express mode (API key) has no project / location segment.
  const scope = projectId
    ? `/projects/${encodeRfc3986(projectId)}/locations/${encodeRfc3986(region)}`
    : '';
  const verb = action || vertexAction(publisher, stream);
  const sse = sseOpt !== false && /^stream/.test(verb) ? '?alt=sse' : '';
  // Claude ids carry their version after a literal `@` (claude-…@20240620).
  const name = encodeRfc3986(model).replace(/%40/g, '@');
  return `${root}${versionPath}${scope}/publishers/${encodeRfc3986(publisher)}/models/${name}:${verb}${sse}`;
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

function betaList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((v) => v.trim()).filter(Boolean);
  return [];
}

// Anthropic Messages body in Vertex's dialect: the model is in the URL.
export function vertexClaudeRequest(body, { clientWire = WIRE_OPENAI, stream = false } = {}) {
  const out = clientWire === WIRE_ANTHROPIC
    ? { ...(isObj(body) ? body : {}) }
    : fromChatRequest(WIRE_ANTHROPIC, body, { stream: false });
  delete out.model;
  delete out.anthropic_beta;
  out.anthropic_version = VERTEX_ANTHROPIC_VERSION;
  if (!num(out.max_tokens)) out.max_tokens = 4096;
  if (stream) out.stream = true;
  else delete out.stream;
  return out;
}

export function vertexGeminiRequest(body, { clientWire = WIRE_OPENAI, stream = false } = {}) {
  if (clientWire === WIRE_GEMINI) return { ...(isObj(body) ? body : {}) };
  return fromChatRequest(WIRE_GEMINI, body, { stream });
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream, kind = KIND_CHAT, options = {},
  clientWire = WIRE_OPENAI, anthropicBeta, fetch: fetchImpl, cache, now,
} = {}) {
  const k = String(kind || KIND_CHAT);
  if (!VERTEX_KINDS.includes(k)) throw requestError(`Vertex channel does not support request kind "${kind}"`);
  const wire = String(clientWire || WIRE_OPENAI);
  const creds = parseVertexKey(apiKey, options);
  const target = vertexModelTarget(model);
  const { publisher } = target;

  if (publisher !== PUBLISHER_GOOGLE && publisher !== PUBLISHER_ANTHROPIC) {
    throw requestError(
      `Vertex channel supports Google and Anthropic publisher models; cannot serve publisher "${publisher}"`,
      'model_not_supported',
    );
  }
  const native = (wire === WIRE_ANTHROPIC && publisher === PUBLISHER_ANTHROPIC)
    || (wire === WIRE_GEMINI && publisher === PUBLISHER_GOOGLE);
  if (wire !== WIRE_OPENAI && !native) {
    throw requestError(`Vertex channel cannot take a ${wire} request for "${target.model}" natively`);
  }
  if (creds.mode === 'api_key' && publisher !== PUBLISHER_GOOGLE) {
    throw configError('Vertex API-key (express) mode only serves Google models; use a service account for Claude');
  }

  const region = vertexRegion([String(model || ''), target.model], options);
  const streaming = !!stream;
  const url = vertexEndpoint(baseUrl, {
    region,
    projectId: creds.mode === 'service_account' ? creds.projectId : '',
    publisher,
    model: target.model,
    stream: streaming,
    version: optionString(options, 'vertex_api_version') || 'v1',
  });

  const shaped = publisher === PUBLISHER_ANTHROPIC
    ? vertexClaudeRequest(body, { clientWire: wire, stream: streaming })
    : vertexGeminiRequest(body, { clientWire: wire, stream: streaming });

  const headers = { 'content-type': 'application/json' };
  if (streaming) headers.accept = 'text/event-stream';
  if (publisher === PUBLISHER_ANTHROPIC) {
    const betas = [...new Set([
      ...betaList(isObj(body) ? body.anthropic_beta : undefined),
      ...betaList(options.anthropic_beta),
      ...betaList(anthropicBeta),
    ])];
    if (betas.length) headers['anthropic-beta'] = betas.join(',');
  }
  if (creds.mode === 'api_key') {
    // Header, not `?key=`: the key must not end up in URLs and request logs.
    headers['x-goog-api-key'] = creds.apiKey;
  } else {
    headers.authorization = `Bearer ${await vertexAccessToken(creds, { fetch: fetchImpl, cache, now })}`;
  }

  return {
    url,
    method: 'POST',
    headers,
    body: JSON.stringify(shaped),
    meta: {
      provider: 'vertex', kind: k, wire: publisher === PUBLISHER_ANTHROPIC ? WIRE_ANTHROPIC : WIRE_GEMINI,
      publisher, modelId: target.model, region, auth: creds.mode, clientWire: wire, stream: streaming,
    },
  };
}

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

function publisherOf(meta) {
  const publisher = meta?.publisher;
  if (!publisher) throw new Error('vertex: meta from prepareRequest is required');
  return publisher;
}

export function parseResponse(payload, { model, meta } = {}) {
  const publisher = publisherOf(meta);
  if (meta.clientWire !== WIRE_OPENAI && meta.clientWire) return payload;
  return toChatReply(publisher === PUBLISHER_ANTHROPIC ? WIRE_ANTHROPIC : WIRE_GEMINI, payload, { model });
}

const GEMINI_FINISH = Object.freeze({
  STOP: 'stop',
  MAX_TOKENS: 'length',
  SAFETY: 'content_filter',
  RECITATION: 'content_filter',
  BLOCKLIST: 'content_filter',
  PROHIBITED_CONTENT: 'content_filter',
  SPII: 'content_filter',
  IMAGE_SAFETY: 'content_filter',
});

function makeGeminiReader(state) {
  let metadata = null;
  let toolIndex = 0;
  return (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (Array.isArray(ev)) ev = ev[0];
    if (!isObj(ev)) return [];
    if (ev.error) return [{ error: extractErrorMessage(ev) || 'vertex stream error' }];

    if (isObj(ev.usageMetadata)) {
      metadata = mergeGeminiUsageMetadata(metadata, ev.usageMetadata);
      state.usage = usageFromGeminiMetadata(metadata);
    }
    const out = [];
    const candidate = (Array.isArray(ev.candidates) ? ev.candidates[0] : null) || {};
    const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
    for (const p of parts) {
      if (!isObj(p)) continue;
      if (typeof p.text === 'string' && p.text) {
        out.push({ delta: p.thought === true ? { reasoning_content: p.text } : { content: p.text } });
      } else if (isObj(p.functionCall) && p.functionCall.name) {
        // Gemini sends each function call whole.
        out.push({
          delta: {
            tool_calls: [{
              index: toolIndex++,
              id: `call_${crypto.randomUUID()}`,
              type: 'function',
              function: {
                name: String(p.functionCall.name),
                arguments: JSON.stringify(p.functionCall.args || {}),
              },
            }],
          },
        });
      }
    }
    if (candidate.finishReason) {
      const mapped = GEMINI_FINISH[candidate.finishReason] || 'stop';
      out.push({ finish_reason: toolIndex && mapped === 'stop' ? 'tool_calls' : mapped });
    } else if (isObj(ev.promptFeedback) && ev.promptFeedback.blockReason) {
      out.push({ finish_reason: 'content_filter' });
    }
    return out;
  };
}

// Native passthrough for a Gemini client: frames are forwarded verbatim.
// `onUsage` receives the merged Gemini `usageMetadata` (that relay's dialect).
function relayGeminiStream(upstreamResponse, { headers, fallbackUsage = null, onUsage } = {}) {
  let metadata = null;
  return pumpFramed(upstreamResponse, {
    splitter: lineSplitter('sse'),
    headers,
    onData(payload) {
      try {
        const ev = JSON.parse(payload);
        const first = Array.isArray(ev) ? ev[0] : ev;
        if (isObj(first) && isObj(first.usageMetadata)) {
          metadata = mergeGeminiUsageMetadata(metadata, first.usageMetadata);
        }
      } catch { /* forward unparseable frames untouched */ }
      return [sseDataFrame(payload)];
    },
    finalize() {
      if (!onUsage) return undefined;
      if (metadata) return onUsage(metadata);
      const u = fallbackChatUsage(fallbackUsage);
      return onUsage({
        promptTokenCount: u.prompt_tokens,
        candidatesTokenCount: u.completion_tokens,
        totalTokenCount: u.total_tokens,
      });
    },
  });
}

export function transformStream(upstreamResponse, opts = {}) {
  const publisher = publisherOf(opts.meta);
  const wire = opts.meta.clientWire || WIRE_OPENAI;
  if (publisher === PUBLISHER_ANTHROPIC) {
    if (wire === WIRE_ANTHROPIC) return relayAnthropicStream(upstreamResponse, opts);
    return relayStreamAsOpenAi(upstreamResponse, { ...opts, mode: 'sse', makeReader: makeAnthropicEventReader });
  }
  if (wire === WIRE_GEMINI) return relayGeminiStream(upstreamResponse, opts);
  return relayStreamAsOpenAi(upstreamResponse, { ...opts, mode: 'sse', makeReader: makeGeminiReader });
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

// Google:    { error: { code, message, status } }   (sometimes wrapped in [ ])
// Anthropic: { type: "error", error: { type, message } }
export function mapError(status, payload) {
  const first = Array.isArray(payload) ? payload[0] : payload;
  const err = isObj(first) && isObj(first.error) ? first.error : {};
  // A soft error (HTTP 2xx) carries its real status in the envelope.
  const httpStatus = (num(status) >= 400 ? num(status) : 0) || num(err.code);
  let code = null;
  if (typeof err.status === 'string' && err.status) code = err.status;
  else if (typeof err.type === 'string' && err.type) code = err.type;
  return mappedError({
    status: httpStatus,
    message: extractErrorMessage(first),
    type: errorTypeForStatus(httpStatus),
    code,
    provider: 'vertex',
  });
}

export function softError(payload, ctx = {}) {
  return hasErrorEnvelope(payload) ? mapError(0, payload, ctx) : null;
}

export const VERTEX_ADAPTER = Object.freeze({
  id: 'vertex',
  channelType: CHANNEL_TYPE_VERTEX,
  protocol: WIRE_OPENAI,
  kinds: VERTEX_KINDS,
  streamPassthrough: false,
  endpoint: vertexEndpoint,
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
