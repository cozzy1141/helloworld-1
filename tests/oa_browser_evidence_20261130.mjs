#!/usr/bin/env node
/**
 * Real-Chromium evidence for the two self-disclosed "unverified in browser"
 * leftovers: OA-P0-57A (host bridge cold start / injection order) and
 * OA-P1-14C (capability snapshot localStorage / quota behaviour).
 *
 * No product code is imported from `src/**`: byte-exact copies of the two
 * unmerged implementation modules are pinned under tests/fixtures/... and
 * type-stripped ESM builds are served to a real Chromium page by a local
 * HTTP server. See tests/fixtures/oa-browser-evidence/PROVENANCE.md.
 *
 * Prerequisites:
 *   npx playwright --version                       # 1.65.1 used here
 *   npx playwright install chromium                # only browser install needed
 *
 * Run:  node tests/oa_browser_evidence_20261130.mjs
 * Exit: 0 = all cases pass (DONE), 2 = some case failed or not testable
 *        (PARTIAL), 1 = harness/infrastructure error.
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
const DIST = path.join(ROOT, "tests/fixtures/oa-browser-evidence/dist");
const SOURCE = path.join(ROOT, "tests/fixtures/oa-browser-evidence/source");
const OUT = path.join(ROOT, "reports/oa-browser-evidence/browser-evidence.json");
const HEADLESS = process.env.OA_BROWSER_HEADED !== "1";

/* ------------------------------------------------------------------ utils */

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
    /* no npx cache: rely on a normal install */
  }
  let lastError;
  for (const candidate of candidates) {
    try {
      return await import(candidate);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `cannot load playwright (${candidates.join(", ")}); install with \`npx playwright install chromium\`: ${lastError?.message}`,
  );
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    n: sorted.length,
    min: sorted[0],
    median: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    max: sorted[sorted.length - 1],
    mean: Number((sum / sorted.length).toFixed(3)),
    all: sorted,
  };
}

function caseResult(id, name, status, detail, evidence = {}) {
  return { id, name, status, ok: status === "pass", detail, evidence };
}

/* ----------------------------------------------------------- local server */

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>oa-browser-evidence</title></head><body>
<div id="app"><div id="boot">boot</div></div>
<script type="module">document.getElementById("boot")?.remove();</script>
</body></html>`;

const SW = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));`;

const MODULE_MAP = new Map([
  ["/execution/host-bridge.ts", "execution/host-bridge.js"],
  ["/app/host-health.ts", "app/host-health.js"],
  ["/execution/capability-snapshot.ts", "execution/capability-snapshot.js"],
]);

