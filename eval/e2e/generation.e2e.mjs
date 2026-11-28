// Wave 6 generation E2E — real Chromium + real Worker /api/proxy.
//
// The local static server serves the NEW wave3 bundle from public/assets and
// pipes /api/proxy to the LIVE Worker unchanged (https://agent.stickland.top/api/proxy).
// It does not deploy anything and never edits public/index.html.
//
// The test key is supplied ONLY through the SMOKE_KEY environment variable by
// the harness; this script injects it into browser localStorage and never logs,
// prints, or persists it. Run:
//   SMOKE_KEY=... OA_E2E_BUNDLE=assets/wave3-app-<hash>.js \
//     node eval/e2e/generation.e2e.mjs
import { createServer } from "node:http";
import { createReadStream, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("/work/oa-e2e/node_modules/playwright");

const HERE = dirname(fileURLToPath(import.meta.url));            // .../eval/e2e
const REPO = normalize(join(HERE, "..", ".."));
const PUBLIC = join(REPO, "public");
const EVID = join(REPO, "eval", "generation-evidence");
const BUNDLE = process.env.OA_E2E_BUNDLE || "assets/wave3-app-CGF5bi3W.js";
const LIVE_PROXY = "https://agent.stickland.top/api/proxy";
const SETTINGS_KEY = "oa-wave3-settings-v1";
const MODEL = "deepseek-flash";
const PROVIDER = "deepseek";
// Default stays the App's existing gateway; OA_SMOKE_GATEWAY only overrides
// the gateway used by this E2E harness (App code / defaults are untouched).
const GATEWAY = process.env.OA_SMOKE_GATEWAY || "https://jpn.cdn.moxuna.com/v1";
const KEY = (process.env.SMOKE_KEY || "").trim();

mkdirSync(EVID, { recursive: true });

const PREVIEW_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>wave6 generation</title></head>
<body><div id="app"></div><script type="module" src="/${BUNDLE}"></script></body></html>`;
const MIME = { ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json" };

const results = {
  meta: {
    startedAt: new Date().toISOString(),
    bundle: BUNDLE,
    proxy: `local /api/proxy -> POST ${LIVE_PROXY} (live Worker, unchanged)`,
    gateway: GATEWAY,
    provider: PROVIDER,
    model: MODEL,
    // Numeric key id vs. human-readable name (never the key value itself).
    keyId: process.env.OA_SMOKE_KEY_ID || "7",
    keyName: process.env.OA_SMOKE_KEY_NAME || "TEST-wave6-smoke",
    keyIsControl: process.env.OA_SMOKE_KEY_CONTROL === "1",
  },
  checks: [],
  console: [],
  pageErrors: [],
  failedRequests: [],
  proxy: [],
};
const check = (id, desc, pass, detail) => {
  results.checks.push({ id, desc, pass: !!pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  [${id}] ${desc}${detail ? " — " + detail : ""}`);
};
const redact = (text) => (KEY ? String(text ?? "").split(KEY).join("[redacted]") : String(text ?? ""));

