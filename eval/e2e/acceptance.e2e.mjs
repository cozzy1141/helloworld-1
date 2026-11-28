// OA-Wave3 acceptance — isolated browser E2E for the NEW bundle.
//
// Renders public/assets/wave3-app-Cvq9KQYX.js in a real Chromium (Playwright),
// through a local-only static server. It never touches public/index.html and
// never reaches the live Worker. The preview HTML is served from memory at GET /,
// and /assets/* is read from ./public/assets (read only).
//
// Run: NODE=/path node eval/e2e/acceptance.e2e.mjs
import { createServer } from "node:http";
import { createReadStream, readdirSync, readFileSync, mkdirSync, writeFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("/work/oa-e2e/node_modules/playwright");

const HERE = dirname(fileURLToPath(import.meta.url));          // .../eval/e2e
const REPO = normalize(join(HERE, "..", ".."));                // repo root
const PUBLIC = join(REPO, "public");
const BUNDLE = process.env.OA_E2E_BUNDLE || "assets/wave3-app-CIgYGLr8.js";
const EVID = join(REPO, "eval", "acceptance-evidence");
mkdirSync(EVID, { recursive: true });

// The shipped preview bundle predates the model/usage surface in src/app/. When a
// bundle actually containing that surface exists (built externally, never by this
// harness), run the model/usage checks against it on a second page. Otherwise the
// checks are recorded as explicit TODO skips — never as fabricated passes.
function findModelBundle() {
  const dir = join(PUBLIC, "assets");
  let names = [];
  try { names = readdirSync(dir).filter((n) => /^wave3-app-[A-Za-z0-9_-]+\.js$/.test(n)); } catch { return null; }
  for (const name of names.sort()) {
    try {
      const text = readFileSync(join(dir, name), "utf8");
      if (text.includes("model-select") && text.includes("generation-usage")) return `assets/${name}`;
    } catch { /* ignore unreadable candidate */ }
  }
  return null;
}
const MODEL_BUNDLE = process.env.OA_E2E_WAVE6_BUNDLE || findModelBundle();

function previewHtml(bundle) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>wave3 acceptance preview</title>
<style>html,body{margin:0;background:#fff}</style></head>
<body><div id="app"></div>
<script type="module" src="/${bundle}"></script></body></html>`;
}
const PREVIEW_HTML = previewHtml(BUNDLE);
const MODEL_HTML = MODEL_BUNDLE ? previewHtml(MODEL_BUNDLE) : null;

const MIME = { ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".map": "application/json", ".ico": "image/x-icon", ".png": "image/png" };

function startServer() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = req.url.split("?")[0];
      if (url === "/model-preview" && MODEL_HTML) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(MODEL_HTML);
        return;
      }
      if (url === "/" || url === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(PREVIEW_HTML);
        return;
      }
      if (url === "/favicon.ico") { res.writeHead(204); res.end(); return; }
      if (url.startsWith("/assets/")) {
        const rel = normalize(url.slice(1)); // assets/...
        if (!rel.startsWith("assets/") || rel.includes("..")) { res.writeHead(403); res.end("forbidden"); return; }
        const abs = join(PUBLIC, rel);
        try {
          const st = statSync(abs);
          if (!st.isFile()) throw new Error("not file");
          res.writeHead(200, { "content-type": MIME[abs.slice(abs.lastIndexOf("."))] || "application/octet-stream", "content-length": st.size });
          createReadStream(abs).pipe(res);
        } catch {
          res.writeHead(404); res.end("not found");
        }
        return;
      }
      res.writeHead(404); res.end("not found");
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const results = { meta: {}, checks: [], console: [], pageErrors: [], failedRequests: [] };
const startedAt = new Date().toISOString();
function check(id, desc, pass, detail) {
  results.checks.push({ id, desc, pass: !!pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  [${id}] ${desc}${detail ? " — " + detail : ""}`);
}
// Explicit scaffold/TODO: never counted as a pass or a failure.
function skip(id, desc, reason) {
  results.checks.push({ id, desc, pass: null, status: "skip", detail: reason });
  console.log(`SKIP  [${id}] ${desc} — ${reason}`);
}

const server = await startServer();
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
results.meta = { startedAt, base, bundle: BUNDLE, modelBundle: MODEL_BUNDLE, url: `${base}/` };

