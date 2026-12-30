// channels/bedrock.js — AWS Bedrock native channel (channel type 33).
//
// Upstream: relay/channel/aws/{adaptor,relay-aws,constants,dto}.go. Upstream
// links the AWS SDK; a Worker cannot, so this module implements the two
// pieces the SDK provided — SigV4 request signing (WebCrypto) and the binary
// `application/vnd.amazon.eventstream` framing of streamed replies.
//
//   non-stream  POST {endpoint}/model/{modelId}/invoke
//   stream      POST {endpoint}/model/{modelId}/invoke-with-response-stream
//   endpoint    https://bedrock-runtime.{region}.amazonaws.com (or base_url)
//
// Channel key (upstream format, `|`-separated):
//   AccessKeyId|SecretAccessKey|Region     SigV4
//   BedrockApiKey|Region                   Bedrock API key (Bearer)
//
// Model families:
//   claude       Anthropic Messages body with `anthropic_version:
//                bedrock-2023-05-31`, no `model` / `stream` field
//   titan-text   { inputText, textGenerationConfig }
//   titan-embed  { inputText } → { embedding } (one input per request)
//
// Options (ctx.options, see common.optionsFromChannel):
//   region           overrides the region in the key
//   session_token    STS session token (temporary credentials)
//   cross_region     true / 'auto' → geo prefix from the region (us./eu./apac.),
//                    or an explicit prefix such as 'global'
//   model_family     force the family for opaque ids (application inference
//                    profile ARNs)
//   anthropic_beta   beta flags added to the Claude body
//
// ctx.clientWire = 'anthropic' serves an Anthropic client natively on a Claude
// model: the body is passed through (cache_control, thinking, ... survive),
// the reply is returned unchanged and the stream is Anthropic SSE.

import { fromChatRequest, toChatReply } from '../protocol_convert.js';
import {
  CHANNEL_TYPE_AWS, WIRE_OPENAI, WIRE_ANTHROPIC, KIND_CHAT, KIND_EMBEDDINGS,
  configError, requestError, isObj, num, trimBase, textOfContent, encodeRfc3986,
  bytesToHex, base64ToBytes, sha256Hex,
  chatUsage, chatCompletion, embeddingList, embeddingInputs,
  extractErrorMessage, errorTypeForStatus, mappedError,
  relayStreamAsOpenAi, relayAnthropicStream, makeAnthropicEventReader,
} from './common.js';

export const BEDROCK_SERVICE = 'bedrock';
export const BEDROCK_ANTHROPIC_VERSION = 'bedrock-2023-05-31';
export const BEDROCK_KINDS = Object.freeze([KIND_CHAT, KIND_EMBEDDINGS]);

export const FAMILY_CLAUDE = 'claude';
export const FAMILY_TITAN_TEXT = 'titan-text';
export const FAMILY_TITAN_EMBED = 'titan-embed';

const te = new TextEncoder();

// ---------------------------------------------------------------------------
// SigV4
// ---------------------------------------------------------------------------

async function hmac(keyBytes, data) {
  const key = await crypto.subtle.importKey(
    'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const bytes = typeof data === 'string' ? te.encode(data) : data;
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes));
}

// kSigning = HMAC(HMAC(HMAC(HMAC("AWS4"+secret, date), region), service), "aws4_request")
export async function deriveSigningKey(secretAccessKey, date, region, service) {
  let k = await hmac(te.encode(`AWS4${secretAccessKey}`), date);
  k = await hmac(k, region);
  k = await hmac(k, service);
  return hmac(k, 'aws4_request');
}

// → { amzDate: '20150830T123600Z', date: '20150830' }
export function amzTimestamp(now = Date.now()) {
  const d = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(d.getTime())) throw new Error('invalid signing time');
  const amzDate = d.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate, date: amzDate.slice(0, 8) };
}

