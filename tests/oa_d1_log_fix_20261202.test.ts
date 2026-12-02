/**
 * OA D1 log + attribution fix (audit 1834 F2/F3/F4, doc-level F1/F5/F6).
 *
 * Findings under test (as-shipped 真机复验, 1834):
 *   F2  429 and 400-target paths `return` **before** `logToD1`, so a throttled or
 *       rejected request leaves **zero** rows in D1 (the interesting traffic is
 *       exactly the traffic that goes missing).
 *   F3  The Worker log writers never filled `client_hash`, so every worker-written
 *       row had `client_hash = NULL` — no IP/session attribution at all.
 *   F4  A missing `logs` table (or a failing D1 binding) was swallowed by an empty
 *       `catch`, so rows vanished with no warning and no signal.
 *   F5/F6 (doc level only) the `cf-connecting-ip` / dev-injection caveat and the
 *       "bucket key = IP" (F1) wording belong in the code, not only in a report.
 *
 * Red/green contract: every assertion below fails on `main@9ec43933` and passes
 * after the fix. Nothing here asserts a *production* fact: the D1 binding is a
 * mock, and no Cloudflare credentials are involved (see the report's
 * CANNOT-TELL section).
 *
 * Run: see `reports/oa-d1-log-fix-20261202.md` §4.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { SessionRateLimiter } from "../worker/src/ratelimit.ts";
import { handleCodeProxy } from "../worker/src/proxy.ts";
import { handleMcpProxy, type McpProxyEnv } from "../worker/src/mcp.ts";
import { d1LogFailureCount, resetD1LogDiagnostics } from "../worker/src/d1log.ts";

const WORKER = "https://worker.example";
const CLIENT_IP = "203.0.113.9";
const SESSION_LABEL = "sess-abc-123";

/** Expected `client_hash`: SHA-256(ip) first 16 hex (DESIGN.md §4). */
function expectedClientHash(ip: string): string {
  return createHash("sha256").update(ip).digest("hex").slice(0, 16);
}

interface Row {
  sql: string;
  values: unknown[];
  /** Column order parsed out of the INSERT statement, zipped with `values`. */
  columns: Record<string, unknown>;
}

function fakeD1(options: { failWith?: string; sync?: boolean } = {}) {
  const inserted: Row[] = [];
  const DB = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          const match = /INSERT\s+INTO\s+\w+\s*\(([^)]*)\)/i.exec(sql);
          const names = match ? match[1].split(",").map((s) => s.trim()) : [];
          const columns: Record<string, unknown> = {};
          names.forEach((name, index) => {
            columns[name] = values[index];
          });
          inserted.push({ sql, values, columns });
          if (options.sync) throw new Error(options.failWith ?? "sync failure");
          return {
            run: async () => {
              if (options.failWith) throw new Error(options.failWith);
              return { success: true };
            },
          };
        },
      };
    },
  };
  return { DB, inserted };
}

/** A D1 whose `run()` stays pending until the test settles it (T1/1870 V5a). */
function deferredD1() {
  const waiters: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
  let runs = 0;
  const DB = {
    prepare(_sql: string) {
      return {
        bind(..._values: unknown[]) {
          runs += 1;
          return {
            run(): Promise<unknown> {
              return new Promise((resolve, reject) => {
                waiters.push({ resolve, reject });
              });
            },
          };
        },
      };
    },
  };
  return {
    DB,
    runs: () => runs,
    pending: () => waiters.length,
    resolveAll(value: unknown = { success: true }) {
      for (const waiter of waiters.splice(0)) waiter.resolve(value);
    },
    rejectAll(error: unknown) {
      for (const waiter of waiters.splice(0)) waiter.reject(error);
    },
  };
}

/** Staged console.warn capture: unlike `captureWarns`, it does not await a body. */
function recordWarns(): { lines: Array<Record<string, any>>; restore: () => void } {
  const original = console.warn;
  const lines: Array<Record<string, any>> = [];
  console.warn = (...args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg !== "string") continue;
      try {
        lines.push(JSON.parse(arg));
      } catch {
        lines.push({ raw: arg });
      }
    }
  };
  return { lines, restore: () => { console.warn = original; } };
}

