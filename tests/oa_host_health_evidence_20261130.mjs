#!/usr/bin/env node
/**
 * Real-Chromium app-level host-health timing evidence (conv 1290 §6 leftover).
 *
 * Reuses the OA-P0-1282 browser-evidence pattern: byte-exact, type-stripped
 * copies of the *unmerged* 57A implementation are served by a local HTTP
 * server and imported by a real Chromium page. No `src/**` import, no product
 * change, no new npm dependency (Playwright 1.65.1 from the existing npx cache).
 *
 * Run:  node tests/oa_host_health_evidence_20261130.mjs
 * Out:  reports/oa-host-health-evidence/host-health-evidence.json
 * Exit: 0 = all four scenarios pass, 2 = any fail/unavailable (PARTIAL),
 *       1 = harness/fixture error.
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const FIXTURE = path.join(ROOT, "tests/fixtures/oa-browser-evidence");
const SOURCE = path.join(FIXTURE, "source");
const DIST = path.join(FIXTURE, "dist");
const OUT = path.join(ROOT, "reports/oa-host-health-evidence/host-health-evidence.json");
const HEADLESS = process.env.OA_BROWSER_HEADED !== "1";
const MAIN_SHA = "1d81a8ccfb24025b77bf0f036c3ef3672b1b038c";
const PINNED_57A_SHA = "53f772173b32019539388a73fad2302189d1a107";

const EXPECTED_SHA256 = {
  "source/app/host-health.ts": "5b9a86fa0db3b5b78eb472b912261d7304dcd529b0bc74d43fb36eaa073d3d7a",
  "source/execution/host-bridge.ts": "3727fd8bc8270c3f2413afff046e8a01699d64471e3ec11147af6d52b4e0a62a",
};

async function importPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) {
    candidates.push(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE)).href);
  }
  candidates.push("playwright");
  const npxRoot = path.join(os.homedir(), ".npm", "_npx");
  try {
    for (const entry of await fs.readdir(npxRoot)) {
      const candidate = path.join(npxRoot, entry, "node_modules", "playwright", "index.mjs");
      if (existsSync(candidate)) candidates.push(pathToFileURL(candidate).href);
    }
  } catch {
    /* rely on a normal install */
  }
  let lastError;
  for (const candidate of candidates) {
    try {
      return await import(candidate);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`cannot load playwright: ${lastError?.message ?? String(lastError)}`);
}

async function verifyFixtures() {
  const hashes = {};
  for (const [relative, expected] of Object.entries(EXPECTED_SHA256)) {
    const actual = createHash("sha256").update(await fs.readFile(path.join(FIXTURE, relative))).digest("hex");
    if (actual !== expected) throw new Error(`fixture ${relative} sha256 mismatch: ${actual}`);
    hashes[relative] = actual;
  }
  for (const relative of ["dist/app/host-health.js", "dist/execution/host-bridge.js"]) {
    hashes[relative] = createHash("sha256")
      .update(await fs.readFile(path.join(FIXTURE, relative)))
      .digest("hex");
  }
  return hashes;
}

