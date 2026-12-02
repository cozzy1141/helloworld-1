#!/usr/bin/env node
/**
 * OA-MCP S5=A · F4 driver — `@cocaxcode/api-testing-mcp` (stdio, single instance).
 *
 * Talks to the gateway host (real HTTP, real sockets) through the api-testing MCP
 * server's own tool surface, so the evidence comes from an independent HTTP
 * client rather than from the test harness that owns the code under test.
 *
 * Steps: create/switch environment → import the in-repo Postman collection →
 * `bulk_test` per tag → fine-grained `assert` runs → export the collection.
 *
 * Prints a JSON summary on stdout (the only thing a caller should parse).
 * Secrets: the gateway token is read from `OA_GATEWAY_TOKEN` in the environment
 * and is never printed; a placeholder lease token is used for the run.
 *
 * Usage: node tests/api-testing/f4-driver.mjs <baseUrl>
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COLLECTION = path.join(HERE, "oa-mcp-s5-token-gate-20261202.postman_collection.json");
const BASE_URL = process.argv[2] ?? "http://127.0.0.1:9912";
const TOKEN = process.env.OA_GATEWAY_TOKEN;
if (!TOKEN) {
  console.error("OA_GATEWAY_TOKEN must be set (lease throwaway token; never a real secret)");
  process.exit(2);
}
const SERVER = process.env.API_TESTING_MCP_BIN;
if (!SERVER) {
  console.error("API_TESTING_MCP_BIN must point at the api-testing-mcp dist entry");
  process.exit(2);
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [SERVER],
  env: { ...process.env, API_TESTING_DIR: process.env.API_TESTING_DIR ?? "/tmp/oa-s5-f4/api-testing" },
  cwd: process.env.API_TESTING_CWD ?? process.cwd(),
});
const client = new Client({ name: "oa-s5-f4-driver", version: "0.0.0" }, { capabilities: {} });
await client.connect(transport);

const call = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content ?? []).map((c) => c.text ?? "").join("\n");
  if (res.isError) {
    const error = new Error(`${name} failed: ${text}`);
    error.toolText = text;
    throw error;
  }
  return text;
};

/** `assert`/`bulk_test` answer isError on failure; keep the text either way. */
const runTool = async (name, args = {}) => {
  try {
    return { isError: false, text: await call(name, args) };
  } catch (error) {
    return { isError: true, text: error.toolText ?? String(error) };
  }
};
const runAssert = (args) => runTool("assert", args);

const results = [];

// 1. environment (token lives here, not in the repo collection)
await call("env_create", {
  name: "oa-s5-f4",
  group: "",
  variables: { BASE_URL, OA_GATEWAY_TOKEN: TOKEN },
});
await call("env_switch", { name: "oa-s5-f4" });

// 2. the in-repo collection
const imported = await call("import_postman_collection", { file: COLLECTION, overwrite: true });

// 3. coarse pass/fail per tag
const okBulk = await runTool("bulk_test", { tag: "s5-ok" });
const deniedBulk = await runTool("bulk_test", { tag: "s5-denied", expected_status: 401 });

// 4. fine-grained assertions (status / header / body / upstream receipt)
const assertions = [
  {
    label: "anon credential call is refused and leaks no upstream detail",
    url: `${BASE_URL}/api/mcp/filesystem`,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { jsonrpc: "2.0", id: 11, method: "tools/list" },
    assertions: [
      { path: "status", operator: "eq", expected: 401 },
      { path: "headers.x-oa-mcp-auth", operator: "eq", expected: "denied" },
      { path: "body.code", operator: "eq", expected: "MCP_AUTH_REQUIRED" },
      { path: "body", operator: "not_contains", expected: "authorization" },
      { path: "body", operator: "not_contains", expected: "upstream-fixture-credential" },
    ],
  },
  {
    label: "valid token: 200 and the upstream received the configured credential",
    url: `${BASE_URL}/api/mcp/filesystem`,
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: { jsonrpc: "2.0", id: 12, method: "tools/list" },
    assertions: [
      { path: "status", operator: "eq", expected: 200 },
      { path: "headers.x-oa-mcp-auth", operator: "eq", expected: "ok" },
      { path: "body.result.received.authorization", operator: "eq", expected: "CONFIGURED-CREDENTIAL-ATTACHED" },
      { path: "body.result.received.authorization", operator: "neq", expected: `Bearer ${TOKEN}` },
    ],
  },
  {
    label: "wrong token is refused exactly like no token",
    url: `${BASE_URL}/api/mcp/filesystem`,
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer wrong-token" },
    body: { jsonrpc: "2.0", id: 13, method: "tools/list" },
    assertions: [
      { path: "status", operator: "eq", expected: 401 },
      { path: "headers.x-oa-mcp-auth", operator: "eq", expected: "denied" },
    ],
  },
  {
    label: "credential-free entry stays fail-open (no token, 200, no auth header)",
    url: `${BASE_URL}/api/mcp/weather`,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { jsonrpc: "2.0", id: 14, method: "tools/list" },
    assertions: [
      { path: "status", operator: "eq", expected: 200 },
      { path: "headers.x-oa-mcp-auth", operator: "type", expected: "undefined" },
    ],
  },
  {
    label: "_servers stays fail-open: 200, ids not exposed anonymously",
    url: `${BASE_URL}/api/mcp/_servers`,
    method: "GET",
    assertions: [
      { path: "status", operator: "eq", expected: 200 },
      { path: "body.serverCount", operator: "eq", expected: 2 },
      { path: "body.servers", operator: "type", expected: "undefined" },
    ],
  },
];

for (const spec of assertions) {
  const { label, ...args } = spec;
  const { isError, text } = await runAssert(args);
  const pass = !isError && /\bPASS\b/.test(text) && !/\bFAIL\b/.test(text);
  results.push({ label, pass, detail: text.split("\n").slice(0, 12) });
}

// 5. keep the exported collection next to the lease artifacts (not in the repo)
const exported = await call("export_collection", { output_dir: process.env.F4_EXPORT_DIR ?? "/tmp/oa-s5-f4/export" });

console.log(
  JSON.stringify(
    {
      baseUrl: BASE_URL,
      imported: imported.split("\n")[0],
      bulk: {
        ok: { pass: !okBulk.isError, text: okBulk.text },
        denied: { pass: !deniedBulk.isError, text: deniedBulk.text },
      },
      assertions: results,
      exported,
      allPassed: !okBulk.isError && !deniedBulk.isError && results.every((r) => r.pass),
    },
    null,
    1,
  ),
);

await client.close();
process.exit(!okBulk.isError && !deniedBulk.isError && results.every((r) => r.pass) ? 0 : 1);
