/**
 * A4 R-b option B — "write failures are visible" gate (new file, 2026-12-02).
 *
 * Source of record: reports/oa-a4-decisionpack-20261202.md §3.2 option B and
 * reports/oa-a4-registration-pack-20261202.md §2 (R-a / R-b / R-b2 / R-d′).
 * The decision was R-b = B (visible write failure) + ③ = A (keep the 128-value
 * cap and the CREDENTIAL_SHAPES domains untouched).
 *
 * What this file asserts, per disposal item:
 *   - a failed write is REFUSED/reported (never a fake success),
 *   - the machine code is correct and the wording is generic (no secret, no
 *     path, no user value echoed back),
 *   - no half-write is left behind (storage bytes unchanged / empty),
 *   - the success path stays byte-identical and clears the error (no stale
 *     alarm), and retry works once storage recovers,
 *   - no network request is made by any of these paths.
 *
 * These are GREEN assertions (the code knife landed in this lane). The older
 * known-residual lock-in files are intentionally left untouched by this lane
 * (the task bans editing existing test files); they still pass because the new
 * channels are additive and named differently — see the lane report.
 *
 * Only FAKE placeholders are used. No real credential appears anywhere.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  MCP_CONFIG_STORAGE_KEY,
  MCP_SECRET_BLOCKED_MESSAGE,
  MCP_WRITE_FAILED_MESSAGE,
  McpServerConfigStore,
  type McpStorageLike,
} from "../src/mcp/serverConfig.ts";
import {
  ACTIVE_SESSION_KEY,
  SESSION_MIRROR_WRITE_FAILED_MESSAGE,
  SESSION_STORE_KEY,
  SessionStore,
  type SessionStorageLike,
} from "../src/app/sessionStore.ts";
import { createStorageBackend, SessionHistoryStore } from "../src/app/session-history.ts";
import {
  SETTINGS_KEY,
  loadSettings,
  type SettingsStorage,
  type SettingsMigrationResult,
} from "../src/providers/settings.ts";
import { MemorySecretSink, SETTINGS_CREDENTIAL_KEY } from "../src/execution/secret-sink.ts";
import { McpServerConfig } from "../src/ui/McpServerConfig.tsx";
import type { McpUiRegistryApi, McpWriteState } from "../src/mcp/serverConfig.ts";

/** FAKE values only — never real credentials. */
const FAKE_MCP_SECRET = "mcp-FAKE-A4-WRITEFAIL-PLACEHOLDER";
const FAKE_SETTINGS_KEY = "sk-FAKE-A4-WRITEFAIL-PLACEHOLDER-0001";
const MCP_URL = "https://scan.example.test/mcp";

/* ------------------------------------------------------------------ storage */

/** Reads work, writes throw `QuotaExceededError`, both counted. */
class ThrowingStorage implements McpStorageLike, SessionStorageLike, SettingsStorage {
  readonly rows: Map<string, string>;
  setItemCalls = 0;
  /** Flip to false to simulate the operator freeing quota / leaving private mode. */
  throwing = true;

  constructor(seed: Map<string, string> = new Map()) {
    this.rows = seed;
  }

  getItem(key: string): string | null {
    return this.rows.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.setItemCalls += 1;
    if (!this.throwing) {
      this.rows.set(key, value);
      return;
    }
    const error = new Error("QuotaExceededError");
    error.name = "QuotaExceededError";
    throw error;
  }

  removeItem(key: string): void {
    this.setItemCalls += 1;
    if (!this.throwing) {
      this.rows.delete(key);
      return;
    }
    const error = new Error("QuotaExceededError");
    error.name = "QuotaExceededError";
    throw error;
  }

  raw(): string {
    return Array.from(this.rows.entries())
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");
  }
}

/** Counts every network attempt; these write paths must make zero. */
function withNetworkSpy<T>(fn: () => T): { result: T; calls: number } {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (..._args: unknown[]) => {
    calls += 1;
    throw new Error("network must not be reached by a storage write path");
  };
  try {
    return { result: fn(), calls };
  } finally {
    globalThis.fetch = original;
  }
}

/* --------------------------------------------------------------- R-b (MCP) */

