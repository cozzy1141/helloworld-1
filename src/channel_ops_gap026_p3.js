// GAP-026 (批次 3) · 渠道运维：codex / plugin / ollama / vllm / sglang
//
// 对齐上游 QuantumNous/new-api @185e1e5：
//   router/channel-router.go channelPermissionRoutes
//   controller/codex_usage.go             (wham usage / reset-credits / consume)
//   service/codex_credential_refresh.go + service/codex_oauth.go (刷新 OAuth key)
//   controller/channel.go OllamaPullModel / OllamaDeleteModel / OllamaVersion
//   controller/channel_inference.go GetVLLMChannelStatus / GetSGLangChannelStatus
//   controller/provider_plugin.go GetPluginCredentials (只做只读视图)
//
// 本模块只放纯逻辑 + D1 写入；HTTP 鉴权（handleChannel 已 AdminAuth）与
// admin_audit 在 src/index.js。任何 credential/token 都不写审计、不进响应。
// 上游 plugin 登录流（service/provider_plugin_login.go，752 行 JS 插件钩子 +
// step-up identity + auth_flow 表）与 ollama pull SSE 流留待下一批，见报告。

import { ollamaRoot } from './channels/ollama.js';
import { invalidateChannels, kvFor } from './hotpath_cache.js';

// 上游 constant/channel.go 的渠道类型号。
export const CHANNEL_TYPE_OLLAMA = 4;
export const CHANNEL_TYPE_CODEX = 57;
export const CHANNEL_TYPE_TASK_PLUGIN = 61;
export const CHANNEL_TYPE_VLLM = 62;
export const CHANNEL_TYPE_SGLANG = 63;

// 上游 service/codex_oauth.go：刷新走 OpenAI OAuth token endpoint。
export const CODEX_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';
export const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const CODEX_WHAM_PATHS = Object.freeze({
  usage: '/backend-api/wham/usage',
  reset_credits: '/backend-api/wham/rate-limit-reset-credits',
  reset: '/backend-api/wham/rate-limit-reset-credits/consume',
});

const trimmed = (v) => String(v ?? '').trim();

export function firstKeyLine(raw) {
  return String(raw ?? '').split('\n').map(trimmed).filter(Boolean)[0] || '';
}

// 上游 ch.ChannelInfo.IsMultiKey：本移植以换行分行的 key 表示多密钥池。
export function isMultiKeyKey(raw) {
  return String(raw ?? '').split('\n').map(trimmed).filter(Boolean).length > 1;
}

// 上游 relay/channel/codex/oauth_key.go ParseOAuthKey：key 是一个 JSON 对象。
export function parseCodexKey(raw) {
  const text = trimmed(raw);
  if (!text) return { error: 'EMPTY_OAUTH_KEY' };
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { error: 'INVALID_OAUTH_KEY' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'INVALID_OAUTH_KEY' };
  return {
    key: {
      id_token: trimmed(parsed.id_token),
      access_token: trimmed(parsed.access_token),
      refresh_token: trimmed(parsed.refresh_token),
      account_id: trimmed(parsed.account_id),
      last_refresh: trimmed(parsed.last_refresh),
      email: trimmed(parsed.email),
      type: trimmed(parsed.type),
      expired: trimmed(parsed.expired),
    },
  };
}

// 上游 setCodexWhamRequestHeaders + 三个 wham 请求构造。
export function codexWhamSpec(kind, { baseUrl, accessToken, accountId } = {}) {
  const path = CODEX_WHAM_PATHS[kind];
  if (!path) return { error: 'UNSUPPORTED_WHAM_KIND' };
  const base = trimmed(baseUrl).replace(/\/+$/, '');
  const at = trimmed(accessToken);
  const aid = trimmed(accountId);
  if (!base) return { error: 'NO_BASE_URL' };
  if (!at) return { error: 'ACCESS_TOKEN_REQUIRED' };
  if (!aid) return { error: 'ACCOUNT_ID_REQUIRED' };
  const headers = {
    authorization: `Bearer ${at}`,
    'chatgpt-account-id': aid,
    accept: 'application/json',
    originator: 'codex_cli_rs',
  };
  const spec = { url: base + path, method: kind === 'reset' ? 'POST' : 'GET', headers };
  if (kind === 'reset') {
    // 上游 ConsumeCodexWhamRateLimitResetCredit 带一个随机幂等 id。
    spec.headers['content-type'] = 'application/json';
    spec.body = JSON.stringify({ redeem_request_id: randomId() });
  }
  return spec;
}