// `pathname` is the path exactly as it will be sent (already percent-encoded).
// Every service except S3 signs the path encoded once more.
function canonicalUri(pathname, doubleEncode) {
  const path = pathname || '/';
  if (!doubleEncode) return path;
  return path.split('/').map((seg) => encodeRfc3986(seg)).join('/') || '/';
}

function canonicalQuery(searchParams) {
  const pairs = [];
  for (const [k, v] of searchParams) pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

// Sign one request with AWS Signature Version 4.
//
// Returns { headers, authorization, signature, signedHeaders, canonicalRequest,
// stringToSign }. `headers` are the caller's headers (lower-cased) plus
// x-amz-date / x-amz-security-token / authorization, ready for fetch(); `host`
// is signed but not returned, because fetch derives it from the URL.
//
// `unsignedHeaders` are sent but left out of the signature (headers a proxy
// may rewrite).
export async function signSigV4({
  method = 'POST', url, headers = {}, body = '',
  accessKeyId, secretAccessKey, sessionToken = '',
  region, service, now, doubleEncodePath = true, unsignedHeaders = [],
} = {}) {
  if (!accessKeyId || !secretAccessKey) throw new Error('SigV4 requires an access key id and a secret access key');
  if (!region || !service) throw new Error('SigV4 requires a region and a service');
  const target = url instanceof URL ? url : new URL(String(url));
  const { amzDate, date } = amzTimestamp(now ?? Date.now());

  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    if (value === undefined || value === null) continue;
    out[String(name).toLowerCase()] = String(value);
  }
  delete out.host;
  delete out.authorization;
  out['x-amz-date'] = amzDate;
  if (sessionToken) out['x-amz-security-token'] = String(sessionToken);

  const skip = new Set(unsignedHeaders.map((h) => String(h).toLowerCase()));
  const signing = { host: target.host };
  for (const [name, value] of Object.entries(out)) {
    if (!skip.has(name)) signing[name] = value;
  }
  const names = Object.keys(signing).sort();
  const canonicalHeaders = names
    .map((n) => `${n}:${signing[n].trim().replace(/\s+/g, ' ')}\n`)
    .join('');
  const signedHeaders = names.join(';');

  const payload = typeof body === 'string' ? body : (body ?? '');
  const canonicalRequest = [
    String(method).toUpperCase(),
    canonicalUri(target.pathname, doubleEncodePath),
    canonicalQuery(target.searchParams),
    canonicalHeaders,
    signedHeaders,
    await sha256Hex(payload),
  ].join('\n');

  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = await deriveSigningKey(secretAccessKey, date, region, service);
  const signature = bytesToHex(await hmac(signingKey, stringToSign));
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, `
    + `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  out.authorization = authorization;

  return { headers: out, authorization, signature, signedHeaders, canonicalRequest, stringToSign };
}

// ---------------------------------------------------------------------------
// Channel key / endpoint / model id
// ---------------------------------------------------------------------------

const REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d+$/;