test("A4 R-b: an MCP config write failure is refused visibly, with no half-write and no network", () => {
  const storage = new ThrowingStorage();
  const sink = new MemorySecretSink();
  const store = new McpServerConfigStore(storage, MCP_CONFIG_STORAGE_KEY, sink);

  const spied = withNetworkSpy(() =>
    store.add({ name: "Scan Server", url: MCP_URL, authHeader: { name: "X-Scan-Key", value: FAKE_MCP_SECRET } }),
  );
  assert.equal(spied.calls, 0, "a config write must not produce any network request");
  assert.equal(storage.setItemCalls, 1, "the write was attempted exactly once (not silently skipped)");

  // Visible failure with a stable machine code and a generic message.
  const state = store.getWriteState();
  assert.equal(state?.code, "STORAGE_WRITE_FAILED", "the failure is surfaced with a machine code");
  assert.equal(state?.message, MCP_WRITE_FAILED_MESSAGE, "the wording is the generic contract message");
  assert.equal(state?.message.includes(FAKE_MCP_SECRET), false, "the message never echoes the secret value");
  assert.equal(state?.message.includes(MCP_URL), false, "the message never echoes the configured URL");

  // Fail-open kept (the panel must keep working) …
  assert.equal(spied.result.name, "Scan Server");
  assert.deepEqual(store.list().map((item) => item.id), ["scan_server"]);

  // … but nothing half-written reached the disk.
  assert.equal(storage.raw().includes("scan_server"), false, "no partial payload is left behind");

  // Retry succeeds once storage recovers and clears the alarm.
  storage.throwing = false;
  assert.equal(store.retryWrite(), true, "retry lands after storage recovers");
  assert.equal(store.getWriteState(), undefined, "success clears the error (no stale alarm)");
  assert.equal(storage.raw().includes("scan_server"), true, "the retried write is the persisted payload");
});

test("A4 R-b: a successful MCP write leaves no error state behind (no fake alarm)", () => {
  const storage = new ThrowingStorage();
  const store = new McpServerConfigStore(storage, MCP_CONFIG_STORAGE_KEY, new MemorySecretSink());
  store.add({ name: "First", url: MCP_URL });
  assert.equal(store.getWriteState()?.code, "STORAGE_WRITE_FAILED", "precondition: the first write failed");

  storage.throwing = false;
  store.add({ name: "Second", url: "https://second.example.test/mcp" });
  assert.equal(store.getWriteState(), undefined, "a later successful write must not leave the old alarm");
});

test("A4 R-b2: a secret-carrying MCP payload is refused visibly and never written", () => {
  const storage = new ThrowingStorage();
  const store = new McpServerConfigStore(storage, MCP_CONFIG_STORAGE_KEY, new MemorySecretSink());
  const headerName = "X-Scan-Key";

  // The persisted projection carries the header *name*; making the value equal
  // to the name forces `payloadCarriesSecret()` true without a storage fault.
  const spied = withNetworkSpy(() =>
    store.add({ name: "Collide Server", url: MCP_URL, authHeader: { name: headerName, value: headerName } }),
  );
  assert.equal(spied.calls, 0);
  assert.equal(storage.setItemCalls, 0, "a refused payload is never handed to storage");
  assert.equal(storage.raw(), "", "nothing reached storage at all");

  const state = store.getWriteState();
  assert.equal(state?.code, "SECRET_BLOCKED", "the refusal is surfaced with its own code");
  assert.equal(state?.message, MCP_SECRET_BLOCKED_MESSAGE);
  assert.equal(state?.message.includes(headerName), false, "the refusal text never hints at the matched value");

  // The refusal is not retryable: retrying must keep the same verdict, not
  // loop-fail repeatedly. (The UI omits the retry button for this code.)
  assert.equal(store.retryWrite(), false, "a SECRET_BLOCKED payload stays refused on retry");
  assert.equal(store.getWriteState()?.code, "SECRET_BLOCKED");
});