async function startServer() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const headers = {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cache-Control": "no-store",
    };
    if (url.pathname === "/") {
      res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" });
      res.end(HTML);
      return;
    }
    if (url.pathname === "/sw.js") {
      res.writeHead(200, { ...headers, "Content-Type": "text/javascript; charset=utf-8" });
      res.end(SW);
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

/* ------------------------------------------------------------------ cases */

async function caseColdStart(browser, origin) {
  const samples = [];
  for (let i = 0; i < 12; i++) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(origin, { waitUntil: "load" });
      samples.push(
        await page.evaluate(async () => {
          // No WebContainer / Pyodide shim is loaded in the fixture page:
          // the bridge enumerates capabilities via its injected global hooks.
          performance.mark("oa.eval.start");
          await import("/execution/host-bridge.ts");
          const hh = await import("/app/host-health.ts");
          performance.mark("oa.eval.done");
          const store = hh.createHostHealthStore();
          performance.mark("oa.probe.start");
          const health = await store.bridge.probe();
          performance.mark("oa.probe.done");
          const mark = (name) =>
            performance.getEntriesByName(name, "mark")[0]?.startTime ?? null;
          return {
            evalMs: mark("oa.eval.done") - mark("oa.eval.start"),
            probeMs: mark("oa.probe.done") - mark("oa.probe.start"),
            readyMs: mark("oa.probe.done"),
            status: health.status,
            reasonCode: health.reasonCode,
            available: Object.entries(health.capabilities)
              .filter(([, entry]) => entry.status === "available")
              .map(([capability]) => capability),
          };
        }),
      );
    } finally {
      await context.close();
    }
  }
  const ready = stats(samples.map((sample) => sample.readyMs));
  const evalTimes = stats(samples.map((sample) => sample.evalMs));
  const probeTimes = stats(samples.map((sample) => sample.probeMs));
  const ok =
    ready.n >= 10 &&
    samples.every(
      (sample) =>
        Number.isFinite(sample.readyMs) &&
        sample.readyMs > 0 &&
        sample.evalMs >= 0 &&
        sample.probeMs >= 0 &&
        sample.status !== "busy",
    ) &&
    ready.p90 < 5000;
  return caseResult(
    "HB-01",
    "host bridge cold start: navigation -> capability enumeration ready, 12 fresh-tab samples",
    ok ? "pass" : "fail",
    ok
      ? `12 次全新 tab 采样：navigationStart -> probe 完成 min=${ready.min.toFixed(2)}ms / median=${ready.median.toFixed(2)}ms / p90=${ready.p90.toFixed(2)}ms / max=${ready.max.toFixed(2)}ms；模块加载 median=${evalTimes.median.toFixed(2)}ms，probe 本身 median=${probeTimes.median.toFixed(2)}ms。`
      : `冷启动采样断言失败：n=${ready.n}, p90=${ready.p90}, statuses=${samples.map((s) => s.status).join(",")}`,
    { readyMs: ready, evalMs: evalTimes, probeMs: probeTimes, samples, thresholdP90Ms: 5000 },
  );
}

async function caseUnsupported(browser, origin) {
  const context = await browser.newContext();
  let result;
  try {
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: "load" });
    result = await page.evaluate(async () => {
      const hb = await import("/execution/host-bridge.ts");
      // (a) page with no WebContainer / Pyodide shim injected
      const bare = hb.createHostBridge({ environment: hb.browserEnvironment() });
      const bareHealth = await bare.probe();
      let bareRequireError = null;
      try {
        bare.requireCapability("webcontainer.node");
      } catch (error) {
        bareRequireError = { name: error.name, code: error.code };
      }

      // (b) deliberately permissive adapter claiming every capability is available
      const permissive = hb.createHostBridge({
        environment: { origin: location.origin, fetch, storage: {} },
        adapter: {
          version: "oa-host-bridge/1",
          probe: () => ({
            capabilities: Object.fromEntries(hb.HOST_CAPABILITIES.map((cap) => [cap, "available"])),
          }),
          invoke: (request) => ({ ok: true, capability: request.capability, result: "MUST-NOT-HAPPEN" }),
        },
      });
      const permissiveHealth = await permissive.probe();
      let requireError = null;
      let invokeError = null;
      try {
        permissive.requireCapability("native.process");
      } catch (error) {
        requireError = { name: error.name, code: error.code, message: error.message };
      }
      try {
        await permissive.invoke({
          capability: "native.process",
          origin: location.origin,
          operation: "spawn",
        });
      } catch (error) {
        invokeError = { name: error.name, code: error.code, message: error.message };
      }
      return {
        shims: {
          webcontainer: typeof globalThis.__piWebContainerFactory,
          pyodide: typeof globalThis.__piPyodideFactory,
          quickjs: typeof globalThis.__piQuickJsFactory,
        },
        bareHealth,
        bareRequireError,
        permissiveHealth,
        requireError,
        invokeError,
      };
    });
  } finally {
    await context.close();
  }
  const caps = result.bareHealth.capabilities;
  const ok =
    result.shims.webcontainer === "undefined" &&
    result.shims.pyodide === "undefined" &&
    ["webcontainer.node", "pyodide.python", "codemode.js"].every(
      (cap) => caps[cap].status === "unsupported" && caps[cap].reasonCode === "RUNTIME_NOT_AVAILABLE",
    ) &&
    caps["native.process"].status === "unsupported" &&
    caps["native.process"].reasonCode === "SERVER_EXEC_OUT_OF_SCOPE" &&
    result.bareRequireError?.code === "RUNTIME_NOT_AVAILABLE" &&
    result.permissiveHealth.capabilities["native.process"].status === "unsupported" &&
    result.permissiveHealth.capabilities["native.process"].reasonCode === "SERVER_EXEC_OUT_OF_SCOPE" &&
    result.requireError?.code === "SERVER_EXEC_OUT_OF_SCOPE" &&
    result.invokeError?.code === "SERVER_EXEC_OUT_OF_SCOPE";
  return caseResult(
    "HB-02",
    "no-shim capability enumeration: unsupported codes + native.process hard refusal against a permissive adapter",
    ok ? "pass" : "fail",
    ok
      ? "未注入 WebContainer/Pyodide/QuickJS shim 时，三项运行时能力均为 unsupported + RUNTIME_NOT_AVAILABLE；native.process 即使在声称全部 available 的 mock 适配器中仍为 unsupported，requireCapability/invoke 均以 SERVER_EXEC_OUT_OF_SCOPE 拒绝。"
      : `能力缺失表达或 native.process 硬门禁断言失败：${JSON.stringify({ shims: result.shims, bare: result.bareHealth.capabilities, requireError: result.requireError, invokeError: result.invokeError })}`,
    result,
  );
}

