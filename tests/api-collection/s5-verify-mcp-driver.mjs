#!/usr/bin/env node
/**
 * V5 — API Testing MCP real-HTTP verification (lane oa-mcp-s5-verify-20261202).
 *
 * Drives `@cocaxcode/api-testing-mcp` (stdio, single instance) against a real
 * Worker started with `wrangler dev --local` (`tests/api-collection/run_s5_verify_http.sh`).
 *
 * Covers the four V3 states over real HTTP, a 3-step flow
 * (anonymous deny -> valid pass -> wrong-token deny), byte-identical denial
 * bodies via `diff_responses`, a light `load_test` (5 concurrent, p50/p95 only),
 * and exports the collection + environment into the repo.
 *
 * All tokens are synthetic placeholders. The exported collection keeps
 * `{{GATEWAY_TOKEN}}` / `{{WRONG_TOKEN}}` variables, never literal secrets.
 *
 * Env: TARGET_BASE (default http://127.0.0.1:8801)
 *      ATM_ENTRY   (path to api-testing-mcp dist/index.js)
 *      HOME        (isolated api-testing state dir)
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";

const BASE = process.env.TARGET_BASE ?? "http://127.0.0.1:8801";
const ATM_ENTRY =
  process.env.ATM_ENTRY ?? "/tmp/s5v-mcp/node_modules/@cocaxcode/api-testing-mcp/dist/index.js";
const REPO = process.env.REPO_ROOT ?? process.cwd();
const OUT_ATM = path.join(REPO, "tests/api-collection/api-testing-atm");
const OUT_POSTMAN = path.join(REPO, "tests/api-collection/postman");

const GATEWAY_TOKEN = "S5V-SYNTHETIC-BROWSER-TOKEN-PLACEHOLDER"; // synthetic
const WRONG_TOKEN = "S5V-SYNTHETIC-WRONG-TOKEN-PLACEHOLDER";
const UPSTREAM_MARK = "S5-VERIFY-UPSTREAM-PLACEHOLDER";

const transport = new StdioClientTransport({
  command: "node",
  args: [ATM_ENTRY],
  env: { ...process.env, HOME: process.env.HOME ?? "/tmp/s5v-home" },
});
const client = new Client({ name: "s5-verify-driver", version: "0.0.0" });
await client.connect(transport);

const text = (r) => (r?.content ?? []).map((x) => x.text ?? "").join("");
const results = [];
function record(id, ok, detail) {
  results.push({ id, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${id} — ${detail}`);
}

async function tool(name, args) {
  const r = await client.callTool({ name, arguments: args });
  return { raw: r, text: text(r) };
}

// Environment so the exported collection only carries placeholders.
await tool("env_create", {
  name: "s5verify",
  group: "",
  variables: {
    BASE_URL: BASE,
    SERVER_ID: "filesystem",
    PLAIN_ID: "weather",
    GATEWAY_TOKEN,
    WRONG_TOKEN,
  },
});
await tool("env_switch", { name: "s5verify" });

// --- Four states over real HTTP --------------------------------------------
const anon = await tool("assert", {
  method: "GET",
  url: `${BASE}/api/mcp/filesystem`,
  assertions: [
    { path: "status", operator: "eq", expected: 401 },
    { path: "body.code", operator: "eq", expected: "MCP_AUTH_REQUIRED" },
    { path: "headers.x-oa-mcp-auth", operator: "eq", expected: "denied" },
  ],
});
record("V5.1 anonymous cred entry ⇒ 401 fixed", /PASS/.test(anon.text) && /3\/3/.test(anon.text), anon.text.split("\n")[0]);

const valid = await tool("assert", {
  method: "GET",
  url: `${BASE}/api/mcp/filesystem`,
  headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
  assertions: [
    { path: "status", operator: "eq", expected: 200 },
    { path: "headers.x-oa-mcp-auth", operator: "eq", expected: "ok" },
    { path: "body.headers.Authorization", operator: "eq", expected: `Bearer ${UPSTREAM_MARK}` },
    { path: "body.headers.X-Tenant", operator: "eq", expected: "s5verify" },
  ],
});
record(
  "V5.2 valid token ⇒ 200 + configured upstream credential attached",
  /PASS/.test(valid.text) && /4\/4/.test(valid.text),
  valid.text.split("\n")[0],
);

const wrong = await tool("assert", {
  method: "GET",
  url: `${BASE}/api/mcp/filesystem`,
  headers: { authorization: `Bearer ${WRONG_TOKEN}` },
  assertions: [
    { path: "status", operator: "eq", expected: 401 },
    { path: "body.code", operator: "eq", expected: "MCP_AUTH_REQUIRED" },
  ],
});
record("V5.3 wrong token ⇒ 401", /PASS/.test(wrong.text) && /2\/2/.test(wrong.text), wrong.text.split("\n")[0]);

const plain = await tool("request", { method: "GET", url: `${BASE}/api/mcp/weather`, verbosity: "full" });
const plainText = plain.text;
const plainStatus = /"status":\s*(\d{3})/.exec(plainText)?.[1];
const plainHasAuth = /"Authorization"\s*:/i.test(plainText);
record(
  "V5.4 credential-free entry anonymous ⇒ 200 fail-open, no auth attached",
  plainStatus === "200" && !plainHasAuth,
  `status=${plainStatus} upstreamAuthHeader=${plainHasAuth}`,
);

// --- Byte-identical denial body over real HTTP ------------------------------
const diff = await tool("diff_responses", {
  request_a: { label: "anon", method: "GET", url: `${BASE}/api/mcp/filesystem` },
  request_b: { label: "wrong-token", method: "GET", url: `${BASE}/api/mcp/filesystem`, headers: { authorization: `Bearer ${WRONG_TOKEN}` } },
});
record("V5.5 denial bodies byte-identical (anon vs wrong token)", /IDÉNTICAS/.test(diff.text), diff.text.split("\n")[0]);

// --- Flow: anonymous deny -> valid pass -> wrong-token deny -----------------
const flow = await tool("flow_run", {
  stop_on_error: false,
  steps: [
    { name: "anon-denied", method: "GET", url: `${BASE}/api/mcp/filesystem` },
    { name: "valid-ok", method: "GET", url: `${BASE}/api/mcp/filesystem`, headers: { authorization: `Bearer ${GATEWAY_TOKEN}` } },
    { name: "wrong-denied", method: "GET", url: `${BASE}/api/mcp/filesystem`, headers: { authorization: `Bearer ${WRONG_TOKEN}` } },
  ],
});
const statuses = [...flow.text.matchAll(/Status: (\d{3})/g)].map((m) => Number(m[1]));
record(
  "V5.6 flow anonymous-deny → valid-pass → wrong-deny",
  JSON.stringify(statuses) === JSON.stringify([401, 200, 401]),
  `statuses=${JSON.stringify(statuses)} (${flow.text.split("\n")[0]})`,
);

// --- Light load test: 5 concurrent, p50/p95 only ----------------------------
const load = await tool("load_test", {
  method: "GET",
  url: `${BASE}/api/mcp/weather`,
  concurrent: 5,
  timeout: 10000,
});
const p50 = /p50:\s*([\d.]+)ms/.exec(load.text)?.[1];
const p95 = /p95:\s*([\d.]+)ms/.exec(load.text)?.[1];
const okLoad = /200: 5 \(100%\)/.test(load.text) && p50 && p95;
record("V5.7 load_test ≤5 concurrent, p50/p95", Boolean(okLoad), `p50=${p50}ms p95=${p95}ms`);

// --- Save + export the collection (placeholders only) -----------------------
const saves = [
  ["mcp-cred-anonymous", { method: "GET", url: "{{BASE_URL}}/api/mcp/{{SERVER_ID}}" }],
  ["mcp-cred-valid-token", { method: "GET", url: "{{BASE_URL}}/api/mcp/{{SERVER_ID}}", headers: { authorization: "Bearer {{GATEWAY_TOKEN}}" } }],
  ["mcp-cred-wrong-token", { method: "GET", url: "{{BASE_URL}}/api/mcp/{{SERVER_ID}}", headers: { authorization: "Bearer {{WRONG_TOKEN}}" } }],
  ["mcp-plain-anonymous", { method: "GET", url: "{{BASE_URL}}/api/mcp/{{PLAIN_ID}}" }],
  ["mcp-servers-anonymous", { method: "GET", url: "{{BASE_URL}}/api/mcp/_servers" }],
];
for (const [name, request] of saves) {
  await tool("collection_save", { name, request, tags: ["s5-verify", "mcp"] });
}
const exported = await tool("export_collection", { output_dir: OUT_ATM });
const envExported = await tool("export_environment", { name: "s5verify", output_dir: OUT_ATM });
const postman = await tool("export_postman_collection", {
  name: "OA MCP S5=A Verify",
  tag: "s5-verify",
  output_dir: OUT_POSTMAN,
  resolve_variables: false,
});
record("V5.8 collection + environment + Postman exported", /✅|export|guard/i.test(exported.text + envExported.text + postman.text), exported.text.replace(/\n/g, " ").slice(0, 160));

await client.close();

const failed = results.filter((r) => !r.ok);
console.log("\n=== V5 SUMMARY ===");
console.log(JSON.stringify({ total: results.length, passed: results.length - failed.length, failed: failed.map((f) => f.id) }));
process.exit(failed.length ? 1 : 0);