function optionString(options, ...names) {
  for (const name of names) {
    const v = options?.[name];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

// → { mode: 'sigv4', accessKeyId, secretAccessKey, sessionToken, region }
//   { mode: 'api_key', apiKey, region }
export function parseAwsKey(apiKey, options = {}) {
  const parts = String(apiKey || '').split('|').map((p) => p.trim());
  const regionOverride = optionString(options, 'region', 'aws_region');
  let creds;
  // "AccessKeyId|SecretAccessKey" with the region supplied through options.
  const keyPairOnly = parts.length === 2 && parts.every(Boolean) && !!regionOverride
    && /^A[KS]IA[A-Z0-9]{12,}$/.test(parts[0]) && !REGION_RE.test(parts[1]);
  if ((parts.length === 3 && parts.every(Boolean)) || keyPairOnly) {
    creds = {
      mode: 'sigv4',
      accessKeyId: parts[0],
      secretAccessKey: parts[1],
      sessionToken: optionString(options, 'session_token', 'sessionToken'),
      region: regionOverride || parts[2],
    };
  } else if (parts.length === 2 && parts.every(Boolean)) {
    creds = { mode: 'api_key', apiKey: parts[0], region: regionOverride || parts[1] };
  } else {
    // Never echo the key material back in the message.
    throw configError(
      'AWS channel key must be "AccessKeyId|SecretAccessKey|Region" or "BedrockApiKey|Region"',
    );
  }
  if (!REGION_RE.test(creds.region)) throw configError('AWS channel key has an invalid region');
  return creds;
}

// Anthropic model name → Bedrock foundation-model id (upstream awsModelIDMap).
export const BEDROCK_CLAUDE_MODEL_IDS = Object.freeze({
  'claude-3-sonnet-20240229': 'anthropic.claude-3-sonnet-20240229-v1:0',
  'claude-3-opus-20240229': 'anthropic.claude-3-opus-20240229-v1:0',
  'claude-3-haiku-20240307': 'anthropic.claude-3-haiku-20240307-v1:0',
  'claude-3-5-sonnet-20240620': 'anthropic.claude-3-5-sonnet-20240620-v1:0',
  'claude-3-5-sonnet-20241022': 'anthropic.claude-3-5-sonnet-20241022-v2:0',
  'claude-3-5-haiku-20241022': 'anthropic.claude-3-5-haiku-20241022-v1:0',
  'claude-3-7-sonnet-20250219': 'anthropic.claude-3-7-sonnet-20250219-v1:0',
  'claude-sonnet-4-20250514': 'anthropic.claude-sonnet-4-20250514-v1:0',
  'claude-opus-4-20250514': 'anthropic.claude-opus-4-20250514-v1:0',
  'claude-opus-4-1-20250805': 'anthropic.claude-opus-4-1-20250805-v1:0',
  'claude-sonnet-4-5-20250929': 'anthropic.claude-sonnet-4-5-20250929-v1:0',
  'claude-haiku-4-5-20251001': 'anthropic.claude-haiku-4-5-20251001-v1:0',
  'claude-opus-4-5-20251101': 'anthropic.claude-opus-4-5-20251101-v1:0',
});

const GEO_PREFIX_RE = /^(us-gov|us|eu|apac|global|jp|au|ca)\./;

function geoPrefixForRegion(region) {
  if (region.startsWith('us-gov-')) return 'us-gov';
  if (region.startsWith('us-')) return 'us';
  if (region.startsWith('eu-')) return 'eu';
  if (region.startsWith('ap-')) return 'apac';
  throw configError(
    `cross_region needs an explicit prefix for region ${region} (e.g. "global")`,
  );
}

// Resolve the id used in the URL path.
//   * ARNs and ids that already name a provider (`anthropic.…`, `amazon.…`,
//     `us.anthropic.…`) are used as they are
//   * known Anthropic names go through BEDROCK_CLAUDE_MODEL_IDS; an unknown
//     `claude-*` name is assumed to follow the usual `anthropic.<name>-v1:0`
//     pattern (model_mapping overrides it when that guess is wrong)
//   * `titan-*` gets the `amazon.` provider prefix
export function bedrockModelId(model, { region = '', options = {} } = {}) {
  let id = String(model || '').trim();
  if (!id) throw requestError('model is required');
  if (id.startsWith('arn:')) return id;

  if (BEDROCK_CLAUDE_MODEL_IDS[id]) id = BEDROCK_CLAUDE_MODEL_IDS[id];
  else if (/^claude-/.test(id)) id = `anthropic.${id}-v1:0`;
  else if (/^titan-/.test(id)) id = `amazon.${id}`;

  const cross = options.cross_region ?? options.crossRegion;
  if (cross && !GEO_PREFIX_RE.test(id)) {
    const prefix = (cross === true || cross === 'auto') ? geoPrefixForRegion(region) : String(cross).trim();
    if (prefix) id = `${prefix}.${id}`;
  }
  return id;
}

export function bedrockModelFamily(modelId, options = {}) {
  const forced = optionString(options, 'model_family', 'modelFamily');
  if (forced) {
    if ([FAMILY_CLAUDE, FAMILY_TITAN_TEXT, FAMILY_TITAN_EMBED].includes(forced)) return forced;
    throw configError(`unknown AWS model_family "${forced}"`);
  }
  const id = String(modelId || '');
  if (id.includes('anthropic.')) return FAMILY_CLAUDE;
  if (id.includes('amazon.titan-embed')) return FAMILY_TITAN_EMBED;
  if (id.includes('amazon.titan-text') || id.includes('amazon.titan-tg1')) return FAMILY_TITAN_TEXT;
  throw requestError(
    `AWS channel supports Claude and Titan models; cannot serve "${id}"`,
    'model_not_supported',
  );
}

export function bedrockEndpoint(baseUrl, { region, modelId, stream = false } = {}) {
  const root = trimBase(baseUrl) || `https://bedrock-runtime.${region}.amazonaws.com`;
  if (!/^https?:\/\//i.test(root)) throw configError('AWS channel base_url must be an http(s) URL');
  const action = stream ? 'invoke-with-response-stream' : 'invoke';
  // The id is one path segment: `:` (and `/` in ARNs) must be percent-encoded.
  return `${root}/model/${encodeRfc3986(modelId)}/${action}`;
}

// ---------------------------------------------------------------------------
// Request bodies
// ---------------------------------------------------------------------------

function betaList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((v) => v.trim()).filter(Boolean);
  return [];
}

// Anthropic Messages body in Bedrock's dialect: the model is in the URL and
// streaming is chosen by the action, so neither may appear in the body.
export function bedrockClaudeRequest(body, { clientWire = WIRE_OPENAI, options = {}, anthropicBeta } = {}) {
  const out = clientWire === WIRE_ANTHROPIC
    ? { ...(isObj(body) ? body : {}) }
    : fromChatRequest(WIRE_ANTHROPIC, body, { stream: false });
  delete out.model;
  delete out.stream;
  out.anthropic_version = BEDROCK_ANTHROPIC_VERSION;
  if (!num(out.max_tokens)) out.max_tokens = 4096;
  const betas = [...new Set([
    ...betaList(out.anthropic_beta),
    ...betaList(options.anthropic_beta),
    ...betaList(anthropicBeta),
  ])];
  if (betas.length) out.anthropic_beta = betas;
  else delete out.anthropic_beta;
  return out;
}

// Titan text has a single prompt string and no roles; multi-turn history is
// rendered in the User:/Bot: form the Titan prompt guide documents.
export function titanPrompt(messages) {
  const system = [];
  const turns = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!isObj(m)) continue;
    if (Array.isArray(m.content) && m.content.some((p) => isObj(p) && p.type === 'image_url')) {
      throw requestError('Titan text models do not accept image input', 'unsupported_image_input');
    }
    const text = textOfContent(m.content);
    if (!text) continue;
    const role = String(m.role || 'user');
    if (role === 'system' || role === 'developer') system.push(text);
    else turns.push([role === 'assistant' ? 'Bot' : 'User', text]);
  }
  let prompt;
  if (turns.length === 1 && turns[0][0] === 'User') prompt = turns[0][1];
  else if (turns.length) prompt = `${turns.map(([r, t]) => `${r}: ${t}`).join('\n')}\nBot:`;
  else prompt = '';
  if (system.length) prompt = prompt ? `${system.join('\n')}\n\n${prompt}` : system.join('\n');
  if (!prompt) throw requestError('messages must contain text');
  return prompt;
}