async function caseOrdering(browser, origin) {
  const context = await browser.newContext();
  let result;
  try {
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: "load" });
    result = await page.evaluate(async () => {
      const events = [];
      const mark = (name, extra = {}) => {
        performance.mark(name);
        events.push({
          name,
          t: performance.getEntriesByName(name, "mark")[0].startTime,
          ...extra,
        });
      };
      mark("oa.order.module.start");
      const hh = await import("/app/host-health.ts");
      mark("oa.order.module.ready");
      const store = hh.createHostHealthStore();
      const unsubscribe = store.subscribe((health) => {
        events.push({ name: `health:${health.status}:${health.reasonCode ?? "null"}`, t: performance.now() });
      });
      let beforeProbeError = null;
      try {
        store.bridge.requireCapability("worker.proxy");
      } catch (error) {
        beforeProbeError = { name: error.name, code: error.code };
        events.push({ name: "dependent.before.probe", t: performance.now() });
      }
      mark("oa.order.probe.start");
      const health = await store.bridge.probe();
      mark("oa.order.probe.done");
      let afterProbe = null;
      let afterProbeError = null;
      try {
        afterProbe = store.bridge.requireCapability("worker.proxy");
      } catch (error) {
        afterProbeError = { name: error.name, code: error.code };
      }
      events.push({ name: "dependent.after.probe", t: performance.now() });
      unsubscribe();
      return { events, beforeProbeError, afterProbe, afterProbeError, healthStatus: health.status };
    });
  } finally {
    await context.close();
  }
  const time = (name) => result.events.find((event) => event.name === name)?.t;
  const busyEvents = result.events.filter((event) => event.name.startsWith("health:busy"));
  const order = [
    "oa.order.module.ready",
    "oa.order.probe.start",
    "oa.order.probe.done",
    "dependent.after.probe",
  ].map(time);
  const monotonic = order.every((value, index) => Number.isFinite(value) && (index === 0 || value >= order[index - 1]));
  const ok =
    result.beforeProbeError?.code === "PROBE_NOT_RUN" &&
    result.afterProbeError === null &&
    result.afterProbe?.status === "available" &&
    monotonic &&
    busyEvents.length >= 1 &&
    busyEvents[0].t <= time("oa.order.probe.done") &&
    result.events.find((event) => event.name === "dependent.before.probe").t < time("oa.order.probe.start");
  return caseResult(
    "HB-03",
    "injection order: capability enumeration strictly precedes every dependent execution path",
    ok ? "pass" : "fail",
    ok
      ? `performance mark / 订阅事件日志证明顺序：模块就绪 @${time("oa.order.module.ready").toFixed(2)}ms → probe.start @${time("oa.order.probe.start").toFixed(2)}ms → busy(PROBE_IN_FLIGHT) @${busyEvents[0].t.toFixed(2)}ms → probe.done @${time("oa.order.probe.done").toFixed(2)}ms → 依赖路径 requireCapability 成功 @${time("dependent.after.probe").toFixed(2)}ms；probe 前调用抛 PROBE_NOT_RUN。`
      : `时序断言失败：${JSON.stringify(result)}`,
    result,
  );
}

