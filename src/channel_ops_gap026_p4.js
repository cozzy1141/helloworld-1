// GAP-026 (批次 4): deferred channel-operations endpoints, upstream
// QuantumNous/new-api@185e1e5 router/channel-router.go channelPermissionRoutes:
//   GET  /api/channel/fetch_models/:id   (controller.FetchUpstreamModels)
//   POST /api/channel/fetch_models       (controller.FetchModels)
//   POST /api/channel/copy/:id           (controller.CopyChannel)
//   POST /api/channel/:id/plugin_login{,/continue}
//   POST /api/channel/plugin_login/callback
//   POST /api/channel/ollama/pull/stream  (controller.OllamaPullModelStream)
//
// POST /api/channel/:id/key is already mounted by GAP-024 (root + step-up) and
// is deliberately not duplicated here. Pure logic and D1 flow storage live in
// this module; authentication, permission and admin_audit stay in handleChannel
// (src/index.js), exactly as in batches 1-3.
//
// The upstream login hook executes a JavaScript plugin (jsplugin.CallLogin).
// That plugin runtime has no local counterpart, so the flow state machine below
// mirrors the upstream contract (device step -> pending -> callback -> done,
// one-shot nonce, 15 min TTL, CAS seq, no secrets in a step view) while the
// credential itself is stored as the existing JSON key-line format understood
// by channelOpsP3.pluginCredentialViews. The deviation is recorded in the
// remediation report.

export const CHANNEL_TYPE_TASK_PLUGIN = 61;
export const CHANNEL_TYPE_OLLAMA = 4;
export const COPY_DEFAULT_SUFFIX = '_copy';
export const PLUGIN_LOGIN_SCOPE = 'channel.plugin.login';
export const PLUGIN_LOGIN_TTL_SEC = 15 * 60;
export const PLUGIN_LOGIN_DEFAULT_INTERVAL = 5;
import { ollamaRoot } from './channels/ollama.js';

export const PLUGIN_FLOW_TABLE = 'channel_plugin_login_flows';

export const PLUGIN_FLOW_DDL = `CREATE TABLE IF NOT EXISTS ${PLUGIN_FLOW_TABLE} (
  flow_id TEXT PRIMARY KEY,
  channel_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  session_basis TEXT NOT NULL,
  plugin TEXT NOT NULL,
  state TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
)`;

export async function ensurePluginFlowSchema(DB) {
  await DB.prepare(PLUGIN_FLOW_DDL).run();
}

const trimmed = (v) => String(v ?? '').trim();