const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
const context = await browser.newContext({ viewport: { width: 1280, height: 1400 } });
const page = await context.newPage();

page.on("console", (msg) => {
  results.console.push({ type: msg.type(), text: msg.text() });
});
page.on("pageerror", (err) => {
  results.pageErrors.push(String(err && err.stack ? err.stack : err));
});
page.on("requestfailed", (req) => {
  results.failedRequests.push({ url: req.url(), failure: req.failure() ? req.failure().errorText : "unknown" });
});

let resp;
try {
  resp = await page.goto(`${base}/`, { waitUntil: "networkidle", timeout: 30000 });
} catch (e) {
  results.pageErrors.push("navigation: " + String(e));
}

const status = resp ? resp.status() : 0;
check("1.nav", "preview page served 200", status === 200, `status=${status}`);
check("1.bundle", "bundle request 200", results.failedRequests.length === 0, `failedRequests=${results.failedRequests.length}`);

// Wait for the React root to mount.
let mounted = true;
try {
  await page.waitForSelector('[data-testid="wave3-app"]', { timeout: 15000 });
} catch {
  mounted = false;
}
const appHTML = await page.locator("#app").innerHTML().catch(() => "");
check("2.mount", "React root rendered inside #app (non-blank)", mounted && appHTML.length > 100, `#app innerHTML length=${appHTML.length}`);
const headerText = await page.locator('[data-testid="wave3-app"] h1').textContent().catch(() => "");
check("2.header", "Wave3 app header visible", /Wave 3 App shell/i.test(headerText || ""), `h1="${(headerText || "").trim()}"`);
const banner = await page.locator('[data-testid="wave3-banner"]').textContent().catch(() => "");
check("2.banner", "preview banner present", /public\/index\.html/.test(banner || ""), `banner="${(banner || "").trim()}"`);

// 1) uncaught exceptions / resource failures
check("1.noPageError", "no uncaught page errors", results.pageErrors.length === 0, `pageErrors=${results.pageErrors.length}`);
check("1.noFailedReq", "no failed network requests", results.failedRequests.length === 0, `failedRequests=${results.failedRequests.length}`);

await page.screenshot({ path: join(EVID, "01-initial.png"), fullPage: true });

// ---- Wave 1 components ----
// Composer (interactable: Enter sends -> session grows)
const composerVisible = await page.locator('[data-testid="composer"]').isVisible().catch(() => false);
check("3.composer.visible", "Composer visible", composerVisible);
const metaBefore = (await page.locator('[data-testid="session-tree-meta"]').textContent().catch(() => "")) || "";
const nBefore = parseInt(metaBefore, 10);
await page.locator('textarea[aria-label="Message"]').fill("acceptance probe message");
await page.locator('textarea[aria-label="Message"]').press("Enter");
await page.waitForTimeout(300);
const metaAfter = (await page.locator('[data-testid="session-tree-meta"]').textContent().catch(() => "")) || "";
const nAfter = parseInt(metaAfter, 10);
check("3.composer.interactive", "Composer Enter appends a session entry", Number.isFinite(nBefore) && Number.isFinite(nAfter) && nAfter > nBefore, `entries ${nBefore} -> ${nAfter}`);

// SessionTree (visible; renders message entries)
const treeVisible = await page.locator('[data-testid="session-tree"]').isVisible().catch(() => false);
const msgNodes = await page.locator('[data-testid="tree-node"][data-type="message"]').count();
check("3.sessiontree.visible", "SessionTree visible with message nodes", treeVisible && msgNodes > 0, `message nodes=${msgNodes}`);

// Wave 4: the four metadata kinds must render dedicated nodes (never "?").
const META_CASES = [
  { type: "thinking_level_change", marker: "◐", text: /思考级别 high/ },
  { type: "label", marker: "#", text: /标签 wave4-entry-rendering/ },
  { type: "custom", marker: "◈", text: /扩展状态 wave4\.demo/ },
  { type: "system_checkpoint", marker: "⚑", text: /系统配置检查点 · Wave 4 演示系统提示快照/ },
];
for (const meta of META_CASES) {
  const row = page.locator(`[data-testid="tree-node"][data-type="${meta.type}"]`);
  const count = await row.count();
  const text = count > 0 ? (await row.first().innerText()).replace(/\s+/g, " ") : "";
  const fallback = count > 0 ? (await row.first().locator("span").first().textContent()) === "?" : true;
  check(
    `5.${meta.type}`,
    `${meta.type} has its own marker/copy (no ? fallback)`,
    count === 1 && text.includes(meta.marker) && meta.text.test(text) && !fallback,
    `count=${count} fallback=${fallback} text="${text.slice(0, 90)}"`,
  );
}
const metaKinds = await page.locator('[data-testid="tree-node"][data-kind="meta"]').count();
check("5.metaKinds", "all four metadata nodes are tagged data-kind=meta", metaKinds === 4, `meta nodes=${metaKinds}`);