async function caseFeasibility(browser, origin) {
  const context = await browser.newContext();
  let result;
  try {
    const page = await context.newPage();
    const response = await page.goto(origin, { waitUntil: "load" });
    result = await page.evaluate(async () => {
      let serviceWorker = null;
      try {
        const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
        await navigator.serviceWorker.ready;
        serviceWorker = { scope: registration.scope, active: Boolean(registration.active) };
      } catch (error) {
        serviceWorker = { error: `${error.name}: ${error.message}` };
      }
      let opfs = null;
      try {
        opfs = Boolean(await navigator.storage?.getDirectory?.());
      } catch (error) {
        opfs = { error: `${error.name}: ${error.message}` };
      }
      return {
        isSecureContext,
        crossOriginIsolated,
        sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
        serviceWorker,
        opfs,
        webcontainerShim: typeof globalThis.__piWebContainerFactory,
        pyodideShim: typeof globalThis.__piPyodideFactory,
        webcontainerGlobal: typeof globalThis.WebContainer,
      };
    });
    result.responseHeaders = {
      "cross-origin-opener-policy": response.headers()["cross-origin-opener-policy"] ?? null,
      "cross-origin-embedder-policy": response.headers()["cross-origin-embedder-policy"] ?? null,
    };
  } finally {
    await context.close();
  }
  const ok =
    result.isSecureContext === true &&
    result.crossOriginIsolated === true &&
    result.sharedArrayBuffer === true &&
    result.serviceWorker?.active === true &&
    result.responseHeaders["cross-origin-embedder-policy"] === "require-corp";
  return caseResult(
    "HB-04",
    "WebContainer host prerequisites observed in headless Chromium (COOP/COEP, SAB, service worker, OPFS)",
    ok ? "pass" : "fail",
    ok
      ? `本地 HTTP 服务下发 COOP=same-origin / COEP=require-corp；Chromium 实测 isSecureContext=true、crossOriginIsolated=true、SharedArrayBuffer 可用、service worker 激活 scope=${result.serviceWorker.scope}、OPFS=${result.opfs}。这些是 WebContainer 的宿主前置条件；真实运行时未加载（见 HB-05）。`
      : `WebContainer 宿主前置条件观测异常：${JSON.stringify(result)}`,
    result,
  );
}