export function titanTextRequest(body) {
  const b = isObj(body) ? body : {};
  if (Array.isArray(b.tools) && b.tools.length) {
    throw requestError('Titan text models do not support tool calling', 'unsupported_tools');
  }
  const cfg = {};
  const maxTokens = b.max_completion_tokens ?? b.max_tokens;
  if (maxTokens !== undefined && maxTokens !== null) cfg.maxTokenCount = maxTokens;
  if (b.temperature !== undefined && b.temperature !== null) cfg.temperature = b.temperature;
  if (b.top_p !== undefined && b.top_p !== null) cfg.topP = b.top_p;
  if (typeof b.stop === 'string' && b.stop) cfg.stopSequences = [b.stop];
  else if (Array.isArray(b.stop) && b.stop.length) cfg.stopSequences = b.stop;
  const out = { inputText: titanPrompt(b.messages) };
  if (Object.keys(cfg).length) out.textGenerationConfig = cfg;
  return out;
}

export function titanEmbedRequest(body, { modelId = '' } = {}) {
  const inputs = embeddingInputs(body);
  if (inputs.length !== 1) {
    throw requestError(
      'Titan embedding models accept one input per request',
      'unsupported_batch_input',
    );
  }
  const out = { inputText: inputs[0] };
  // Only the v2 model takes an output size.
  if (body.dimensions !== undefined && body.dimensions !== null && /embed-text-v2/.test(modelId)) {
    out.dimensions = body.dimensions;
  }
  return out;
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream, kind = KIND_CHAT, options = {},
  clientWire = WIRE_OPENAI, anthropicBeta, now,
} = {}) {
  const k = String(kind || KIND_CHAT);
  if (!BEDROCK_KINDS.includes(k)) throw requestError(`AWS channel does not support request kind "${kind}"`);
  const wire = String(clientWire || WIRE_OPENAI);
  const creds = parseAwsKey(apiKey, options);
  const modelId = bedrockModelId(model, { region: creds.region, options });
  const family = bedrockModelFamily(modelId, options);

  if (k === KIND_EMBEDDINGS && family !== FAMILY_TITAN_EMBED) {
    throw requestError(`"${modelId}" is not an embedding model`, 'model_not_supported');
  }
  if (k === KIND_CHAT && family === FAMILY_TITAN_EMBED) {
    throw requestError(`"${modelId}" is an embedding model`, 'model_not_supported');
  }
  if (wire !== WIRE_OPENAI && !(wire === WIRE_ANTHROPIC && family === FAMILY_CLAUDE)) {
    throw requestError(`AWS channel cannot take a ${wire} request for "${modelId}" natively`);
  }

  let shaped;
  if (family === FAMILY_CLAUDE) shaped = bedrockClaudeRequest(body, { clientWire: wire, options, anthropicBeta });
  else if (family === FAMILY_TITAN_TEXT) shaped = titanTextRequest(body);
  else shaped = titanEmbedRequest(isObj(body) ? body : {}, { modelId });

  const streaming = k === KIND_CHAT && !!stream;
  const url = bedrockEndpoint(baseUrl, { region: creds.region, modelId, stream: streaming });
  const payload = JSON.stringify(shaped);
  let headers = { 'content-type': 'application/json' };
  if (streaming) headers['x-amzn-bedrock-accept'] = 'application/json';
  else headers.accept = 'application/json';

  if (creds.mode === 'api_key') {
    headers.authorization = `Bearer ${creds.apiKey}`;
  } else {
    const signed = await signSigV4({
      method: 'POST', url, headers, body: payload,
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
      region: creds.region,
      service: BEDROCK_SERVICE,
      now,
      unsignedHeaders: ['accept'],
    });
    headers = signed.headers;
  }

  return {
    url,
    method: 'POST',
    headers,
    body: payload,
    meta: {
      provider: 'bedrock', kind: k, wire: family, family, modelId,
      region: creds.region, auth: creds.mode, clientWire: wire, stream: streaming,
    },
  };
}

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