export function randomId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === 'x' ? r : (r & 3) | 8).toString(16);
  });
}

// 上游 fetchCodexChannelWhamData 的响应：HTTP 200  envelopes 上游状态码，
// success 反映上游而非本网关，且响应体不可 JSON 解析时退化为字符串。
export function parseCodexWhamResponse(status, text) {
  const ok = Number(status) >= 200 && Number(status) < 300;
  let data;
  try { data = JSON.parse(text); } catch { data = String(text ?? ''); }
  return {
    success: ok,
    message: ok ? '' : `upstream status: ${status}`,
    upstream_status: Number(status),
    data,
  };
}

// 带超时的可注入 fetch：测试与 Worker 用同一条路径。
export async function fetchText(url, options = {}, { fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  if (typeof fetchImpl !== 'function') return { error: 'NO_FETCH' };
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, { ...options, signal: controller?.signal });
    if (!res) return { error: 'UPSTREAM_FETCH_FAILED' };
    // Workers Response has .text(); injected stubs may expose the body directly.
    let text = '';
    if (typeof res.text === 'function') text = await res.text();
    else if (typeof res.text === 'string') text = res.text;
    else if (typeof res.json === 'function') text = JSON.stringify(await res.json());
    return { status: Number(res.status) || 0, text: String(text ?? '') };
  } catch (e) {
    return { error: e && e.name === 'AbortError' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_FETCH_FAILED' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function jwtPayload(token) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return null;
  try {
    const raw = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(raw));
  } catch { return null; }
}

export function codexAccountIdFromJwt(token) {
  const payload = jwtPayload(token);
  const claim = payload && payload['https://api.openai.com/auth'];
  return trimmed(claim?.chatgpt_account_id || payload?.chatgpt_account_id);
}

export function codexEmailFromJwt(token) {
  const payload = jwtPayload(token);
  return trimmed(payload?.email);
}

// 上游 service.RefreshCodexChannelCredential：刷新后写回 channels.key，
// 只返回非敏感摘要。refresh_token 旋转响应缺省时保留旧值（上游会清空，
// 这里做兼容以免一次刷新后无法再次刷新，差异登记在报告）。
export async function refreshCodexCredential(DB, channel, { fetchImpl, now = Math.floor(Date.now() / 1000), timeoutMs = 10000 } = {}) {
  const parsed = parseCodexKey(channel?.key);
  if (parsed.error) return { error: parsed.error };
  const key = parsed.key;
  if (!key.refresh_token) return { error: 'REFRESH_TOKEN_REQUIRED' };

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: key.refresh_token,
    client_id: CODEX_OAUTH_CLIENT_ID,
  });
  const response = await fetchText(CODEX_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  }, { fetchImpl, timeoutMs });
  if (response.error) return { error: response.error };
  if (response.status < 200 || response.status >= 300) return { error: `UPSTREAM_HTTP_${response.status}` };

  let token;
  try { token = JSON.parse(response.text); } catch { return { error: 'INVALID_TOKEN_RESPONSE' }; }
  const accessToken = trimmed(token?.access_token);
  if (!accessToken) return { error: 'INVALID_TOKEN_RESPONSE' };

  const fresh = {
    ...key,
    access_token: accessToken,
    refresh_token: trimmed(token.refresh_token) || key.refresh_token,
    last_refresh: new Date(now * 1000).toISOString(),
    expired: token.expires_in
      ? new Date((now + Number(token.expires_in)) * 1000).toISOString()
      : key.expired,
    type: key.type || 'codex',
  };
  if (!fresh.account_id) fresh.account_id = codexAccountIdFromJwt(fresh.access_token);
  if (!fresh.email) fresh.email = codexEmailFromJwt(fresh.access_token);

  await DB.prepare('UPDATE channels SET key = ?, updated_at = ? WHERE id = ?')
    .bind(JSON.stringify(fresh), now, channel.id).run();
  await invalidateChannels(kvFor(DB));

  return {
    key: fresh,
    data: {
      expires_at: fresh.expired,
      last_refresh: fresh.last_refresh,
      account_id: fresh.account_id,
      email: fresh.email,
      channel_id: channel.id,
      channel_type: CHANNEL_TYPE_CODEX,
      channel_name: channel.name,
    },
  };
}

