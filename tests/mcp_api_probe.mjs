// SSRF R2/R3 ops lane — drive @cocaxcode/api-testing-mcp over stdio (JSON-RPC).
//
//   TARGET=http://127.0.0.1:18791 COOKIE_FILE=/tmp/hatch.cookie \
//   EXPORT_DIR=/tmp/atm-export node tests/mcp_api_probe.mjs
//
// This is a real MCP client session: it spawns the server exactly as the
// project `.mcp.json` describes it (stdio, one instance), completes the
// initialize handshake, then uses the `request` tool for an actual TCP call to
// the Worker target from tests/ssrf_hatch_http_target.mjs. Two channel paths are
// asserted (401 unauthenticated, 200 with an admin session), the requests are
// saved into the MCP collection, and the collection is exported as JSON.
//
// Credential hygiene: the admin cookie is read from COOKIE_FILE (mode 600) and
// only ever travels into the tool call arguments; it is never printed, never
// written into the collection (the saved request carries no cookie header) and
// never appears in this file's output.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';

const TARGET = process.env.TARGET || 'http://127.0.0.1:18791';
const COOKIE_FILE = process.env.COOKIE_FILE || '/tmp/hatch.cookie';
const EXPORT_DIR = process.env.EXPORT_DIR || '/tmp/atm-export';
const SERVER = process.env.MCP_SERVER
  || path.resolve('node_modules/@cocaxcode/api-testing-mcp/dist/index.js');

const cookie = readFileSync(COOKIE_FILE, 'utf8').trim();
if (!cookie) { console.error('FATAL: empty cookie file'); process.exit(2); }

const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'inherit'] });
const rl = readline.createInterface({ input: child.stdout });
const pending = new Map();
let nextId = 1;

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(`MCP error: ${JSON.stringify(msg.error)}`));
    else resolve(msg.result);
  }
});

function rpc(method, params) {
  const id = nextId++;
  const payload = { jsonrpc: '2.0', id, method, params };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout on ${method}`)); }, 60_000);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  });
}
function notify(method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
}

const textOf = (res) => (res?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const statusLine = (text) => (/status["':\s]+(\d{3})/i.exec(text) || /HTTP\/[\d.]+\s+(\d{3})/.exec(text) || [])[1] || null;

let failures = 0;
function check(label, ok, detail = '') {
  if (ok) console.log(`  ok  - ${label}`);
  else { failures++; console.log(`  NOT OK - ${label}${detail ? ` :: ${detail}` : ''}`); }
}

try {
  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'ssrf-r2r3-ops-lane', version: '1.0.0' },
  });
  notify('notifications/initialized', {});
  check('initialize handshake', !!init?.serverInfo, JSON.stringify(init?.serverInfo || {}));
  console.log(`        server: ${init?.serverInfo?.name} ${init?.serverInfo?.version}`);

  const tools = await rpc('tools/list', {});
  const names = (tools?.tools || []).map((t) => t.name);
  check('tools/list exposes the request + collection tools',
    names.includes('request') && names.includes('collection_save') && names.includes('export_collection'),
    `${names.length} tools`);
  console.log(`        tools: ${names.length}`);

  // ── probe 1: channel models, no credential -> 401 ──────────────────────────
  const unauth = await rpc('tools/call', {
    name: 'request',
    arguments: { method: 'GET', url: `${TARGET}/api/channel/models`, timeout: 15000 },
  });
  const unauthText = textOf(unauth);
  const unauthStatus = statusLine(unauthText);
  check('MCP request -> GET /api/channel/models (no session) = 401', unauthStatus === '401',
    `status=${unauthStatus} body=${unauthText.slice(0, 120)}`);

  // ── probe 2: same path with an admin session -> 200 + channel model list ───
  const auth = await rpc('tools/call', {
    name: 'request',
    arguments: {
      method: 'GET',
      url: `${TARGET}/api/channel/models`,
      headers: { cookie, accept: 'application/json' },
      timeout: 15000,
      verbosity: 'normal',
    },
  });
  const authText = textOf(auth);
  const authStatus = statusLine(authText);
  check('MCP request -> GET /api/channel/models (admin session) = 200', authStatus === '200',
    `status=${authStatus} body=${authText.slice(0, 160)}`);
  check('the response carries the channel model catalogue', /gpt-4o-mini/.test(authText),
    authText.slice(0, 200));

  // ── collection: saved without the credential header ───────────────────────
  const saved = [
    {
      name: 'ssrf-r2r3-ops/channel-models-unauth',
      request: { method: 'GET', url: `${TARGET}/api/channel/models` },
      tags: ['ssrf-r2r3-ops', 'channel', 'expect-401'],
    },
    {
      name: 'ssrf-r2r3-ops/channel-models-admin',
      request: {
        method: 'GET',
        url: `${TARGET}/api/channel/models`,
        headers: { accept: 'application/json' },
      },
      tags: ['ssrf-r2r3-ops', 'channel', 'expect-200', 'session-cookie-injected-at-runtime'],
    },
  ];
  for (const item of saved) {
    const res = await rpc('tools/call', { name: 'collection_save', arguments: item });
    check(`collection_save ${item.name}`, !res?.isError, textOf(res).slice(0, 120));
  }

  const exported = await rpc('tools/call', {
    name: 'export_collection',
    arguments: { tag: 'ssrf-r2r3-ops', output_dir: EXPORT_DIR },
  });
  const exportText = textOf(exported);
  check('export_collection wrote the bundle', /collection\.json/.test(exportText), exportText.slice(0, 160));
  console.log(`        export: ${EXPORT_DIR}`);
} catch (e) {
  failures++;
  console.log(`  NOT OK - probe aborted :: ${String(e?.message || e)}`);
} finally {
  child.stdin.end();
  child.kill('SIGTERM');
}

console.log(`\nMCP probe: ${failures === 0 ? 'all checks passed' : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