const TITAN_FINISH = Object.freeze({
  FINISH: 'stop',
  STOP_CRITERIA_MET: 'stop',
  LENGTH: 'length',
  CONTENT_FILTERED: 'content_filter',
});

export function titanTextReply(payload, { model } = {}) {
  const p = isObj(payload) ? payload : {};
  const result = (Array.isArray(p.results) ? p.results[0] : null) || {};
  return chatCompletion({
    model: model || '',
    content: typeof result.outputText === 'string' ? result.outputText : '',
    finishReason: TITAN_FINISH[result.completionReason] || 'stop',
    usage: chatUsage(p.inputTextTokenCount, result.tokenCount),
  });
}

function familyOf(meta) {
  const family = meta?.family;
  if (!family) throw new Error('bedrock: meta from prepareRequest is required');
  return family;
}

export function parseResponse(payload, { model, meta } = {}) {
  const family = familyOf(meta);
  if (family === FAMILY_CLAUDE) {
    return meta.clientWire === WIRE_ANTHROPIC
      ? payload
      : toChatReply(WIRE_ANTHROPIC, payload, { model });
  }
  if (family === FAMILY_TITAN_EMBED) {
    const p = isObj(payload) ? payload : {};
    return embeddingList(model || '', Array.isArray(p.embedding) ? [p.embedding] : [], p.inputTextTokenCount);
  }
  return titanTextReply(payload, { model });
}

