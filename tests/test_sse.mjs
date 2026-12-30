// test_sse.mjs — unit tests for SSE liveness & typed termination (issue #42,
// iteration 34). Pure Node 22: ReadableStream / Response / TextEncoder / timers
// are all global. Run: node tests/test_sse.mjs
import assert from 'node:assert/strict';
import {
  envSseHeartbeatMs, envSseIdleTimeoutMs, classifySseError, chatTerminalFrame,
  passthroughSSE, passthroughUpstreamStream, DEFAULT_HEARTBEAT_MS, DEFAULT_IDLE_TIMEOUT_MS,
} from '../src/sse.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}

const sseFrame = (obj) => enc.encode(`data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`);

// Build a fake upstream Response from a start(controller) script.
function upstream(script, status = 200) {
  return {
    status,
    headers: { get: () => null },
    body: new ReadableStream({ start(c) { script(c); } }),
  };
}
async function drain(response) {
  const r = response.body.getReader();
  let out = '';
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}
const builder = (extra = {}) => (reason) => chatTerminalFrame({
  id: 'chatcmpl-test', created: 1, model: 'm',
  requestId: 'req-1', upstream: 'ch-a', degraded: true, ...extra,
}, reason);

// ---- pure helpers ----
t('envSseHeartbeatMs default / clamp / disable / bad', () => {
  assert.equal(envSseHeartbeatMs({}), DEFAULT_HEARTBEAT_MS);
  assert.equal(envSseHeartbeatMs({ SSE_HEARTBEAT_MS: '0' }), 0);
  assert.equal(envSseHeartbeatMs({ SSE_HEARTBEAT_MS: '999999' }), 120000);
  assert.equal(envSseHeartbeatMs({ SSE_HEARTBEAT_MS: '1' }), 5000);
  assert.equal(envSseHeartbeatMs({ SSE_HEARTBEAT_MS: 'junk' }), DEFAULT_HEARTBEAT_MS);
  assert.equal(envSseHeartbeatMs({ SSE_HEARTBEAT_MS: '30000' }), 30000);
});
t('envSseIdleTimeoutMs default / clamp / disable / bad', () => {
  assert.equal(envSseIdleTimeoutMs({}), DEFAULT_IDLE_TIMEOUT_MS);
  assert.equal(envSseIdleTimeoutMs({ SSE_IDLE_TIMEOUT_MS: '0' }), 0);
  assert.equal(envSseIdleTimeoutMs({ SSE_IDLE_TIMEOUT_MS: '9999999' }), 600000);
  assert.equal(envSseIdleTimeoutMs({ SSE_IDLE_TIMEOUT_MS: '1' }), 15000);
  assert.equal(envSseIdleTimeoutMs({ SSE_IDLE_TIMEOUT_MS: 'junk' }), DEFAULT_IDLE_TIMEOUT_MS);
});
t('classifySseError taxonomy matches #37/#38 fields', () => {
  const idle = classifySseError('idle_timeout');
  assert.equal(idle.type, 'upstream_timeout');
  assert.equal(idle.code, 504);
  assert.equal(idle.retryable, false);
  assert.equal(idle.suggested_action, 'switch_channel');
  const pre = classifySseError('premature_close');
  assert.equal(pre.type, 'upstream_disconnect');
  assert.equal(pre.retryable, false);
  const re = classifySseError('read_error');
  assert.equal(re.type, 'upstream_error');
  assert.equal(re.retryable, true);
  assert.equal(classifySseError('idle_timeout', 524).code, 524);
});
t('chatTerminalFrame: null on normal end, typed frame otherwise', () => {
  assert.equal(chatTerminalFrame({}, null), null);
  const f = chatTerminalFrame({ id: 'x', created: 1, model: 'm', requestId: 'r', upstream: 'u', degraded: true }, 'idle_timeout');
  assert.ok(f.endsWith('data: [DONE]\n\n'));
  const chunk = JSON.parse(f.split('\n')[0].slice(5));
  assert.equal(chunk.choices[0].finish_reason, 'error');
  assert.equal(chunk.error.retryable, false);
  assert.equal(chunk.error.suggested_action, 'switch_channel');
  assert.equal(chunk.error.request_id, 'r');
  assert.equal(chunk.error.upstream, 'u');
  assert.equal(chunk.error.degraded, true);
});

// ---- pump: normal end (legacy + no terminal injection) ----
await ta('normal stream: verbatim passthrough, finalize once, no terminal', async () => {
  const payload = sseFrame({ choices: [{ delta: { content: 'hi' } }] });
  const str = dec.decode(payload) + dec.decode(sseFrame('[DONE]'));
  const up = upstream((c) => { c.enqueue(payload); c.enqueue(sseFrame('[DONE]')); c.close(); });
  let finalized = 0;
  const res = passthroughSSE(up, {}, () => {}, () => { finalized++; }, { terminalBuilder: builder() });
  const out = await drain(res);
  assert.equal(out, str); // no error frame, no heartbeat
  assert.equal(finalized, 1);
});

// ---- pump: read error ----
await ta('read error: typed terminal + [DONE], finalize once', async () => {
  const up = upstream((c) => {
    c.enqueue(sseFrame({ choices: [{ delta: { content: 'partial' } }] }));
    c.error(new Error('boom'));
  });
  let finalized = 0;
  const res = passthroughSSE(up, {}, () => {}, () => { finalized++; }, { terminalBuilder: builder() });
  const out = await drain(res);
  const chunk = JSON.parse(out.split('data: ').filter((x) => x.startsWith('{')).pop().split('\n')[0]);
  assert.equal(chunk.choices[0].finish_reason, 'error');
  assert.equal(chunk.error.type, 'upstream_error');
  assert.equal(chunk.error.retryable, true);
  assert.ok(out.includes('data: [DONE]\n\n'));
  assert.equal(finalized, 1);
});

