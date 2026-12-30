// newapi · D1 realtime impl · workerd OG-2 check (no new dependencies).
//
// The offline suites inject `connectUpstream`, so they never execute
// `defaultConnectUpstream`'s 101 / `response.webSocket` branch. This check
// closes that gap against a real `wrangler dev` (workerd) instance:
//
//   * an in-process mock realtime upstream (node:http upgrade, manual
//     framing) records the exact dial the Worker makes;
//   * a manual WebSocket client (node:net upgrade + masked frames) drives
//     the Worker end of /v1/realtime with Authorization and a
//     Sec-WebSocket-Protocol, mirroring a browser/SDK client;
//   * assertions cover the 101 path end to end: mock dial contract
//     (subprotocol-bound key, no Authorization), session.created relay,
//     session.update -> session.updated, response.create -> response.done
//     with usage, and a clean close on both roles.
//
// Prerequisites (see reports/d1-realtime-impl-20261206.md for the recipe):
//   wrangler dev --local running with a seeded D1 that has one enabled
//   OpenAI channel whose base_url is http://127.0.0.1:<D1_RT_MOCK_PORT>
//   serving model <D1_RT_MODEL>, plus a usable API token.
//
//   D1_RT_WORKER=127.0.0.1:18941 D1_RT_TOKEN=sk-... \
//   D1_RT_MOCK_PORT=18951 node scripts/d1-realtime-workerd-e2e.mjs
//
// Secrets are never printed: header values that carry keys are masked.

import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';

const WORKER = process.env.D1_RT_WORKER || '127.0.0.1:18941';
const TOKEN = process.env.D1_RT_TOKEN || '';
const MOCK_PORT = Number(process.env.D1_RT_MOCK_PORT || 18951);
const MODEL = process.env.D1_RT_MODEL || 'gpt-4o-realtime';
const TIMEOUT_MS = 30000;

if (!TOKEN) {
  console.error('D1_RT_TOKEN is required (value is never printed)');
  process.exit(2);
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const maskHeaderValue = (name, value) => {
  if (name === 'authorization') return value ? '<present>' : value;
  if (name === 'sec-websocket-protocol') {
    return String(value).split(',').map((p) => p.trim())
      .map((p) => (p.startsWith('openai-insecure-api-key.') ? 'openai-insecure-api-key.<masked>' : p))
      .join(', ');
  }
  return value;
};

// ---- minimal WS framing ----

function encodeFrame(opcode, payload, { mask = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const len = data.length;
  let header;
  if (len < 126) { header = Buffer.from([0x80 | opcode, (mask ? 0x80 : 0) | len]); }
  else if (len < 65536) {
    header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = (mask ? 0x80 : 0) | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = (mask ? 0x80 : 0) | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!mask) return Buffer.concat([header, data]);
  const key = crypto.randomBytes(4);
  const masked = Buffer.from(data);
  for (let i = 0; i < masked.length; i++) masked[i] ^= key[i % 4];
  return Buffer.concat([header, key, masked]);
}

class FrameParser {
  constructor(onMessage, onClose) { this.buf = Buffer.alloc(0); this.onMessage = onMessage; this.onClose = onClose; this.fragments = []; }
  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0]; const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0; const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0; let len = b1 & 0x7f; let off = 2;
      if (len === 126) { if (this.buf.length < off + 2) return; len = this.buf.readUInt16BE(off); off += 2; }
      else if (len === 127) { if (this.buf.length < off + 8) return; len = Number(this.buf.readBigUInt64BE(off)); off += 8; }
      let maskKey = null;
      if (masked) { if (this.buf.length < off + 4) return; maskKey = this.buf.subarray(off, off + 4); off += 4; }
      if (this.buf.length < off + len) return;
      let payload = Buffer.from(this.buf.subarray(off, off + len));
      this.buf = this.buf.subarray(off + len);
      if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
      if (opcode === 0x8) { this.onClose?.(payload); continue; }
      if (opcode === 0x9) { this.onPing?.(payload); continue; }
      if (opcode === 0xa) continue;
      this.fragments.push(payload);
      if (fin) { const full = Buffer.concat(this.fragments); this.fragments = []; this.onMessage(full.toString('utf8')); }
    }
  }
}

