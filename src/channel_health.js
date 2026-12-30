// Iteration 23: channel health operations (connectivity test + balance query).
//
// Upstream New API exposes two operator features the Cloudflare build was
// missing entirely:
//   * controller/channel-test.go   GET /api/channel/test/:id  (single test)
//                                  GET /api/channel/test      (batch test)
//   * controller/channel-billing.go GET /api/channel/update_balance/:id
//                                   GET /api/channel/update_balance
// Both are admin-only in upstream and are used to spot dead keys / exhausted
// balances before real traffic fails.
//
// This module is deliberately pure (no fetch, no D1) so every decision —
// URL/method/body construction, response validation, auto-disable matching,
// OpenAI-compatible balance math — can be unit-tested without a Worker.
// The Worker handler in src/index.js performs the network calls, persists the
// telemetry columns and writes the audit trail.
//
// Cloudflare Workers constraints honoured here:
//   * bounded fan-out per invocation (subrequest + CPU limits), see MAX_*.
//   * bounded response reading (only small JSON bodies are needed).
//   * per-request AbortSignal timeout lives in the handler (TEST_TIMEOUT_MS).

// Iteration 36: probes for native Gemini channels (type 24) reuse the relay's
// URL/header rules so a green probe implies a working /v1beta route.
import { geminiUpstreamUrl } from './gemini.js';

export const CHANNEL_STATUS_ENABLED = 1;
export const CHANNEL_STATUS_DISABLED = 2;
export const CHANNEL_STATUS_AUTO_DISABLED = 3;

// Upstream tests channels through a task queue and can afford hundreds of
// channels per run. A single Worker invocation cannot: every channel test is a
// fetch (subrequest) plus D1 writes. 10 channels x (1 fetch + 2 D1 ops) stays
// well inside the paid-plan subrequest budget and answers fast enough for the
// admin console; larger fleets are tested by repeated (paged) calls.
export const MAX_TEST_CHANNELS = 10;
export const MAX_BALANCE_CHANNELS = 5;
export const TEST_CONCURRENCY = 4;
export const BALANCE_CONCURRENCY = 2;
export const TEST_TIMEOUT_MS = 15000;
export const BALANCE_TIMEOUT_MS = 10000;
export const MAX_RESPONSE_BYTES = 64 * 1024;
export const MAX_ERROR_CHARS = 300;
export const MAX_MODEL_CHARS = 100;

// Upstream hard-codes `max_tokens: 16` and a one-word prompt for channel tests
// (controller/channel-test.go buildTestRequest). Keeping the same shape makes
// the CF probe representative of a real minimal relay request.
export const TEST_PROMPT = 'hi';
export const TEST_MAX_TOKENS = 16;
export const ANTHROPIC_VERSION = '2023-06-01';

// Upstream operation_setting defaults: auto-disable on HTTP 401 and on these
// keywords (matched case-insensitively against the upstream error message).
export const DEFAULT_AUTO_DISABLE_STATUS_CODES = '401';
export const DEFAULT_AUTO_DISABLE_KEYWORDS = [
  'Your credit balance is too low',
  'This organization has been disabled.',
  'You exceeded your current quota',
  'Permission denied',
  'The security token included in the request is invalid',
  'Operation not allowed',
  'Your account is not authorized',
];

// Upstream constant.ChannelTypeAnthropic = 14. Every other stored type in this
// build relays the OpenAI chat-completions protocol.
export const CHANNEL_TYPE_ANTHROPIC = 14;
// Upstream constant.ChannelTypeGemini = 24 — native /v1beta wire format, so a
// probe must speak Gemini (path carries model+action, x-goog-api-key) instead
// of the OpenAI body.
export const CHANNEL_TYPE_GEMINI = 24;

const ENDPOINT_ALIASES = {
  openai: 'openai',
  chat: 'openai',
  'chat/completions': 'openai',
  completions: 'openai',
  anthropic: 'anthropic',
  claude: 'anthropic',
  messages: 'anthropic',
  responses: 'responses',
  response: 'responses',
  gemini: 'gemini',
  generatecontent: 'gemini',
  'generate-content': 'gemini',
};

export function parseBooleanFlag(raw, def = false) {
  if (raw === undefined || raw === null || raw === '') return def;
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  return def;
}

// Channel base URLs are API roots, exactly like the relay treats them:
// `{base_url}/v1/chat/completions`. We never rewrite `/v1` suffixes, so a green
// probe proves the real relay URL is reachable instead of testing a different
// path than production uses.
export function normalizeBaseUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { error: '渠道未配置 base_url，无法测试或查询余额' };
  let u;
  try { u = new URL(s); } catch { return { error: 'base_url 不是合法的 URL' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { error: 'base_url 仅支持 http/https 协议' };
  }
  if (u.username || u.password) return { error: 'base_url 不能包含账号密码' };
  if (u.search || u.hash) return { error: 'base_url 不能包含查询串或锚点' };
  const path = u.pathname.replace(/\/+$/, '');
  return { base: `${u.origin}${path}` };
}