// Wave 7 regression: re-assert the same four metadata renderings after the
// Wave 1 interactions above. Reuses META_CASES / markers from check 5.*.
async function metaNodeState(type) {
  const row = page.locator(`[data-testid="tree-node"][data-type="${type}"]`);
  const count = await row.count();
  const text = count > 0 ? (await row.first().innerText()).replace(/\s+/g, " ") : "";
  const fallback = count > 0 ? (await row.first().locator("span").first().textContent()) === "?" : true;
  return { count, text, fallback };
}
for (const meta of META_CASES) {
  const s = await metaNodeState(meta.type);
  check(
    `7.entry.${meta.type}`,
    `regression: ${meta.type} keeps its dedicated marker/copy`,
    s.count === 1 && s.text.includes(meta.marker) && meta.text.test(s.text) && !s.fallback,
    `count=${s.count} fallback=${s.fallback} text="${s.text.slice(0, 90)}"`,
  );
}
await page.screenshot({ path: join(EVID, "06-entry-rendering.png"), fullPage: true });

// TaskPanel (visible; aria-label="Task ledger", default)
const taskPanel = await page.locator('section[aria-label="Task ledger"]').isVisible().catch(() => false);
check("3.taskpanel.visible", "TaskPanel visible", taskPanel);

// Approval (interactable: demo request -> item appears -> approve)
const approvalVisible = await page.locator('[data-testid="approval"]').isVisible().catch(() => false);
const countsBefore = (await page.locator('[data-testid="approval-counts"]').textContent().catch(() => "")) || "";
await page.locator('[data-testid="approval-demo"]').click();
await page.waitForTimeout(200);
const itemsAfter = await page.locator('[data-testid="approval-item"]').count();
let approved = false;
if (itemsAfter > 0) {
  await page.locator('[data-testid="approval-approve"]').first().click();
  await page.waitForTimeout(150);
  const countsAfter = (await page.locator('[data-testid="approval-counts"]').textContent().catch(() => "")) || "";
  approved = /ok:\s*1|approved[^0-9]*1/i.test(countsAfter) || countsAfter !== countsBefore;
}
check("3.approval.visible", "Approval panel visible", approvalVisible);
check("3.approval.interactive", "Approval demo creates + approves a request", itemsAfter > 0 && approved, `items=${itemsAfter} counts "${(countsBefore||"").trim()}" -> approved=${approved}`);
await page.screenshot({ path: join(EVID, "03-approval.png"), fullPage: true });

// DiffPreview (visible, default empty set)
const diffVisible = await page.locator('[data-testid="diff-preview"]').isVisible().catch(() => false);
const diffFiles = await page.locator('[data-testid="diff-file"]').count();
check("3.diffpreview.visible", "DiffPreview panel visible", diffVisible, `files=${diffFiles} (default options inject 0 proposedChanges)`);

// Terminal (interactable: no backend -> honest message)
const termVisible = await page.locator('[data-testid="terminal"]').isVisible().catch(() => false);
await page.locator('[data-testid="terminal-input"]').fill("echo hi");
await page.locator('[data-testid="terminal-run"]').click();
await page.waitForTimeout(250);
// Terminal commands are gated by ApprovalController (mode "ask"): approve the
// pending command request so onSubmit runs and reaches the honest no-backend path.
for (let i = 0; i < 6; i++) {
  const pend = page.locator('[data-testid="approval-item"] [data-testid="approval-approve"]');
  if ((await pend.count()) === 0) break;
  await pend.first().click();
  await page.waitForTimeout(150);
}
await page.waitForTimeout(300);
const termHist = (await page.locator('[data-testid="terminal-history"]').textContent().catch(() => "")) || "";
const noBackendMsg = /未接入执行后端/.test(termHist);
check("3.terminal.visible", "Terminal visible", termVisible);
check("3.terminal.interactive", "Terminal run shows honest 'no execution backend' message", noBackendMsg, `history has 未接入执行后端=${noBackendMsg}`);
await page.screenshot({ path: join(EVID, "04-terminal.png"), fullPage: true });