test("A4 R-b/R-b2 UI: the panel renders the write error with its code and a retry only when retryable", () => {
  const base = {
    subscribe: () => () => undefined,
    getSnapshot: () => 1,
    getConfigs: () => [],
    getStatus: () => ({ state: "idle" as const }),
    addConfig: (input: never) => input,
    updateConfig: () => ({ id: "x", name: "x", url: MCP_URL }),
    removeConfig: () => false,
    testConnection: async () => ({ state: "idle" as const }),
    uiTools: () => [],
    callTool: async () => ({ ok: false, text: "", truncated: false }),
  };

  const failed: McpWriteState = { code: "STORAGE_WRITE_FAILED", message: MCP_WRITE_FAILED_MESSAGE, at: 1 };
  const retryable = renderToStaticMarkup(
    createElement(McpServerConfig, {
      registry: {
        ...base,
        getWriteState: () => failed,
        retryWriteConfig: () => true,
      } as unknown as McpUiRegistryApi,
    }),
  );
  assert.match(retryable, /data-testid="mcp-config-write-error"/, "the write error is rendered");
  assert.match(retryable, /data-code="STORAGE_WRITE_FAILED"/, "the machine code is exposed for tests/telemetry");
  assert.match(retryable, /role="alert"/, "it is announced as an alert");
  assert.match(retryable, /data-testid="mcp-config-write-retry"/, "a retry affordance is offered");

  const blocked = renderToStaticMarkup(
    createElement(McpServerConfig, {
      registry: { ...base, getWriteState: () => ({ code: "SECRET_BLOCKED", message: MCP_SECRET_BLOCKED_MESSAGE, at: 1 }) } as unknown as McpUiRegistryApi,
    }),
  );
  assert.match(blocked, /data-code="SECRET_BLOCKED"/);
  assert.doesNotMatch(blocked, /mcp-config-write-retry/, "a non-retryable refusal must not offer a retry button");

  const healthy = renderToStaticMarkup(
    createElement(McpServerConfig, { registry: base as unknown as McpUiRegistryApi }),
  );
  assert.doesNotMatch(healthy, /mcp-config-write-error/, "no error banner on the happy path");
});

/* --------------------------------------------------------- R-a (settings) */

test("A4 R-a: a failed legacy-plaintext migration is reported, fail-open, with no half-write", () => {
  const payload = JSON.stringify({
    provider: "openai",
    modelId: "gpt-4o-mini",
    baseUrl: "https://api.example.test/v1",
    apiKey: FAKE_SETTINGS_KEY,
  });
  const storage = new ThrowingStorage(new Map([[SETTINGS_KEY, payload]]));
  const sink = new MemorySecretSink();
  const reports: SettingsMigrationResult[] = [];

  const spied = withNetworkSpy(() =>
    loadSettings(storage, sink, { onMigration: (result) => reports.push(result) }),
  );
  assert.equal(spied.calls, 0, "settings migration must not produce a network request");

  // Fail-open: the turn keeps running on the in-memory value.
  assert.equal(spied.result.apiKey, FAKE_SETTINGS_KEY);
  assert.equal(sink.get(SETTINGS_CREDENTIAL_KEY), FAKE_SETTINGS_KEY);

  // Visible failure with a stable code (the sibling `saveSettings` vocabulary).
  assert.deepEqual(reports, [{ ok: false, code: "STORAGE_WRITE_FAILED" }]);
  assert.equal(storage.setItemCalls, 1, "the rewrite was attempted, not skipped");

  // No half-write: the disk is unchanged (still the old payload, still plaintext),
  // and the failure was reported instead of pretending it was scrubbed.
  assert.equal(storage.raw().includes(FAKE_SETTINGS_KEY), true, "the old bytes are untouched, not partially rewritten");

  // The legacy lock-in case asserts `loaded.migration === undefined`; the
  // report channel is deliberately an out-parameter, so the return shape stays
  // exactly `AppSettings` (no field added).
  assert.equal(Object.prototype.hasOwnProperty.call(spied.result, "migration"), false);
});

test("A4 R-a: a successful migration reports ok and scrubs the stored payload", () => {
  const payload = JSON.stringify({
    provider: "openai",
    modelId: "gpt-4o-mini",
    baseUrl: "https://api.example.test/v1",
    apiKey: FAKE_SETTINGS_KEY,
  });
  const storage = new ThrowingStorage(new Map([[SETTINGS_KEY, payload]]));
  storage.throwing = false;
  const sink = new MemorySecretSink();
  const reports: SettingsMigrationResult[] = [];

  const loaded = loadSettings(storage, sink, { onMigration: (result) => reports.push(result) });
  assert.deepEqual(reports, [{ ok: true }]);
  assert.equal(loaded.apiKey, FAKE_SETTINGS_KEY, "success path keeps the same in-memory value");
  assert.equal(storage.raw().includes(FAKE_SETTINGS_KEY), false, "the plaintext is gone from disk");
  assert.equal(storage.setItemCalls, 1, "exactly one rewrite (byte-identical success behaviour)");
});

/* ------------------------------------------------------- R-d′ (sessionStore) */

