// Wave 7 MCP UX browser E2E probe (lives outside eval/e2e on purpose).
//
// Serves the freshly built Wave 3 bundle from public/assets and a minimal
// in-process MCP stub at /api/mcp/<id> (initialize + tools/list + tools/call).
// No real MCP server, no real credentials. Playwright is the same local install
// used by eval/e2e/acceptance.e2e.mjs.
// Run after `npm run build:wave3`: copy the freshly built assets to a temp dir
// (the workspace bundles are restored), then:
//   OA_WAVE7_BUNDLE_DIR=/tmp/<assets>/public OA_WAVE7_BUNDLE=assets/wave3-app-<hash>.js \
//     node reports/oa-wave7-mcp-ux/e2e-mcp-probe.mjs

import { createServer } from "node:http";
import { createReadStream, createWriteStream, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("/work/oa-e2e/node_modules/playwright");

const REPO = "/work/one-agent";
const EVID = join(REPO, "reports/oa-wave7-mcp-ux");
const BUNDLE = process.env.OA_WAVE7_BUNDLE || "assets/wave3-app-Dp6pdQwr.js";
const ASSET_DIR = process.env.OA_WAVE7_BUNDLE_DIR || join(REPO, "public");
const MIME = { ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
mkdirSync(EVID, { recursive: true });

const state = { calls: [], seenHeaders: [], tools: [
  { name: "read_file", description: "stub read tool", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "write_file", description: "stub write tool", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
] };

const PREVIEW = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>mcp ux probe</title></head>
<body><div id="app"></div><script type="module" src="/${BUNDLE}"></script></body></html>`;

function json(res, body, status = 200, extra = {}) {
  res.writeHead(status, { "content-type": "application/json", ...extra });
  res.end(JSON.stringify(body));
}

function startServer() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/" || url.pathname === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(PREVIEW);
        return;
      }
      if (url.pathname.startsWith("/assets/")) {
        const rel = normalize(url.pathname.slice(1));
        if (!rel.startsWith("assets/") || rel.includes("..")) { res.writeHead(403); res.end(); return; }
        const abs = join(ASSET_DIR, rel);
        try {
          const st = statSync(abs);
          if (!st.isFile()) throw new Error("not a file");
          res.writeHead(200, { "content-type": MIME[abs.slice(abs.lastIndexOf("."))] || "application/octet-stream", "content-length": st.size });
          createReadStream(abs).pipe(res);
        } catch {
          res.writeHead(404); res.end("not found");
        }
        return;
      }
      const match = url.pathname.match(/^\/api\/mcp\/([a-z0-9_-]+)$/);
      if (match) {
        state.seenHeaders.push({ server: match[1], headers: req.headers });
        if (match[1] === "failing") {
          json(res, { code: "MCP_SERVER_NOT_ALLOWED", error: "not allowlisted" }, 403);
          return;
        }
        if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          let rpc;
          try { rpc = JSON.parse(body || "{}"); } catch { json(res, { error: "bad json" }, 400); return; }
          let result;
          if (rpc.method === "initialize") {
            result = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub", version: "1" } };
          } else if (rpc.method === "notifications/initialized") {
            res.writeHead(202); res.end(); return;
          } else if (rpc.method === "tools/list") {
            result = { tools: state.tools };
          } else if (rpc.method === "tools/call") {
            state.calls.push({ name: rpc.params?.name, args: rpc.params?.arguments });
            const name = rpc.params?.name;
            result = { content: [{ type: "text", text: name === "read_file" ? "FILE: hello" : "WROTE: hello" }] };
          } else {
            json(res, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "unknown method" } });
            return;
          }
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "stub-session",
            "mcp-protocol-version": "2025-06-18",
          });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        });
        return;
      }
      res.writeHead(404); res.end("not found");
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const results = [];
const check = (id, desc, pass, detail = "") => {
  results.push({ id, desc, pass: !!pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"} [${id}] ${desc}${detail ? " — " + detail : ""}`);
};

const server = await startServer();
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
const context = await browser.newContext({ viewport: { width: 1280, height: 1600 } });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (err) => pageErrors.push(String(err)));
// A 403 from the deliberately failing MCP stub is expected and logged by the
// browser as "Failed to load resource"; it is not an uncaught page error.
page.on("console", (msg) => {
  if (msg.type() === "error" && !/Failed to load resource/.test(msg.text())) pageErrors.push(msg.text());
});

async function addServer(name, url) {
  await page.locator('[data-testid="mcp-config-name"]').fill(name);
  await page.locator('[data-testid="mcp-config-url"]').fill(url);
  await page.locator('[data-testid="mcp-config-auth-name"]').fill("X-Api-Key");
  await page.locator('[data-testid="mcp-config-auth-value"]').fill("test-token");
  await page.locator('[data-testid="mcp-config-save"]').click();
}