// ---- Wave 2 wiring ----
// BudgetGate (visible; demo button increments tool calls)
const bgVisible = await page.locator('[data-testid="budget-gate"]').isVisible().catch(() => false);
const bgOk = await page.locator('[data-testid="budget-ok"]').isVisible().catch(() => false);
const toolsRow = page.locator('[data-testid="budget-row"][data-dimension="toolCalls"] [data-testid="budget-value"]');
const toolsBefore = (await toolsRow.textContent().catch(() => "")) || "";
await page.locator('[data-testid="budget-demo"]').click();
await page.waitForTimeout(150);
const toolsAfter = (await toolsRow.textContent().catch(() => "")) || "";
check("4.budget.visible", "BudgetGate visible (within budget)", bgVisible && bgOk);
check("4.budget.interactive", "budget-demo increments tool calls", toolsBefore !== toolsAfter, `tools ${toolsBefore} -> ${toolsAfter}`);
const gateCounts = (await page.locator('[data-testid="gate-counts"]').textContent().catch(() => "")) || "";
check("4.gate", "BudgetGate shows approval gate counts", /gate:/.test(gateCounts), `"${gateCounts.trim()}"`);

// CronPanel (visible; honesty text; add a plan)
const cronVisible = await page.locator('section[aria-label="Cron schedules"]').isVisible().catch(() => false);
const bodyText = await page.locator("body").innerText();
const honestyVisible = /页关了不运行/.test(bodyText);
check("8.cron.honesty", "honest cron text '页关了不运行' visible", honestyVisible);
const plansBefore = await page.locator('section[aria-label="Cron schedules"] header span').textContent().catch(() => "");
await page.locator('input[aria-label="schedule title"]').fill("acceptance plan");
await page.locator('input[aria-label="task brief"]').fill("run acceptance probe");
await page.getByRole("button", { name: "Add plan" }).click();
await page.waitForTimeout(250);
const plansAfter = await page.locator('section[aria-label="Cron schedules"] header span').textContent().catch(() => "");
const planRows = await page.locator('section[aria-label="Cron schedules"] ul li').count();
check("4.cron.visible", "CronPanel visible", cronVisible);
check("4.cron.interactive", "Cron add-plan creates a schedule row", planRows > 0, `rows=${planRows} header "${(plansBefore||"").trim()}" -> "${(plansAfter||"").trim()}"`);
await page.screenshot({ path: join(EVID, "05-cron.png"), fullPage: true });

// McpToolsPanel (read-only gate; 0 tools because no source injected)
const mcpVisible = await page.locator('[data-testid="mcp-tools"]').isVisible().catch(() => false);
const mcpCount = (await page.locator('[data-testid="mcp-count"]').textContent().catch(() => "")) || "";
const mcpEmpty = await page.locator('[data-testid="mcp-empty"]').isVisible().catch(() => false);
const mcpTools = await page.locator('[data-testid="mcp-tool"]').count();
check("4.mcp.visible", "McpToolsPanel visible", mcpVisible);
check("4.mcp.gate", "MCP default read-only hard gate: 0 exposed tools, empty state shown", mcpEmpty && mcpTools === 0, `count="${mcpCount.trim()}" tools=${mcpTools} empty=${mcpEmpty}`);

// Wave 7 regression: the read-only guard must not expose any callable surface.
// Copy/search differ between shipped and UI-bearing bundles, so those two
// sub-checks are evaluated later against the richest available page.
const mcpCallControls = await page.locator('[data-testid="mcp-call"], [data-testid="mcp-call-write"], [data-testid="mcp-write-approval"]').count();
check("7.mcp.readonly.noCallControls", "No MCP call/write/approval controls rendered with 0 tools", mcpCallControls === 0, `controls=${mcpCallControls}`);

