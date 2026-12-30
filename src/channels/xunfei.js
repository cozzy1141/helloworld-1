// channels/xunfei.js — Xunfei Spark native channel (type 18), GAP-007.
//
// Upstream: relay/channel/xunfei/{adaptor,relay-xunfei,dto}.go at 185e1e5.
// Spark is a WebSocket protocol, not HTTP POST: the key is `appId|apiSecret|
// apiKey`, the ws URL carries an HMAC-SHA256 `authorization` query value, the
// first client frame is Xunfei's `{header,parameter,payload}` shape and every
// server frame carries `{header, payload.choices.text[]}`. This module ports
// those wire rules with injected WebCrypto/fetch; it never opens a socket
// itself. `completeChat()` handles the non-streaming create/read/close cycle
// and `transformStream()` rewrites server frames into OpenAI chunks.

import {
  KIND_CHAT, WIRE_OPENAI, isObj, num, trimBase, configError, requestError,
  mappedError, chatCompletion, chatUsage, textOfContent,
  createOpenAiStreamWriter, sseResponseHeaders,
} from './common.js';

export const XUNFEI_CHANNEL_TYPE = 18;
export const XUNFEI_KINDS = Object.freeze([KIND_CHAT]);
export const XUNFEI_DEFAULT_HOST = 'wss://spark-api.xf-yun.com';
export const XUNFEI_MAX_FRAMES = 128;
export const XUNFEI_TIMEOUT_MS = 15_000;

export function xunfeiCredentials(apiKey) {
  const parts = String(apiKey || '').split('|');
  if (parts.length !== 3 || parts.some((p) => !p.trim())) {
    throw configError('Xunfei channel key must be "appId|apiSecret|apiKey"');
  }
  return { appId: parts[0].trim(), apiSecret: parts[1].trim(), apiKey: parts[2].trim() };
}

export function xunfeiVersion(model, options = {}) {
  const explicit = String(options.api_version || options.apiVersion || '').trim();
  if (explicit) return explicit;
  const parts = String(model || '').split('-');
  if (parts.length === 2 && /^v\d/.test(parts[1])) return parts[1];
  return 'v1.1';
}

// relay-xunfei.go::apiVersion2domain.
export function xunfeiDomain(version) {
  const domains = Object.freeze({
    'v1.1': 'lite', 'v2.1': 'generalv2', 'v3.1': 'generalv3',
    'v3.5': 'generalv3.5', 'v4.0': '4.0Ultra',
  });
  return domains[version] || `general${version}`;
}

async function hmacBase64(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  let bin = '';
  for (const b of new Uint8Array(sig)) bin += String.fromCharCode(b);
  return btoa(bin);
}

// buildXunfeiAuthUrl in relay-xunfei.go: sign host/date/request-line, then
// base64 the whole `hmac username=...` directive into `authorization`.
export async function xunfeiAuthUrl(hostUrl, apiKey, apiSecret, now = Date.now()) {
  const url = new URL(hostUrl);
  const date = new Date(num(now, Date.now()) || Date.now()).toUTCString();
  const sign = `host: ${url.host}\ndate: ${date}\nGET ${url.pathname} HTTP/1.1`;
  const signature = await hmacBase64(apiSecret, sign);
  const directive = `hmac username="${apiKey}", algorithm="hmac-sha256", `
    + `headers="host date request-line", signature="${signature}"`;
  let bin = '';
  for (const b of new TextEncoder().encode(directive)) bin += String.fromCharCode(b);
  url.searchParams.set('host', url.host);
  url.searchParams.set('date', date);
  url.searchParams.set('authorization', btoa(bin));
  return url.toString();
}

// common.js::num() floors token counts; generation params can be fractional.
function setting(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function xunfeiChatRequest(body, { appId, domain, model } = {}) {
  const b = isObj(body) ? body : {};
  const messages = [];
  // requestOpenAI2Xunfei: only v3.5 accepts a system role; older Spark
  // versions need a user/assistant pair instead.
  const convertSystem = !String(model || '').endsWith('3.5');
  for (const m of Array.isArray(b.messages) ? b.messages : []) {
    const role = String(m?.role || 'user');
    const content = textOfContent(m?.content);
    if (role === 'system' && convertSystem) {
      messages.push({ role: 'user', content }, { role: 'assistant', content: 'Okay' });
    } else messages.push({ role, content });
  }
  if (!messages.length) throw requestError('Xunfei chat requires at least one message');
  const out = { header: { app_id: appId }, parameter: { chat: { domain } }, payload: { message: { text: messages } } };
  const chat = out.parameter.chat;
  if (b.temperature !== undefined) chat.temperature = setting(b.temperature);
  if (b.n !== undefined) chat.top_k = setting(b.n);
  if (b.max_tokens !== undefined) chat.max_tokens = setting(b.max_tokens);
  return out;
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream = false, options = {}, now, wsKey,
} = {}) {
  const creds = xunfeiCredentials(apiKey);
  const version = xunfeiVersion(model, options);
  const domain = xunfeiDomain(version);
  const host = trimBase(baseUrl) || XUNFEI_DEFAULT_HOST;
  const url = await xunfeiAuthUrl(`${host}/${version}/chat`, creds.apiKey, creds.apiSecret, now);
  const key = wsKey || bytesToBase64Random(16);
  return {
    url,
    method: 'GET',
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': key,
    },
    body: JSON.stringify(xunfeiChatRequest(body, { appId: creds.appId, domain, model })),
    meta: {
      provider: 'xunfei', kind: KIND_CHAT, wire: 'xunfei', stream: !!stream,
      version, domain, model: model || body?.model || '',
    },
  };
}

