#!/usr/bin/env node
/**
 * Real-Chromium evidence for the OA-CS04 async SnapshotStorage <- IndexedDB
 * wiring. Reuses the 1305 IDB evidence harness pattern: byte-read source ->
 * TypeScript type stripping -> local HTTP server (COOP/COEP/no-store) ->
 * Playwright page + module DedicatedWorker -> machine-readable JSON.
 *
 * No product code is imported by Node, no UI bundle is loaded, no new npm
 * dependency is added, and no snapshot plaintext is written into the evidence.
 *
 * Run:  node tests/oa_idb_evidence_wiring_20261130.mjs
 * Exit: 0 = all cases pass, 2 = a case failed / browser unavailable, 1 = error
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
const OUT = path.join(ROOT, "reports/oa-idb-evidence/idb-wiring-evidence.json");
const HEADLESS = process.env.OA_BROWSER_HEADED !== "1";
const SOURCES = {
  "idb-adapter": "src/execution/idb-adapter.ts",
  "capability-snapshot": "src/execution/capability-snapshot.ts",
  "secret-vault": "src/execution/secret-vault.ts",
  "snapshot-storage-async": "src/execution/snapshot-storage-async.ts",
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
  return ts
    .transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      fileName: path.basename(sourcePath),
    })
    .outputText.replace(/(from\s+["']\.\/[^"']+)\.ts(["'])/g, "$1.js$2");
}

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>oa-idb-wiring-evidence</title></head><body>
<div id="app"><div id="boot">boot</div></div>
<script type="module">document.getElementById("boot")?.remove();</script>
</body></html>`;

/** Inject a DOMException into the NEXT real IDB write, as in the 1305 harness. */
const QUOTA_FAULT = `export function quotaFaultFactory(real, control) {
  // Plain forwarding objects: native IDB WebIDL methods reject a Proxy receiver.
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
      const wrapper = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      req.onupgradeneeded = (event) => { wrapper.result = wrapDb(req.result); wrapper.onupgradeneeded?.(event); };
      req.onsuccess = (event) => { wrapper.result = wrapDb(req.result); wrapper.onsuccess?.(event); };
      req.onerror = (event) => { wrapper.error = req.error; wrapper.onerror?.(event); };
      req.onblocked = (event) => wrapper.onblocked?.(event);
      return wrapper;
    },
  };
}`;