function hashLimiter(capacity = 1_000): SessionRateLimiter {
  return new SessionRateLimiter({ capacity, refillPerSecond: 0 }, () => 0);
}

/** One upstream that always answers 200; nothing here needs a real network. */
function okFetch(body = "{}") {
  return (async () =>
    new Response(body, { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

function proxyRequest(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`${WORKER}${path}`, { headers });
}

function mcpEnv(extra: Partial<McpProxyEnv> = {}): McpProxyEnv {
  return { MCP_SERVERS: JSON.stringify({ fs: "https://mcp.test/mcp" }), ...extra };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Capture console.warn JSON lines (the F4 signal) for the duration of `body`. */
async function captureWarns(body: () => Promise<void>): Promise<Array<Record<string, any>>> {
  const original = console.warn;
  const seen: Array<Record<string, any>> = [];
  console.warn = (...args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg !== "string") continue;
      try {
        seen.push(JSON.parse(arg));
      } catch {
        seen.push({ raw: arg });
      }
    }
  };
  try {
    await body();
    await flush();
  } finally {
    console.warn = original;
  }
  return seen;
}

// ---------------------------------------------------------------- F2: 429 ----

test("F2: a 429 on /api/code writes a D1 row (it used to return before logging)", async () => {
  const { DB, inserted } = fakeD1();
  const limiter = hashLimiter(1);

  const first = await handleCodeProxy(
    proxyRequest("/api/code?url=https://registry.npmjs.org/a", { "cf-connecting-ip": CLIENT_IP }),
    { DB },
    { fetchImpl: okFetch(), limiter, now: () => 0 },
  );
  assert.equal(first.status, 200, "first request is inside the burst");

  const second = await handleCodeProxy(
    proxyRequest("/api/code?url=https://registry.npmjs.org/b", { "cf-connecting-ip": CLIENT_IP }),
    { DB },
    { fetchImpl: okFetch(), limiter, now: () => 0 },
  );
  await flush();

  // S3/S4 no-regression: the *trigger condition* of the 429 is untouched.
  assert.equal(second.status, 429);
  assert.ok(Number(second.headers.get("retry-after")) >= 1, "retry-after contract unchanged");

  assert.equal(inserted.length, 2, "the throttled request must also land in D1");
  const throttled = inserted[1];
  assert.equal(throttled.columns.status, 429);
  assert.equal(throttled.columns.kind, "code_proxy");
  assert.equal(throttled.columns.route, "api/code");
  assert.match(String(throttled.columns.attrs), /RATE_LIMITED/);
  // Still attributable: the 429 row carries the same client attribution.
  assert.equal(throttled.columns.client_hash, expectedClientHash(CLIENT_IP));
});

test("F2: a 429 on /api/mcp writes a D1 row", async () => {
  const { DB, inserted } = fakeD1();
  const limiter = hashLimiter(1);
  const env = mcpEnv({ DB });
  const headers = { "content-type": "application/json", "cf-connecting-ip": CLIENT_IP };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

  const first = await handleMcpProxy(
    new Request(`${WORKER}/api/mcp/fs`, { method: "POST", headers, body }),
    env,
    { fetchImpl: okFetch('{"jsonrpc":"2.0","id":1,"result":{}}'), limiter, now: () => 0 },
  );
  assert.equal(first.status, 200);

  const second = await handleMcpProxy(
    new Request(`${WORKER}/api/mcp/fs`, { method: "POST", headers, body }),
    env,
    { fetchImpl: okFetch('{"jsonrpc":"2.0","id":1,"result":{}}'), limiter, now: () => 0 },
  );
  await flush();

  assert.equal(second.status, 429);
  assert.equal(inserted.length, 2, "the throttled MCP call must also land in D1");
  assert.equal(inserted[1].columns.status, 429);
  assert.equal(inserted[1].columns.kind, "mcp_proxy");
  assert.match(String(inserted[1].columns.attrs), /RATE_LIMITED/);
});

// -------------------------------------------------- F2: 400-target paths -----

test("F2: a 400 bad target on /api/code writes a D1 row", async () => {
  const { DB, inserted } = fakeD1();
  const res = await handleCodeProxy(
    proxyRequest(`/api/code?url=${encodeURIComponent("http://plain-http.example/x")}`, {
      "cf-connecting-ip": CLIENT_IP,
    }),
    { DB },
    { fetchImpl: okFetch(), limiter: hashLimiter(), now: () => 0 },
  );
  await flush();

  assert.equal(res.status, 400);
  assert.equal(inserted.length, 1, "a rejected target must be recorded, not dropped");
  assert.equal(inserted[0].columns.status, 400);
  assert.equal(inserted[0].columns.route, "api/code");
  assert.match(String(inserted[0].columns.attrs), /BAD_TARGET|TARGET/);
});

test("F2: a 400 bad target on /api/mcp writes a D1 row", async () => {
  const { DB, inserted } = fakeD1();
  const res = await handleMcpProxy(
    new Request(`${WORKER}/api/mcp`, { method: "POST", headers: { "content-type": "application/json" } }),
    mcpEnv({ DB }),
    { fetchImpl: okFetch(), limiter: hashLimiter(), now: () => 0 },
  );
  await flush();

  assert.equal(res.status, 400);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].columns.status, 400);
  assert.equal(inserted[0].columns.kind, "mcp_proxy");
  assert.match(String(inserted[0].columns.attrs), /MCP_BAD_TARGET/);
});