/* ----------------------------------------------------------- local server */

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>oa-host-health-evidence</title></head><body>
<div id="app"><div id="boot">boot</div></div>
<script type="module">document.getElementById("boot")?.remove();</script>
</body></html>`;

const MODULE_MAP = new Map([
  ["/execution/host-bridge.ts", "execution/host-bridge.js"],
  ["/app/host-health.ts", "app/host-health.js"],
]);

async function startServer() {
  const headers = {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cache-Control": "no-store",
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/") {
      res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" });
      res.end(HTML);
      return;
    }
    const mapped = MODULE_MAP.get(url.pathname);
    if (mapped) {
      try {
        const body = await fs.readFile(path.join(DIST, mapped), "utf8");
        res.writeHead(200, { ...headers, "Content-Type": "text/javascript; charset=utf-8" });
        res.end(body);
      } catch (error) {
        res.writeHead(500, headers);
        res.end(String(error));
      }
      return;
    }
    res.writeHead(204, headers);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin, close: () => new Promise((resolve) => server.close(resolve)) };
}

/* ----------------------------------------------------------------- cases */

function scenario(id, name, result, evidence = {}) {
  const steps = result.events ?? result.steps ?? [];
  const allStepsOk = steps.length > 0 && steps.every((step) => step.ok === true);
  const ok = Boolean(result.assertionsOk) && allStepsOk;
  return {
    id,
    name,
    status: ok ? "pass" : "fail",
    ok,
    step_count: steps.length,
    steps_passed: steps.filter((step) => step.ok === true).length,
    detail: ok ? result.passDetail : result.failDetail ?? "scenario assertions failed",
    events: steps,
    evidence,
  };
}

const SKIPPED_SCENARIOS = [
  ["HH-B1", "page load -> host-health cold start -> ready, ordered timestamp trace"],
  ["HH-B2", "page load -> no-shim host-health cold start -> unavailable, ordered timestamp trace"],
  ["HH-B3", "browser version negotiation (higher/lower/equal) + fail-closed capability gate"],
  ["HH-B4", "browser probe timeout: unavailable state, no unhandled rejection"],
];

async function openPage(browser, origin, shims = false) {
  const context = await browser.newContext();
  const page = await context.newPage();
  if (shims) {
    await page.addInitScript(() => {
      globalThis.__piWebContainerFactory = () => ({ mock: true });
      globalThis.__piPyodideFactory = () => ({ mock: true });
      globalThis.__piQuickJsFactory = () => ({ mock: true });
    });
  }
  await page.goto(origin, { waitUntil: "load" });
  return { context, page };
}

async function caseColdStart(browser, origin, shims) {
  const { context, page } = await openPage(browser, origin, shims);
  let result;
  try {
    result = await page.evaluate(async ({ withShims }) => {
      const events = [];
      const mark = (name, extra = {}) => {
        const entry = performance.getEntriesByName(name, "mark").at(-1);
        events.push({
          name,
          t_ms: Number((entry?.startTime ?? performance.now()).toFixed(3)),
          ok: true,
          ...extra,
        });
      };
      const nav = performance.getEntriesByType("navigation")[0];
      events.push({ name: "navigation.start", t_ms: 0, ok: true });
      events.push({
        name: "dom_content_loaded",
        t_ms: Number((nav?.domContentLoadedEventEnd ?? -1).toFixed(3)),
        ok: (nav?.domContentLoadedEventEnd ?? -1) >= 0,
      });
      events.push({
        name: "page.load",
        t_ms: Number((nav?.loadEventEnd ?? -1).toFixed(3)),
        ok: (nav?.loadEventEnd ?? -1) >= 0,
      });

      const hh = await import("/app/host-health.ts");
      mark("host_health.module.loaded");
      // B1 exercises the page's real browserEnvironment (injected shims);
      // B2 supplies an environment with no runtime/API so the unavailable
      // path is deterministic in a real browser (OPFS/fetch otherwise exist).
      const store = withShims
        ? hh.createHostHealthStore()
        : hh.createHostHealthStore({ environment: { origin: location.origin } });
      mark("store.created");
      const seen = [];
      const off = store.subscribe((health) => {
        const eventName = `health.${health.status}.${health.reasonCode ?? "null"}`;
        seen.push({ status: health.status, reasonCode: health.reasonCode });
        events.push({
          name: eventName,
          t_ms: Number(performance.now().toFixed(3)),
          ok: seen.length === 1 ? health.status === "busy" : health.status !== "busy",
        });
      });
      const installed = hh.installAppHostBridge(store);
      mark("app.bridge.installed", { identity: installed === store });
      const during = hh.selectHostHealth();
      events.push({
        name: "selector.during.probe",
        t_ms: Number(performance.now().toFixed(3)),
        ok: during?.status === "busy" && during.reasonCode === "PROBE_IN_FLIGHT",
        status: during?.status ?? null,
        reasonCode: during?.reasonCode ?? null,
      });
      const health = await store.bridge.probe();
      mark("probe.settled", { status: health.status, reasonCode: health.reasonCode });
      const after = hh.selectHostHealth();
      let gate = null;
      try {
        gate = store.bridge.requireCapability("webcontainer.node");
      } catch (error) {
        gate = { errorCode: error?.code ?? null };
      }
      const expected = withShims ? "ready" : "unsupported";
      events.push({
        name: "selector.after.probe",
        t_ms: Number(performance.now().toFixed(3)),
        ok: after?.status === expected,
        status: after?.status ?? null,
      });
      events.push({
        name: withShims ? "gate.webcontainer.allowed" : "gate.webcontainer.refused",
        t_ms: Number(performance.now().toFixed(3)),
        ok: withShims ? gate?.status === "available" : gate?.errorCode === "RUNTIME_NOT_AVAILABLE",
        gate,
      });
      off();

      const monotonic = events.every((event, index) => index === 0 || event.t_ms >= events[index - 1].t_ms);
      const order = [
        "navigation.start",
        "host_health.module.loaded",
        "store.created",
        "health.busy.PROBE_IN_FLIGHT",
        "app.bridge.installed",
        "probe.settled",
        "selector.after.probe",
      ].map((name) => events.find((event) => event.name === name)?.t_ms);
      const orderOk = order.every((t, index) => Number.isFinite(t) && (index === 0 || t >= order[index - 1]));
      const transitions = seen.map((entry) => `${entry.status}:${entry.reasonCode ?? "null"}`);
      return {
        events,
        assertionsOk:
          monotonic &&
          orderOk &&
          installed === store &&
          health.status === expected &&
          transitions.join(" -> ") ===
            (withShims
              ? "busy:PROBE_IN_FLIGHT -> ready:null"
              : "busy:PROBE_IN_FLIGHT -> unsupported:ALL_CAPABILITIES_UNAVAILABLE"),
        passDetail: "",
        failDetail: `cold-start assertion failed: ${JSON.stringify({ monotonic, orderOk, transitions, health })}`,
        health,
        transitions,
        shimsInstalled: withShims,
      };
    }, { withShims: shims });
  } finally {
    await context.close();
  }
  const readyMs = result.events.find((event) => event.name === "probe.settled")?.t_ms ?? null;
  const passDetail = shims
    ? `真 Chromium 页面加载 → 模块导入 → installAppHostBridge → busy(PROBE_IN_FLIGHT) → ready；probe.settled @${readyMs}ms，webcontainer.node 门禁放行。`
    : `真 Chromium 页面加载 → 模块导入 → installAppHostBridge → busy(PROBE_IN_FLIGHT) → unsupported(ALL_CAPABILITIES_UNAVAILABLE)；probe.settled @${readyMs}ms，webcontainer.node 门禁以 RUNTIME_NOT_AVAILABLE 拒绝。`;
  return scenario(
    shims ? "HH-B1" : "HH-B2",
    shims
      ? "page load -> host-health cold start -> ready, ordered timestamp trace"
      : "page load -> no-shim host-health cold start -> unavailable, ordered timestamp trace",
    { ...result, passDetail },
    { ready_ms: readyMs, transitions: result.transitions, shims_installed: shims },
  );
}

async function caseVersionAndGate(browser, origin) {
  const { context, page } = await openPage(browser, origin);
  let result;
  try {
    result = await page.evaluate(async () => {
      const hb = await import("/execution/host-bridge.ts");
      const hh = await import("/app/host-health.ts");
      const events = [];
      const mark = (name, ok, extra = {}) =>
        events.push({ name, t_ms: Number(performance.now().toFixed(3)), ok, ...extra });

      const run = async (version) => {
        const adapter = {
          version,
          probe: () => ({
            capabilities: Object.fromEntries(hb.HOST_CAPABILITIES.map((cap) => [cap, "available"])),
          }),
          invoke: (request) => ({ ok: true, capability: request.capability, result: "ok" }),
        };
        const store = hh.createHostHealthStore({ adapter, environment: { origin: location.origin, fetch } });
        const health = await store.bridge.probe();
        let gate = null;
        try {
          gate = store.bridge.requireCapability("webcontainer.node");
        } catch (error) {
          gate = { errorCode: error?.code ?? null };
        }
        return { version, health, gate };
      };

      const higher = await run("oa-host-bridge/2");
      mark("version.higher.probed", higher.health.status === "unsupported" && higher.health.reasonCode === "HOST_VERSION_MISMATCH", {
        status: higher.health.status,
        reasonCode: higher.health.reasonCode,
      });
      const lower = await run("oa-host-bridge/0");
      mark("version.lower.probed", lower.health.status === "unsupported" && lower.health.reasonCode === "HOST_VERSION_MISMATCH", {
        status: lower.health.status,
        reasonCode: lower.health.reasonCode,
      });
      const equal = await run("oa-host-bridge/1");
      mark("version.equal.probed", equal.health.status === "ready" && equal.gate?.status === "available", {
        status: equal.health.status,
        reasonCode: equal.health.reasonCode,
      });

      // A permissive adapter claiming native.process available must still be refused.
      const permissive = hh.createHostHealthStore({
        adapter: {
          version: "oa-host-bridge/1",
          probe: () => ({ capabilities: { "native.process": "available", "webcontainer.node": "available" } }),
          invoke: (request) => ({ ok: true, capability: request.capability }),
        },
        environment: { origin: location.origin, fetch },
      });
      await permissive.bridge.probe();
      let nativeGateError = null;
      try {
        permissive.bridge.requireCapability("native.process");
      } catch (error) {
        nativeGateError = error?.code ?? null;
      }
      mark(
        "capability.native.process.refused",
        permissive.snapshot().capabilities["native.process"].status === "unsupported" &&
          nativeGateError === "SERVER_EXEC_OUT_OF_SCOPE",
        { reasonCode: permissive.snapshot().capabilities["native.process"].reasonCode, nativeGateError },
      );
      return {
        events,
        assertionsOk: true,
        passDetail: "",
        failDetail: "version/capability assertion failed",
        variants: { higher, lower, equal },
        nativeGateError,
      };
    });
  } finally {
    await context.close();
  }
  return scenario(
    "HH-B3",
    "browser version negotiation (higher/lower/equal) + fail-closed capability gate",
    {
      ...result,
      passDetail:
        "真浏览器内三态版本协商：oa-host-bridge/2 与 /0 均 unsupported+HOST_VERSION_MISMATCH，/1 ready 且门禁放行；声称 native.process available 的适配器仍被 SERVER_EXEC_OUT_OF_SCOPE 拒绝。",
    },
    { statuses: Object.fromEntries(Object.entries(result.variants).map(([k, v]) => [k, v.health.status])) },
  );
}

async function caseProbeTimeout(browser, origin) {
  const { context, page } = await openPage(browser, origin);
  let result;
  try {
    result = await page.evaluate(async () => {
      const hh = await import("/app/host-health.ts");
      const events = [];
      const mark = (name, ok, extra = {}) =>
        events.push({ name, t_ms: Number(performance.now().toFixed(3)), ok, ...extra });
      let unhandled = 0;
      const onUnhandled = () => {
        unhandled++;
      };
      globalThis.addEventListener("unhandledrejection", onUnhandled);
      const store = hh.createHostHealthStore({
        adapter: {
          version: "oa-host-bridge/1",
          probe: () =>
            new Promise((_resolve, reject) => {
              setTimeout(() => reject(new Error("RAW_SECRET_timeout_detail")), 12);
            }),
          invoke: (request) => ({ ok: true, capability: request.capability }),
        },
        environment: { origin: location.origin, fetch },
      });
      const off = store.subscribe((health) => {
        events.push({
          name: `health.${health.status}.${health.reasonCode ?? "null"}`,
          t_ms: Number(performance.now().toFixed(3)),
          ok: true,
        });
      });
      const health = await store.bridge.probe();
      await new Promise((resolve) => setTimeout(resolve, 25));
      mark("probe.timed.out", health.status === "degraded" && health.reasonCode === "HOST_PROBE_FAILED", {
        status: health.status,
        reasonCode: health.reasonCode,
      });
      let gateError = null;
      try {
        store.bridge.requireCapability("webcontainer.node");
      } catch (error) {
        gateError = error?.code ?? null;
      }
      mark("gate.refused.after.timeout", gateError === "HOST_PROBE_FAILED", { gateError });
      mark("no.unhandled.rejection", unhandled === 0, { unhandled });
      mark("no.raw.error.in.snapshot", !JSON.stringify(health).includes("RAW_SECRET"), {
        leaked: JSON.stringify(health).includes("RAW_SECRET"),
      });
      off();
      globalThis.removeEventListener("unhandledrejection", onUnhandled);
      return {
        events,
        assertionsOk: true,
        passDetail: "",
        failDetail: `timeout assertion failed: ${JSON.stringify({ status: health.status, reasonCode: health.reasonCode, unhandled, gateError })}`,
        health,
        unhandled,
        gateError,
      };
    });
  } finally {
    await context.close();
  }
  return scenario(
    "HH-B4",
    "browser probe timeout: unavailable state, no unhandled rejection",
    {
      ...result,
      passDetail:
        "真浏览器内模拟握手 12ms 超时拒绝：状态 degraded+HOST_PROBE_FAILED（非 ready/busy），能力门禁拒绝且无 unhandledrejection，健康快照不含原始异常文本。",
    },
    { status: result.health.status, reasonCode: result.health.reasonCode, unhandled: result.unhandled },
  );
}

/* -------------------------------------------------------------------- main */

async function main() {
  const hashes = await verifyFixtures();
  const { chromium } = await importPlaywright();
  const server = await startServer();
  let browser = null;
  let chromiumVersion = null;
  let userAgent = null;
  let unavailableReason = null;
  const cases = [];
  try {
    browser = await chromium.launch({ headless: HEADLESS });
    chromiumVersion = browser.version();
    const { context, page } = await openPage(browser, server.origin);
    userAgent = await page.evaluate(() => navigator.userAgent);
    await context.close();

    for (const run of [
      () => caseColdStart(browser, server.origin, true),
      () => caseColdStart(browser, server.origin, false),
      () => caseVersionAndGate(browser, server.origin),
      () => caseProbeTimeout(browser, server.origin),
    ]) {
      const result = await run();
      cases.push(result);
      console.log(`[${result.status}] ${result.id} ${result.name}`);
    }
  } catch (error) {
    unavailableReason = `${error?.name ?? "Error"}: ${error?.message ?? String(error)}`;
    for (const [id, name] of SKIPPED_SCENARIOS) {
      cases.push({
        id,
        name,
        status: "skipped",
        ok: false,
        steps: [],
        detail: `browser unavailable: ${unavailableReason}`,
      });
    }
    console.error(`browser unavailable: ${unavailableReason}`);
  } finally {
    if (browser) await browser.close();
    await server.close();
  }

  const pass = cases.filter((entry) => entry.status === "pass").length;
  const fail = cases.filter((entry) => entry.status === "fail").length;
  const done = unavailableReason === null && fail === 0 && pass === 4;
  const output = {
    generated_at: new Date().toISOString(),
    baseline: { main: MAIN_SHA, pinned_57a: PINNED_57A_SHA },
    fixture_sha256: hashes,
    browser: unavailableReason === null ? `chromium ${chromiumVersion}` : `unavailable (${unavailableReason})`,
    chromium_version: chromiumVersion,
    user_agent: userAgent,
    headless: HEADLESS,
    scenarios: cases,
    summary: { total: cases.length, pass, fail, skipped: cases.length - pass - fail },
    marker: done ? "OA-57A-HEALTH-PIN-DONE" : "OA-57A-HEALTH-PIN-PARTIAL",
  };
  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.writeFile(OUT, `${JSON.stringify(output, null, 2)}\n`);
  console.log(`# scenarios ${cases.length} / pass ${pass} / fail ${fail}`);
  console.log(output.marker);
  process.exitCode = done ? 0 : 2;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