// ---- mock realtime upstream ----

const dials = [];
const upstreamReceived = [];
const upstream = http.createServer();
upstream.on('upgrade', (req, socket) => {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k] = maskHeaderValue(k, v);
  dials.push({ method: req.method, url: req.url, headers });
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  const parser = new FrameParser((text) => {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    upstreamReceived.push(msg.type);
    if (msg.type === 'session.update') {
      socket.write(encodeFrame(0x1, JSON.stringify({
        type: 'session.updated', event_id: 'evt_mock_updated', session: msg.session || {},
      })));
    } else if (msg.type === 'response.create') {
      socket.write(encodeFrame(0x1, JSON.stringify({
        type: 'response.done', event_id: 'evt_mock_done',
        response: {
          id: 'resp_mock_1', status: 'completed',
          usage: {
            total_tokens: 42, input_tokens: 17, output_tokens: 25,
            input_token_details: { text_tokens: 10, audio_tokens: 7, cached_tokens: 0 },
            output_token_details: { text_tokens: 9, audio_tokens: 16 },
          },
        },
      })));
    }
  }, () => { try { socket.end(); } catch { /* gone */ } });
  parser.onPing = (p) => socket.write(encodeFrame(0xa, p));
  socket.on('data', (c) => parser.push(c));
  socket.on('error', () => {});
  socket.write(encodeFrame(0x1, JSON.stringify({
    type: 'session.created', event_id: 'evt_mock_created',
    session: { id: 'sess_mock_1', model: MODEL, input_audio_format: 'pcm16', output_audio_format: 'pcm16' },
  })));
});

// ---- WS client through the Worker ----