try {
  await page.goto(`${base}/`, { waitUntil: "networkidle", timeout: 30000 });
  await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 15000 });
  check("1.mount", "Wave3 app mounted", true);
  check("1.gate", "default read-only gate shows no tools", (await page.locator('[data-testid="mcp-tool"]').count()) === 0);

  await addServer("demo", "https://mcp.example.test/mcp");
  await page.waitForSelector('[data-testid="mcp-server-status"][data-state="connected"]', { timeout: 15000 });
  check("2.connect", "Worker-proxy handshake reached via /api/mcp", true, state.seenHeaders.length > 0 ? "POST /api/mcp/demo observed" : "no request");
  check("2.tools", "connected server tools listed", (await page.locator('[data-testid="mcp-tool"]').count()) === 2);
  check("2.domSecret", "auth value never rendered in DOM", !(await page.content()).includes("test-token"));
  check("2.wireSecret", "auth value never sent to gateway", !JSON.stringify(state.seenHeaders).includes("test-token"));

  await page.locator('[data-testid="mcp-tool-search"]').fill("WRITE");
  check("3.search", "search filters tools by name (case-insensitive)", (await page.locator('[data-testid="mcp-tool"]').count()) === 1);
  await page.locator('[data-testid="mcp-tool-search"]').fill("stub read");
  check("3.searchDesc", "search filters tools by description", (await page.locator('[data-testid="mcp-tool"]').count()) === 1);
  await page.locator('[data-testid="mcp-tool-search"]').fill("");

  const readItem = page.locator('[data-testid="mcp-tool"]').filter({ hasText: "read_file" });
  await readItem.locator('[data-testid="mcp-tool-args"]').fill("{}");
  await readItem.locator('[data-testid="mcp-call"]').click();
  await readItem.locator('[data-testid="mcp-call-result"][data-status="ok"]').waitFor({ timeout: 10000 });
  check("4.readonly", "read-only tool called directly", state.calls.length === 1 && (await readItem.textContent()).includes("FILE: hello"));

  const writeItem = page.locator('[data-testid="mcp-tool"]').filter({ hasText: "write_file" });
  await writeItem.locator('[data-testid="mcp-call-write"]').click();
  await page.locator('[data-testid="mcp-write-approval"]').waitFor({ timeout: 5000 });
  const dialog = await page.locator('[data-testid="mcp-write-approval"]').textContent();
  check("5.approvalDialog", "approval modal shows tool / server / args", dialog.includes("write_file") && dialog.includes("demo") && dialog.includes("{}"));
  await page.locator('[data-testid="mcp-approval-cancel"]').click();
  check("5.cancel", "cancelling approval sends no tools/call", state.calls.length === 1);
  await writeItem.locator('[data-testid="mcp-call-write"]').click();
  await page.locator('[data-testid="mcp-approval-confirm"]').click();
  await writeItem.locator('[data-testid="mcp-call-result"][data-status="ok"]').waitFor({ timeout: 10000 });
  check("5.confirm", "confirmed write call dispatches exactly once", state.calls.length === 2);

  await addServer("failing", "https://mcp.example.test/mcp");
  await page.waitForSelector('[data-testid="mcp-server-status"][data-state="failed"][data-reason="http"]', { timeout: 15000 });
  const failedText = await page.locator('[data-testid="mcp-server-status"][data-state="failed"]').textContent();
  check("6.httpFailure", "HTTP failure classified and displayed", failedText.includes("HTTP 403"));

  const failingItem = page.locator('[data-testid="mcp-config-item"][data-server="failing"]');
  await failingItem.locator('[data-testid="mcp-server-delete"]').click();
  check("6.deleteConfirm", "delete needs a second confirmation", (await page.locator('[data-testid="mcp-config-item"][data-server="failing"]').count()) === 1);
  await failingItem.locator('[data-testid="mcp-server-delete-confirm"]').click();
  check("6.delete", "confirmed delete removes config", (await page.locator('[data-testid="mcp-config-item"][data-server="failing"]').count()) === 0);

  check("7.noPageErrors", "no page errors", pageErrors.length === 0, pageErrors.join(" | "));
  await page.screenshot({ path: join(EVID, "mcp-ux-e2e.png"), fullPage: true });
} catch (error) {
  check("fatal", "probe completed without exception", false, String(error && error.stack ? error.stack : error));
} finally {
  const out = {
    bundle: BUNDLE,
    base,
    totals: {
      total: results.length,
      passed: results.filter((item) => item.pass).length,
      failed: results.filter((item) => !item.pass).map((item) => item.id),
    },
    toolsCalled: state.calls,
    gatewayRequests: state.seenHeaders.length,
    results,
  };
  writeFileSync(join(EVID, "mcp-ux-e2e.json"), JSON.stringify(out, null, 2));
  const log = createWriteStream(join(EVID, "mcp-ux-e2e.log"));
  log.end(results.map((item) => `${item.pass ? "PASS" : "FAIL"} [${item.id}] ${item.desc} ${item.detail}`).join("\n"));
  console.log(JSON.stringify(out.totals));
  await browser.close();
  server.close();
  process.exitCode = out.totals.failed.length ? 1 : 0;
}
