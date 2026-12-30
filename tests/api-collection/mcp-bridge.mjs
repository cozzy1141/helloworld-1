// Lane-local bridge: keeps exactly one stdio API Testing MCP instance alive and
// exposes it on a unix socket so sequential batches share the same server.
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';

const SOCKET = process.env.MCP_BRIDGE_SOCKET || '/tmp/newapi-api-regression.sock';
const PKG = process.env.API_MCP_PKG || '@cocaxcode/api-testing-mcp@0.14.3';
const child = spawn('npx', ['-y', PKG], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, API_TESTING_DIR: process.env.API_TESTING_DIR || '/tmp/newapi-api-regression-mcp' },
});
child.stderr.on('data', (d) => process.stderr.write(`[mcp-stderr] ${d}`));
child.on('exit', (code, signal) => { console.error(`[mcp] exited ${code}/${signal}`); process.exit(1); });

let seq = 0;
const pending = new Map();
let buf = '';
child.stdout.on('data', (chunk) => {
  buf += chunk.toString();
  while (true) {
    const i = buf.indexOf('\n');
    if (i < 0) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { console.error(`[mcp] bad line: ${line.slice(0, 200)}`); continue; }
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
  }
});

function rpc(method, params) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout: ${method}`)); }
    }, 120000);
  });
}

try { fs.unlinkSync(SOCKET); } catch {}
const server = net.createServer((sock) => {
  let inbuf = '';
  sock.on('data', async (chunk) => {
    inbuf += chunk.toString();
    while (true) {
      const i = inbuf.indexOf('\n');
      if (i < 0) break;
      const line = inbuf.slice(0, i).trim();
      inbuf = inbuf.slice(i + 1);
      if (!line) continue;
      try {
        const req = JSON.parse(line);
        let out;
        if (req.method === 'shutdown') { out = { ok: true }; server.close(); child.kill(); setTimeout(() => process.exit(0), 200); }
        else if (req.method === 'raw') out = await rpc(req.params.method, req.params.params);
        else out = await rpc('tools/call', { name: req.method, arguments: req.params || {} });
        sock.write(JSON.stringify(out) + '\n');
      } catch (e) {
        sock.write(JSON.stringify({ error: String(e?.message || e) }) + '\n');
      }
    }
  });
});
server.listen(SOCKET, () => console.error(`[bridge] ready on ${SOCKET}`));

await rpc('initialize', {
  protocolVersion: '2025-03-26',
  capabilities: {},
  clientInfo: { name: 'newapi-api-regression-lane', version: '1.0.0' },
});
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
console.error('[bridge] MCP initialized');