// ---------------------------------------------------------------------------
// AWS event stream (application/vnd.amazon.eventstream)
// ---------------------------------------------------------------------------
//
// message  = prelude(12) | headers | payload | message_crc(4)
// prelude  = total_length(4) | headers_length(4) | prelude_crc(4)
// header   = name_len(1) | name | value_type(1) | value
// Integers are big-endian; both CRCs are CRC-32 (IEEE).

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

const MAX_EVENT_BYTES = 16 * 1024 * 1024;

function parseEventHeaders(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const td = new TextDecoder();
  const out = {};
  let o = 0;
  while (o < bytes.length) {
    const nameLen = bytes[o]; o += 1;
    const name = td.decode(bytes.subarray(o, o + nameLen)); o += nameLen;
    const type = bytes[o]; o += 1;
    switch (type) {
      case 0: out[name] = true; break;
      case 1: out[name] = false; break;
      case 2: out[name] = view.getInt8(o); o += 1; break;
      case 3: out[name] = view.getInt16(o); o += 2; break;
      case 4: out[name] = view.getInt32(o); o += 4; break;
      case 5: out[name] = Number(view.getBigInt64(o)); o += 8; break;
      case 6: { const len = view.getUint16(o); o += 2; out[name] = bytes.slice(o, o + len); o += len; break; }
      case 7: { const len = view.getUint16(o); o += 2; out[name] = td.decode(bytes.subarray(o, o + len)); o += len; break; }
      case 8: out[name] = Number(view.getBigInt64(o)); o += 8; break;
      case 9: out[name] = bytesToHex(bytes.subarray(o, o + 16)); o += 16; break;
      default: throw new Error(`event stream header type ${type} is not supported`);
    }
  }
  return out;
}

// Incremental decoder: push(Uint8Array) → [{ headers, payload: Uint8Array }].
// Throws on a corrupt frame (bad CRC / impossible length).
export function createEventStreamDecoder({ maxMessageBytes = MAX_EVENT_BYTES } = {}) {
  let buf = new Uint8Array(0);
  return {
    get pending() { return buf.length; },
    push(chunk) {
      const incoming = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      if (incoming.length) {
        const merged = new Uint8Array(buf.length + incoming.length);
        merged.set(buf, 0);
        merged.set(incoming, buf.length);
        buf = merged;
      }
      const out = [];
      while (buf.length >= 12) {
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const total = view.getUint32(0);
        const headersLen = view.getUint32(4);
        if (crc32(buf.subarray(0, 8)) !== view.getUint32(8)) {
          throw new Error('event stream prelude checksum mismatch');
        }
        if (total < 16 || total > maxMessageBytes || headersLen > total - 16) {
          throw new Error('event stream frame length is invalid');
        }
        if (buf.length < total) break;
        if (crc32(buf.subarray(0, total - 4)) !== view.getUint32(total - 4)) {
          throw new Error('event stream message checksum mismatch');
        }
        out.push({
          headers: parseEventHeaders(buf.subarray(12, 12 + headersLen)),
          payload: buf.slice(12 + headersLen, total - 4),
        });
        buf = buf.subarray(total);
      }
      return out;
    },
  };
}

