#!/usr/bin/env node
/**
 * Real-Chromium evidence for OA-CS04's Worker-side IndexedDB adapter.
 *
 * Reuses the OA browser-evidence (1282) harness pattern verbatim in spirit:
 * byte-read source -> TypeScript type-stripping -> local HTTP server with
 * COOP/COEP -> Playwright Chromium page + module Worker -> machine-readable
 * JSON. No product code is imported by Node, no UI bundle is loaded, and no
 * new npm dependency is added (Playwright is discovered as in 1282).
 *
 * Run:  node tests/oa_idb_evidence_20261130.mjs
 * Exit: 0 = all cases pass (DONE), 2 = a case failed / browser unavailable
 *       (PARTIAL), 1 = harness error.
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SOURCE = path.join(ROOT, "src/execution/idb-adapter.ts");
const OUT = path.join(ROOT, "reports/oa-idb-evidence/idb-evidence.json");
const HEADLESS = process.env.OA_BROWSER_HEADED !== "1";

/* ------------------------------------------------------------ 1282 helpers */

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

function caseResult(id, name, status, detail, evidence = {}) {
  return { id, name, status, ok: status === "pass", detail, evidence };
}

async function typeStrip(sourcePath) {
  const require = createRequire(pathToFileURL(path.join(ROOT, "package.json")));
  const ts = require("typescript");
  const source = await fs.readFile(sourcePath, "utf8");
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    fileName: path.basename(sourcePath),
  }).outputText;
}