// --------------------------------------------------------- F3: attribution ---

test("F3: rows carry client_hash (IP hash, never the plaintext IP) plus the session label", async () => {
  const { DB, inserted } = fakeD1();
  const res = await handleCodeProxy(
    proxyRequest("/api/code?url=https://registry.npmjs.org/x", {
      "cf-connecting-ip": CLIENT_IP,
      "x-oa-session": SESSION_LABEL,
    }),
    { DB },
    { fetchImpl: okFetch(), limiter: hashLimiter(), now: () => 0 },
  );
  await flush();

  assert.equal(res.status, 200);
  assert.equal(inserted.length, 1);
  const row = inserted[0];
  assert.ok(row.sql.includes("client_hash"), "the INSERT must name the attribution column");
  assert.equal(row.columns.client_hash, expectedClientHash(CLIENT_IP));
  assert.match(String(row.columns.client_hash), /^[0-9a-f]{16}$/);

  // No plaintext IP anywhere in the persisted row (bucket key stays in memory).
  assert.equal(JSON.stringify(row.values).includes(CLIENT_IP), false);
  // The session stays a *label* for the log, not a bucket key.
  assert.match(String(row.columns.attrs), new RegExp(SESSION_LABEL));
});

test("F3: MCP rows carry client_hash too", async () => {
  const { DB, inserted } = fakeD1();
  await handleMcpProxy(
    new Request(`${WORKER}/api/mcp/fs`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": CLIENT_IP },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    mcpEnv({ DB }),
    { fetchImpl: okFetch('{"jsonrpc":"2.0","id":1,"result":{}}'), limiter: hashLimiter(), now: () => 0 },
  );
  await flush();

  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].columns.client_hash, expectedClientHash(CLIENT_IP));
});

// ------------------------------------------------------- F4: silent drops ---