export function resolveTestEndpoint(channel, requested) {
  const raw = requested === undefined || requested === null ? '' : String(requested).trim();
  if (raw) {
    const ep = ENDPOINT_ALIASES[raw.toLowerCase()];
    if (!ep) return { error: '不支持的 endpoint，仅支持 openai/anthropic/responses/gemini' };
    return { endpoint: ep };
  }
  if (Number(channel?.type) === CHANNEL_TYPE_ANTHROPIC) return { endpoint: 'anthropic' };
  if (Number(channel?.type) === CHANNEL_TYPE_GEMINI) return { endpoint: 'gemini' };
  return { endpoint: 'openai' };
}

function sanitizeModel(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return {};
  if (s.length > MAX_MODEL_CHARS) return { error: `模型名称过长（最多 ${MAX_MODEL_CHARS} 字符）` };
  // Model names never contain whitespace or control characters; rejecting them
  // keeps the probe body deterministic and the persisted test_model clean.
  if (!/^[^\s\u0000-\u001f]+$/.test(s)) return { error: '模型名称不合法' };
  return { model: s };
}

export function pickTestModel(channel, requested) {
  const requestedModel = sanitizeModel(requested);
  if (requestedModel.error) return requestedModel;
  if (requestedModel.model) return requestedModel;
  const stored = sanitizeModel(channel?.test_model);
  if (stored.model) return stored;
  const list = String(channel?.models ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  if (list.length) return { model: list[0] };
  return { error: '渠道未配置模型：请先填写 models，或在测试时用 ?model= 指定' };
}

function authHeaders(channel, endpoint) {
  const key = String(channel?.key ?? '').trim();
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (!key) return headers;
  if (endpoint === 'anthropic') {
    headers['x-api-key'] = key;
    headers['anthropic-version'] = ANTHROPIC_VERSION;
  } else if (endpoint === 'gemini') {
    // Gemini authenticates with x-goog-api-key (upstream gemini adaptor).
    headers['x-goog-api-key'] = key;
  } else {
    headers.authorization = `Bearer ${key}`;
  }
  return headers;
}

// Build the probe request exactly the way the relay builds a real one.
// Returns {url, init, endpoint, model} or {error}.
export function buildChannelTestRequest(channel, { model, endpoint, prompt } = {}) {
  const baseRes = normalizeBaseUrl(channel?.base_url);
  if (baseRes.error) return baseRes;
  const epRes = resolveTestEndpoint(channel, endpoint);
  if (epRes.error) return epRes;
  const modelRes = pickTestModel(channel, model);
  if (modelRes.error) return modelRes;

  const ep = epRes.endpoint;
  const text = String(prompt ?? TEST_PROMPT).slice(0, 200) || TEST_PROMPT;
  let path;
  let body;
  let url;
  if (ep === 'anthropic') {
    path = '/v1/messages';
    body = {
      model: modelRes.model,
      max_tokens: TEST_MAX_TOKENS,
      messages: [{ role: 'user', content: text }],
    };
  } else if (ep === 'responses') {
    path = '/v1/responses';
    body = {
      model: modelRes.model,
      input: text,
      max_output_tokens: TEST_MAX_TOKENS,
    };
  } else if (ep === 'gemini') {
    // Native Gemini keeps the model and the action in the path and expects
    // x-goog-api-key, so the URL is built by the shared helper instead of a
    // simple base+path concatenation.
    url = geminiUpstreamUrl(baseRes.base, modelRes.model, 'generateContent', false);
    body = {
      contents: [{ role: 'user', parts: [{ text }] }],
      generationConfig: { maxOutputTokens: TEST_MAX_TOKENS },
    };
  } else {
    path = '/v1/chat/completions';
    body = {
      model: modelRes.model,
      messages: [{ role: 'user', content: text }],
      max_tokens: TEST_MAX_TOKENS,
      stream: false,
    };
  }
  return {
    url: url || `${baseRes.base}${path}`,
    endpoint: ep,
    model: modelRes.model,
    init: {
      method: 'POST',
      headers: authHeaders(channel, ep),
      body: JSON.stringify(body),
    },
  };
}

// Upstream proxies wrap failures in several envelopes:
//   {"error":{"message":"..."}} | {"error":"..."} | {"message":"..."} |
//   {"msg":"..."} (one-api style) | plain text (HTML gateways / nginx).
export function extractUpstreamError(body) {
  const raw = String(body ?? '').trim();
  if (!raw) return '';
  let payload = null;
  try { payload = JSON.parse(raw); } catch { /* plain text */ }
  if (payload && typeof payload === 'object') {
    const e = payload.error;
    if (typeof e === 'string' && e.trim()) return e.trim();
    if (e && typeof e === 'object' && typeof e.message === 'string' && e.message.trim()) return e.message.trim();
    for (const k of ['message', 'msg', 'detail', 'error_msg']) {
      if (typeof payload[k] === 'string' && payload[k].trim()) return payload[k].trim();
    }
  }
  return raw;
}

function truncate(text, max = MAX_ERROR_CHARS) {
  const s = String(text ?? '');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

// A 2xx answer is not automatically a pass: many relay providers answer 200
// with `{"error": ...}` and some gateways answer HTML. Validate the envelope
// the same way the relay's consumers would.
export function validateTestPayload(payload, endpoint) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, message: '上游响应不是 JSON 对象' };
  }
  if (payload.error) {
    const msg = extractUpstreamError(JSON.stringify({ error: payload.error }));
    return { ok: false, message: truncate(msg || '上游返回错误') };
  }
  if (endpoint === 'anthropic') {
    const good = payload.type === 'message' || Array.isArray(payload.content);
    return good
      ? { ok: true, message: '' }
      : { ok: false, message: '响应不是有效的 Anthropic message 结构' };
  }
  if (endpoint === 'responses') {
    const good = payload.object === 'response' || Array.isArray(payload.output);
    return good
      ? { ok: true, message: '' }
      : { ok: false, message: '响应不是有效的 Responses 对象结构' };
  }
  if (endpoint === 'gemini') {
    // A successful generateContent always carries at least one candidate, and
    // promptFeedback.blockReason marks a prompt blocked by safety filters.
    const good = Array.isArray(payload.candidates) && payload.candidates.length > 0;
    return good
      ? { ok: true, message: '' }
      : { ok: false, message: '响应不是有效的 Gemini candidates 结构' };
  }
  const good = Array.isArray(payload.choices) && payload.choices.length > 0;
  return good
    ? { ok: true, message: '' }
    : { ok: false, message: '响应不是有效的 chat.completion 结构' };
}