function connectClient() {
  return new Promise((resolve, reject) => {
    const [host, portStr] = WORKER.split(':');
    const port = Number(portStr || 80);
    const socket = net.connect(port, host);
    const key = crypto.randomBytes(16).toString('base64');
    const frames = [];
    const waiters = [];
    let handshook = false;
    const notify = () => { for (let i = waiters.length - 1; i >= 0; i--) { if (waiters[i]()) waiters.splice(i, 1); } };
    const parser = new FrameParser((text) => {
      try { frames.push(JSON.parse(text)); } catch { frames.push({ type: '__unparseable__', text }); }
      notify();
    }, () => { socket.end(); notify(); });
    parser.onPing = (p) => socket.write(encodeFrame(0xa, p, { mask: true }));
    let buf = Buffer.alloc(0);
    const deadline = setTimeout(() => reject(new Error('client handshake/frame timeout')), TIMEOUT_MS);
    socket.on('connect', () => {
      socket.write([
        `GET /v1/realtime?model=${encodeURIComponent(MODEL)} HTTP/1.1`,
        `Host: ${WORKER}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        `Authorization: Bearer ${TOKEN}`,
        'Sec-WebSocket-Protocol: realtime',
        '', '',
      ].join('\r\n'));
    });
    socket.on('data', (chunk) => {
      if (!handshook) {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString('utf8');
        const rest = buf.subarray(idx + 4);
        const expect = crypto.createHash('sha1').update(key + GUID).digest('base64');
        if (!head.startsWith('HTTP/1.1 101') || !head.includes(expect)) {
          clearTimeout(deadline);
          reject(new Error(`unexpected handshake response: ${head.split('\r\n')[0]}`));
          return;
        }
        handshook = true;
        clearTimeout(deadline);
        if (rest.length) parser.push(rest);
        resolve({
          frames,
          send(obj) { socket.write(encodeFrame(0x1, JSON.stringify(obj), { mask: true })); },
          close() { try { socket.write(encodeFrame(0x8, Buffer.from([0x03, 0xe8]), { mask: true })); } catch { /* gone */ } },
          waitFor(pred, label) {
            return new Promise((res, rej) => {
              const timer = setTimeout(() => rej(new Error(`timeout waiting for ${label}; frames=${JSON.stringify(frames.map((f) => f.type))}`)), TIMEOUT_MS);
              const check = () => {
                const hit = frames.find(pred);
                if (hit) { clearTimeout(timer); res(hit); return true; }
                return false;
              };
              if (!check()) waiters.push(check);
            });
          },
          waitClosed() {
            return new Promise((res) => {
              if (socket.destroyed || socket.readableEnded) return res(true);
              socket.once('close', () => res(true));
              setTimeout(() => res(false), 5000);
            });
          },
        });
        return;
      }
      parser.push(chunk);
    });
    socket.on('error', (e) => { clearTimeout(deadline); reject(e); });
  });
}

await new Promise((resolve) => upstream.listen(MOCK_PORT, '127.0.0.1', resolve));

const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) }); };

let client;
try {
  client = await connectClient();
  check('worker handshake returns 101', true, 'Sec-WebSocket-Accept verified');
} catch (e) {
  check('worker handshake returns 101', false, e.message);
}

if (client) {
  const created = await client.waitFor((f) => f.type === 'session.created', 'session.created').catch((e) => { check('session.created relayed from mock upstream', false, e.message); return null; });
  if (created) check('session.created relayed from mock upstream', created.session?.id === 'sess_mock_1', JSON.stringify(created.session || {}));

  client.send({ type: 'session.update', session: { model: MODEL, instructions: 'be brief' } });
  const updated = await client.waitFor((f) => f.type === 'session.updated', 'session.updated').catch((e) => { check('session.update -> session.updated relayed', false, e.message); return null; });
  if (updated) check('session.update -> session.updated relayed', true);

  client.send({ type: 'response.create' });
  const done = await client.waitFor((f) => f.type === 'response.done', 'response.done').catch((e) => { check('response.create -> response.done relayed', false, e.message); return null; });
  if (done) {
    check('response.create -> response.done relayed', done.response?.usage?.total_tokens === 42, JSON.stringify(done.response?.usage || {}));
  }
  check('no locally generated error frames', !client.frames.some((f) => f.type === 'error'), JSON.stringify(client.frames.filter((f) => f.type === 'error')));

  client.close();
  const closed = await client.waitClosed();
  check('clean close after client close frame', closed);
}

check('worker dialled mock upstream exactly once', dials.length === 1, `dials=${dials.length}`);
if (dials.length === 1) {
  const d = dials[0];
  check('mock dial path is /v1/realtime?model=...', d.url === `/v1/realtime?model=${encodeURIComponent(MODEL)}`, d.url);
  check('mock dial has no Authorization (subprotocol-bound key)', !d.headers.authorization, JSON.stringify(Object.keys(d.headers)));
  const swp = String(d.headers['sec-websocket-protocol'] || '');
  check('mock dial SWP binds channel key', swp.includes('openai-insecure-api-key.<masked>'), swp);
  check('mock dial has no Content-Type', !d.headers['content-type'], JSON.stringify(d.headers['content-type'] || null));
}
check('mock upstream received client frames', upstreamReceived.includes('session.update') && upstreamReceived.includes('response.create'), upstreamReceived.join(','));

upstream.close();
const failed = checks.filter((c) => !c.ok);
console.log(JSON.stringify({
  schema: 'newapi.d1-realtime.workerd-e2e.v1',
  worker: WORKER,
  model: MODEL,
  mockPort: MOCK_PORT,
  dials: dials.map((d) => ({ url: d.url, headers: d.headers })),
  upstreamReceived,
  checks,
  verdict: failed.length ? 'FAIL' : 'PASS',
}, null, 2));
if (failed.length) process.exitCode = 1;
