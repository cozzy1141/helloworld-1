// channels/azure.js — Azure OpenAI native channel (channel type 3).
//
// Upstream: relay/channel/openai/adaptor.go, the ChannelTypeAzure branches of
// GetRequestURL / SetupRequestHeader. Azure speaks the OpenAI wire format, but
// three things differ and made the channel unusable through the plain OpenAI
// adapter:
//
//   * the model is a *deployment* in the URL path:
//       {base}/openai/deployments/{deployment}/{task}?api-version={version}
//   * the key travels in an `api-key` header, not `Authorization: Bearer`
//   * every request needs an `api-version` query parameter
//
// Also supported:
//   * the "v1" surface (`{base}/openai/v1/{task}`, model in the body) when the
//     channel's api version is the literal `v1`
//   * the Responses API routing upstream special-cases
//   * Microsoft Entra ID tokens (`options.auth_mode = 'bearer'`)
//
// Options (ctx.options, see common.optionsFromChannel):
//   api_version             default AZURE_DEFAULT_API_VERSION. A bare-string
//                           `other` column is the api version (upstream).
//   azure_responses_version api-version for /responses (default `preview`)
//   remove_dots             legacy: strip `.` from the deployment name
//                           (upstream does this for channels created before
//                           2025-05-10)
//   auth_mode               'api-key' (default) | 'bearer'

import {
  CHANNEL_TYPE_AZURE, WIRE_OPENAI, KIND_CHAT, KIND_EMBEDDINGS,
  configError, requestError, isObj, trimBase, encodeRfc3986,
  extractErrorMessage, errorTypeForStatus, mappedError, hasErrorEnvelope,
  pumpLines, sseDataFrame, fallbackChatUsage, chatUsage, num,
} from './common.js';

// Upstream constant.AzureDefaultAPIVersion.
export const AZURE_DEFAULT_API_VERSION = '2025-04-01-preview';
export const AZURE_V1 = 'v1';

// kind → task path under /openai/deployments/{deployment}/.
const TASKS = Object.freeze({
  [KIND_CHAT]: 'chat/completions',
  'chat/completions': 'chat/completions',
  completions: 'completions',
  [KIND_EMBEDDINGS]: 'embeddings',
  'images/generations': 'images/generations',
  'images/edits': 'images/edits',
  'audio/transcriptions': 'audio/transcriptions',
  'audio/translations': 'audio/translations',
  'audio/speech': 'audio/speech',
  responses: 'responses',
});

export const AZURE_KINDS = Object.freeze(Object.keys(TASKS));