// Encode one message (string header values only). Used by tests and mocks.
export function encodeEventStreamMessage(headers = {}, payload = '') {
  const parts = [];
  let headersLen = 0;
  for (const [name, value] of Object.entries(headers)) {
    const n = te.encode(name);
    const v = te.encode(String(value));
    const h = new Uint8Array(1 + n.length + 1 + 2 + v.length);
    h[0] = n.length;
    h.set(n, 1);
    h[1 + n.length] = 7;
    new DataView(h.buffer).setUint16(2 + n.length, v.length);
    h.set(v, 4 + n.length);
    parts.push(h);
    headersLen += h.length;
  }
  const body = typeof payload === 'string' ? te.encode(payload) : payload;
  const total = 12 + headersLen + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headersLen);
  view.setUint32(8, crc32(out.subarray(0, 8)));
  let o = 12;
  for (const h of parts) { out.set(h, o); o += h.length; }
  out.set(body, o);
  view.setUint32(total - 4, crc32(out.subarray(0, total - 4)));
  return out;
}

function streamErrorPayload(type, message) {
  return JSON.stringify({
    type: 'error',
    error: { type: String(type || 'bedrock_stream_error'), message: String(message || 'bedrock stream error') },
  });
}

// Splitter (see common.lineSplitter) for a Bedrock response stream. Each
// `chunk` event wraps the model's own JSON event as base64 in `bytes`; the
// splitter yields that JSON text. Exceptions and framing faults are yielded
// as an Anthropic-style `{ type: "error" }` payload so every reader ends the
// client stream with an error frame instead of a silent truncation.
export function bedrockEventSplitter() {
  const decoder = createEventStreamDecoder();
  const td = new TextDecoder();
  let dead = false;

  function payloadsOf(message) {
    const text = td.decode(message.payload);
    const messageType = message.headers[':message-type'];
    const eventType = message.headers[':event-type'];
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }

    if (messageType === 'exception' || messageType === 'error') {
      const type = message.headers[':exception-type'] || message.headers[':error-code'];
      const detail = (isObj(parsed) && (parsed.message || parsed.Message))
        || message.headers[':error-message'] || text;
      return [streamErrorPayload(type, detail)];
    }
    if (isObj(parsed) && typeof parsed.bytes === 'string') {
      try { return [td.decode(base64ToBytes(parsed.bytes))]; } catch { return []; }
    }
    // A modeled exception delivered as an event (e.g. modelStreamErrorException).
    if (eventType && eventType !== 'chunk' && isObj(parsed) && (parsed.message || parsed.Message)) {
      return [streamErrorPayload(eventType, parsed.message || parsed.Message)];
    }
    return [];
  }

  return {
    push(bytes) {
      if (dead) return [];
      let messages;
      try {
        messages = decoder.push(bytes);
      } catch (e) {
        dead = true;
        return [streamErrorPayload('stream_decode_error', e && e.message)];
      }
      const out = [];
      for (const m of messages) out.push(...payloadsOf(m));
      return out;
    },
    flush() {
      if (dead || !decoder.pending) return [];
      dead = true;
      return [streamErrorPayload('stream_truncated', 'bedrock event stream ended inside a frame')];
    },
  };
}

