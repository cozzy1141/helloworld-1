#!/usr/bin/env node
/**
 * Real-Chromium WebCrypto evidence for the 14C2 secret vault wiring
 * (OA-P1-14C2). Mirrors the 1282 oa_browser_evidence_20261130.mjs pattern:
 * a pinned, type-stripped ESM fixture is served from a local HTTP server and
 * exercised with crypto.subtle in a real browser. No product src/** import,
 * no new npm dependency (Playwright is reused from the 1282 script cache).
 *
 * Run:  PLAYWRIGHT_MODULE=<path>/playwright/index.mjs node tests/oa_vault_evidence_20261130.mjs
 * Exit: 0 = all cases pass in Chromium (DONE), 2 = browser unavailable or a
 *       case failed (Node webcrypto fallback evidence written), 1 = harness error.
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
const DIST = path.join(ROOT, "tests/fixtures/oa-vault-evidence/dist");
const OUT = path.join(ROOT, "reports/oa-vault-evidence/vault-evidence.json");
const HEADLESS = process.env.OA_BROWSER_HEADED !== "1";
const ITERATIONS = 20_000; // browser-only test KDF cost; production default unchanged
const SECRET = "browser-roundtrip-plaintext";

/* ----------------------------------------------------------------- helpers */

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
  throw new Error(`cannot load playwright: ${lastError?.message}`);
}

function caseResult(id, name, status, detail, evidence = {}) {
  return { id, name, status, ok: status === "pass", detail, evidence };
}

function ms(start, end) {
  return Number((end - start).toFixed(3));
}

async function verifyFixtures() {
  const expected = {
    "source/execution/secret-vault.ts": "b2b9ed3d605950138f63806a1d3a9aca99e5f19c92ff8e08aa2d4c9be2412202",
    "dist/execution/secret-vault.js": "93314d4d4c7db6f81bd06d814cd187e09152d246869efa3cc371b1f84a99d98b",
  };
  for (const [relative, hash] of Object.entries(expected)) {
    const actual = createHash("sha256").update(await fs.readFile(path.join(ROOT, "tests/fixtures/oa-vault-evidence", relative))).digest("hex");
    if (actual !== hash) throw new Error(`fixture ${relative} hash mismatch: ${actual}`);
  }
}

/* ------------------------------------------------------- local fixture server */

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
      res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>oa-vault-evidence</title></head><body><div id="app">ready</div></body></html>');
      return;
    }
    if (url.pathname === "/execution/secret-vault.ts") {
      const body = await fs.readFile(path.join(DIST, "execution/secret-vault.js"), "utf8");
      res.writeHead(200, { ...headers, "Content-Type": "text/javascript; charset=utf-8" });
      res.end(body);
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

/* --------------------------------------------------------------------- cases */
/* Each case body is self-contained so the same function can be serialised into
   page.evaluate() or executed directly against Node's webcrypto fallback. */

async function caseRoundTrip(run, moduleUrl) {
  const result = await run(async ({ moduleUrl: url, iterations, secret }) => {
    const m = await import(url);
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && (key === m.INDEX_STORAGE_KEY || key.startsWith(m.ENTRY_PREFIX))) localStorage.removeItem(key);
    }
    const t0 = performance.now();
    const vault = m.createVault({ storage: localStorage, kdf: { passphrase: "browser-passphrase", iterations } });
    const t1 = performance.now();
    await vault.put("provider-key", secret);
    const t2 = performance.now();
    const read = await vault.get("provider-key");
    const t3 = performance.now();
    const raw = localStorage.getItem(m.entryStorageKey("provider-key"));
    return {
      cryptoSubtle: Boolean(globalThis.crypto?.subtle),
      equal: read === secret,
      roundTripBytes: new TextEncoder().encode(secret).length,
      storedHasPlaintext: raw.includes(secret),
      storedBytes: new TextEncoder().encode(raw).length,
      createMs: msLocal(t1, t0),
      putMs: msLocal(t2, t1),
      getMs: msLocal(t3, t2),
      totalMs: msLocal(t3, t0),
      userAgent: navigator.userAgent,
    };
    function msLocal(a, b) { return Number((a - b).toFixed(3)); }
  }, { moduleUrl, iterations: ITERATIONS, secret: SECRET });

  const ok = result.cryptoSubtle && result.equal && !result.storedHasPlaintext &&
    result.createMs >= 0 && result.putMs >= 0 && result.getMs >= 0;
  return caseResult(
    "VA-01",
    "crypto.subtle PBKDF2+AES-GCM put/get round-trip in a real browser with real localStorage",
    ok ? "pass" : "fail",
    ok
      ? `crypto.subtle 往返成功：put ${result.putMs}ms / get ${result.getMs}ms / 总计 ${result.totalMs}ms；密文 envelope ${result.storedBytes} UTF-8 字节，存储中不含明文。UA=${result.userAgent}`
      : `往返断言失败：${JSON.stringify(result)}`,
    result,
  );
}