function isPlainObject(v) {
  if (!isObj(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function optionString(options, ...names) {
  for (const name of names) {
    const v = options?.[name];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

export function azureApiVersion(options = {}) {
  return optionString(options, 'api_version', 'apiVersion', 'value') || AZURE_DEFAULT_API_VERSION;
}

// The resource root: operators paste endpoints with or without the /openai
// suffix, so accept both.
export function azureResourceRoot(baseUrl) {
  const root = trimBase(baseUrl).replace(/\/openai(\/v1)?$/i, '');
  if (!root) throw configError('Azure channel requires a base_url (https://<resource>.openai.azure.com)');
  if (!/^https?:\/\//i.test(root)) throw configError('Azure channel base_url must be an http(s) URL');
  return root;
}

export function azureDeployment(model, options = {}) {
  let name = String(model || '').trim();
  if (!name) throw requestError('model is required');
  if (options.remove_dots === true || options.removeDots === true) name = name.replace(/\./g, '');
  return name;
}

// Build the request URL for one task.
export function azureEndpoint(baseUrl, { model, kind = KIND_CHAT, options = {} } = {}) {
  const task = TASKS[String(kind || KIND_CHAT)];
  if (!task) throw requestError(`Azure channel does not support request kind "${kind}"`);
  const root = azureResourceRoot(baseUrl);
  const apiVersion = azureApiVersion(options);

  if (task === 'responses') {
    // Upstream: /openai/v1/responses?api-version=preview, except Cognitive
    // Services hosts, which keep the dated api-version and the legacy path.
    let path = '/openai/v1/responses';
    let version = 'preview';
    if (/cognitiveservices\.azure\.com/i.test(root)) {
      path = '/openai/responses';
      version = apiVersion === AZURE_V1 ? 'preview' : apiVersion;
    }
    const override = optionString(options, 'azure_responses_version', 'azureResponsesVersion');
    if (override) version = override;
    return `${root}${path}?api-version=${encodeRfc3986(version)}`;
  }

  if (apiVersion === AZURE_V1) {
    // v1 surface: OpenAI-shaped paths, deployment name goes in the body.
    return `${root}/openai/v1/${task}`;
  }

  const deployment = azureDeployment(model, options);
  return `${root}/openai/deployments/${encodeRfc3986(deployment)}/${task}`
    + `?api-version=${encodeRfc3986(apiVersion)}`;
}

export function azureAuthHeaders({ apiKey, options = {} } = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw configError('Azure channel requires an API key');
  const mode = optionString(options, 'auth_mode', 'authMode').toLowerCase();
  return mode === 'bearer' ? { authorization: `Bearer ${key}` } : { 'api-key': key };
}

// JSON bodies get the deployment as `model` (required on the v1 surface,
// ignored on the deployment path). Multipart / binary bodies (audio, image
// edits) are passed through untouched so fetch() can set the boundary.
export function azureBuildBody(body, { model, stream, options = {} } = {}) {
  if (!isPlainObject(body)) return body;
  const out = { ...body };
  if (model !== undefined && model !== null && model !== '') out.model = azureDeployment(model, options);
  if (stream === true) out.stream = true;
  else if (stream === false) delete out.stream;
  return out;
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream, kind = KIND_CHAT, options = {},
} = {}) {
  const url = azureEndpoint(baseUrl, { model, kind, options });
  const headers = azureAuthHeaders({ apiKey, options });
  const shaped = azureBuildBody(body, { model, stream, options });
  const isJson = isPlainObject(shaped);
  if (isJson) headers['content-type'] = 'application/json';
  if (stream) headers.accept = 'text/event-stream';
  return {
    url,
    method: 'POST',
    headers,
    body: isJson ? JSON.stringify(shaped) : shaped,
    meta: { provider: 'azure', kind: String(kind || KIND_CHAT), wire: WIRE_OPENAI },
  };
}

// Azure replies are already OpenAI-shaped. Azure-only annotations
// (prompt_filter_results / content_filter_results) are left in place.
export function parseResponse(payload) {
  return payload;
}

// Azure streams are OpenAI SSE, so frames are forwarded verbatim; this only
// watches for the usage frame so billing settles exactly once. Integrators
// that already have an OpenAI passthrough (sse.passthroughUpstreamStream, with
// heartbeat / idle timeout) can use it instead — see `streamPassthrough`.
export function transformStream(upstreamResponse, {
  headers, fallbackUsage = null, onUsage,
} = {}) {
  let usage = null;
  let sawDone = false;
  return pumpLines(upstreamResponse, {
    mode: 'sse',
    headers,
    onData(payload) {
      if (payload === '[DONE]') { sawDone = true; return [sseDataFrame('[DONE]')]; }
      try {
        const ev = JSON.parse(payload);
        if (isObj(ev) && isObj(ev.usage)) {
          const details = isObj(ev.usage.prompt_tokens_details) ? ev.usage.prompt_tokens_details : {};
          const outDetails = isObj(ev.usage.completion_tokens_details) ? ev.usage.completion_tokens_details : {};
          usage = chatUsage(ev.usage.prompt_tokens, ev.usage.completion_tokens, {
            cached: details.cached_tokens, reasoning: outDetails.reasoning_tokens,
          });
        }
      } catch { /* forward unparseable frames untouched */ }
      return [sseDataFrame(payload)];
    },
    finish() {
      // An upstream that dropped the connection without [DONE] still gets a
      // well-formed terminator.
      return sawDone ? [] : [sseDataFrame('[DONE]')];
    },
    finalize() {
      if (onUsage) return onUsage(usage || fallbackChatUsage(fallbackUsage));
      return undefined;
    },
  });
}

// Azure error envelopes:
//   { error: { code, message, type?, param?, innererror: { code, content_filter_result } } }
//   { statusCode, message }                       (API Management front door)
export function mapError(status, payload) {
  const err = isObj(payload) && isObj(payload.error) ? payload.error : {};
  const inner = isObj(err.innererror) ? err.innererror : {};
  const rawCode = err.code ?? (isObj(payload) ? payload.code : null);
  // A numeric code only restates the HTTP status ("401", "429").
  let code = (rawCode === null || rawCode === undefined || /^\d+$/.test(String(rawCode)))
    ? null : String(rawCode);
  const httpStatus = num(status) || num(isObj(payload) ? payload.statusCode : 0);

  let type = typeof err.type === 'string' && err.type ? err.type : errorTypeForStatus(httpStatus);
  if (code === 'content_filter' || inner.code === 'ResponsibleAIPolicyViolation') {
    code = 'content_filter';
    type = 'invalid_request_error';
  } else if (code === 'DeploymentNotFound') {
    type = 'not_found_error';
  }

  return mappedError({
    status: httpStatus,
    message: extractErrorMessage(payload),
    type,
    code,
    provider: 'azure',
  });
}

export function softError(payload, ctx = {}) {
  return hasErrorEnvelope(payload) ? mapError(502, payload, ctx) : null;
}

export const AZURE_ADAPTER = Object.freeze({
  id: 'azure',
  channelType: CHANNEL_TYPE_AZURE,
  protocol: WIRE_OPENAI,
  kinds: AZURE_KINDS,
  // The upstream stream is already OpenAI SSE.
  streamPassthrough: true,
  endpoint: azureEndpoint,
  authHeaders: azureAuthHeaders,
  buildChatRequest: azureBuildBody,
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
