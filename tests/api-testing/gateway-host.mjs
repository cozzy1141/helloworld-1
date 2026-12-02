#!/usr/bin/env node
/**
 * OA-MCP S5=A · F4 gateway host.
 *
 * Serves the real `handleMcpProxy` (the exact function the deployed Worker entry
 * `src/index.js` routes `/api/mcp/*` to) over a real HTTP/1.1 socket, so an
 * external HTTP client can exercise the attach gate end to end:
 *
 *   client ──HTTP──▶ gateway host ──fetch──▶ upstream stub (receives the headers
 *                                              the gateway decided to attach)
 *
 * What is real: the handler under test, the HTTP transport, the outbound fetch,
 * the header-attach decision. What is simulated: the Cloudflare isolate and its
 * bindings (no D1/KV here), plus `allowInsecure` so the loopback fixture can be
 * plain http (documented test escape hatch in `McpProxyDeps`).
 *
 * Usage:
 *   OA_MCP_MODULE=/abs/path/to/worker/src/mcp.js \
 *   MCP_GATEWAY_TOKEN=<lease throwaway> \
 *   node tests/api-testing/gateway-host.mjs [port]
 */

import http from "node:http";
import { pathToFileURL } from "node:url";

const PORT = Number(process.argv[2] ?? 9912);
const MODULE = process.env.OA_MCP_MODULE;
if (!MODULE) {
  console.error("OA_MCP_MODULE must point at the compiled worker/src/mcp.js");
  process.exit(2);
}

const { handleMcpProxy } = await import(pathToFileURL(MODULE).href);
const { SessionRateLimiter } = await import(pathToFileURL(MODULE.replace(/mcp\.js$/, "ratelimit.js")).href);

const UPSTREAM = process.env.OA_UPSTREAM ?? "http://127.0.0.1:9911/mcp";
const PLAIN_UPSTREAM = process.env.OA_PLAIN_UPSTREAM ?? "http://127.0.0.1:9911/plain";
/** Placeholder credential configured for the `filesystem` entry (fixture only). */
const CONFIGURED_HEADER = { authorization: "Bearer upstream-fixture-credential" };

const env = {
  MCP_SERVERS: JSON.stringify({
    filesystem: { url: UPSTREAM, headers: CONFIGURED_HEADER },
    weather: PLAIN_UPSTREAM,
  }),
  ...(process.env.MCP_GATEWAY_TOKEN ? { MCP_GATEWAY_TOKEN: process.env.MCP_GATEWAY_TOKEN } : {}),
};
const deps = {
  allowInsecure: true,
  limiter: new SessionRateLimiter({ capacity: 1_000_000, refillPerSecond: 1_000_000 }),
  log: () => {},
};

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const body = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) for (const v of value) headers.append(name, v);
      else if (value !== undefined) headers.set(name, value);
    }
    const url = `http://127.0.0.1:${PORT}${req.url}`;
    const init = { method: req.method, headers, ...(body.length ? { body } : {}) };
    let response;
    try {
      response = await handleMcpProxy(new Request(url, init), env, deps);
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(error) }));
      return;
    }
    const out = Buffer.from(await response.arrayBuffer());
    const outHeaders = {};
    response.headers.forEach((value, name) => {
      outHeaders[name] = value;
    });
    res.writeHead(response.status, outHeaders);
    res.end(out);
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(
    `gateway-host listening on http://127.0.0.1:${PORT} (upstream ${UPSTREAM}, gateway token ${
      process.env.MCP_GATEWAY_TOKEN ? "configured" : "UNCONFIGURED"
    })`,
  );
});