// status 0 means "fetch threw" (DNS/connect/TLS/timeout).
export function summarizeTestResult({ status, body, latencyMs, endpoint } = {}) {
  const ms = Math.max(0, Math.round(Number(latencyMs) || 0));
  const code = Number(status);
  if (!Number.isFinite(code) || code <= 0) {
    return {
      ok: false, http_status: 0, response_time_ms: ms,
      message: '无法连接上游（网络错误或超时）',
    };
  }
  if (code < 200 || code >= 300) {
    const detail = extractUpstreamError(body);
    return {
      ok: false, http_status: code, response_time_ms: ms,
      message: detail ? `HTTP ${code}: ${truncate(detail)}` : `HTTP ${code}`,
    };
  }
  let payload = null;
  try { payload = JSON.parse(String(body ?? '')); } catch { /* non-JSON */ }
  if (!payload || typeof payload !== 'object') {
    return {
      ok: false, http_status: code, response_time_ms: ms,
      message: '上游返回非 JSON 响应',
    };
  }
  const verdict = validateTestPayload(payload, endpoint);
  return {
    ok: verdict.ok, http_status: code, response_time_ms: ms,
    message: verdict.ok ? '' : truncate(verdict.message),
  };
}

// "401,403,500-599" -> [[401,401],[403,403],[500,599]] (upstream
// operation_setting.ParseHTTPStatusCodeRanges semantics, simplified).
export function parseStatusCodeRanges(raw) {
  const ranges = [];
  for (const part of String(raw ?? '').split(',')) {
    const s = part.trim();
    if (!s) continue;
    const range = s.match(/^(\d{3})\s*-\s*(\d{3})$/);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start <= end) ranges.push([start, end]);
      continue;
    }
    if (/^\d{3}$/.test(s)) ranges.push([Number(s), Number(s)]);
  }
  return ranges;
}

export function statusMatchesRanges(status, ranges) {
  const code = Number(status);
  if (!Number.isFinite(code) || code <= 0) return false;
  return (ranges || []).some(([start, end]) => code >= start && code <= end);
}