async function caseWebContainerNotTestable() {
  const source = await fs.readFile(path.join(SOURCE, "execution/host-bridge.ts"), "utf8");
  const hasRuntimeImport = /from\s+["']@webcontainer\/api["']|import\(["']@webcontainer\/api["']\)/.test(source);
  return caseResult(
    "HB-05",
    "real WebContainer / Pyodide cold boot (requires the actual shim + runtime assets)",
    "not_testable",
    "未实现可测路径，不测：本机仅有检测型桥接与注入点（__piWebContainerFactory / __piPyodideFactory），没有 @webcontainer/api 运行时与镜像资产，页面未加载真实 WebContainer/Pyodide shim。HB-01 的耗时是检测型 probe 的冷启动，不是 WebContainer 实例启动耗时。缺少条件：真实 shim 依赖及其离线可加载资产（本任务只允许安装 Chromium）。",
    { hasRuntimeImport, shimsLoaded: false, blockedBy: "no WebContainer/Pyodide runtime assets available locally" },
  );
}

async function caseRoundTrip(browser, origin) {
  const context = await browser.newContext();
  let result;
  try {
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: "load" });
    result = await page.evaluate(async () => {
      const snapshotModule = await import("/execution/capability-snapshot.ts");
      const key = snapshotModule.SNAPSHOT_STORAGE_KEY;
      const health = {
        hostVersion: "oa-host-bridge/1",
        capabilities: {
          "webcontainer.node": { status: "available", version: "webcontainer-2.1" },
          "pyodide.python": { status: "degraded", reasonCode: "CAPABILITY_DEGRADED", version: "pyodide-0.26" },
          "codemode.js": { status: "available", version: "js-1" },
          "vfs.opfs": { status: "available", version: "opfs-1" },
          "worker.proxy": { status: "available", version: "proxy-3" },
        },
      };
      const snapshot = snapshotModule.takeCapabilitySnapshot({ health, clock: () => 1_700_000_000_123 });
      localStorage.removeItem(key);
      // no storage argument: exercises defaultSnapshotStorage() -> real localStorage
      snapshotModule.saveSnapshot(snapshot);
      const raw = localStorage.getItem(key);
      const loaded = snapshotModule.loadSnapshot();
      const stored = JSON.parse(raw);
      return { key, snapshot, raw, rawChars: raw.length, rawUtf8Bytes: new TextEncoder().encode(raw).length, stored, loaded };
    });
  } finally {
    await context.close();
  }
  const topKeys = ["schemaVersion", "hostContractVersion", "hostVersion", "capturedAt", "boundary", "capabilities"];
  const mismatches = [];
  for (const key of topKeys) {
    if (JSON.stringify(result.snapshot[key]) !== JSON.stringify(result.loaded?.[key])) mismatches.push(key);
  }
  for (const capability of Object.keys(result.snapshot.capabilities)) {
    if (
      JSON.stringify(result.snapshot.capabilities[capability]) !==
      JSON.stringify(result.loaded?.capabilities?.[capability])
    ) {
      mismatches.push(`capabilities.${capability}`);
    }
  }
  const ok =
    result.key === "oa.capability-snapshot.14c.v1" &&
    JSON.stringify(result.stored) === JSON.stringify(result.snapshot) &&
    mismatches.length === 0;
  return caseResult(
    "CS-01",
    "real localStorage saveSnapshot/loadSnapshot round-trip, field-by-field equality",
    ok ? "pass" : "fail",
    ok
      ? `真 localStorage 键 ${result.key} 写入 ${result.rawUtf8Bytes} UTF-8 字节（${result.rawChars} UTF-16 code units）；loadSnapshot() 与 saveSnapshot 输入的 6 个顶层字段及 6 个能力条目逐字段全等，mismatches=[]。`
      : `往返字段不一致：${mismatches.join(", ")}`,
    { ...result, mismatches },
  );
}

