/**
 * A4 R-b / R-b2 registration backtest — MCP config write-failure visibility.
 *
 * Source of record: reports/oa-a4-registration-pack-20261202.md §3.2 (the pack
 * this file lands). Verified against the tree at the pack's own base
 * (main @ 73194537), where the two silent branches are
 * `src/mcp/serverConfig.ts:282-286` (payload refused because it still carries a
 * secret) and `:287-291` (storage write threw).
 *
 * What this file is, stated plainly: a **known-residual lock-in**, not a PASS.
 * `persist()` is `void`, `add/update/remove` return the config (or a boolean),
 * and there is no `lastWriteError()` channel, so the panel cannot tell "saved"
 * from "silently dropped". These cases assert exactly that, so that
 *
 *   (a) the residual cannot drift into "fixed by accident" without a red test
 *       forcing a re-registration, and
 *   (b) the day the pack's minimal code knife lands (a write-result field on
 *       the store), these cases fail loudly and get rewritten as the
 *       "is visible" assertions the pack specifies.
 *
 * Why a separate file (pack §3.2 ②): the older write-contract test file
 * is organised around "does the payload carry a secret"; this file is
 * organised around "is a failure reported". Two invariants, two files.
 *
 * Every assertion is throwing (`node:assert/strict`): a failure is a visible
 * error, never a swallowed `console.warn`. Only FAKE placeholders are used.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  MCP_CONFIG_STORAGE_KEY,
  McpServerConfigStore,
  type McpStorageLike,
} from "../src/mcp/serverConfig.ts";
import { MemorySecretSink, mcpAuthHeaderSecretKey } from "../src/execution/secret-sink.ts";

/** FAKE value only — never a real credential. */
const W2_VALUE = "mcp-FAKE-RB-PLACEHOLDER-NOT-A-REAL-KEY";
const SERVER_URL = "https://scan.example.test/mcp";

/**
 * Same shape as the `ThrowingStorage` helper used by the A4 write-failure tests and the
 * one the pack specifies for §3.2: reads are normal, writes throw a
 * `QuotaExceededError` and are counted.
 */
class ThrowingMcpStorage implements McpStorageLike {
  private readonly rows: Map<string, string>;
  /** How many times a write was attempted (the pack's `setItemCalls`). */
  setItemCalls = 0;

  constructor(seed: Map<string, string> = new Map()) {
    this.rows = seed;
  }

  getItem(key: string): string | null {
    return this.rows.get(key) ?? null;
  }

  setItem(_key: string, _value: string): void {
    this.setItemCalls += 1;
    const error = new Error("QuotaExceededError");
    error.name = "QuotaExceededError";
    throw error;
  }

  removeItem(key: string): void {
    this.setItemCalls += 1;
    const error = new Error("QuotaExceededError");
    error.name = "QuotaExceededError";
    void key;
    throw error;
  }

  /** Everything physically in "localStorage" (empty when every write threw). */
  raw(): string {
    return Array.from(this.rows.entries())
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");
  }
}

function freshSink(): MemorySecretSink {
  return new MemorySecretSink();
}

/* ------------------------------------------------- A4 R-b: write threw */

test("A4 R-b: an MCP config write failure stays invisible (known residual lock-in)", () => {
  const sink = freshSink();
  const storage = new ThrowingMcpStorage();
  const store = new McpServerConfigStore(storage, MCP_CONFIG_STORAGE_KEY, sink);

  const created = store.add({
    name: "Scan Server",
    url: SERVER_URL,
    authHeader: { name: "X-Scan-Key", value: W2_VALUE },
  });

  // 1. The write really was attempted (this is not "we never tried").
  assert.equal(storage.setItemCalls, 1, "the persist() write was attempted exactly once");

  // 2. Fail-open intent survives: the panel keeps working from memory.
  assert.equal(created.name, "Scan Server");
  assert.equal(store.get("scan_server")?.name, "Scan Server", "in-memory state advanced (fail-open)");
  assert.deepEqual(
    store.list().map((item) => item.id),
    ["scan_server"],
    "the store still lists the server after the failed write",
  );
  assert.equal(
    sink.get(mcpAuthHeaderSecretKey("scan_server", "X-Scan-Key")),
    W2_VALUE,
    "the secret is in the session sink, so this session keeps working",
  );

  // 3. KNOWN RESIDUAL — nothing reached the disk, and the API says nothing.
  assert.equal(storage.raw().includes("scan_server"), false, "known residual: the write never landed");
  const withResult = store as unknown as { lastWriteError?: unknown; writeState?: unknown };
  assert.equal(
    typeof withResult.lastWriteError,
    "undefined",
    "known residual: the store exposes no lastWriteError() channel, so the panel cannot tell 'saved' from 'dropped'",
  );
  assert.equal(
    typeof withResult.writeState,
    "undefined",
    "known residual: no write-state snapshot exists either",
  );

  // 4. `notify()` is the only side effect, so listeners cannot observe failure
  //    through a re-read either — pinning the pack's §3.2 ③ warning.
  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });
  store.add({ name: "Other Server", url: "https://other.example.test/mcp" });
  unsubscribe();
  assert.ok(notifications >= 1, "listeners are still notified (a re-read is the only channel they have)");
  assert.equal(
    typeof withResult.lastWriteError,
    "undefined",
    "a second failed write still leaves no error channel behind",
  );
});

/* --------------------------------- A4 R-b2: payload refused for carrying a secret */

test("A4 R-b2: a write refused for carrying a secret is dropped silently (known residual lock-in)", () => {
  const sink = freshSink();
  const storage = new ThrowingMcpStorage();
  const store = new McpServerConfigStore(storage, MCP_CONFIG_STORAGE_KEY, sink);

  // Force `payloadCarriesSecret()` true without any storage fault: the header
  // *name* is the one auth-field that is persisted, so a value equal to the
  // name puts the value into the projected payload. This is the pack's
  // "极端情形" construction — it isolates the :282-286 branch from :289-291.
  const headerName = "X-Scan-Key";
  store.add({
    name: "Collide Server",
    url: SERVER_URL,
    authHeader: { name: headerName, value: headerName },
  });

  // The refusal itself is correct and must stay correct.
  assert.equal(storage.setItemCalls, 0, "a payload that still carries a secret is never written");
  assert.equal(storage.raw(), "", "nothing reached storage at all");

  // KNOWN RESIDUAL — the refusal is silent in every observable channel.
  const withResult = store as unknown as { lastWriteError?: unknown; lastRefusal?: unknown };
  assert.equal(
    typeof withResult.lastWriteError,
    "undefined",
    "known residual: the refused write leaves no STORAGE_WRITE_FAILED/SECRET_BLOCKED code behind",
  );
  assert.equal(
    typeof withResult.lastRefusal,
    "undefined",
    "known residual: and no dedicated refusal channel either",
  );
  assert.equal(
    store.get("collide_server")?.name,
    "Collide Server",
    "known residual: the panel renders the edit as saved while nothing was persisted",
  );

  // Reverse assertion (pack §3.2 ②): on the throw path the code must be
  // readable *once the knife lands*. Today it is absent — asserted above with
  // `typeof === "undefined"`, which is the honest form of that check now.
  assert.notEqual(storage.setItemCalls, 1, "the refuse branch did not fall through to the storage write");
});