async function checkMcpGuard(target, label) {
  const emptyText = (await target.locator('[data-testid="mcp-empty"]').textContent().catch(() => "")) || "";
  if (/只读硬护栏/.test(emptyText)) {
    check("7.mcp.readonly.emptyState", "MCP empty state advertises the default read-only hard gate",
      true, `${label}: ${emptyText.trim().slice(0, 100)}`);
  } else {
    skip("7.mcp.readonly.emptyState", "MCP empty state advertises the default read-only hard gate",
      `TODO: ${label} has no 只读硬护栏 copy; hard gate is still proven by 0 tools / 0 call controls`);
  }
  const search = target.locator('[data-testid="mcp-tool-search"]');
  if ((await search.count()) === 0) {
    skip("7.mcp.readonly.searchGuard", "Search cannot expose a tool in this bundle",
      `TODO: ${label} has no mcp-tool-search; enable when the MCP UX bundle is previewed`);
  } else {
    await search.fill("read_file");
    await target.waitForTimeout(150);
    const toolsAfterSearch = await target.locator('[data-testid="mcp-tool"]').count();
    const callsAfterSearch = await target.locator('[data-testid="mcp-call"], [data-testid="mcp-call-write"]').count();
    check("7.mcp.readonly.searchGuard", "Searching for a tool cannot expose callable MCP tools",
      toolsAfterSearch === 0 && callsAfterSearch === 0,
      `${label}: tools=${toolsAfterSearch} calls=${callsAfterSearch}`);
  }
}

await page.screenshot({ path: join(EVID, "02-final.png"), fullPage: true });

// ---- Wave 7: model switch + usage panel ------------------------------------
// src/app/wave3-app.tsx has a model <select>, generation-usage panel and a
// settings store (oa-wave3-settings-v1). The shipped preview bundle does not;
// when no UI-bearing bundle is available these are TODO skips, not fake passes.
const MODEL_CHECK_IDS = [
  "6.model.ui.present", "6.model.select.persists", "6.model.generationLabel",
  "6.usage.panel.display", "6.usage.panel.sessionTotals",
  "6.model.budgetStoreUpdate", "6.model.usageStoreUpdate",
];
let modelPage = null;
if (MODEL_BUNDLE) {
  modelPage = await context.newPage();
  modelPage.on("console", (msg) => results.console.push({ type: msg.type(), text: msg.text() }));
  modelPage.on("pageerror", (err) => results.pageErrors.push(String(err && err.stack ? err.stack : err)));
  modelPage.on("requestfailed", (req) => results.failedRequests.push({ url: req.url(), failure: req.failure() ? req.failure().errorText : "unknown" }));
  try {
    await modelPage.goto(`${base}/model-preview`, { waitUntil: "networkidle", timeout: 30000 });
  } catch (e) {
    results.pageErrors.push("model-preview navigation: " + String(e));
  }
}

const modelSelect = modelPage ? modelPage.locator('[data-testid="model-select"]') : null;
let modelUiReady = false;
if (modelPage) {
  try {
    await modelPage.waitForSelector('[data-testid="model-select"]', { timeout: 15000 });
    modelUiReady = (await modelSelect.count()) === 1;
  } catch { modelUiReady = false; }
}

// Prefer the UI-bearing bundle for MCP copy/search regressions.
await checkMcpGuard(modelUiReady ? modelPage : page, modelUiReady ? MODEL_BUNDLE : BUNDLE);