async function caseFailClosed(browser, origin) {
  const context = await browser.newContext();
  let result;
  try {
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: "load" });
    result = await page.evaluate(async () => {
      const m = await import("/execution/capability-snapshot.ts");
      const key = m.SNAPSHOT_STORAGE_KEY;
      const valid = m.takeCapabilitySnapshot({ clock: () => 42 });
      const raw = JSON.stringify(valid);
      const tampered = {
        "truncated-json": raw.slice(0, Math.floor(raw.length / 2)),
        "wrong-schema-version": JSON.stringify({ ...valid, schemaVersion: "oa-capability-snapshot/2" }),
        "missing-capability": (() => {
          const value = JSON.parse(raw);
          delete value.capabilities["worker.proxy"];
          return JSON.stringify(value);
        })(),
        "wrong-field-type": (() => {
          const value = JSON.parse(raw);
          value.capabilities["codemode.js"].supported = "true";
          return JSON.stringify(value);
        })(),
      };
      const outcomes = [];
      for (const [name, payload] of Object.entries(tampered)) {
        localStorage.setItem(key, payload);
        const loaded = m.loadSnapshot();
        outcomes.push({
          name,
          payloadChars: payload.length,
          loadReturnedNull: loaded === null,
          storageUnchanged: localStorage.getItem(key) === payload,
        });
      }
      localStorage.setItem(key, raw);
      return { key, outcomes, restored: m.loadSnapshot() !== null };
    });
  } finally {
    await context.close();
  }
  const ok = result.outcomes.length === 4 && result.outcomes.every((o) => o.loadReturnedNull && o.storageUnchanged) && result.restored;
  return caseResult(
    "CS-02",
    "fail-closed against four tampered/truncated/type-invalid payloads in real localStorage",
    ok ? "pass" : "fail",
    ok
      ? `4/4 畸形 payload（截断 JSON、错误 schemaVersion、缺失 worker.proxy、supported 类型错误）在真 localStorage 中均被 loadSnapshot() 拒绝并返回 null，存储内容未被读取改写；随后恢复合法快照可再次读出。`
      : `fail-closed 断言失败：${JSON.stringify(result.outcomes)}`,
    result,
  );
}

async function caseQuota(browser, origin) {
  const context = await browser.newContext();
  let result;
  try {
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: "load" });
    result = await page.evaluate(async () => {
      const m = await import("/execution/capability-snapshot.ts");
      const key = m.SNAPSHOT_STORAGE_KEY;
      const valid = m.takeCapabilitySnapshot({ clock: () => 77 });
      m.saveSnapshot(valid);
      const goodRaw = localStorage.getItem(key);
      const steps = [];
      let failure = null;
      for (let chars = 64 * 1024; chars <= 16 * 1024 * 1024; chars *= 2) {
        const inflated = { ...valid, hostVersion: "q".repeat(chars) };
        const value = JSON.stringify(inflated);
        try {
          m.saveSnapshot(inflated);
          steps.push({ hostVersionChars: chars, jsonChars: value.length, outcome: "ok" });
          localStorage.removeItem(key); // keep quota pressure bounded between probes
          localStorage.setItem(key, goodRaw);
        } catch (error) {
          failure = {
            hostVersionChars: chars,
            jsonChars: value.length,
            jsonUtf16Bytes: value.length * 2,
            jsonUtf8Bytes: new TextEncoder().encode(value).length,
            errorName: error.name,
            errorMessage: error.message,
          };
          break;
        }
      }
      const afterRaw = localStorage.getItem(key);
      const afterLoaded = m.loadSnapshot();
      return {
        key,
        steps,
        failure,
        afterRawUnchanged: afterRaw === goodRaw,
        afterLoadedEqualsValid: JSON.stringify(afterLoaded) === JSON.stringify(valid),
        goodRawChars: goodRaw.length,
      };
    });
  } finally {
    await context.close();
  }
  const ok =
    result.failure !== null &&
    /QuotaExceeded/i.test(result.failure.errorName) &&
    result.afterRawUnchanged === true &&
    result.afterLoadedEqualsValid === true;
  const failure = result.failure;
  return caseResult(
    "CS-03",
    "real localStorage quota: grow payload until write fails, verify previous valid snapshot survives",
    ok ? "pass" : "fail",
    ok
      ? `逐级放大 hostVersion（64KiB 起翻倍）直到 saveSnapshot 抛出 ${failure.errorName}；失败点 hostVersion=${failure.hostVersionChars} chars，JSON=${failure.jsonChars} UTF-16 code units / ${failure.jsonUtf16Bytes} UTF-16 bytes / ${failure.jsonUtf8Bytes} UTF-8 bytes（约 ${(failure.jsonUtf16Bytes / 1024 / 1024).toFixed(2)} MiB）。失败后键中内容仍是上一个合法快照，loadSnapshot() 与写入前逐字段相等。`
      : `配额断言失败：${JSON.stringify(result)}`,
    result,
  );
}