test("A4 R-d′: a failed session mirror write is reported, fail-open, with no half-write", () => {
  const storage = new ThrowingStorage();
  const store = new SessionStore(storage);

  const summaries = store.save({
    id: "d1",
    opencodeSessionId: "d1",
    title: "A4 R-d'",
    updatedAt: 1,
    jsonl: '{"type":"text","text":"x"}\n',
  });

  assert.equal(storage.setItemCalls, 1, "commit() attempted exactly one mirror write");
  const state = store.getWriteState();
  assert.equal(state?.code, "STORAGE_WRITE_FAILED");
  assert.equal(state?.scope, "save");
  assert.equal(state?.message, SESSION_MIRROR_WRITE_FAILED_MESSAGE);
  assert.equal(state?.message.includes("d1"), false, "the notice never echoes session content/ids");

  // Fail-open …
  assert.deepEqual(summaries.map((item) => item.id), ["d1"], "the sidebar still shows the in-memory record");
  // … but no half-write.
  assert.equal(storage.raw(), "", "no partial mirror payload is left behind");

  // Retry lands once storage recovers, then the alarm clears.
  storage.throwing = false;
  assert.equal(store.retryMirrorWrite(), true);
  assert.equal(store.getWriteState(), undefined, "success clears the error");
  assert.equal(storage.raw().includes(SESSION_STORE_KEY), true);
});

test("A4 R-d′: losing the active-session pointer is reported (scope active-id)", () => {
  const storage = new ThrowingStorage();
  const store = new SessionStore(storage);
  store.writeActiveId("d9");
  const state = store.getWriteState();
  assert.equal(state?.code, "STORAGE_WRITE_FAILED");
  assert.equal(state?.scope, "active-id");
  assert.equal(storage.raw(), "");
});

test("A4 R-d′: a failed read-time scrub rewrite is reported instead of silently claiming the disk is clean", () => {
  const sink = new MemorySecretSink();
  sink.put(SETTINGS_CREDENTIAL_KEY, FAKE_SETTINGS_KEY);
  const seed = new Map([
    [
      SESSION_STORE_KEY,
      JSON.stringify([
        {
          id: "legacy",
          opencodeSessionId: "legacy",
          title: `旧标题 ${FAKE_SETTINGS_KEY}`,
          updatedAt: 1,
          jsonl: '{"type":"text","text":"' + FAKE_SETTINGS_KEY + '"}\n',
        },
      ]),
    ],
  ]);
  const storage = new ThrowingStorage(seed);
  const store = new SessionStore(storage, () => [FAKE_SETTINGS_KEY]);

  const all = store.all();
  // The view is scrubbed regardless (existing R-d behaviour must not regress).
  assert.equal(JSON.stringify(all).includes(FAKE_SETTINGS_KEY), false, "the returned view is clean");
  // The failed compensating rewrite is visible, and the disk still holds plaintext.
  assert.equal(store.getWriteState()?.scope, "read-scrub");
  assert.equal(storage.raw().includes(FAKE_SETTINGS_KEY), true, "the disk copy is honestly reported as still stale");
});

test("A4 R-d′: a successful mirror write clears any previous failure", () => {
  const storage = new ThrowingStorage();
  const store = new SessionStore(storage);
  store.writeActiveId("d1");
  assert.equal(store.getWriteState()?.scope, "active-id");

  storage.throwing = false;
  store.save({ id: "d1", opencodeSessionId: "d1", title: "t", updatedAt: 1, jsonl: "{}\n" });
  assert.equal(store.getWriteState(), undefined, "a later save clears the stale alarm");
});

/* ------------------------------- session-history.ts:116 review (no change) */

test("A4 session-history:116 review: the fallback adapter propagates, save() reports WRITE_FAILED visibly", async () => {
  // `createStorageBackend().set` does not swallow; the throw reaches `save()`,
  // which returns a visible result. This pins the review conclusion: the line
  // is a propagation point, not a silent write path.
  const storage = new ThrowingStorage();
  const history = new SessionHistoryStore({ backend: createStorageBackend(storage) });
  const result = await history.save({ id: "h1", opencodeSessionId: "h1", title: "t", updatedAt: 1, jsonl: "{}\n" });
  assert.equal(result.stored, false);
  assert.equal(result.reason, "WRITE_FAILED");
  assert.equal(storage.raw(), "", "nothing half-written");
});
