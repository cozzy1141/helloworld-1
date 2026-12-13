import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { resolve } from "node:path";
import { startMockApi } from "./mock-server.mjs";

/**
 * Real-browser runner (Chromium via Playwright, headless).
 *
 * Serves the Vite-built bundle over HTTP (no file:// quirks), injects the mock
 * base URL, loads the page and waits for `window.__PIAI_EVIDENCE__`.
 * Usage: node eval/piai-browser-verify/run-browser.mjs <distDir> <outJson>
 */
const distDir = resolve(process.argv[2] ?? "/tmp/lane-oa-piai/dist-piai");
const outJson = resolve(process.argv[3] ?? "/tmp/lane-oa-piai/evidence-browser.json");
const playwrightPath = process.env.PIAI_PLAYWRIGHT ?? "/tmp/lane-oa-piai/pw/node_modules/playwright/index.mjs";
const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/tmp/lane-oa-piai/pw-browsers";

const manifest = JSON.parse(readFileSync(resolve(distDir, ".vite/manifest.json"), "utf8"));
const entry = manifest["entry.ts"] ?? Object.values(manifest)[0];
if (!entry?.file) throw new Error(`entry not found in ${distDir}/.vite/manifest.json`);

const staticServer = http.createServer((req, res) => {
  if (req.url === "/" || req.url === "/index.html") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><meta charset="utf-8"><pre id="out">running…</pre>
<script>window.__PIAI_MOCK_BASE_URL__ = ${JSON.stringify(mockBaseUrl)};</script>
<script type="module" src="${entry.file}"></script>`);
    return;
  }
  try {
    const body = readFileSync(resolve(distDir, `.${req.url}`));
    res.writeHead(200, {
      "content-type": req.url.endsWith(".js") ? "text/javascript" : "application/octet-stream",
    });
    res.end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
});
const mock = await startMockApi();
const mockBaseUrl = mock.baseUrl;
const pageUrl = await new Promise((done) => {
  staticServer.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${staticServer.address().port}/`));
});

process.env.PLAYWRIGHT_BROWSERS_PATH = browsersPath;
const { chromium } = await import(playwrightPath);
const browser = await chromium.launch();
const browserVersion = browser.version();
const page = await browser.newPage();
const consoleErrors = [];
const pageErrors = [];
page.on("console", (msg) => {
  if (msg.type() === "error") consoleErrors.push(msg.text());
});
page.on("pageerror", (error) => pageErrors.push(String(error)));

let result;
try {
  await page.goto(pageUrl, { waitUntil: "load" });
  await page.waitForFunction(() => Boolean(window.__PIAI_EVIDENCE__), null, { timeout: 30_000 });
  result = await page.evaluate(() => window.__PIAI_EVIDENCE__);
} finally {
  await browser.close();
  await mock.close();
  await new Promise((done) => staticServer.close(done));
}

result.runtime = {
  kind: "chromium-headless",
  pageUrl,
  browserVersion,
  consoleErrors,
  pageErrors,
  mockRequests: mock.requests,
};
writeFileSync(outJson, JSON.stringify(result, null, 2));
console.log(`[browser] verdict=${result.verdict} steps=${result.steps.length} -> ${outJson}`);
for (const entryStep of result.steps) {
  console.log(`  ${entryStep.ok ? "PASS" : "FAIL"} ${entryStep.name} (${entryStep.ms}ms)${entryStep.error ? ` :: ${entryStep.error}` : ""}`);
}
process.exit(result.verdict === "PASS" ? 0 : 1);