test("F4: a missing logs table warns once per reason instead of dropping silently", async () => {
  const { DB } = fakeD1({ failWith: "D1_ERROR: no such table: logs" });
  const warns = await captureWarns(async () => {
    for (let i = 0; i < 2; i += 1) {
      const res = await handleCodeProxy(
        proxyRequest("/api/code?url=https://registry.npmjs.org/y", { "cf-connecting-ip": CLIENT_IP }),
        { DB },
        { fetchImpl: okFetch(), limiter: hashLimiter(), now: () => 0 },
      );
      // The response is never affected by logging trouble.
      assert.equal(res.status, 200);
      await flush();
    }
  });

  const failures = warns.filter((w) => w?.attrs?.code === "D1_LOG_FAILED");
  assert.equal(failures.length, 1, "one explicit warning, not one per request (no log flood)");
  assert.match(String(failures[0].attrs.reason), /no such table: logs/);
  assert.equal(failures[0].attrs.source, "code_proxy");
});

test("F4: a synchronous prepare failure still warns", async () => {
  const { DB } = fakeD1({ failWith: "D1_ERROR: no such table: logs (sync)", sync: true });
  const warns = await captureWarns(async () => {
    await handleMcpProxy(
      new Request(`${WORKER}/api/mcp/fs`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": CLIENT_IP },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      mcpEnv({ DB }),
      { fetchImpl: okFetch('{"jsonrpc":"2.0","id":1,"result":{}}'), limiter: hashLimiter(), now: () => 0 },
    );
  });
  const failures = warns.filter((w) => w?.attrs?.code === "D1_LOG_FAILED");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].attrs.source, "mcp_proxy");
});

test("F4: an absent DB binding is announced, not swallowed", async () => {
  const warns = await captureWarns(async () => {
    await handleCodeProxy(
      proxyRequest("/api/code?url=https://registry.npmjs.org/z", { "cf-connecting-ip": CLIENT_IP }),
      {},
      { fetchImpl: okFetch(), limiter: hashLimiter(), now: () => 0 },
    );
  });
  const skipped = warns.filter((w) => w?.attrs?.code === "D1_LOG_NO_DB");
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].attrs.source, "code_proxy");
});

// --------------------------- F4 settle semantics (1870 §6 / V5a) ----------
//
// 1870 V5(a): the 1856 fix's *settle* contract had no unit guard — deleting
// `settleLog()`'s waitUntil/await left the whole suite green. These two cases
// pin both halves behaviourally, with a D1 task that only settles when the test
// says so:
//   - no waitUntil slot  ⇒ the handler must await the task (no early return);
//   - a waitUntil slot   ⇒ the handler must NOT wait for the task, the task must
//                          really land in the slot, and no alert may be claimed
//                          before that slot settles.
// Either half deleted makes exactly one of them fail (see report §2 ablation).

test("F4 settle: with no waitUntil slot the response awaits the D1 task (not fire-and-forget)", async () => {
  resetD1LogDiagnostics();
  const d1 = deferredD1();
  const warns = recordWarns();
  try {
    let done = false;
    const promise = handleCodeProxy(
      proxyRequest("/api/code?url=https://registry.npmjs.org/settle-a", { "cf-connecting-ip": CLIENT_IP }),
      { DB: d1.DB },
      { fetchImpl: okFetch(), limiter: hashLimiter(), now: () => 0 },
    );
    promise.then(
      () => { done = true; },
      () => { done = true; },
    );

    for (let i = 0; i < 5 && d1.runs() === 0; i += 1) await flush();
    assert.equal(d1.runs(), 1, "the handler reached the D1 write");
    assert.equal(d1.pending(), 1, "the fake D1 write is still unsettled");
    // Deleted `await task` ⇒ the handler resolves here, before the write settles.
    assert.equal(done, false, "no settle slot ⇒ the handler must not resolve before the write settles");
    assert.equal(
      warns.lines.filter((w) => w?.attrs?.code === "D1_LOG_FAILED").length,
      0,
      "no settlement ⇒ no 'already warned' claim",
    );

    d1.rejectAll(new Error("D1_ERROR: no such table: logs (settle-a)"));
    const res = await promise;
    await flush();

    assert.equal(res.status, 200, "logging trouble never changes the response");
    const failures = warns.lines.filter((w) => w?.attrs?.code === "D1_LOG_FAILED");
    assert.equal(failures.length, 1, "once the awaited task settles, the failure is announced once");
    assert.match(String(failures[0].attrs.reason), /settle-a/);
    assert.equal(d1LogFailureCount(), 1);
  } finally {
    warns.restore();
    resetD1LogDiagnostics();
  }
});