function startServer() {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const url = (req.url || "").split("?")[0];
      if (url === "/" || url === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(PREVIEW_HTML);
        return;
      }
      if (url === "/api/proxy") {
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          let headerNames = [];
          let sessionHeader = null;
          try {
            const envelope = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const lowerHeaders = Object.fromEntries(
              Object.entries(envelope.headers || {}).map(([name, value]) => [name.toLowerCase(), value]),
            );
            headerNames = Object.keys(lowerHeaders);
            // x-opencode-session is a random session UUID, not a secret. The
            // key itself is never recorded here (only authorization presence).
            sessionHeader = lowerHeaders["x-opencode-session"] ?? null;
          } catch {}
          const upstream = await fetch(LIVE_PROXY, {
            method: "POST",
            // No Origin header: Worker's same-origin guard passes; its passthrough
            // behaviour is not modified.
            headers: { "content-type": "application/json" },
            body: Buffer.concat(chunks),
          });
          res.writeHead(upstream.status, {
            "content-type": upstream.headers.get("content-type") || "application/json",
          });
          let preview = "";
          if (upstream.body) {
            const reader = upstream.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (preview.length < 300) preview += Buffer.from(value).toString("utf8").slice(0, 300 - preview.length);
              res.write(Buffer.from(value));
            }
          }
          results.proxy.push({
            status: upstream.status,
            preview: redact(preview),
            headerNames,
            sessionHeader,
            authorizationSent: headerNames.includes("authorization"),
          });
          res.end();
        } catch (error) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: redact(error && error.message ? error.message : error) } }));
        }
        return;
      }
      if (url.startsWith("/assets/")) {
        const rel = normalize(url.slice(1));
        if (!rel.startsWith("assets/") || rel.includes("..")) { res.writeHead(403); res.end("forbidden"); return; }
        const abs = join(PUBLIC, rel);
        try {
          const st = statSync(abs);
          if (!st.isFile()) throw new Error("not file");
          res.writeHead(200, {
            "content-type": MIME[abs.slice(abs.lastIndexOf("."))] || "application/octet-stream",
            "content-length": st.size,
          });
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

if (!KEY) {
  results.meta.notDone = "SMOKE_KEY missing; generation not attempted";
  writeFileSync(join(EVID, "results.json"), JSON.stringify(results, null, 2) + "\n");
  console.log("NOT DONE: SMOKE_KEY missing (no generation attempted)");
  process.exit(3);
}

const server = await startServer();
const base = `http://127.0.0.1:${server.address().port}`;
results.meta.base = base;
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
const context = await browser.newContext({ viewport: { width: 1280, height: 1400 } });
// Only place the key enters the browser: injected into localStorage at runtime.
await context.addInitScript(({ settingsKey, settings }) => {
  try { localStorage.setItem(settingsKey, JSON.stringify(settings)); } catch {}
}, {
  settingsKey: SETTINGS_KEY,
  settings: { provider: PROVIDER, modelId: MODEL, baseUrl: GATEWAY, apiKey: KEY },
});
const page = await context.newPage();
page.on("console", (msg) => results.console.push({ type: msg.type(), text: redact(msg.text()) }));
page.on("pageerror", (err) => results.pageErrors.push(redact(err && err.stack ? err.stack : err)));
page.on("requestfailed", (req) => results.failedRequests.push({ url: req.url(), failure: req.failure()?.errorText || "unknown" }));

let navStatus = 0;
try {
  const resp = await page.goto(`${base}/`, { waitUntil: "networkidle", timeout: 30000 });
  navStatus = resp ? resp.status() : 0;
  // Generation panel lives in the right panel (WorkBuddy layout): open it first.
  await page.locator('[data-testid="right-toggle"]').click().catch(() => {});
  await page.waitForTimeout(300);
  await page.waitForSelector('[data-testid="generation-panel"]', { timeout: 15000 });
} catch (error) {
  results.pageErrors.push("navigation: " + redact(error && error.message ? error.message : error));
}
check("1.nav", "new bundle mounted in Chromium", navStatus === 200, `status=${navStatus}`);

const selected = await page.locator('[data-testid="model-select"]').inputValue().catch(() => "");
check("2.model", `selected model is ${PROVIDER}/${MODEL}`, selected === `${PROVIDER}/${MODEL}`, `selected="${selected}"`);

const hasKey = await page.evaluate((key) => {
  try {
    const raw = localStorage.getItem(key);
    return Boolean(raw && JSON.parse(raw).apiKey);
  } catch { return false; }
}, SETTINGS_KEY);
check("3.key.injection", "test key injected into localStorage only", hasKey, `present=${hasKey}`);

async function sendAndObserve(prompt) {
  await page.locator('textarea[aria-label="Message"]').fill(prompt);
  await page.locator('textarea[aria-label="Message"]').press("Enter");
  // Wait for the new turn to render before waiting on its completion flag,
  // otherwise the previous turn's `true` would satisfy the wait immediately.
  await page.waitForFunction(
    () => document.querySelector('[data-testid="generation-panel"]')?.getAttribute("data-state") === "streaming",
    undefined, { timeout: 10000, polling: 50 },
  ).catch(() => {});
  try {
    await page.waitForFunction(
      () => document.querySelector('[data-testid="generation-metrics"]')?.getAttribute("data-generation-observed") === "true",
      undefined, { timeout: 90000, polling: 200 },
    );
    return true;
  } catch {
    return false;
  }
}

const sentAt = Date.now();
const observed = await sendAndObserve("Reply with OK.");
const wallMs = Date.now() - sentAt;
const metrics = await page.locator('[data-testid="generation-metrics"]').evaluate((el) => ({
  observed: el.getAttribute("data-generation-observed"),
  firstTokenMs: el.getAttribute("data-first-token-ms"),
  totalMs: el.getAttribute("data-total-ms"),
})).catch(() => ({ observed: "false", firstTokenMs: "", totalMs: "" }));
const statusText = await page.locator('[data-testid="generation-status"]').textContent().catch(() => "");
const streamText = await page.locator('[data-testid="generation-stream"]').textContent().catch(() => "");
const usageText = await page.locator('[data-testid="generation-usage"]').textContent().catch(() => "");
results.meta.generationObserved = observed && metrics.observed === "true";
results.meta.firstTokenMs = Number(metrics.firstTokenMs) || null;
results.meta.totalMs = Number(metrics.totalMs) || wallMs;
results.meta.wallMs = wallMs;
results.meta.responsePreview100 = redact((streamText || "").trim().slice(0, 100));
results.meta.status = redact((statusText || "").trim());
results.meta.usage = redact((usageText || "").trim());

check("4.generationObserved", "real generation observed", results.meta.generationObserved, `observed=${metrics.observed} status="${results.meta.status}"`);
check("5.content", "generated content non-empty", (streamText || "").trim().length > 0 && !/尚无生成内容/.test(streamText || ""), `chars=${(streamText || "").trim().length}`);
check("6.usage", "usage/cost recorded from models.dev snapshot", /cost=\$/.test(usageText || ""), redact((usageText || "").trim().slice(0, 160)));
check("7.noPageError", "no uncaught page errors", results.pageErrors.length === 0, `pageErrors=${results.pageErrors.length}`);
check("8.noFailedReq", "no failed browser requests", results.failedRequests.length === 0, `failedRequests=${results.failedRequests.length}`);

// Second turn in the SAME browser session: every proxied request must reuse
// the same x-opencode-session UUID generated when the session was created.
const proxyCountBeforeSecond = results.proxy.length;
const secondObserved = await sendAndObserve("Reply with OK again.");
const secondStatus = await page.locator('[data-testid="generation-status"]').textContent().catch(() => "");
const secondStream = await page.locator('[data-testid="generation-stream"]').textContent().catch(() => "");
results.meta.secondTurn = {
  observed: secondObserved,
  status: redact((secondStatus || "").trim()),
  responsePreview100: redact((secondStream || "").trim().slice(0, 100)),
  proxyRequestsAdded: results.proxy.length - proxyCountBeforeSecond,
};

const sessionValues = results.proxy.map((entry) => entry.sessionHeader).filter((value) => typeof value === "string" && value);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const allUuid = sessionValues.length > 0 && sessionValues.every((value) => uuid.test(value));
const allStable = sessionValues.length >= 2 && sessionValues.every((value) => value === sessionValues[0]);
results.meta.opencodeSession = {
  header: "x-opencode-session",
  proxyRequestCount: results.proxy.length,
  observedHeaderValues: [...new Set(sessionValues)],
  sameValueWithinSession: allStable,
  allValuesAreUuid: allUuid,
};
check("9.sessionHeader", "proxy requests carry x-opencode-session as a UUID", allUuid,
  `requests=${results.proxy.length} values=${JSON.stringify(results.meta.opencodeSession.observedHeaderValues)}`);
check("10.sessionStable", "same session UUID across multiple requests in one session", allStable,
  `values=${JSON.stringify(results.meta.opencodeSession.observedHeaderValues)}`);

await page.waitForTimeout(300);
await page.screenshot({ path: join(EVID, "generation.png"), fullPage: true }).catch(() => {});
writeFileSync(join(EVID, "results.json"), JSON.stringify(results, null, 2) + "\n");
await browser.close();
server.close();

const failed = results.checks.filter((c) => !c.pass).map((c) => c.id);
console.log("=== SUMMARY ===");
console.log(JSON.stringify({
  generationObserved: results.meta.generationObserved,
  firstTokenMs: results.meta.firstTokenMs,
  totalMs: results.meta.totalMs,
  responsePreview100: results.meta.responsePreview100,
  failed,
}, null, 2));
process.exit(failed.length === 0 ? 0 : 2);