// ---- pump: premature close without [DONE] ----
await ta('premature close: typed terminal, finalize once', async () => {
  const up = upstream((c) => {
    c.enqueue(sseFrame({ choices: [{ delta: { content: 'partial' } }] }));
    c.close(); // no [DONE]
  });
  let finalized = 0;
  const res = passthroughSSE(up, {}, () => {}, () => { finalized++; }, {
    terminalBuilder: builder(), detectPrematureClose: true,
  });
  const out = await drain(res);
  const chunk = JSON.parse(out.split('data: ').filter((x) => x.startsWith('{')).pop().split('\n')[0]);
  assert.equal(chunk.error.type, 'upstream_disconnect');
  assert.equal(chunk.error.code, 502);
  assert.equal(finalized, 1);
});

// ---- pump: premature close disabled => legacy silent close ----
await ta('premature close without detection: no injected frame', async () => {
  const up = upstream((c) => { c.enqueue(sseFrame({ choices: [{ delta: {} }] })); c.close(); });
  let finalized = 0;
  const res = passthroughSSE(up, {}, () => {}, () => { finalized++; }, { terminalBuilder: builder() });
  const out = await drain(res);
  assert.ok(!out.includes('finish_reason":"error"'));
  assert.equal(finalized, 1);
});

// ---- pump: idle heartbeat during silence ----
await ta('idle heartbeat: at least 2 comment frames during 120ms silence', async () => {
  const up = upstream((c) => {
    c.enqueue(sseFrame({ choices: [{ delta: { content: 'a' } }] }));
    setTimeout(() => { c.enqueue(sseFrame('[DONE]')); c.close(); }, 120);
  });
  let finalized = 0;
  const res = passthroughSSE(up, {}, () => {}, () => { finalized++; }, { heartbeatMs: 30 });
  const out = await drain(res);
  const hb = (out.match(/: heartbeat\n\n/g) || []).length;
  assert.ok(hb >= 2, `heartbeats=${hb}`);
  assert.ok(out.includes('data: [DONE]\n\n'));
  assert.equal(finalized, 1);
});

// ---- pump: idle timeout ----
await ta('idle timeout: typed upstream_timeout terminal, finalize once', async () => {
  const up = upstream((c) => {
    c.enqueue(sseFrame({ choices: [{ delta: { content: 'a' } }] }));
    // never closes: simulates a hung upstream
  });
  let finalized = 0;
  const res = passthroughSSE(up, {}, () => {}, () => { finalized++; }, {
    idleTimeoutMs: 60, terminalBuilder: builder(),
  });
  const out = await drain(res);
  const chunk = JSON.parse(out.split('data: ').filter((x) => x.startsWith('{')).pop().split('\n')[0]);
  assert.equal(chunk.error.type, 'upstream_timeout');
  assert.equal(chunk.error.code, 504);
  assert.equal(chunk.error.retryable, false);
  assert.ok(out.includes('data: [DONE]\n\n'));
  assert.equal(finalized, 1);
});

// ---- pump: client cancel finalizes once, no terminal frame ----
await ta('client cancel: finalize once, no terminal injection', async () => {
  const up = upstream((c) => {
    c.enqueue(sseFrame({ choices: [{ delta: { content: 'a' } }] }));
    setTimeout(() => { try { c.close(); } catch {} }, 300);
  });
  let finalized = 0;
  const res = passthroughSSE(up, {}, () => {}, () => { finalized++; }, { terminalBuilder: builder() });
  const r = res.body.getReader();
  await r.read(); // first frame
  await r.cancel();
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(finalized, 1);
});

// ---- passthroughUpstreamStream: env enables liveness, legacy keeps contract ----
await ta('passthroughUpstreamStream with env: headers + idle timeout wired', async () => {
  const up = upstream((c) => {
    c.enqueue(sseFrame({ choices: [{ delta: { content: 'a' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    // hung
  });
  const res = passthroughUpstreamStream(up, {}, (usage) => usage, {
    env: { SSE_IDLE_TIMEOUT_MS: '60', SSE_HEARTBEAT_MS: '0' },
    id: 'chatcmpl-x', created: 1, model: 'm', requestId: 'r', upstream: 'ch', degraded: true,
  });
  assert.equal(res.headers.get('x-newapi-upstream'), 'ch');
  assert.equal(res.headers.get('x-newapi-degraded'), 'true');
  const out = await drain(res);
  assert.ok(out.includes('"upstream":"ch"'));
  assert.ok(out.includes('data: [DONE]\n\n'));
});
await ta('passthroughUpstreamStream without env: legacy faithful relay', async () => {
  const up = upstream((c) => {
    c.enqueue(sseFrame({ choices: [{ delta: { content: 'a' } }] }));
    c.enqueue(sseFrame('[DONE]'));
    c.close();
  });
  const res = passthroughUpstreamStream(up, {}, () => {});
  const out = await drain(res);
  assert.ok(out.includes('data: [DONE]\n\n'));
  assert.ok(!out.includes('finish_reason":"error"'));
});

console.log(`\n== test_sse: ${pass} passed, ${fail} failed ==`);
if (fail) process.exit(1);