export function parseKeywordList(raw) {
  const source = raw === undefined || raw === null || String(raw).trim() === ''
    ? DEFAULT_AUTO_DISABLE_KEYWORDS.join('\n')
    : String(raw);
  return source
    .split(/[\n,]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

// Mirrors upstream service.ShouldDisableChannel without the plugin/error-source
// machinery: a failed probe disables the channel when the HTTP status matches
// the configured ranges or the upstream error text matches a keyword. Local
// failures (timeout, invalid base_url) are not conclusive, so they never
// disable: the channel might simply be unreachable from this edge.
export function shouldAutoDisable({ ok, http_status, message, statusRanges, keywords } = {}) {
  if (ok) return false;
  if (statusMatchesRanges(http_status, statusRanges)) return true;
  const lower = String(message ?? '').toLowerCase();
  if (!lower) return false;
  return (keywords || []).some((k) => k && lower.includes(k));
}

// Upstream service.ShouldEnableChannel: only a channel that was auto-disabled
// (status 3) is re-enabled, and only by a successful probe.
export function shouldAutoEnable(status, ok) {
  return ok === true && Number(status) === CHANNEL_STATUS_AUTO_DISABLED;
}

// ---------------- balance (upstream controller/channel-billing.go) ----------------
// Legacy OpenAI-compatible balance endpoint used by one-api/new-api proxies:
//   GET /v1/dashboard/billing/subscription -> {hard_limit_usd}
//   GET /v1/dashboard/billing/usage?start_date=..&end_date=.. -> {total_usage} (cents)
// The `/v1` prefix matches both upstream channel-billing.go and this Worker's
// relay convention (base_url is stored without `/v1`).
//   balance USD = hard_limit_usd - total_usage / 100
export function supportsBalanceQuery(channel) {
  const base = normalizeBaseUrl(channel?.base_url);
  if (base.error) return base;
  if (Number(channel?.type ?? 1) !== 1) {
    return { error: '该渠道类型不支持余额查询（仅 OpenAI 兼容渠道 type=1）' };
  }
  return { base: base.base };
}

function ymd(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

// Upstream queries the last 100 days of usage (the maximum the endpoint allows).
export function balanceDateRange(nowSeconds) {
  const endMs = (Number(nowSeconds) || 0) * 1000;
  const end = new Date(endMs);
  const start = new Date(endMs - 100 * 86400 * 1000);
  return { start: ymd(start), end: ymd(end) };
}

export function buildBalanceRequests(channel, nowSeconds) {
  const sup = supportsBalanceQuery(channel);
  if (sup.error) return sup;
  const key = String(channel?.key ?? '').trim();
  const headers = key
    ? { accept: 'application/json', authorization: `Bearer ${key}` }
    : { accept: 'application/json' };
  const { start, end } = balanceDateRange(nowSeconds);
  return {
    subscription: {
      url: `${sup.base}/v1/dashboard/billing/subscription`,
      init: { method: 'GET', headers },
    },
    usage: {
      url: `${sup.base}/v1/dashboard/billing/usage?start_date=${start}&end_date=${end}`,
      init: { method: 'GET', headers },
    },
  };
}

export function parseSubscriptionLimit(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.error) return null;
  for (const key of ['hard_limit_usd', 'system_hard_limit_usd', 'soft_limit_usd']) {
    const v = Number(payload[key]);
    if (Number.isFinite(v)) return v;
  }
  return null;
}

export function parseUsageCents(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.error) return null;
  const direct = Number(payload.total_usage);
  if (Number.isFinite(direct)) return direct;
  const nested = payload.data && typeof payload.data === 'object' ? Number(payload.data.total_usage) : NaN;
  return Number.isFinite(nested) ? nested : null;
}

export function computeBalanceUsd(limitUsd, usageCents) {
  const limit = Number(limitUsd);
  const usage = Number(usageCents);
  if (!Number.isFinite(limit) || !Number.isFinite(usage)) return null;
  // 4 decimals: enough for cent-level usage on million-dollar limits.
  return Math.round((limit - usage / 100) * 10000) / 10000;
}

// Both upstream calls must succeed; the returned error is the persisted
// balance_error (upstream keeps the last failure next to the balance).
export function summarizeBalance({ subscriptionStatus, subscriptionPayload, usageStatus, usagePayload } = {}) {
  const subCode = Number(subscriptionStatus);
  if (!Number.isFinite(subCode) || subCode <= 0) {
    return { ok: false, error: '无法连接上游（订阅接口网络错误或超时）' };
  }
  if (subCode !== 200) {
    return { ok: false, error: `订阅接口 HTTP ${subCode}` };
  }
  const limit = parseSubscriptionLimit(subscriptionPayload);
  if (limit === null) return { ok: false, error: '订阅接口响应缺少 hard_limit_usd' };
  const usageCode = Number(usageStatus);
  if (!Number.isFinite(usageCode) || usageCode <= 0) {
    return { ok: false, error: '无法连接上游（用量接口网络错误或超时）' };
  }
  if (usageCode !== 200) return { ok: false, error: `用量接口 HTTP ${usageCode}` };
  const cents = parseUsageCents(usagePayload);
  if (cents === null) return { ok: false, error: '用量接口响应缺少 total_usage' };
  return { ok: true, balance: computeBalanceUsd(limit, cents) };
}
