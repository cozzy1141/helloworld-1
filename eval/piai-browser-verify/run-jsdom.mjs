import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { startMockApi } from "./mock-server.mjs";

/**
 * Equivalent-DOM runner: jsdom window/document globals + the same Vite browser
 * bundle imported as an ES module. Fallback/second opinion when a real browser
 * binary is unavailable; the browser runner is the authoritative one.
 *
 * Usage: node eval/piai-browser-verify/run-jsdom.mjs <distDir> <outJson>
 */
const require = createRequire(import.meta.url);
const { JSDOM } = require(resolve(process.cwd(), "node_modules/jsdom"));
const distDir = resolve(process.argv[2] ?? "/tmp/lane-oa-piai/dist-piai");
const outJson = resolve(process.argv[3] ?? "/tmp/lane-oa-piai/evidence-jsdom.json");

const manifest = JSON.parse(readFileSync(resolve(distDir, ".vite/manifest.json"), "utf8"));
const entry = manifest["entry.ts"] ?? Object.values(manifest)[0];
if (!entry?.file) throw new Error(`entry not found in ${distDir}/.vite/manifest.json`);

const mock = await startMockApi();
const dom = new JSDOM("<!doctype html><pre id='out'>running…</pre>", {
  url: "http://localhost/",
  runScripts: "outside-only",
  pretendToBeVisual: true,
});
const { window } = dom;
window.__PIAI_MOCK_BASE_URL__ = mock.baseUrl;
// NOTE: keep Node's own `performance` — jsdom's wrapper recurses on the
// Node global (RangeError), which is a harness artifact, not a pi-ai issue.
for (const key of ["window", "document", "navigator", "location", "HTMLElement"]) {
  if (window[key] === undefined) continue;
  Object.defineProperty(globalThis, key, {
    value: window[key],
    configurable: true,
    writable: true,
  });
}

let result;
try {
  globalThis.isSecureContext = true;
  await import(pathToFileURL(resolve(distDir, entry.file)).href);
  const deadline = Date.now() + 30_000;
  while (!window.__PIAI_EVIDENCE__ && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 25));
  }
  result = window.__PIAI_EVIDENCE__;
  if (!result) throw new Error("timed out waiting for __PIAI_EVIDENCE__");
} finally {
  await mock.close();
  window.close();
}

result.runtime = {
  kind: "jsdom-equivalent-dom",
  jsdomVersion: require("jsdom/package.json").version,
  mockRequests: mock.requests,
};
writeFileSync(outJson, JSON.stringify(result, null, 2));
console.log(`[jsdom] verdict=${result.verdict} steps=${result.steps.length} -> ${outJson}`);
for (const entryStep of result.steps) {
  console.log(`  ${entryStep.ok ? "PASS" : "FAIL"} ${entryStep.name} (${entryStep.ms}ms)${entryStep.error ? ` :: ${entryStep.error}` : ""}`);
}
process.exit(result.verdict === "PASS" ? 0 : 1);