// Titan text stream chunks:
//   { outputText, index, totalOutputTextTokenCount, completionReason,
//     inputTextTokenCount, "amazon-bedrock-invocationMetrics": {...} }
function makeTitanReader(state) {
  let input = 0;
  let output = 0;
  return (raw) => {
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (ev.type === 'error') return [{ error: extractErrorMessage(ev) || 'bedrock stream error' }];

    const out = [];
    if (typeof ev.outputText === 'string' && ev.outputText) out.push({ delta: { content: ev.outputText } });
    const metrics = isObj(ev['amazon-bedrock-invocationMetrics']) ? ev['amazon-bedrock-invocationMetrics'] : {};
    input = num(metrics.inputTokenCount) || num(ev.inputTextTokenCount) || input;
    output = num(metrics.outputTokenCount) || num(ev.totalOutputTextTokenCount) || output;
    if (input || output) state.usage = chatUsage(input, output);
    if (ev.completionReason) out.push({ finish_reason: TITAN_FINISH[ev.completionReason] || 'stop' });
    return out;
  };
}

export function transformStream(upstreamResponse, opts = {}) {
  const family = familyOf(opts.meta);
  const splitter = bedrockEventSplitter();
  if (family === FAMILY_CLAUDE) {
    if (opts.meta.clientWire === WIRE_ANTHROPIC) {
      return relayAnthropicStream(upstreamResponse, { ...opts, splitter });
    }
    return relayStreamAsOpenAi(upstreamResponse, { ...opts, splitter, makeReader: makeAnthropicEventReader });
  }
  if (family === FAMILY_TITAN_TEXT) {
    return relayStreamAsOpenAi(upstreamResponse, { ...opts, splitter, makeReader: makeTitanReader });
  }
  throw new Error(`bedrock: "${family}" has no streaming reply`);
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const AWS_ERROR_TYPES = Object.freeze({
  ValidationException: 'invalid_request_error',
  AccessDeniedException: 'permission_error',
  UnrecognizedClientException: 'authentication_error',
  InvalidSignatureException: 'authentication_error',
  IncompleteSignatureException: 'authentication_error',
  MissingAuthenticationTokenException: 'authentication_error',
  ExpiredTokenException: 'authentication_error',
  ResourceNotFoundException: 'not_found_error',
  ThrottlingException: 'rate_limit_error',
  ServiceQuotaExceededException: 'rate_limit_error',
  ModelTimeoutException: 'timeout_error',
  ModelNotReadyException: 'api_error',
  ModelErrorException: 'api_error',
  ModelStreamErrorException: 'api_error',
  InternalServerException: 'api_error',
  ServiceUnavailableException: 'api_error',
});

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === name) return String(v ?? '');
  }
  return '';
}

// The exception name comes from the `x-amzn-errortype` header
// ("ValidationException:http://internal.amazon.com/...") or the body's
// `__type` ("com.amazon.coral.service#UnrecognizedClientException").
export function awsExceptionName(payload, headers) {
  const raw = headerValue(headers, 'x-amzn-errortype')
    || (isObj(payload) && typeof payload.__type === 'string' ? payload.__type : '');
  if (!raw) return '';
  return raw.split(':')[0].split('#').pop().trim();
}

// Bedrock errors: an HTTP status, `{ "message": "..." }`, and the exception
// name in a header. The status is kept as AWS sent it (an invalid access key is
// a 403 whose message retry_policy.DISABLE_KEYWORDS already matches).
export function mapError(status, payload, { headers } = {}) {
  const name = awsExceptionName(payload, headers);
  return mappedError({
    status,
    message: extractErrorMessage(payload),
    type: AWS_ERROR_TYPES[name] || errorTypeForStatus(status),
    code: name || null,
    provider: 'aws',
  });
}

// A 2xx InvokeModel reply is always a model reply; a Claude body can still be
// an Anthropic error object.
export function softError(payload, ctx = {}) {
  return isObj(payload) && payload.type === 'error' ? mapError(502, payload, ctx) : null;
}

export const BEDROCK_ADAPTER = Object.freeze({
  id: 'bedrock',
  channelType: CHANNEL_TYPE_AWS,
  protocol: WIRE_OPENAI,
  kinds: BEDROCK_KINDS,
  streamPassthrough: false,
  endpoint: bedrockEndpoint,
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