// 上游 controller/provider_plugin.go GetPluginCredentials ->
// service.PluginCredentialViews：只输出非敏感摘要，永不回传 credential data。
// 本移植的凭据行是 channels.key 中形如
// {"plugin":"x","label":"…","account_id":"…","expires_at":…,"data":{…}} 的 JSON 行。
export function pluginCredentialViews(rawKey, now = Math.floor(Date.now() / 1000)) {
  const items = [];
  const lines = String(rawKey ?? '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = trimmed(lines[i]);
    if (!line || !line.startsWith('{')) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    if (!obj.plugin && !obj.label && !obj.account_id && !obj.data) continue;
    const expiresAt = Number(obj.expires_at) || 0;
    items.push({
      index: i,
      label: trimmed(obj.label),
      account_id: trimmed(obj.account_id),
      expires_at: expiresAt,
      needs_login: !!obj.needs_login || (expiresAt > 0 && expiresAt <= now),
    });
  }
  return items;
}

// 上游 controller/channel.go OllamaPullModel / OllamaDeleteModel /
// OllamaVersion：复用 channels/ollama.js 已有 ollamaRoot，不重写地址规范化。
export function ollamaSpec(kind, { baseUrl, modelName, key } = {}) {
  const name = trimmed(modelName);
  if (!name) return { error: 'MODEL_NAME_REQUIRED' };
  let root;
  try { root = ollamaRoot(baseUrl); } catch { return { error: 'INVALID_BASE_URL' }; }
  const headers = { 'content-type': 'application/json' };
  const secret = firstKeyLine(key);
  if (secret) headers.authorization = `Bearer ${secret}`;
  if (kind === 'pull') {
    return { url: `${root}/api/pull`, method: 'POST', headers, body: JSON.stringify({ name, stream: false }) };
  }
  if (kind === 'delete') {
    return { url: `${root}/api/delete`, method: 'DELETE', headers, body: JSON.stringify({ name }) };
  }
  if (kind === 'version') {
    return { url: `${root}/api/version`, method: 'GET', headers };
  }
  return { error: 'UNSUPPORTED_OLLAMA_KIND' };
}

export function parseOllamaVersion(text) {
  let obj;
  try { obj = JSON.parse(text); } catch { return { error: 'INVALID_VERSION_RESPONSE' }; }
  const version = trimmed(obj?.version);
  return version ? { version } : { error: 'INVALID_VERSION_RESPONSE' };
}

// 上游 controller/channel_inference.go：只访问运维配置的固定路径。
export function inferenceBaseUrl(raw) {
  const base = trimmed(raw).replace(/\/+$/, '');
  let parsed;
  try { parsed = new URL(base); } catch { return { error: 'INVALID_INFERENCE_SERVER_ADDRESS' }; }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.host
      || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { error: 'INVALID_INFERENCE_SERVER_ADDRESS' };
  }
  return { base };
}

export function inferenceSettings(type) {
  if (type === CHANNEL_TYPE_VLLM) {
    return { versionPath: '/version', prefix: 'vllm:', paths: ['/health', '/version', '/v1/models', '/metrics'] };
  }
  if (type === CHANNEL_TYPE_SGLANG) {
    return { versionPath: '/server_info', prefix: 'sglang:', paths: ['/health', '/server_info', '/v1/models', '/metrics'] };
  }
  return null;
}