/* ----------------------------------------------------------- local server */

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>oa-idb-evidence</title></head><body>
<div id="app"><div id="boot">boot</div></div>
<script type="module">document.getElementById("boot")?.remove();</script>
</body></html>`;

/**
 * Injects a DOMException("QuotaExceededError") into the NEXT IDB write while
 * otherwise using the real Chromium IDB transaction/objects. This exercises
 * the adapter's fail-closed error mapping without filling the host disk.
 */
const QUOTA_FAULT = `export function quotaFaultFactory(real, control) {
  // Plain forwarding objects (not Proxy): native IDB WebIDL methods reject a
  // proxy receiver with "Illegal invocation". All real work stays in Chromium.
  const wrapStore = (store) => ({
    put: (value, key) => {
      if (control.armed) throw new DOMException("injected quota exhaustion", "QuotaExceededError");
      return store.put(value, key);
    },
    get: (key) => store.get(key),
    getAll: () => store.getAll(),
    delete: (key) => store.delete(key),
    clear: () => store.clear(),
  });
  const wrapTx = (tx) => ({
    objectStore: (name) => wrapStore(tx.objectStore(name)),
    get error() { return tx.error; },
    set oncomplete(fn) { tx.oncomplete = fn; },
    set onerror(fn) { tx.onerror = fn; },
    set onabort(fn) { tx.onabort = fn; },
  });
  const wrapDb = (db) => ({
    objectStoreNames: db.objectStoreNames,
    createObjectStore: (name) => db.createObjectStore(name),
    transaction: (name, mode) => wrapTx(db.transaction(name, mode)),
    close: () => db.close(),
    set onversionchange(fn) { db.onversionchange = fn; },
  });
  return {
    open(name, version) {
      const req = real.open(name, version);
      const wrapper = {
        result: undefined,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      req.onupgradeneeded = (event) => {
        wrapper.result = wrapDb(req.result);
        wrapper.onupgradeneeded?.(event);
      };
      req.onsuccess = (event) => {
        wrapper.result = wrapDb(req.result);
        wrapper.onsuccess?.(event);
      };
      req.onerror = (event) => {
        wrapper.error = req.error;
        wrapper.onerror?.(event);
      };
      req.onblocked = (event) => wrapper.onblocked?.(event);
      return wrapper;
    },
  };
}`;

const WORKER = `import { createIdbAdapter } from "/execution/idb-adapter.js";
import { quotaFaultFactory } from "/quota-fault.js";
const nonce = Math.random().toString(36).slice(2);
self.onmessage = async (event) => {
  const { id, op } = event.data;
  try {
    if (op === "scope") {
      self.postMessage({ id, ok: true, value: {
        indexedDB: typeof indexedDB,
        localStorage: typeof localStorage,
        navigatorStorageEstimate: typeof (globalThis.navigator && navigator.storage && navigator.storage.estimate),
        userAgent: navigator.userAgent,
        isDedicatedWorkerGlobalScope: typeof DedicatedWorkerGlobalScope !== "undefined" && self instanceof DedicatedWorkerGlobalScope,
      } });
      return;
    }
    if (op === "roundtrip") {
      const a = createIdbAdapter({ dbName: "oa-idb-worker-" + nonce, maxEntries: 100 });
      await a.put("w1", { n: 1 });
      await a.put("w2", { n: 2 });
      await a.put("w1", { n: 3 });
      const get = await a.get("w1");
      const list = (await a.list()).map((r) => r.key).sort();
      const deleted = await a.delete("w2");
      const afterDelete = (await a.list()).map((r) => r.key).sort();
      const missing = await a.get("w2");
      await a.clear();
      const afterClear = (await a.list()).length;
      a.close();
      self.postMessage({ id, ok: true, value: { get, list, deleted, afterDelete, missing, afterClear } });
      return;
    }
    if (op === "capacity") {
      const a = createIdbAdapter({ dbName: "oa-idb-worker-cap-" + nonce });
      const real = await a.estimate();
      const disabled = createIdbAdapter({ dbName: "x", storage: null }).estimate();
      const noStorage = await disabled;
      a.close();
      self.postMessage({ id, ok: true, value: { real, noStorage } });
      return;
    }
    if (op === "evict") {
      const a = createIdbAdapter({ dbName: "oa-idb-worker-evict-" + nonce, maxEntries: 2, maxBytes: 100000000 });
      for (const key of ["old", "mid", "new1", "new2"]) await a.put(key, key);
      const report = a.lastEviction();
      const remaining = (await a.list()).map((r) => r.key).sort();
      a.close();
      self.postMessage({ id, ok: true, value: { report, remaining } });
      return;
    }
    if (op === "quota") {
      const control = { armed: false };
      const factory = quotaFaultFactory(indexedDB, control);
      const a = createIdbAdapter({ dbName: "oa-idb-worker-quota-" + nonce, factory });
      await a.put("keep", { version: 1 });
      control.armed = true;
      let error = null;
      try { await a.put("huge", "x".repeat(2048)); } catch (e) { error = { name: e.name, code: e.code, message: e.message, detailName: e.detail?.name ?? null }; }
      control.armed = false;
      const kept = await a.get("keep");
      const huge = await a.get("huge");
      const count = (await a.list()).length;
      a.close();
      self.postMessage({ id, ok: true, value: { error, kept, huge, count } });
      return;
    }
    self.postMessage({ id, ok: false, error: "unknown op " + op });
  } catch (error) {
    self.postMessage({ id, ok: false, error: { name: error.name, code: error.code, message: error.message } });
  }
};`;

async function startServer(adapterJs) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const headers = {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cache-Control": "no-store",
    };
    const send = (body, type = "text/javascript; charset=utf-8") => {
      res.writeHead(200, { ...headers, "Content-Type": type });
      res.end(body);
    };
    if (url.pathname === "/") return send(HTML, "text/html; charset=utf-8");
    if (url.pathname === "/execution/idb-adapter.js") return send(adapterJs);
    if (url.pathname === "/quota-fault.js") return send(QUOTA_FAULT);
    if (url.pathname === "/worker.js") return send(WORKER);
    res.writeHead(204, headers);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin, close: () => new Promise((resolve) => server.close(resolve)) };
}

/* ------------------------------------------------------------------ cases */

async function pageEval(page, fn, arg) {
  return page.evaluate(fn, arg);
}

async function casePageRoundTrip(page) {
  const value = await pageEval(page, async () => {
    const { createIdbAdapter, IdbAdapterError } = await import("/execution/idb-adapter.js");
    const name = `oa-idb-page-${Math.random().toString(36).slice(2)}`;
    const a = createIdbAdapter({ dbName: name, maxEntries: 100 });
    await a.open();
    await a.put("alpha", { n: 1 });
    await a.put("beta", { n: 2 });
    await a.put("alpha", { n: 3 });
    const get = await a.get("alpha");
    const list = (await a.list()).map((row) => row.key).sort();
    const deleted = await a.delete("beta");
    const afterDelete = (await a.list()).map((row) => row.key).sort();
    const missing = await a.get("beta");
    await a.clear();
    const afterClear = (await a.list()).length;
    const openedErrorType = typeof IdbAdapterError;
    a.close();
    return {
      get,
      list,
      deleted,
      afterDelete,
      missing,
      afterClear,
      openedErrorType,
      scope: { indexedDB: typeof indexedDB, localStorage: typeof localStorage },
    };
  });
  const ok =
    value.get?.n === 3 &&
    JSON.stringify(value.list) === JSON.stringify(["alpha", "beta"]) &&
    value.deleted === true &&
    JSON.stringify(value.afterDelete) === JSON.stringify(["alpha"]) &&
    value.missing === null &&
    value.afterClear === 0;
  return caseResult(
    "IDB-01",
    "page: real Chromium IDB put/get/overwrite/list/delete/clear",
    ok ? "pass" : "fail",
    ok
      ? `页面 put 两次覆盖后 get.alpha.n=${value.get?.n}；list=${JSON.stringify(value.list)}；delete.beta=${value.deleted}，删除后 list=${JSON.stringify(value.afterDelete)}、get.beta=${value.missing}；clear 后条目数=${value.afterClear}。`
      : `页面往返断言失败：${JSON.stringify(value)}`,
    value,
  );
}

async function casePageCapacity(page) {
  const value = await pageEval(page, async () => {
    const { createIdbAdapter } = await import("/execution/idb-adapter.js");
    const a = createIdbAdapter({ dbName: `oa-idb-cap-${Math.random().toString(36).slice(2)}` });
    const estimate = await a.estimate();
    const degraded = await createIdbAdapter({ dbName: "x", storage: null }).estimate();
    return { estimate, degraded, ua: navigator.userAgent };
  });
  const ok =
    value.estimate.available === true &&
    typeof value.estimate.quota === "number" &&
    value.estimate.quota > 0 &&
    typeof value.estimate.usage === "number" &&
    value.degraded.available === false;
  return caseResult(
    "IDB-02",
    "page: navigator.storage.estimate numbers + graceful degradation",
    ok ? "pass" : "fail",
    ok
      ? `页面 estimate 可用：quota=${value.estimate.quota} bytes，usage=${value.estimate.usage} bytes；注入 storage:null 时返回 available=false（error="${value.degraded.error}"），无未捕获异常。`
      : `页面容量探测断言失败：${JSON.stringify(value)}`,
    value,
  );
}

async function casePageEvict(page) {
  const value = await pageEval(page, async () => {
    const { createIdbAdapter } = await import("/execution/idb-adapter.js");
    const a = createIdbAdapter({
      dbName: `oa-idb-evict-${Math.random().toString(36).slice(2)}`,
      maxEntries: 2,
      maxBytes: 100000000,
    });
    for (const key of ["old", "mid", "new1", "new2"]) await a.put(key, key);
    const report = a.lastEviction();
    const remaining = (await a.list()).map((row) => row.key).sort();
    a.close();
    return { report, remaining };
  });
  const ok =
    value.report?.reason === "entries" &&
    value.report.before === 3 &&
    value.report.after === 2 &&
    JSON.stringify(value.remaining) === JSON.stringify(["new1", "new2"]);
  return caseResult(
    "IDB-03",
    "page: LRU eviction under entry threshold (count before/after)",
    ok ? "pass" : "fail",
    ok
      ? `页面 maxEntries=2：第四次 put 前条目数=${value.report.before}，驱逐=${JSON.stringify(value.report.removed)}，驱逐后=${value.report.after}；list=${JSON.stringify(value.remaining)}。`
      : `页面驱逐断言失败：${JSON.stringify(value)}`,
    value,
  );
}

async function casePageQuota(page) {
  const value = await pageEval(page, async () => {
    const { createIdbAdapter } = await import("/execution/idb-adapter.js");
    const { quotaFaultFactory } = await import("/quota-fault.js");
    const control = { armed: false };
    const a = createIdbAdapter({
      dbName: `oa-idb-quota-${Math.random().toString(36).slice(2)}`,
      factory: quotaFaultFactory(indexedDB, control),
    });
    await a.put("keep", { version: 1 });
    control.armed = true;
    let error = null;
    try {
      await a.put("huge", "x".repeat(2048));
    } catch (e) {
      error = { name: e.name, code: e.code, message: e.message, detailName: e.detail?.name ?? null };
    }
    control.armed = false;
    const kept = await a.get("keep");
    const huge = await a.get("huge");
    const count = (await a.list()).length;
    a.close();
    return { error, kept, huge, count };
  });
  const ok =
    value.error?.code === "IDB_QUOTA_EXCEEDED" &&
    /QuotaExceeded/.test(value.error.detailName ?? "") &&
    JSON.stringify(value.kept) === JSON.stringify({ version: 1 }) &&
    value.huge === null &&
    value.count === 1;
  return caseResult(
    "IDB-04",
    "page: quota fault on real IDB write throws typed error, no fake success",
    ok ? "pass" : "fail",
    ok
      ? `页面在真实 IDB 事务上注入 DOMException(${value.error.detailName})：适配器抛 code=${value.error.code}；旧值 keep=${JSON.stringify(value.kept)} 未变，huge=${value.huge}，总条目=${value.count}（无内存假成功）。`
      : `页面 quota 断言失败：${JSON.stringify(value)}`,
    value,
  );
}

function workerCall(page, op) {
  return page.evaluate(
    (kind) =>
      new Promise((resolve, reject) => {
        const worker = new Worker("/worker.js", { type: "module" });
        const id = Math.random().toString(36).slice(2);
        const timer = setTimeout(() => {
          worker.terminate();
          reject(new Error(`worker timeout for ${kind}`));
        }, 20000);
        worker.onmessage = (event) => {
          if (event.data.id !== id) return;
          clearTimeout(timer);
          worker.terminate();
          resolve(event.data);
        };
        worker.onerror = (event) => {
          clearTimeout(timer);
          worker.terminate();
          reject(new Error(`worker error for ${kind}: ${event.message}`));
        };
        worker.onmessageerror = (event) => {
          clearTimeout(timer);
          worker.terminate();
          reject(new Error(`worker message error for ${kind}: ${event}`));
        };
        worker.postMessage({ id, op: kind });
      }),
    op,
  );
}

async function workerCase(page, id, name, op, check, detailFn) {
  const reply = await workerCall(page, op);
  const value = reply.value ?? reply.error ?? null;
  const ok = reply.ok === true && check(value);
  return caseResult(id, name, ok ? "pass" : "fail", ok ? detailFn(value) : `Worker 断言失败：${JSON.stringify(reply)}`, {
    reply,
  });
}

/* -------------------------------------------------------------------- main */

async function writeOutput(payload) {
  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.writeFile(OUT, `${JSON.stringify(payload, null, 2)}\n`);
}

async function main() {
  const adapterJs = await typeStrip(SOURCE);
  const { chromium } = await importPlaywright();
  const server = await startServer(adapterJs);
  let browser;
  const cases = [];
  try {
    browser = await chromium.launch({ headless: HEADLESS });
    const chromiumVersion = browser.version();
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(server.origin, { waitUntil: "load" });
    const ua = await page.evaluate(() => navigator.userAgent);

    const runners = [
      () => casePageRoundTrip(page),
      () => casePageCapacity(page),
      () => casePageEvict(page),
      () => casePageQuota(page),
      () =>
        workerCase(
          page,
          "IDB-05",
          "worker: real Chromium DedicatedWorker IDB put/get/overwrite/list/delete/clear",
          "roundtrip",
          (v) =>
            v.get?.n === 3 &&
            JSON.stringify(v.list) === JSON.stringify(["w1", "w2"]) &&
            v.deleted === true &&
            JSON.stringify(v.afterDelete) === JSON.stringify(["w1"]) &&
            v.missing === null &&
            v.afterClear === 0,
          (v) =>
            `Worker put/覆盖后 get.w1.n=${v.get.n}，list=${JSON.stringify(v.list)}；delete.w2=${v.deleted}，删除后 list=${JSON.stringify(v.afterDelete)}、get.w2=${v.missing}；clear 后=${v.afterClear}。`,
        ),
      () =>
        workerCase(
          page,
          "IDB-06",
          "worker: navigator.storage.estimate numbers + graceful degradation",
          "capacity",
          (v) =>
            v.real?.available === true &&
            typeof v.real.quota === "number" &&
            v.real.quota > 0 &&
            v.noStorage?.available === false,
          (v) => `Worker estimate：quota=${v.real.quota} bytes，usage=${v.real.usage} bytes；storage:null → available=false。`,
        ),
      () =>
        workerCase(
          page,
          "IDB-07",
          "worker: LRU eviction under entry threshold (count before/after)",
          "evict",
          (v) =>
            v.report?.reason === "entries" &&
            v.report.before === 3 &&
            v.report.after === 2 &&
            JSON.stringify(v.remaining) === JSON.stringify(["new1", "new2"]),
          (v) =>
            `Worker maxEntries=2：驱逐前=${v.report.before}，驱逐=${JSON.stringify(v.report.removed)}，驱逐后=${v.report.after}；list=${JSON.stringify(v.remaining)}。`,
        ),
      () =>
        workerCase(
          page,
          "IDB-08",
          "worker: quota fault on real IDB write throws typed error, no fake success",
          "quota",
          (v) =>
            v.error?.code === "IDB_QUOTA_EXCEEDED" &&
            /QuotaExceeded/.test(v.error.detailName ?? "") &&
            JSON.stringify(v.kept) === JSON.stringify({ version: 1 }) &&
            v.huge === null &&
            v.count === 1,
          (v) =>
            `Worker 注入 DOMException(${v.error.detailName})：code=${v.error.code}；keep=${JSON.stringify(v.kept)}，huge=${v.huge}，总条目=${v.count}。`,
        ),
      async () => {
        const reply = await workerCall(page, "scope");
        const v = reply.value ?? {};
        const ok =
          reply.ok === true &&
          v.indexedDB === "object" &&
          v.localStorage === "undefined" &&
          v.navigatorStorageEstimate === "function" &&
          v.isDedicatedWorkerGlobalScope === true;
        return caseResult(
          "IDB-09",
          "worker scope facts: indexedDB available, localStorage absent",
          ok ? "pass" : "fail",
          ok
            ? `Worker 内 typeof indexedDB=${v.indexedDB}，typeof localStorage=${v.localStorage}，navigator.storage.estimate=${v.navigatorStorageEstimate}；UA=${v.userAgent}。`
            : `Worker scope 断言失败：${JSON.stringify(reply)}`,
          { reply },
        );
      },
    ];
    for (const run of runners) {
      const result = await run();
      cases.push(result);
      console.log(`[${result.status}] ${result.id} ${result.name}`);
    }
    await context.close();
    const byPrefix = (n) => cases.filter((entry) => entry.id === n).map((entry) => entry.ok);
    const results = {
      put: { page: byPrefix("IDB-01")[0], worker: byPrefix("IDB-05")[0] },
      get: { page: byPrefix("IDB-01")[0], worker: byPrefix("IDB-05")[0] },
      evict: { page: byPrefix("IDB-03")[0], worker: byPrefix("IDB-07")[0] },
      quota: { page: byPrefix("IDB-04")[0], worker: byPrefix("IDB-08")[0] },
    };
    const pass = cases.filter((entry) => entry.status === "pass").length;
    const fail = cases.filter((entry) => entry.status === "fail").length;
    await writeOutput({
      browser: "available",
      chromium_version: chromiumVersion,
      user_agent: ua,
      generated_at: new Date().toISOString(),
      headless: HEADLESS,
      scope: { page: "indexedDB + localStorage", worker: "indexedDB, no localStorage" },
      results,
      cases,
    });
    console.log(`# cases ${cases.length}`);
    console.log(`# pass ${pass}`);
    console.log(`# fail ${fail}`);
    console.log(fail === 0 ? "OA-IDB-BROWSER-DONE" : "OA-IDB-BROWSER-PARTIAL");
    await browser.close();
    browser = null;
    process.exitCode = fail === 0 ? 0 : 2;
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
}

main().catch(async (error) => {
  console.error(error);
  const reason = error instanceof Error ? error.message : String(error);
  try {
    await writeOutput({
      browser: `unavailable (${reason})`,
      chromium_version: null,
      user_agent: null,
      generated_at: new Date().toISOString(),
      headless: HEADLESS,
      results: {
        put: { page: false, worker: false },
        get: { page: false, worker: false },
        evict: { page: false, worker: false },
        quota: { page: false, worker: false },
      },
      cases: [],
    });
  } catch {
    /* output directory may be read-only; the console error above is primary */
  }
  process.exitCode = 2;
});
