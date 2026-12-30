// Shared helpers for the iteration-C native channel tests.
import { spawnSync } from 'node:child_process';

export const enc = new TextEncoder();

export function suite(title) {
  let pass = 0;
  let fail = 0;
  console.log(`# ${title}`);
  return {
    t(name, fn) {
      try { fn(); pass++; console.log('  ok  - ' + name); }
      catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
    },
    async ta(name, fn) {
      try { await fn(); pass++; console.log('  ok  - ' + name); }
      catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
    },
    done() {
      console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
      process.exit(fail ? 1 : 0);
    },
  };
}

function toBytes(chunk) {
  return typeof chunk === 'string' ? enc.encode(chunk) : chunk;
}

// A Response whose body delivers exactly the given chunks, one per pull, so a
// test controls where the network splits the stream.
export function streamResponse(chunks, { status = 200, contentType = 'text/event-stream' } = {}) {
  const list = chunks.map(toBytes);
  let i = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (i < list.length) controller.enqueue(list[i++]);
      else controller.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

// Delivers the chunks, then fails the read (upstream connection reset).
export function failingResponse(chunks, error = new Error('upstream reset')) {
  const list = chunks.map(toBytes);
  let i = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (i < list.length) controller.enqueue(list[i++]);
      else controller.error(error);
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

export function splitBytes(bytes, size) {
  const out = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.slice(i, i + size));
  return out;
}

export function concatBytes(list) {
  const total = list.reduce((n, b) => n + b.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const b of list) { out.set(b, o); o += b.length; }
  return out;
}

export const data = (o) => `data: ${typeof o === 'string' ? o : JSON.stringify(o)}\n\n`;
export const event = (type, o) => `event: ${type}\ndata: ${JSON.stringify(o)}\n\n`;

// SSE text → the `data:` payloads, JSON-parsed ('[DONE]' stays a string).
export function parseSse(text) {
  const out = [];
  for (const block of String(text).split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data: '));
    if (!line) continue;
    const payload = line.slice(6);
    out.push(payload === '[DONE]' ? payload : JSON.parse(payload));
  }
  return out;
}

// SSE text → [{ event, data }] for dialects that use `event:` lines.
export function parseSseEvents(text) {
  const out = [];
  for (const block of String(text).split('\n\n')) {
    if (!block.trim()) continue;
    const lines = block.split('\n');
    const ev = lines.find((l) => l.startsWith('event: '));
    const dl = lines.find((l) => l.startsWith('data: '));
    out.push({ event: ev ? ev.slice(7) : '', data: dl ? JSON.parse(dl.slice(6)) : null });
  }
  return out;
}

const chunks = (frames) => frames.filter((f) => f !== '[DONE]');

export function deltaText(frames) {
  return chunks(frames).map((f) => f.choices?.[0]?.delta?.content || '').join('');
}

export function deltaReasoning(frames) {
  return chunks(frames).map((f) => f.choices?.[0]?.delta?.reasoning_content || '').join('');
}

export function finishReasons(frames) {
  return chunks(frames).map((f) => f.choices?.[0]?.finish_reason).filter(Boolean);
}

export function toolDeltas(frames) {
  return chunks(frames).flatMap((f) => f.choices?.[0]?.delta?.tool_calls || []);
}

export function usageFrame(frames) {
  return chunks(frames).find((f) => Array.isArray(f.choices) && f.choices.length === 0 && f.usage) || null;
}

export function errorFrame(frames) {
  return chunks(frames).find((f) => f.error) || null;
}

// Run sibling test files as child processes; returns the number that failed.
export function runFiles(files) {
  let failed = 0;
  for (const file of files) {
    const res = spawnSync(process.execPath, [file], { stdio: 'inherit' });
    if (res.status !== 0) failed++;
  }
  return failed;
}