function bytesToBase64Random(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function xunfeiFrameError(frame) {
  if (!isObj(frame)) return null;
  const code = num(frame.header?.code, 0);
  if (code === 0) return null;
  return mappedError({
    status: 502,
    message: `${code}: ${String(frame.header?.message || 'Xunfei upstream error')}`,
    code: String(code), provider: 'xunfei',
  });
}

export function xunfeiFrameUsage(frame) {
  const t = isObj(frame) ? frame.payload?.usage?.text : null;
  const prompt = num(t?.prompt_tokens);
  const completion = num(t?.completion_tokens);
  return chatUsage(prompt, completion);
}

export function xunfeiFrameDelta(frame, model) {
  const err = xunfeiFrameError(frame);
  if (err) return { error: err.message };
  const text = Array.isArray(frame?.payload?.choices?.text)
    ? frame.payload.choices.text.map((i) => String(i?.content || '')).join('') : '';
  return {
    delta: text ? { content: text } : {},
    finish: num(frame?.payload?.choices?.status, 0) === 2 || num(frame?.header?.status, 0) === 2,
    usage: frame?.payload?.usage?.text ? xunfeiFrameUsage(frame) : null,
    model,
  };
}

export function xunfeiReply(frames, { model } = {}) {
  const content = [];
  let usage = chatUsage(0, 0);
  let sid = '';
  for (const frame of frames) {
    const err = xunfeiFrameError(frame);
    if (err) return { error: err };
    if (frame?.header?.sid) sid = String(frame.header.sid);
    const d = xunfeiFrameDelta(frame, model);
    if (d.delta?.content) content.push(d.delta.content);
    if (d.usage) usage = d.usage;
  }
  return { reply: chatCompletion({ id: sid || undefined, model: model || 'SparkDesk', content: content.join(''), usage }) };
}

// Drain the outbound WebSocket until the server signals status 2, an error
// frame arrives, the socket closes, or the bounded deadline elapses.
export function collectXunfeiFrames(ws, firstFrame, {
  maxFrames = XUNFEI_MAX_FRAMES, timeoutMs = XUNFEI_TIMEOUT_MS, now,
} = {}) {
  return new Promise((resolve) => {
    const frames = [];
    let settled = false;
    const timer = setTimeout(() => finish({ error: mappedError({ status: 504, message: 'Xunfei stream timeout', provider: 'xunfei' }) }), timeoutMs);
    function clean() {
      clearTimeout(timer);
      try { ws.removeEventListener?.('message', onMessage); } catch { /* mock socket */ }
      try { ws.removeEventListener?.('error', onError); } catch { /* mock socket */ }
      try { ws.removeEventListener?.('close', onClose); } catch { /* mock socket */ }
    }
    function finish(outcome) {
      if (settled) return;
      settled = true;
      clean();
      resolve(outcome);
    }
    function onMessage(event) {
      let frame;
      try { frame = typeof event?.data === 'string' ? JSON.parse(event.data) : JSON.parse(String(event?.data)); }
      catch { finish({ error: mappedError({ status: 502, message: 'Xunfei invalid frame', provider: 'xunfei' }) }); return; }
      frames.push(frame);
      const err = xunfeiFrameError(frame);
      if (err) { finish({ error: err }); return; }
      if (num(frame?.payload?.choices?.status, 0) === 2 || num(frame?.header?.status, 0) === 2) {
        finish({ frames });
      } else if (frames.length >= maxFrames) {
        finish({ error: mappedError({ status: 502, message: 'Xunfei frame limit exceeded', provider: 'xunfei' }) });
      }
    }
    function onError(event) {
      finish({ error: mappedError({ status: 502, message: String(event?.message || 'Xunfei websocket error'), provider: 'xunfei' }) });
    }
    function onClose() { finish({ frames }); }
    try {
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
      ws.send(firstFrame);
    } catch (e) {
      finish({ error: mappedError({ status: 502, message: String(e?.message || e), provider: 'xunfei' }) });
    }
  });
}

// Non-streaming completion: one signed WS handshake, one request frame, then
// the accumulated OpenAI reply. The injected fetch returns a 101 Response with
// a `webSocket` property (Workers' outbound WebSocket API).
export async function completeChat({
  channel: _channel, baseUrl, apiKey, model, body, options, fetch: fetchImpl, now,
  maxFrames, timeoutMs,
} = {}) {
  const prepared = await prepareRequest({ baseUrl, apiKey, model, body, options, now });
  const doFetch = fetchImpl || ((...args) => fetch(...args));
  const res = await doFetch(prepared.url, { method: 'GET', headers: prepared.headers, redirect: 'manual' });
  if (!res || Number(res.status) !== 101 || !res.webSocket) {
    const handshake = mappedError({
      status: 502, message: 'Xunfei websocket handshake failed', provider: 'xunfei',
    });
    return {
      status: handshake.status,
      errorText: res ? `Xunfei websocket handshake failed: HTTP ${res.status}` : 'Xunfei websocket handshake failed',
      reply: handshake.body,
    };
  }
  const out = await collectXunfeiFrames(res.webSocket, prepared.body, { maxFrames, timeoutMs, now });
  try { res.webSocket.close?.(); } catch { /* already closed */ }
  if (out.error) {
    return { status: out.error.status, errorText: out.error.errorText, reply: out.error.body };
  }
  const result = xunfeiReply(out.frames, { model: model || body?.model });
  if (result.error) {
    return { status: result.error.status, errorText: result.error.errorText, reply: result.error.body };
  }
  return { status: 200, reply: result.reply, meta: prepared.meta };
}

// Streaming: rewrite inbound Spark frames as OpenAI chunks. `opts.body` is the
// first frame prepared above; it is sent as soon as the socket is open.
export function transformStream(upstreamResponse, {
  model, includeUsage = false, headers, body, fallbackUsage,
} = {}) {
  const ws = upstreamResponse?.webSocket;
  if (!ws) throw new Error('Xunfei transformStream requires an upgraded websocket response');
  const writer = createOpenAiStreamWriter({ model: model || 'SparkDesk', includeUsage });
  const enc = new TextEncoder();
  let usage = fallbackUsage || chatUsage(0, 0);
  let closed = false;
  const stream = new ReadableStream({
    start(controller) {
      const send = (frame) => {
        if (!closed) controller.enqueue(enc.encode(frame));
      };
      const done = () => {
        if (closed) return;
        // Enqueue the tail BEFORE flipping `closed` so send() still accepts it.
        for (const f of writer.finish('stop', usage)) send(f);
        closed = true;
        try { controller.close(); } catch { /* already closed */ }
        try { ws.close?.(); } catch { /* already closed */ }
      };
      ws.addEventListener('message', (event) => {
        let frame;
        try { frame = JSON.parse(String(event?.data)); } catch { done(); return; }
        const err = xunfeiFrameError(frame);
        if (err) { for (const f of writer.error(err.message)) send(f); done(); return; }
        const d = xunfeiFrameDelta(frame, model);
        if (d.delta?.content) for (const f of writer.delta(d.delta)) send(f);
        if (d.usage) usage = d.usage;
        if (d.finish) done();
      });
      ws.addEventListener('error', (event) => {
        for (const f of writer.error(String(event?.message || 'Xunfei websocket error'))) send(f);
        done();
      });
      ws.addEventListener('close', done);
      try { ws.send(typeof body === 'string' ? body : JSON.stringify(body || {})); }
      catch (e) {
        for (const f of writer.error(String(e?.message || e))) send(f);
        done();
      }
    },
    cancel() { closed = true; try { ws.close?.(); } catch { /* already closed */ } },
  });
  return new Response(stream, { status: 200, headers: sseResponseHeaders(headers) });
}

export function mapError(status, payload) {
  const p = isObj(payload) ? payload : {};
  const code = p.header?.code ?? p.code ?? null;
  const message = p.header?.message ?? p.message ?? (typeof payload === 'string' ? payload : 'Xunfei upstream error');
  return mappedError({
    status, message: code ? `${code}: ${String(message)}` : String(message),
    code: code ? String(code) : null, provider: 'xunfei',
  });
}

export function softError(payload) {
  return isObj(payload) && num(payload.header?.code, 0) !== 0 ? mapError(502, payload) : null;
}

export function parseResponse(payload, { model } = {}) {
  const frames = Array.isArray(payload) ? payload : [payload];
  const result = xunfeiReply(frames, { model });
  return result.error ? result.error.body : result.reply;
}

export const XUNFEI_ADAPTER = Object.freeze({
  id: 'xunfei',
  channelType: XUNFEI_CHANNEL_TYPE,
  protocol: WIRE_OPENAI,
  kinds: XUNFEI_KINDS,
  streamPassthrough: false,
  requiresPreparedRequest: true,
  hasCompleteChat: true,
  endpoint(baseUrl, opts = {}) {
    return `${trimBase(baseUrl) || XUNFEI_DEFAULT_HOST}/${xunfeiVersion(opts.model, opts.options)}/chat`;
  },
  authHeaders() {
    return { 'content-type': 'application/json' };
  },
  buildChatRequest(body, opts = {}) {
    return xunfeiChatRequest(body, { domain: xunfeiDomain(xunfeiVersion(opts.model, opts.options)), model: opts.model });
  },
  prepareRequest,
  completeChat,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