async function caseWrongPassphrase(run, moduleUrl) {
  const result = await run(async ({ moduleUrl: url, iterations, secret }) => {
    const m = await import(url);
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && (key === m.INDEX_STORAGE_KEY || key.startsWith(m.ENTRY_PREFIX))) localStorage.removeItem(key);
    }
    await m.createVault({ storage: localStorage, kdf: { passphrase: "right-pass", iterations } }).put("provider-key", secret);
    const wrong = m.createVault({ storage: localStorage, kdf: { passphrase: "wrong-pass", iterations } });
    const t0 = performance.now();
    let code = null;
    let message = null;
    try { await wrong.get("provider-key"); } catch (error) { code = error.code ?? null; message = error.message ?? null; }
    const t1 = performance.now();
    return { code, message, elapsedMs: Number((t1 - t0).toFixed(3)), secretInMessage: String(message).includes(secret) };
  }, { moduleUrl, iterations: ITERATIONS, secret: SECRET });

  const ok = result.code === "DECRYPT_FAILED" && !result.secretInMessage;
  return caseResult(
    "VA-02",
    "wrong passphrase: AES-GCM tag rejection, structured code, no plaintext in error",
    ok ? "pass" : "fail",
    ok ? `错误口令在 ${result.elapsedMs}ms 内被拒绝，code=${result.code}，错误消息不含明文。` : `错误口令断言失败：${JSON.stringify(result)}`,
    result,
  );
}

async function caseTamper(run, moduleUrl) {
  const result = await run(async ({ moduleUrl: url, iterations, secret }) => {
    const m = await import(url);
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && (key === m.INDEX_STORAGE_KEY || key.startsWith(m.ENTRY_PREFIX))) localStorage.removeItem(key);
    }
    await m.createVault({ storage: localStorage, kdf: { passphrase: "tamper-pass", iterations } }).put("provider-key", secret);
    const storageKey = m.entryStorageKey("provider-key");
    const envelope = JSON.parse(localStorage.getItem(storageKey));
    const last = envelope.ciphertext.slice(-1);
    envelope.ciphertext = envelope.ciphertext.slice(0, -1) + (last === "0" ? "1" : "0");
    localStorage.setItem(storageKey, JSON.stringify(envelope));
    const t0 = performance.now();
    let code = null;
    try { await m.createVault({ storage: localStorage, kdf: { passphrase: "tamper-pass", iterations } }).get("provider-key"); }
    catch (error) { code = error.code ?? null; }
    const t1 = performance.now();
    return { code, elapsedMs: Number((t1 - t0).toFixed(3)) };
  }, { moduleUrl, iterations: ITERATIONS, secret: SECRET });

  const ok = result.code === "DECRYPT_FAILED";
  return caseResult(
    "VA-03",
    "tampered ciphertext: AES-GCM authentication tag fails closed",
    ok ? "pass" : "fail",
    ok ? `篡改最后一个密文 nibble 后在 ${result.elapsedMs}ms 内抛 ${result.code}。` : `篡改断言失败：${JSON.stringify(result)}`,
    result,
  );
}