test("F4 settle: a waitUntil slot takes the task off the response path and no alert is claimed before it settles", async () => {
  resetD1LogDiagnostics();
  const d1 = deferredD1();
  const warns = recordWarns();
  const slot: Array<Promise<unknown>> = [];
  try {
    const raced = await Promise.race([
      handleCodeProxy(
        proxyRequest("/api/code?url=https://registry.npmjs.org/settle-b", { "cf-connecting-ip": CLIENT_IP }),
        { DB: d1.DB },
        {
          fetchImpl: okFetch(),
          limiter: hashLimiter(),
          now: () => 0,
          // Takes the task but never settles it: the sloppiest legal runtime slot.
          waitUntil: (task) => slot.push(task),
        },
      ),
      new Promise<"TIMEOUT">((resolve) => setTimeout(() => resolve("TIMEOUT"), 100)),
    ]);

    // Deleted waitUntil branch but kept `await` ⇒ this is "TIMEOUT".
    assert.notEqual(raced, "TIMEOUT", "with a waitUntil slot the response must not wait for the write");
    assert.equal((raced as Response).status, 200);
    assert.equal(d1.runs(), 1);
    assert.ok(slot.length >= 1, "the log task must really be handed to the runtime slot");
    assert.equal(d1.pending(), 1, "the write is still unsettled at this point");
    assert.equal(
      warns.lines.filter((w) => w?.attrs?.code === "D1_LOG_FAILED").length,
      0,
      "an unsettled slot is not an alert: do not claim one early",
    );
    assert.equal(d1LogFailureCount(), 0, "no failure may be counted before a slot settles the task");

    d1.rejectAll(new Error("D1_ERROR: no such table: logs (settle-b)"));
    await Promise.all(slot); // the runtime draining its slot — the test's `ctx.waitUntil`
    await flush();

    const failures = warns.lines.filter((w) => w?.attrs?.code === "D1_LOG_FAILED");
    assert.equal(failures.length, 1, "a settled failing task is announced exactly once");
    assert.match(String(failures[0].attrs.reason), /settle-b/);
    assert.equal(d1LogFailureCount(), 1);
  } finally {
    warns.restore();
    resetD1LogDiagnostics();
  }
});

// ------------------------------------- F1/F5/F6: code-level caveats (docs) ---

/** Read a worker source file from both layouts (repo `.ts`, compiled `.js`). */
function readWorkerSource(name: string): string {
  const compiled = fileURLToPath(new URL(`../worker/src/${name}`, import.meta.url));
  for (const candidate of [compiled, compiled.replace(/\.ts$/, ".js")]) {
    try {
      return readFileSync(candidate, "utf8");
    } catch {
      // try next layout
    }
  }
  throw new Error(`worker source not found: ${name}`);
}

test("F5/F6: ratelimit.ts documents the dev caveat (injected cfip is client-overridable)", () => {
  const source = readWorkerSource("ratelimit.ts");
  assert.match(source, /dev/i, "the dev caveat must be present");
  assert.match(source, /miniflare|wrangler dev/i, "the dev runtime is named");
  assert.match(source, /CANNOT-TELL/, "production attribution limit stays explicit");
});

test("F1: ratelimit.ts states the bucket key口径 as IP (session is only a label)", () => {
  const source = readWorkerSource("ratelimit.ts");
  assert.match(source, /bucket key = (the )?(client )?IP/i, "F1 wording: bucket key = IP");
});

test("F6: client_hash derivation is documented as irreversible + dev-forgeable", () => {
  const source = readWorkerSource("d1log.ts");
  assert.match(source, /SHA-256/i);
  assert.match(source, /CANNOT-TELL/);
});