const WORKER = `import { createIdbSnapshotStorage, createVaultSnapshotStorage, saveSnapshotAsync, loadSnapshotAsync } from "/execution/snapshot-storage-async.js";
import { takeCapabilitySnapshot } from "/execution/capability-snapshot.js";
import { quotaFaultFactory } from "/quota-fault.js";
const nonce = Math.random().toString(36).slice(2);
const snap = (at, hostVersion) => takeCapabilitySnapshot({ health: { hostVersion }, clock: () => at });
self.onmessage = async (event) => {
  const { id, op } = event.data;
  try {
    if (op === "roundtrip") {
      const store = createIdbSnapshotStorage({ dbName: "oa-wiring-worker-" + nonce, maxEntries: 100 });
      await saveSnapshotAsync(snap(1, "worker-first"), store);
      const first = await loadSnapshotAsync(store);
      await saveSnapshotAsync(snap(2, "worker-second"), store);
      const second = await loadSnapshotAsync(store);
      const raw = await store.getItem("oa.capability-snapshot.14c.v1");
      const count = (await store.adapter.list()).length;
      store.close();
      self.postMessage({ id, ok: true, value: { firstAt: first?.capturedAt ?? null, secondAt: second?.capturedAt ?? null, secondHost: second?.hostVersion ?? null, rawIsJson: typeof raw === "string" && raw.startsWith("{"), count } });
      return;
    }
    if (op === "vault") {
      const marker = "OA-CS04-WIRING-WORKER-MARKER";
      const store = createIdbSnapshotStorage({ dbName: "oa-wiring-worker-v-" + nonce });
      const vault = createVaultSnapshotStorage({ storage: store, passphrase: "worker-pass", iterations: 2000 });
      await saveSnapshotAsync(snap(3, marker), vault);
      const loaded = await loadSnapshotAsync(vault);
      const rows = (await store.adapter.list()).map((row) => String(row.value));
      const envelope = JSON.parse(rows.find((row) => row.includes('"ciphertext"')) ?? "{}");
      const noPlaintext = rows.every((row) => !row.includes(marker));
      const locked = vault.locked;
      store.close();
      self.postMessage({ id, ok: true, value: { loadedAt: loaded?.capturedAt ?? null, noPlaintext, envelopeV: envelope.v ?? null, kdf: envelope.kdf ?? null, rowCount: rows.length, locked } });
      return;
    }
    if (op === "failclosed") {
      const store = createIdbSnapshotStorage({ dbName: "oa-wiring-worker-f-" + nonce });
      const vault = createVaultSnapshotStorage({ storage: store, passphrase: "worker-pass", iterations: 2000 });
      await saveSnapshotAsync(snap(4, "worker-closed"), vault);
      const codeOf = async (action) => { try { await action(); return null; } catch (error) { return error.code ?? error.name ?? "UNKNOWN"; } };
      const locked = createVaultSnapshotStorage({ storage: store });
      const lockedCode = await codeOf(() => saveSnapshotAsync(snap(5, "worker-locked"), locked));
      const missingKey = createVaultSnapshotStorage({ storage: store, passphrase: "worker-pass", iterations: 2000, key: "oa.wiring.worker.missing" });
      const missingCode = await codeOf(() => loadSnapshotAsync(missingKey));
      const wrong = createVaultSnapshotStorage({ storage: store, passphrase: "wrong-pass", iterations: 2000 });
      const decryptCode = await codeOf(() => loadSnapshotAsync(wrong));
      store.close();
      self.postMessage({ id, ok: true, value: { lockedCode, missingCode, decryptCode } });
      return;
    }
    if (op === "evict") {
      const store = createIdbSnapshotStorage({ dbName: "oa-wiring-worker-e-" + nonce, maxEntries: 2, maxBytes: 100000000 });
      for (const key of ["old", "mid", "new1", "new2"]) await store.setItem(key, key);
      const report = store.lastEviction();
      const remaining = (await store.adapter.list()).map((row) => row.key).sort();
      const missing = await store.getItem("old");
      store.close();
      self.postMessage({ id, ok: true, value: { report, remaining, missing } });
      return;
    }
    if (op === "quota") {
      const control = { armed: false };
      const store = createIdbSnapshotStorage({ dbName: "oa-wiring-worker-q-" + nonce, factory: quotaFaultFactory(indexedDB, control) });
      const vault = createVaultSnapshotStorage({ storage: store, passphrase: "worker-quota", iterations: 2000 });
      await saveSnapshotAsync(snap(6, "worker-kept"), vault);
      control.armed = true;
      const error = await (async () => { try { await saveSnapshotAsync(snap(7, "worker-rejected"), vault); return null; } catch (e) { return { name: e.name, code: e.code, detailName: e.detail?.name ?? null }; } })();
      control.armed = false;
      const kept = await loadSnapshotAsync(vault);
      const rowCount = (await store.adapter.list()).length;
      store.close();
      self.postMessage({ id, ok: true, value: { error, keptAt: kept?.capturedAt ?? null, rowCount } });
      return;
    }
    self.postMessage({ id, ok: false, error: "unknown op " + op });
  } catch (error) {
    self.postMessage({ id, ok: false, error: { name: error.name, code: error.code, message: error.message } });
  }
};`;

