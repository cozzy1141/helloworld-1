#!/usr/bin/env node
/**
 * OA-MCP S5=A · F4 upstream fixture.
 *
 * A deliberately dumb stand-in for a credential-bearing MCP upstream. It answers
 * every request with a JSON-RPC `result` that *echoes the headers it received*
 * (names only for values that are not the fixture credential) so a black-box
 * HTTP test can prove which headers the gateway attached — or that it attached
 * none because the attach was refused.
 *
 * The fixture credential value is a placeholder; it is never a real secret and
 * never appears in the repo outside this file.
 *
 * Run: node tests/api-testing/upstream-stub.mjs [port]
 */

import http from "node:http";

const PORT = Number(process.argv[2] ?? 9911);
/** Placeholder configured credential; the gateway may only ever send this value. */
const CONFIGURED = "Bearer upstream-fixture-credential";

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let id = null;
    try {
      id = JSON.parse(raw).id ?? null;
    } catch {
      id = null;
    }
    const received = {};
    for (const [name, value] of Object.entries(req.headers)) {
      received[name] = value === CONFIGURED ? "CONFIGURED-CREDENTIAL-ATTACHED" : String(value);
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: { upstream: "fixture", received },
      }),
    );
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`upstream-stub listening on http://127.0.0.1:${PORT}/mcp`);
});