// Prometheus 文本格式的窄解析：只取 prefix.* 与 process_start_time_seconds，
// 跳过 _bucket / 非有限 / 负值；labels 不做任意代码执行。
export function parseInferenceMetrics(raw, prefix) {
  const metrics = [];
  const text = String(raw ?? '');
  for (const line of text.split('\n')) {
    const row = line.trim();
    if (!row || row.startsWith('#')) continue;
    const match = row.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+(\S+)(?:\s+\d+)?$/);
    if (!match) continue;
    const name = match[1];
    if (!name.startsWith(prefix) && name !== 'process_start_time_seconds') continue;
    if (name.endsWith('_bucket')) continue;
    const value = Number(match[3]);
    if (!Number.isFinite(value) || value < 0) continue;
    const labels = {};
    if (match[2]) {
      for (const pair of match[2].split(',')) {
        const kv = pair.trim().match(/^([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"$/);
        if (kv) labels[kv[1]] = kv[2].replace(/\\([\\"])/g, '$1');
      }
    }
    metrics.push({ name, labels, value });
  }
  return metrics;
}

// 由各端点结果汇总出上游 inferenceStatus（每个端点独立失败，不回显凭据）。
export function buildInferenceStatus(type, results, { nowMs = Date.now(), prefix = 'vllm:', versionPath = '/version' } = {}) {
  const status = {
    sampled_at: nowMs,
    endpoints: {},
    version: '',
    models: [],
    metrics: [],
    raw_metrics: '',
  };
  const byPath = new Map(results.map((r) => [r.path, r]));
  for (const r of results) {
    status.endpoints[r.path] = { status: r.status || 0, ...(r.error ? { error: r.error } : {}) };
  }
  const versionResult = byPath.get(versionPath);
  if (versionResult && !versionResult.error && versionResult.status === 200) {
    try {
      const parsed = JSON.parse(versionResult.text);
      const version = trimmed(parsed?.version);
      if (version) status.version = version;
      else status.endpoints[versionPath].error = 'invalid_response';
    } catch { status.endpoints[versionPath].error = 'invalid_response'; }
  }
  const modelsResult = byPath.get('/v1/models');
  if (modelsResult && !modelsResult.error && modelsResult.status === 200) {
    try {
      const parsed = JSON.parse(modelsResult.text);
      if (Array.isArray(parsed?.data)) {
        status.models = parsed.data.map((m) => ({
          id: trimmed(m?.id),
          root: trimmed(m?.root),
          ...(m?.max_model_len === undefined || m?.max_model_len === null
            ? {} : { max_model_len: Number(m.max_model_len) }),
        }));
      } else status.endpoints['/v1/models'].error = 'invalid_response';
    } catch { status.endpoints['/v1/models'].error = 'invalid_response'; }
  }
  const metricsResult = byPath.get('/metrics');
  if (metricsResult && !metricsResult.error && metricsResult.status === 200) {
    status.metrics = parseInferenceMetrics(metricsResult.text, prefix);
    status.raw_metrics = metricsResult.text;
    status.sampled_at = metricsResult.at || nowMs;
    if (!status.metrics.length && metricsResult.text.trim()) {
      status.endpoints['/metrics'].error = 'invalid_response';
    }
  }
  return status;
}

// 四个固定路径并发读取；单个端点失败不会连带其它端点。
export async function fetchInferenceStatus(DB, channel, { fetchImpl, nowMs = Date.now(), timeoutMs = 10000 } = {}) {
  const type = Number(channel?.type);
  const settings = inferenceSettings(type);
  if (!settings) return { error: 'TYPE_MISMATCH' };
  const baseResult = inferenceBaseUrl(channel.base_url);
  if (baseResult.error) return { error: baseResult.error };
  const headers = { accept: 'application/json' };
  const key = firstKeyLine(channel.key);
  if (key && key !== 'EMPTY') headers.authorization = `Bearer ${key}`;
  const results = await Promise.all(settings.paths.map(async (path) => {
    const outcome = await fetchText(baseResult.base + path, { method: 'GET', headers }, { fetchImpl, timeoutMs });
    const at = Date.now();
    if (outcome.error) return { path, status: 0, error: 'request_failed', at };
    if (outcome.status !== 200) return { path, status: outcome.status, error: 'http_error', at };
    return { path, status: outcome.status, text: outcome.text, at };
  }));
  return {
    status: buildInferenceStatus(type, results, {
      nowMs, prefix: settings.prefix, versionPath: settings.versionPath,
    }),
  };
}