async function startServer(modules) {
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
    if (url.pathname.startsWith("/execution/")) {
      const name = url.pathname.slice("/execution/".length).replace(/\.js$/, "");
      if (modules[name]) return send(modules[name]);
    }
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

/* ------------------------------------------------------------------- cases */

async function casePageRoundTrip(page) {
  const v = await page.evaluate(async () => {
    const { createIdbSnapshotStorage, saveSnapshotAsync, loadSnapshotAsync } = await import("/execution/snapshot-storage-async.js");
    const { takeCapabilitySnapshot } = await import("/execution/capability-snapshot.js");
    const store = createIdbSnapshotStorage({ dbName: `oa-wiring-page-${Math.random().toString(36).slice(2)}`, maxEntries: 100 });
    const snap = (at, hostVersion) => takeCapabilitySnapshot({ health: { hostVersion }, clock: () => at });
    await saveSnapshotAsync(snap(1, "page-first"), store);
    const first = await loadSnapshotAsync(store);
    await saveSnapshotAsync(snap(2, "page-second"), store);
    const second = await loadSnapshotAsync(store);
    const raw = await store.getItem("oa.capability-snapshot.14c.v1");
    const count = (await store.adapter.list()).length;
    const scope = { indexedDB: typeof indexedDB, localStorage: typeof localStorage };
    store.close();
    return { firstAt: first?.capturedAt ?? null, secondAt: second?.capturedAt ?? null, secondHost: second?.hostVersion ?? null, rawIsJson: typeof raw === "string" && raw.startsWith("{"), count, scope };
  });
  const ok = v.firstAt === 1 && v.secondAt === 2 && v.secondHost === "page-second" && v.rawIsJson === true && v.count === 1;
  return caseResult("WIR-01", "page: async saveSnapshot/loadSnapshot through real IDB", ok ? "pass" : "fail", ok ? `页面写入后读回 capturedAt=${v.firstAt}，覆盖写后 =${v.secondAt}；IDB 记录数=${v.count}，原始值为 JSON=${v.rawIsJson}。` : `页面异步往返失败：${JSON.stringify(v)}`, v);
}

async function casePageVault(page) {
  const v = await page.evaluate(async () => {
    const { createIdbSnapshotStorage, createVaultSnapshotStorage, saveSnapshotAsync, loadSnapshotAsync } = await import("/execution/snapshot-storage-async.js");
    const { takeCapabilitySnapshot } = await import("/execution/capability-snapshot.js");
    const marker = "OA-CS04-WIRING-PAGE-MARKER";
    const store = createIdbSnapshotStorage({ dbName: `oa-wiring-page-v-${Math.random().toString(36).slice(2)}` });
    const vault = createVaultSnapshotStorage({ storage: store, passphrase: "page-pass", iterations: 2000 });
    await saveSnapshotAsync(takeCapabilitySnapshot({ health: { hostVersion: marker }, clock: () => 3 }), vault);
    const loaded = await loadSnapshotAsync(vault);
    const rows = (await store.adapter.list()).map((row) => String(row.value));
    const envelope = JSON.parse(rows.find((row) => row.includes('"ciphertext"')) ?? "{}");
    const noPlaintext = rows.every((row) => !row.includes(marker));
    const locked = vault.locked;
    store.close();
    return { loadedAt: loaded?.capturedAt ?? null, noPlaintext, envelopeV: envelope.v ?? null, kdf: envelope.kdf ?? null, rowCount: rows.length, locked };
  });
  const ok = v.loadedAt === 3 && v.noPlaintext === true && v.envelopeV === "oa-secret-vault/1" && v.kdf === "PBKDF2-HMAC-SHA256" && v.rowCount === 2 && v.locked === false;
  return caseResult("WIR-02", "page: vault-encrypted snapshot in IDB, no plaintext at rest", ok ? "pass" : "fail", ok ? `页面 AES-GCM 信封读回 capturedAt=${v.loadedAt}；IDB ${v.rowCount} 条记录均不含明文标记，v=${v.envelopeV}，kdf=${v.kdf}。` : `页面加密往返失败：${JSON.stringify(v)}`, v);
}

async function casePageFailClosed(page) {
  const v = await page.evaluate(async () => {
    const { createIdbSnapshotStorage, createVaultSnapshotStorage, saveSnapshotAsync, loadSnapshotAsync } = await import("/execution/snapshot-storage-async.js");
    const { takeCapabilitySnapshot } = await import("/execution/capability-snapshot.js");
    const store = createIdbSnapshotStorage({ dbName: `oa-wiring-page-f-${Math.random().toString(36).slice(2)}` });
    const vault = createVaultSnapshotStorage({ storage: store, passphrase: "page-pass", iterations: 2000 });
    await saveSnapshotAsync(takeCapabilitySnapshot({ clock: () => 4 }), vault);
    const codeOf = async (action) => { try { await action(); return null; } catch (error) { return error.code ?? error.name ?? "UNKNOWN"; } };
    const locked = createVaultSnapshotStorage({ storage: store });
    const lockedCode = await codeOf(() => saveSnapshotAsync(takeCapabilitySnapshot({ clock: () => 5 }), locked));
    const missingKey = createVaultSnapshotStorage({ storage: store, passphrase: "page-pass", iterations: 2000, key: "oa.wiring.page.missing" });
    const missingCode = await codeOf(() => loadSnapshotAsync(missingKey));
    const wrong = createVaultSnapshotStorage({ storage: store, passphrase: "wrong-pass", iterations: 2000 });
    const decryptCode = await codeOf(() => loadSnapshotAsync(wrong));
    store.close();
    return { lockedCode, missingCode, decryptCode };
  });
  const ok = v.lockedCode === "SNAPSHOT_LOCKED" && v.missingCode === "SNAPSHOT_KEY_MISSING" && v.decryptCode === "SNAPSHOT_DECRYPT_FAILED";
  return caseResult("WIR-03", "page: locked/missing-key/decrypt failures throw, never empty", ok ? "pass" : "fail", ok ? `页面 fail-closed：locked=${v.lockedCode}，missing=${v.missingCode}，decrypt=${v.decryptCode}。` : `页面 fail-closed 失败：${JSON.stringify(v)}`, v);
}

async function casePageEvict(page) {
  const v = await page.evaluate(async () => {
    const { createIdbSnapshotStorage } = await import("/execution/snapshot-storage-async.js");
    const store = createIdbSnapshotStorage({ dbName: `oa-wiring-page-e-${Math.random().toString(36).slice(2)}`, maxEntries: 2, maxBytes: 100000000 });
    for (const key of ["old", "mid", "new1", "new2"]) await store.setItem(key, key);
    const report = store.lastEviction();
    const remaining = (await store.adapter.list()).map((row) => row.key).sort();
    const missing = await store.getItem("old");
    store.close();
    return { report, remaining, missing };
  });
  const ok = v.report?.reason === "entries" && v.report.before === 3 && v.report.after === 2 && JSON.stringify(v.remaining) === JSON.stringify(["new1", "new2"]) && v.missing === null;
  return caseResult("WIR-04", "page: LRU eviction through the async snapshot storage", ok ? "pass" : "fail", ok ? `页面 maxEntries=2：驱逐前=${v.report.before}，removed=${JSON.stringify(v.report.removed)}，驱逐后=${v.report.after}；remaining=${JSON.stringify(v.remaining)}。` : `页面驱逐失败：${JSON.stringify(v)}`, v);
}

async function casePageQuota(page) {
  const v = await page.evaluate(async () => {
    const { createIdbSnapshotStorage, createVaultSnapshotStorage, saveSnapshotAsync, loadSnapshotAsync } = await import("/execution/snapshot-storage-async.js");
    const { takeCapabilitySnapshot } = await import("/execution/capability-snapshot.js");
    const { quotaFaultFactory } = await import("/quota-fault.js");
    const control = { armed: false };
    const store = createIdbSnapshotStorage({ dbName: `oa-wiring-page-q-${Math.random().toString(36).slice(2)}`, factory: quotaFaultFactory(indexedDB, control) });
    const vault = createVaultSnapshotStorage({ storage: store, passphrase: "page-quota", iterations: 2000 });
    await saveSnapshotAsync(takeCapabilitySnapshot({ health: { hostVersion: "kept" }, clock: () => 6 }), vault);
    control.armed = true;
    let error = null;
    try { await saveSnapshotAsync(takeCapabilitySnapshot({ health: { hostVersion: "rejected" }, clock: () => 7 }), vault); } catch (e) { error = { name: e.name, code: e.code, detailName: e.detail?.name ?? null }; }
    control.armed = false;
    const kept = await loadSnapshotAsync(vault);
    const rowCount = (await store.adapter.list()).length;
    store.close();
    return { error, keptAt: kept?.capturedAt ?? null, rowCount };
  });
  const ok = v.error?.code === "IDB_QUOTA_EXCEEDED" && /QuotaExceeded/.test(v.error.detailName ?? "") && v.keptAt === 6 && v.rowCount === 2;
  return caseResult("WIR-05", "page: quota fault on real IDB rejects, old snapshot intact", ok ? "pass" : "fail", ok ? `页面真实 IDB 注入 DOMException(${v.error.detailName})：code=${v.error.code}；旧快照 capturedAt=${v.keptAt}，IDB 记录数=${v.rowCount}。` : `页面 quota 失败：${JSON.stringify(v)}`, v);
}

function workerCall(page, op) {
  return page.evaluate(
    (kind) => new Promise((resolve, reject) => {
      const worker = new Worker("/worker.js", { type: "module" });
      const id = Math.random().toString(36).slice(2);
      const timer = setTimeout(() => { worker.terminate(); reject(new Error(`worker timeout for ${kind}`)); }, 30000);
      worker.onmessage = (event) => { if (event.data.id !== id) return; clearTimeout(timer); worker.terminate(); resolve(event.data); };
      worker.onerror = (event) => { clearTimeout(timer); worker.terminate(); reject(new Error(`worker error for ${kind}: ${event.message}`)); };
      worker.onmessageerror = (event) => { clearTimeout(timer); worker.terminate(); reject(new Error(`worker message error for ${kind}: ${event}`)); };
      worker.postMessage({ id, op: kind });
    }),
    op,
  );
}

async function workerCase(page, id, name, op, check, detailFn) {
  const reply = await workerCall(page, op);
  const value = reply.value ?? reply.error ?? null;
  const ok = reply.ok === true && check(value);
  return caseResult(id, name, ok ? "pass" : "fail", ok ? detailFn(value) : `Worker 断言失败：${JSON.stringify(reply)}`, { reply });
}

async function writeOutput(payload) {
  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.writeFile(OUT, `${JSON.stringify(payload, null, 2)}\n`);
}

async function main() {
  const modules = {};
  for (const [name, source] of Object.entries(SOURCES)) modules[name] = await typeStrip(path.join(ROOT, source));
  const { chromium } = await importPlaywright();
  const server = await startServer(modules);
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
      () => casePageVault(page),
      () => casePageFailClosed(page),
      () => casePageEvict(page),
      () => casePageQuota(page),
      () => workerCase(page, "WIR-06", "worker: async saveSnapshot/loadSnapshot through real IDB", "roundtrip",
        (v) => v.firstAt === 1 && v.secondAt === 2 && v.secondHost === "worker-second" && v.rawIsJson === true && v.count === 1,
        (v) => `Worker 写入读回 capturedAt=${v.firstAt}，覆盖写后=${v.secondAt}；IDB 记录数=${v.count}。`),
      () => workerCase(page, "WIR-07", "worker: vault-encrypted snapshot in IDB, no plaintext at rest", "vault",
        (v) => v.loadedAt === 3 && v.noPlaintext === true && v.envelopeV === "oa-secret-vault/1" && v.kdf === "PBKDF2-HMAC-SHA256" && v.rowCount === 2 && v.locked === false,
        (v) => `Worker AES-GCM 信封读回 capturedAt=${v.loadedAt}；IDB ${v.rowCount} 条记录无明文，v=${v.envelopeV}。`),
      () => workerCase(page, "WIR-08", "worker: locked/missing-key/decrypt failures throw, never empty", "failclosed",
        (v) => v.lockedCode === "SNAPSHOT_LOCKED" && v.missingCode === "SNAPSHOT_KEY_MISSING" && v.decryptCode === "SNAPSHOT_DECRYPT_FAILED",
        (v) => `Worker fail-closed：locked=${v.lockedCode}，missing=${v.missingCode}，decrypt=${v.decryptCode}。`),
      () => workerCase(page, "WIR-09", "worker: LRU eviction through the async snapshot storage", "evict",
        (v) => v.report?.reason === "entries" && v.report.before === 3 && v.report.after === 2 && JSON.stringify(v.remaining) === JSON.stringify(["new1", "new2"]) && v.missing === null,
        (v) => `Worker maxEntries=2：驱逐前=${v.report.before}，removed=${JSON.stringify(v.report.removed)}，驱逐后=${v.report.after}；remaining=${JSON.stringify(v.remaining)}。`),
      () => workerCase(page, "WIR-10", "worker: quota fault on real IDB rejects, old snapshot intact", "quota",
        (v) => v.error?.code === "IDB_QUOTA_EXCEEDED" && /QuotaExceeded/.test(v.error.detailName ?? "") && v.keptAt === 6 && v.rowCount === 2,
        (v) => `Worker 真实 IDB 注入 DOMException(${v.error.detailName})：code=${v.error.code}；旧快照 capturedAt=${v.keptAt}，记录数=${v.rowCount}。`),
    ];
    for (const run of runners) {
      const result = await run();
      cases.push(result);
      console.log(`[${result.status}] ${result.id} ${result.name}`);
    }
    await context.close();
    const byId = (id) => cases.find((entry) => entry.id === id)?.ok === true;
    const results = {
      put: { page: byId("WIR-01"), worker: byId("WIR-06") },
      get: { page: byId("WIR-02"), worker: byId("WIR-07") },
      evict: { page: byId("WIR-04"), worker: byId("WIR-09") },
      quota: { page: byId("WIR-05"), worker: byId("WIR-10") },
      fail_closed: { page: byId("WIR-03"), worker: byId("WIR-08") },
    };
    const pass = cases.filter((entry) => entry.status === "pass").length;
    const fail = cases.filter((entry) => entry.status === "fail").length;
    await writeOutput({
      browser: "available",
      chromium_version: chromiumVersion,
      user_agent: ua,
      generated_at: new Date().toISOString(),
      headless: HEADLESS,
      scope: { page: "real Chromium page: IDB + WebCrypto", worker: "real DedicatedWorker: IDB + WebCrypto, no localStorage" },
      results,
      cases,
      marker: fail === 0 ? "OA-CS04-IDB-WIRING-BROWSER-DONE" : "OA-CS04-IDB-WIRING-BROWSER-PARTIAL",
    });
    console.log(`# cases ${cases.length}`);
    console.log(`# pass ${pass}`);
    console.log(`# fail ${fail}`);
    console.log(fail === 0 ? "OA-CS04-IDB-WIRING-BROWSER-DONE" : "OA-CS04-IDB-WIRING-BROWSER-PARTIAL");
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
        fail_closed: { page: false, worker: false },
      },
      cases: [],
      marker: "OA-CS04-IDB-WIRING-BROWSER-PARTIAL",
    });
  } catch {
    /* output directory may be read-only; console error is primary */
  }
  process.exitCode = 2;
});