async function caseRotate(run, moduleUrl) {
  const result = await run(async ({ moduleUrl: url, iterations, secret }) => {
    const m = await import(url);
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && (key === m.INDEX_STORAGE_KEY || key.startsWith(m.ENTRY_PREFIX))) localStorage.removeItem(key);
    }
    const vault = m.createVault({ storage: localStorage, kdf: { passphrase: "rotate-pass", iterations } });
    await vault.put("provider-key", secret);
    const storageKey = m.entryStorageKey("provider-key");
    const oldRaw = localStorage.getItem(storageKey);
    const t0 = performance.now();
    const count = await vault.rotate();
    const t1 = performance.now();
    const newRaw = localStorage.getItem(storageKey);
    const newRead = await vault.get("provider-key");
    const t2 = performance.now();
    localStorage.setItem(storageKey, oldRaw);
    let staleCode = null;
    try { await vault.get("provider-key"); } catch (error) { staleCode = error.code ?? null; }
    const t3 = performance.now();
    localStorage.setItem(storageKey, newRaw);
    const restoredRead = await vault.get("provider-key");
    return {
      rotatedEntries: count,
      ciphertextChanged: oldRaw !== newRaw,
      newReadOk: newRead === secret && restoredRead === secret,
      staleCode,
      rotateMs: Number((t1 - t0).toFixed(3)),
      newReadMs: Number((t2 - t1).toFixed(3)),
      staleRejectMs: Number((t3 - t2).toFixed(3)),
    };
  }, { moduleUrl, iterations: ITERATIONS, secret: SECRET });

  const ok = result.rotatedEntries === 1 && result.ciphertextChanged && result.newReadOk && result.staleCode === "STALE_ENVELOPE";
  return caseResult(
    "VA-04",
    "rotate: fresh ciphertext readable, pre-rotation envelope rejected as stale",
    ok ? "pass" : "fail",
    ok
      ? `rotate 耗时 ${result.rotateMs}ms；新密文读取 ${result.newReadMs}ms 成功，旧 envelope 回放 ${result.staleRejectMs}ms 内被拒（${result.staleCode}）。`
      : `轮换断言失败：${JSON.stringify(result)}`,
    result,
  );
}

/* --------------------------------------------------------------------- main */

async function writeOutput(payload) {
  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.writeFile(OUT, `${JSON.stringify(payload, null, 2)}\n`);
}

async function main() {
  await verifyFixtures();
  const server = await startServer();
  let browser;
  let userAgent = null;
  let chromiumVersion = null;
  let cases = [];
  let browserField;
  let reason = null;
  try {
    const { chromium } = await importPlaywright();
    browser = await chromium.launch({ headless: HEADLESS });
    chromiumVersion = browser.version();
    browserField = `chromium ${chromiumVersion}${HEADLESS ? " (headless)" : " (headed)"}`;
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(server.origin, { waitUntil: "load" });
      userAgent = await page.evaluate(() => navigator.userAgent);
    } finally {
      await context.close();
    }
    for (const build of [caseRoundTrip, caseWrongPassphrase, caseTamper, caseRotate]) {
      const fn = async (body, arg) => {
        const context = await browser.newContext();
        try {
          const page = await context.newPage();
          await page.goto(server.origin, { waitUntil: "load" });
          return await page.evaluate(body, arg);
        } finally {
          await context.close();
        }
      };
      const result = await build(fn, "/execution/secret-vault.ts");
      cases.push(result);
      console.log(`[${result.status}] ${result.id} ${result.name}`);
    }
  } catch (error) {
    reason = String(error?.message ?? error).slice(0, 400);
    browserField = `unavailable (${reason})`;
    console.error(`[browser unavailable] ${reason}`);
    // Same case bodies against Node's WebCrypto + a memory localStorage shim.
    const nodeStorage = () => {
      const data = new Map();
      return {
        get length() { return data.size; },
        key: (index) => [...data.keys()][index] ?? null,
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => void data.set(key, String(value)),
        removeItem: (key) => void data.delete(key),
      };
    };
    const moduleUrl = pathToFileURL(path.join(DIST, "execution/secret-vault.js")).href;
    for (const build of [caseRoundTrip, caseWrongPassphrase, caseTamper, caseRotate]) {
      const prior = globalThis.localStorage;
      globalThis.localStorage = nodeStorage();
      let result;
      try {
        result = await build((body, arg) => body(arg), moduleUrl);
      } catch (caseError) {
        result = caseResult(build.name, "Node webcrypto fallback", "fail", String(caseError));
      } finally {
        if (prior === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = prior;
      }
      cases.push(result);
      console.log(`[${result.status}] ${result.id} ${result.name} (node fallback)`);
    }
  } finally {
    if (browser) await browser.close();
    await server.close();
  }

  const pass = cases.filter((entry) => entry.status === "pass").length;
  const fail = cases.length - pass;
  const output = {
    browser: browserField,
    chromium_version: chromiumVersion,
    user_agent: userAgent,
    generated_at: new Date().toISOString(),
    iterations: ITERATIONS,
    cases,
    pass,
    fail,
  };
  await writeOutput(output);
  console.log(`# browser ${browserField}`);
  console.log(`# cases ${cases.length} / pass ${pass} / fail ${fail}`);
  const done = reason === null && fail === 0;
  console.log(done ? "OA-VAULT-EVIDENCE-DONE" : "OA-VAULT-EVIDENCE-PARTIAL");
  process.exitCode = done ? 0 : 2;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