// Go's strconv.ParseBool accepts set, with the upstream default kept on a
// malformed value (CopyChannel ignores a ParseBool error).
export function parseGoBool(raw, fallback = true) {
  const s = trimmed(raw);
  if (['1', 't', 'T', 'TRUE', 'true', 'True'].includes(s)) return true;
  if (['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(s)) return false;
  return fallback;
}

export function parseCopyParams(url) {
  return {
    suffix: trimmed(url?.searchParams?.get('suffix')) || COPY_DEFAULT_SUFFIX,
    resetBalance: parseGoBool(url?.searchParams?.get('reset_balance'), true),
  };
}

// Drop lines that are stored plugin credentials (the same JSON lines the
// credential view in batch 3 parses). Upstream service.DropPluginCredentials
// prevents a copied channel from inheriting another account's login.
export function dropPluginCredentials(key) {
  const kept = [];
  for (const line of String(key ?? '').split('\n')) {
    const text = trimmed(line);
    if (text.startsWith('{')) {
      let obj;
      try { obj = JSON.parse(text); } catch { /* keep unknown opaque lines */ }
      if (obj && !Array.isArray(obj) && (obj.plugin || obj.data || obj.account_id)) continue;
    }
    kept.push(line);
  }
  return kept.join('\n').trim();
}

// Copy every persisted channel column that createChannel() accepts. Server
// managed counters are reset exactly as upstream CopyChannel: created/test
// telemetry always, balance/used_quota only with reset_balance=true (default).
export function buildCopiedChannel(origin, { suffix = COPY_DEFAULT_SUFFIX, resetBalance = true, now } = {}) {
  if (!origin || !(Number(origin.id) > 0)) return { error: 'CHANNEL_REQUIRED' };
  const out = { ...origin };
  out.id = undefined;
  out.name = `${trimmed(origin.name)}${suffix}`;
  out.key = dropPluginCredentials(origin.key);
  out.test_time = 0;
  out.response_time = 0;
  out.tested_at = 0;
  out.created_at = now;
  out.updated_at = now;
  if (resetBalance) {
    out.balance = 0;
    out.used_quota = 0;
    out.balance_updated_at = 0;
    out.balance_error = '';
  }
  return { channel: out };
}

// POST /fetch_models builds a throw-away channel from the request (upstream
// fetchModelsRequest). A channel_id always wins over a raw base_url/key, like
// upstream's req.ChannelID > 0 branch.
export function previewChannelFromRequest(body, { baseUrls = {}, channel = null } = {}) {
  const type = Number(body?.type);
  if (!Number.isInteger(type) || type <= 0) return { error: 'INVALID_TYPE' };
  if (channel) {
    return { channel: { type: Number(channel.type) || type, base_url: channel.base_url, key: channel.key } };
  }
  const rawBase = trimmed(body?.base_url);
  const base = rawBase || trimmed(baseUrls[String(type)]) || trimmed(baseUrls[type]);
  if (!base) return { error: 'NO_BASE_URL' };
  // Codex keeps the whole JSON credential; every other type uses first line.
  const key = trimmed(body?.key);
  return {
    channel: {
      type,
      base_url: base,
      key: type === 57 ? key : key.split('\n')[0].trim(),
    },
  };
}

function randomToken(random) {
  if (typeof random === 'function') return random();
  return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// The browser never sees the verifier/nonce/session: the shape below is the
// upstream PluginLoginStepView subset, with a locally generated device code.
export function buildPluginStartState({
  channelId, plugin, keyIndex = null, add = false, userId, sessionBasis,
  now, ttl = PLUGIN_LOGIN_TTL_SEC, verificationUri = '/oauth/plugin/device', random,
} = {}) {
  if (!(Number(channelId) > 0)) return { error: 'CHANNEL_REQUIRED' };
  if (keyIndex !== null && add) return { error: 'ADD_TARGETS_EXISTING_CREDENTIAL' };
  const flow = randomToken(random);
  const nonce = randomToken(random);
  const codeVerifier = randomToken(random);
  const state = {
    flow, channel_id: Number(channelId), plugin: trimmed(plugin) || 'plugin',
    key_index: keyIndex === null || keyIndex === undefined ? null : Number(keyIndex),
    add: !!add, nonce, code_verifier: codeVerifier, user_id: Number(userId),
    session_basis: trimmed(sessionBasis), step: 'device', seq: 1,
    callback_url: '', fields: {}, credential: null,
    expires_at: Number(now) + Number(ttl),
  };
  const view = {
    type: 'device',
    user_code: nonce.slice(0, 8).toUpperCase(),
    verification_uri: verificationUri,
    verification_uri_complete: `${verificationUri}?code=${encodeURIComponent(nonce)}`,
    interval: PLUGIN_LOGIN_DEFAULT_INTERVAL,
    expires_at: state.expires_at,
  };
  return { flow, state, view };
}

export function validPluginCredential(raw) {
  const data = raw && typeof raw === 'object' ? raw : null;
  if (!data || Array.isArray(data)) return null;
  const credential = {
    plugin: trimmed(data.plugin),
    label: trimmed(data.label),
    account_id: trimmed(data.account_id),
    expires_at: Number(data.expires_at) || 0,
    data: data.data && typeof data.data === 'object' && !Array.isArray(data.data) ? data.data : {},
  };
  if (!credential.plugin && !credential.account_id && !Object.keys(credential.data).length) return null;
  return credential;
}

export function credentialLine(credential) {
  const clean = validPluginCredential(credential);
  if (!clean) return { error: 'INVALID_CREDENTIAL' };
  return { line: JSON.stringify(clean), credential: clean };
}

// Replaces the addressed key line, appends a new line in multi-key mode, and
// keeps the existing line for `add` on a single-key channel (upstream's
// StorePluginLoginCredential split).
export function applyCredentialToKey(rawKey, { index = null, add = false, line } = {}) {
  const text = trimmed(line);
  if (!text) return { error: 'INVALID_CREDENTIAL' };
  const lines = String(rawKey ?? '').split('\n').map((l) => trimmed(l)).filter(Boolean);
  if (index !== null && index !== undefined) {
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= lines.length) return { error: 'INDEX_OUT_OF_RANGE' };
    lines[i] = text;
  } else if (add && lines.length === 1) {
    lines.push(text);
  } else if (!lines.length || add) {
    lines.push(text);
  } else {
    lines[0] = text;
  }
  return { key: lines.join('\n') };
}

// Advance one step. `poll` re-emits the current step, `callback_url` moves a
// device flow to pending, `fields` (or a callback's params) completes it and
// returns the credential that the router stores on the channel.
export function advancePluginLogin(state, input = {}, { now, random } = {}) {
  if (!state || state.step === 'done') return { error: 'FLOW_CONSUMED' };
  if (Number(state.expires_at) <= Number(now)) return { error: 'FLOW_EXPIRED' };
  const next = { ...state };
  if (input?.poll === true && !input?.callback_url && !input?.fields) {
    if (!['device', 'pending'].includes(state.step)) return { error: 'STEP_REJECTS_POLL' };
    if (Number(now) < Number(state.next_poll_at || 0)) return { error: 'POLL_TOO_EARLY' };
    next.next_poll_at = Number(now) + PLUGIN_LOGIN_DEFAULT_INTERVAL;
    return { state: next, view: { type: state.step, interval: PLUGIN_LOGIN_DEFAULT_INTERVAL, expires_at: state.expires_at } };
  }
  if (trimmed(input?.callback_url)) {
    if (!['device', 'pending'].includes(state.step)) return { error: 'STEP_REJECTS_INPUT' };
    let parsed;
    try { parsed = new URL(trimmed(input.callback_url)); } catch { return { error: 'INVALID_CALLBACK_URL' }; }
    if (!['http:', 'https:'].includes(parsed.protocol)) return { error: 'INVALID_CALLBACK_URL' };
    next.callback_url = parsed.toString();
    next.step = 'pending';
    next.next_poll_at = Number(now) + PLUGIN_LOGIN_DEFAULT_INTERVAL;
    return { state: next, view: { type: 'pending', interval: PLUGIN_LOGIN_DEFAULT_INTERVAL, expires_at: state.expires_at } };
  }
  const rawCredential = input?.credential || input?.fields || input?.params;
  const credential = validPluginCredential(rawCredential);
  if (!credential) return { error: 'INVALID_CREDENTIAL' };
  if (trimmed(input?.nonce) && trimmed(input.nonce) !== trimmed(state.nonce)) return { error: 'NONCE_MISMATCH' };
  if (trimmed(state.plugin) && credential.plugin && trimmed(credential.plugin) !== trimmed(state.plugin)) {
    return { error: 'PLUGIN_MISMATCH' };
  }
  next.step = 'done';
  next.credential = credential;
  // Nonce is one-shot: completing the flow destroys its login proof.
  next.nonce = '';
  return {
    state: next,
    credential,
    view: { type: 'done', credential: { index: state.key_index, ...credential } },
  };
}

export async function loadPluginFlow(DB, flow) {
  return DB.prepare(
    `SELECT flow_id, channel_id, user_id, session_basis, plugin, state, seq, expires_at
       FROM ${PLUGIN_FLOW_TABLE} WHERE flow_id = ?`
  ).bind(flow).first();
}

export async function insertPluginFlow(DB, state, now) {
  await DB.prepare(
    `INSERT INTO ${PLUGIN_FLOW_TABLE}
      (flow_id, channel_id, user_id, session_basis, plugin, state, seq, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(state.flow, state.channel_id, state.user_id, state.session_basis, state.plugin,
    JSON.stringify(state), state.seq, state.expires_at, Number(now)).run();
}

// Compare-and-swap on (flow_id, seq) so two submits cannot complete one flow.
export async function updatePluginFlow(DB, previous, state) {
  const nextSeq = Number(previous.seq) + 1;
  const stored = { ...state, seq: nextSeq };
  const result = await DB.prepare(
    `UPDATE ${PLUGIN_FLOW_TABLE} SET state = ?, seq = ?
      WHERE flow_id = ? AND seq = ? AND expires_at > ?`
  ).bind(JSON.stringify(stored), nextSeq, previous.flow_id, previous.seq, Math.floor(Date.now() / 1000)).run();
  return { ok: Number(result?.meta?.changes) > 0, state: stored };
}

export async function findCallbackFlow(DB, { plugin, nonce, now }) {
  const rows = await DB.prepare(
    `SELECT * FROM ${PLUGIN_FLOW_TABLE} WHERE plugin = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 50`
  ).bind(trimmed(plugin), Number(now)).all();
  for (const row of rows.results || []) {
    let state;
    try { state = JSON.parse(row.state); } catch { continue; }
    if (trimmed(state.nonce) && trimmed(state.nonce) === trimmed(nonce)) return row;
  }
  return null;
}

export async function consumePluginFlow(DB, row) {
  await DB.prepare(`DELETE FROM ${PLUGIN_FLOW_TABLE} WHERE flow_id = ?`).bind(row.flow_id).run();
}

// SSE for Ollama stream: upstream emits one `data: {...}` frame per progress
// chunk, then an error/success frame and a final `data: [DONE]`.
export function ollamaPullStreamSpec(kind, { baseUrl, modelName, key } = {}) {
  const name = trimmed(modelName);
  if (!name) return { error: 'MODEL_NAME_REQUIRED' };
  let root;
  try { root = ollamaRoot(baseUrl); } catch { return { error: 'INVALID_BASE_URL' }; }
  const parsed = new URL(root);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { error: 'INVALID_BASE_URL' };
  }
  const headers = { 'content-type': 'application/json' };
  const secret = trimmed(String(key ?? '').split('\n')[0]);
  if (secret) headers.authorization = `Bearer ${secret}`;
  if (kind === 'pull_stream') {
    return {
      url: `${root}/api/pull`, method: 'POST', headers,
      body: JSON.stringify({ name, stream: true }),
    };
  }
  return { error: 'UNSUPPORTED_OLLAMA_KIND' };
}

export function parseOllamaPullLine(text) {
  const line = trimmed(text);
  if (!line) return null;
  let obj;
  try { obj = JSON.parse(line); } catch { return { error: 'INVALID_RESPONSE' }; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { error: 'INVALID_RESPONSE' };
  return {
    status: trimmed(obj.status),
    digest: trimmed(obj.digest),
    total: obj.total === undefined ? null : Number(obj.total) || 0,
    completed: obj.completed === undefined ? null : Number(obj.completed) || 0,
    error: trimmed(obj.error),
  };
}

export function sseFrame(payload) {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}
