// SSRF R2/R3 ops lane — real-HTTP target for the API Testing MCP side-check.
//
//   COOKIE_FILE=/tmp/hatch.cookie node tests/ssrf_hatch_http_target.mjs [port]
//
// Boots the real Worker (`src/index.js` fetch handler, wrapped by withSecurity)
// behind a plain node:http listener on 127.0.0.1, backed by the in-process fake
// D1 the rest of the unit suites use. That gives an actual TCP endpoint an
// external HTTP client (the MCP server's `request` tool) can dial, so the R2/R3
// evidence includes "service reachable over a socket" rather than only
// in-process `worker.fetch()` calls.
//
// Nothing here is a deployment: the D1 is fake, the cookie is a signed session
// for a throwaway admin row in that fake DB. It is written to COOKIE_FILE
// (mode 600) instead of stdout so the value never lands in a shell log; the
// MCP probe reads it from that file. No real credential is involved.

import http from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { applyAuthSchema } from '../src/auth/schema.js';
import { ensureBillingSchema } from '../src/billing/schema.js';
import * as db from '../src/db.js';
import { signSession, SESSION_COOKIE } from '../src/lib.js';
import worker from '../src/index.js';

const PORT = Number(process.argv[2] || 8791);
const SECRET = 'hatch-http-target-session-secret';
const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');

// The upstream must never be dialled by this harness: a channel base_url that
// is private is what we want the gate to reject, and the list endpoints below
// never relay.
globalThis.fetch = async (url) => {
  throw new Error(`unexpected outbound fetch in the HTTP target: ${new URL(String(url)).hostname}`);
};

const DB = createFakeD1();
DB._exec(SCHEMA);
const admin = await db.createUser(DB, {
  username: 'hatch-http-admin', password_hash: 'x', role: 10, quota: 10_000_000,
});
await db.createChannel(DB, {
  name: 'hatch-http-private', type: 1, key: 'sk-hatch-http-placeholder', base_url: 'http://10.0.0.5:8080/v1',
  models: 'gpt-4o-mini', group_name: 'default', weight: 0, priority: 10, status: 1,
  model_mapping: '', remark: 'ssrf r2r3 ops lane',
});

const env = {
  DB, JWT_SECRET: SECRET, UPSTREAM_BASE_URL: '',
  SSRF_DNS_POST_RESOLVE: 'true', SSRF_ALLOW_PRIVATE_IP: 'false',
  SSRF_DNS_CACHE_TTL: '0',
};
await ensureBillingSchema(DB);
await applyAuthSchema(env);

const cookie = `${SESSION_COOKIE}=${await signSession(admin.id, SECRET)}`;
if (process.env.COOKIE_FILE) {
  writeFileSync(process.env.COOKIE_FILE, cookie, { mode: 0o600 });
}

const ctx = { waitUntil() {}, passThroughOnException() {} };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const method = String(req.method || 'GET').toUpperCase();
    const request = new Request(url, {
      method,
      headers: req.headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks),
    });
    const response = await worker.fetch(request, env, ctx);
    res.statusCode = response.status;
    for (const [k, v] of response.headers) {
      if (k.toLowerCase() === 'set-cookie') continue;
      res.setHeader(k, v);
    }
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ success: false, message: 'target harness error', detail: String(e?.message || e) }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`READY http://127.0.0.1:${PORT} (worker fetch behind node:http, fake D1)`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
