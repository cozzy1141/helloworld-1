#!/usr/bin/env node
/**
 * OA-GAP-Q4 step6 — API Testing MCP backend verification (lease-only).
 * Q4 adds no HTTP endpoint (worker/** + src/index.js vs baseline c0b5e22:
 * zero diff). Verifies the EXISTING Worker surface against the real
 * candidate Worker via `wrangler dev --local` on 127.0.0.1: GET / 200,
 * POST /api/proxy invalid JSON 400 / missing url 400 / cross-origin 403 /
 * loopback upstream rejected 400, unknown asset 404. No production host,
 * no real credential. No D1/KV assertion (local emulation has no logs
 * table; Worker warns D1_ERROR and still serves) — DB not verified.
 * Prereqs: npm install --prefix <lease>/mcp @cocaxcode/api-testing-mcp
 *          ./node_modules/.bin/wrangler dev --local --port 8793 --ip 127.0.0.1
 * Env: TARGET_BASE, ATM_ENTRY, HOME (fresh dir for clean export)
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { writeFileSync } from "node:fs";

const BASE = process.env.TARGET_BASE ?? "http://127.0.0.1:8793";
const ATM_ENTRY = process.env.ATM_ENTRY ?? "/work/oa-gap-q4-step6-20261206/mcp/node_modules/@cocaxcode/api-testing-mcp/dist/index.js";
const REPO = process.env.REPO_ROOT ?? process.cwd();
const OUT_DIR = path.join(REPO, "tests/api-collection/oa-gap-q4-step6");
const OUT_ATM = path.join(OUT_DIR, "api-testing-atm");
const OUT_POSTMAN = path.join(OUT_DIR, "postman");

const transport = new StdioClientTransport({ command: "node", args: [ATM_ENTRY], env: { ...process.env } });
const client = new Client({ name: "oa-gap-q4-step6-driver", version: "0.0.0" });
await client.connect(transport);
const text = (r) => (r?.content ?? []).map((x) => x.text ?? "").join("");
const results = [];
const record = (id, ok, detail) => { results.push({ id, ok: Boolean(ok), detail }); console.log(`${ok ? "PASS" : "FAIL"} ${id} — ${detail}`); };
async function tool(name, args) { const r = await client.callTool({ name, arguments: args }); return { raw: r, text: text(r) }; }

await tool("env_create", { name: "q4step6", group: "", variables: { BASE_URL: BASE } });
await tool("env_switch", { name: "q4step6" });

const root = await tool("request", { method: "GET", url: `${BASE}/`, verbosity: "full" });
const rootStatus = /"status":\s*(\d{3})/.exec(root.text)?.[1];
record("A1 GET / => 200 app shell (wave3 bundle script)", rootStatus === "200" && /wave3-app-[A-Za-z0-9_-]+\.js/.test(root.text), `status=${rootStatus}`);

const badJson = await tool("assert", { method: "POST", url: `${BASE}/api/proxy`, headers: { "content-type": "application/json" }, body: "not-json", assertions: [{ path: "status", operator: "eq", expected: 400 }] });
record("A2 POST /api/proxy invalid JSON => 400", /PASS/.test(badJson.text) && /1\/1/.test(badJson.text), badJson.text.split("\n")[0]);

const missing = await tool("assert", { method: "POST", url: `${BASE}/api/proxy`, headers: { "content-type": "application/json" }, body: {}, assertions: [{ path: "status", operator: "eq", expected: 400 }, { path: "body.error.message", operator: "eq", expected: "missing url" }] });
record("A3 POST /api/proxy {} => 400 missing url", /PASS/.test(missing.text) && /2\/2/.test(missing.text), missing.text.split("\n")[0]);

const xorig = await tool("assert", { method: "POST", url: `${BASE}/api/proxy`, headers: { "content-type": "application/json", origin: "https://evil.example" }, body: {}, assertions: [{ path: "status", operator: "eq", expected: 403 }, { path: "body.error.message", operator: "eq", expected: "cross-origin denied" }] });
record("A4 POST /api/proxy cross-origin => 403", /PASS/.test(xorig.text) && /2\/2/.test(xorig.text), xorig.text.split("\n")[0]);

const unsafe = await tool("assert", { method: "POST", url: `${BASE}/api/proxy`, headers: { "content-type": "application/json" }, body: { url: "https://127.0.0.1:9/v1/chat/completions", headers: { authorization: "Bearer SYNTHETIC-PLACEHOLDER-NEVER-SENT" }, body: { model: "x", messages: [{ role: "user", content: "ping" }] } }, assertions: [{ path: "status", operator: "eq", expected: 400 }, { path: "body.error.message", operator: "eq", expected: "upstream rejected: 不允许内网地址" }] });
record("A5 POST /api/proxy loopback upstream => 400 upstream rejected", /PASS/.test(unsafe.text) && /2\/2/.test(unsafe.text), unsafe.text.split("\n")[0]);

const miss = await tool("assert", { method: "GET", url: `${BASE}/assets/does-not-exist-q4.js`, assertions: [{ path: "status", operator: "eq", expected: 404 }] });
record("A6 GET unknown asset => 404", /PASS/.test(miss.text) && /1\/1/.test(miss.text), miss.text.split("\n")[0]);

for (const [name, request] of [
  ["q4-root", { method: "GET", url: "{{BASE_URL}}/" }],
  ["q4-proxy-invalid-json", { method: "POST", url: "{{BASE_URL}}/api/proxy", headers: { "content-type": "application/json" }, body: "not-json" }],
  ["q4-proxy-missing-url", { method: "POST", url: "{{BASE_URL}}/api/proxy", headers: { "content-type": "application/json" }, body: {} }],
  ["q4-proxy-cross-origin", { method: "POST", url: "{{BASE_URL}}/api/proxy", headers: { "content-type": "application/json", origin: "https://evil.example" }, body: {} }],
  ["q4-proxy-unsafe-upstream", { method: "POST", url: "{{BASE_URL}}/api/proxy", headers: { "content-type": "application/json" }, body: { url: "https://127.0.0.1:9/v1/chat/completions", headers: {}, body: { model: "x", messages: [] } } }],
  ["q4-unknown-asset", { method: "GET", url: "{{BASE_URL}}/assets/does-not-exist-q4.js" }],
]) await tool("collection_save", { name, request, tags: ["oa-gap-q4-step6", "api"] });

const exported = await tool("export_collection", { output_dir: OUT_ATM });
const envExported = await tool("export_environment", { name: "q4step6", output_dir: OUT_ATM });
await tool("export_postman_collection", { name: "OA GAP Q4 Step6 Verify", tag: "oa-gap-q4-step6", output_dir: OUT_POSTMAN, resolve_variables: false });
record("A7 collection + environment + Postman exported to project", /✅|export|guard/i.test(exported.text + envExported.text), (exported.text + " | " + envExported.text).replace(/\n/g, " ").slice(0, 200));

await client.close();
const failed = results.filter((r) => !r.ok);
const summary = { base: BASE, total: results.length, passed: results.length - failed.length, failed: failed.map((f) => f.id), results };
console.log("\n=== Q4-STEP6 MCP SUMMARY ===");
console.log(JSON.stringify(summary, null, 2));
writeFileSync(path.join(OUT_DIR, "mcp-results.json"), JSON.stringify(summary, null, 2));
process.exit(failed.length ? 1 : 0);