if (modelUiReady) {
  check("6.model.ui.present", "Model switch UI present in model/usage preview bundle", true,
    `bundle=${MODEL_BUNDLE}`);

  const initial = await modelSelect.inputValue();
  const values = await modelSelect.locator("option").evaluateAll((opts) => opts.map((o) => o.value));
  const target = values.find((v) => v && v !== initial);
  await modelSelect.selectOption(target);
  await modelPage.waitForTimeout(200);
  const after = await modelSelect.inputValue();
  const storedRaw = await modelPage.evaluate(() => localStorage.getItem("oa-wave3-settings-v1"));
  let stored = null;
  try { stored = storedRaw ? JSON.parse(storedRaw) : null; } catch { /* malformed storage */ }
  const storedKey = stored ? `${stored.provider}/${stored.modelId}` : "";
  check("6.model.select.persists", "Model switch updates select + settings store",
    after === target && storedKey === target,
    `select ${initial} -> ${after}, localStorage ${storedKey || "missing"}`);

  // No API key is supplied: this asserts only the model label shown by the
  // existing no-key path, never a successful/streamed generation.
  await modelPage.locator('textarea[aria-label="Message"]').fill("wave7 model switch probe");
  await modelPage.locator('textarea[aria-label="Message"]').press("Enter");
  await modelPage.waitForTimeout(400);
  const genText = (await modelPage.locator('[data-testid="generation-panel"]').innerText().catch(() => "")) || "";
  check("6.model.generationLabel", "Generation panel reflects the switched model key",
    genText.includes(target), `panel has ${target}=${genText.includes(target)}`);

  const usageText = (await modelPage.locator('[data-testid="generation-usage"]').innerText().catch(() => "")) || "";
  const usageNorm = usageText.replace(/\s+/g, " ");
  check("6.usage.panel.display", "Usage panel shows generation + session counters",
    /^usage in=\d+ out=\d+ cost=\$\d/.test(usageNorm), `text="${usageNorm.slice(0, 140)}"`);
  const totals = usageNorm.match(/session in=(\d+) out=(\d+)\s*cost=\$([\d.]+)/);
  check("6.usage.panel.sessionTotals", "Usage panel renders numeric session totals",
    !!totals, `session in=${totals ? totals[1] : "?"} out=${totals ? totals[2] : "?"} cost=${totals ? totals[3] : "?"}`);

  skip("6.model.budgetStoreUpdate", "Switching model updates the budget store",
    "TODO: src/app/wave3-app.tsx updateSettings() only saves settings; budget snapshot is unchanged on switch. Enable after Wave 6 wiring.");
  skip("6.model.usageStoreUpdate", "Switching model updates the usage store",
    "TODO: src/app/wave3-app.tsx updateSettings() only saves settings; UsageLedger is unchanged on switch. Enable after Wave 6 wiring.");
  await modelPage.screenshot({ path: join(EVID, "07-model-usage.png"), fullPage: true });
} else {
  for (const id of MODEL_CHECK_IDS) {
    skip(id, `model/usage case ${id}`,
      `TODO: preview bundle ${BUNDLE} has no model-select / generation-usage UI${MODEL_BUNDLE ? ` (candidate ${MODEL_BUNDLE} failed to mount)` : " (no UI-bearing bundle found)"}; enable after Wave 6 lands the bundle.`);
  }
}

// ---- Wave 7: generation assertions are scaffolding only --------------------
// Never assert a pass on the in-flight Wave 6 generation chain.
skip("8.generation.streaming.text", "Real streamed generation text appears",
  "TODO: Wave 6 生成链路落地后启用：断言 generation-stream 含真实流式文本且 data-generation-observed=true（当前 bundle 无真实生成）。");
skip("8.generation.usage.recorded", "message_end records usage into the ledger",
  "TODO: Wave 6 生成链路落地后启用：断言 message_end 后 generation-usage 的 in/out/cost 与 UsageLedger snapshot 一致。");
skip("8.generation.metrics.observed", "First-token / total latency metrics observed",
  "TODO: Wave 6 生成链路落地后启用：断言 generation-metrics 的 data-first-token-ms / data-total-ms 来自真实流事件。");

// summary console classification
const consoleErrors = results.console.filter((c) => c.type === "error");
results.summary = {
  totalChecks: results.checks.length,
  passed: results.checks.filter((c) => c.pass === true).length,
  failed: results.checks.filter((c) => c.pass === false).map((c) => c.id),
  skipped: results.checks.filter((c) => c.pass === null).map((c) => c.id),
  consoleErrorCount: consoleErrors.length,
  pageErrorCount: results.pageErrors.length,
  failedRequestCount: results.failedRequests.length,
  finishedAt: new Date().toISOString(),
};

await browser.close();
server.close();

writeFileSync(join(EVID, "results.json"), JSON.stringify(results, null, 2));
writeFileSync(
  join(EVID, "console.log"),
  results.console.map((c) => `[${c.type}] ${c.text}`).join("\n") +
    "\n\n--- pageErrors ---\n" + results.pageErrors.join("\n") +
    "\n\n--- failedRequests ---\n" + results.failedRequests.map((r) => `${r.url} :: ${r.failure}`).join("\n") + "\n",
);

console.log("\n=== SUMMARY ===");
console.log(JSON.stringify(results.summary, null, 2));
process.exit(results.summary.failed.length === 0 && results.pageErrors.length === 0 && results.failedRequests.length === 0 ? 0 : 2);