async function caseIndexedDbNotTestable() {
  const source = await fs.readFile(path.join(SOURCE, "execution/capability-snapshot.ts"), "utf8");
  const exported = [...source.matchAll(/^export\s+(?:async\s+)?(?:function|class|const|interface|type)\s+([A-Za-z0-9_]+)/gm)].map(
    (match) => match[1],
  );
  const hasAdapter = exported.some((name) => /indexed/i.test(name));
  const mentionsIndexedDb = /IndexedDB/.test(source);
  return caseResult(
    "CS-04",
    "IndexedDB adapter (Worker) round-trip and fail-closed",
    "not_testable",
    hasAdapter
      ? "源码存在导出的 IndexedDB 适配器，但本轮夹具未包含对应实现，需单独补测。"
      : "未实现，不测：pinned commit f06f9ce 的 capability-snapshot.ts 仅定义 SnapshotStorage 接口 + localStorage 默认实现；IndexedDB 只出现在注释/契约描述中，无 Worker 适配器导出，按任务要求不临时造适配器。",
    { exported, mentionsIndexedDb, hasAdapter },
  );
}

/* -------------------------------------------------------------------- main */

const EXPECTED_SHA256 = {
  "execution/host-bridge.ts": "3727fd8bc8270c3f2413afff046e8a01699d64471e3ec11147af6d52b4e0a62a",
  "app/host-health.ts": "5b9a86fa0db3b5b78eb472b912261d7304dcd529b0bc74d43fb36eaa073d3d7a",
  "execution/capability-snapshot.ts": "ae00b7be338217dc0795e40949c1cb2df9bc6892efb11e9ee6c37817c98a912f",
};

async function verifyFixtures() {
  for (const [relative, expected] of Object.entries(EXPECTED_SHA256)) {
    const body = await fs.readFile(path.join(SOURCE, relative));
    const actual = createHash("sha256").update(body).digest("hex");
    if (actual !== expected) {
      throw new Error(`fixture ${relative} sha256 mismatch: expected ${expected}, got ${actual}`);
    }
  }
}

async function main() {
  await verifyFixtures();
  const { chromium } = await importPlaywright();
  const server = await startServer();
  let browser;
  const cases = [];
  try {
    browser = await chromium.launch({ headless: HEADLESS });
    const chromiumVersion = browser.version();
    const casesToRun = [
      () => caseColdStart(browser, server.origin),
      () => caseUnsupported(browser, server.origin),
      () => caseOrdering(browser, server.origin),
      () => caseFeasibility(browser, server.origin),
      caseWebContainerNotTestable,
      () => caseRoundTrip(browser, server.origin),
      () => caseFailClosed(browser, server.origin),
      () => caseQuota(browser, server.origin),
      caseIndexedDbNotTestable,
    ];
    for (const run of casesToRun) {
      const result = await run();
      cases.push(result);
      console.log(`[${result.status}] ${result.id} ${result.name}`);
    }
    const output = {
      chromium_version: chromiumVersion,
      generated_at: new Date().toISOString(),
      cases,
    };
    await fs.mkdir(path.dirname(OUT), { recursive: true });
    await fs.writeFile(OUT, `${JSON.stringify(output, null, 2)}\n`);
    const pass = cases.filter((entry) => entry.status === "pass").length;
    const fail = cases.filter((entry) => entry.status === "fail").length;
    const notTestable = cases.filter((entry) => entry.status === "not_testable").length;
    console.log(`# cases ${cases.length}`);
    console.log(`# pass ${pass}`);
    console.log(`# fail ${fail}`);
    console.log(`# not_testable ${notTestable}`);
    console.log(fail === 0 && notTestable === 0 ? "OA-BROWSER-EVIDENCE-DONE" : "OA-BROWSER-EVIDENCE-PARTIAL");
    await browser.close();
    browser = null;
    process.exitCode = fail === 0 && notTestable === 0 ? 0 : 2;
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
