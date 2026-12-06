/**
 * Write-side secret contract backtest (OA vault write-side, 2026-12-01).
 *
 * Contract: reports/oa-vault-write-contract-20261201.md
 *
 * Asserts, with localStorage as the oracle, that the two known secret write
 * points no longer emit plaintext:
 *
 *   W1  src/providers/settings.ts   saveSettings({ apiKey })
 *   W2  src/mcp/serverConfig.ts     McpServerConfigStore.add({ authHeader.value })
 *
 * Plus: legacy-plaintext migration/scrub, session-only lifetime (a fresh sink
 * cannot read the value back), secret deletion on remove/rename, and the sink's
 * own unit behaviour. Only FAKE placeholder credentials are used here.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_GATEWAY_BASE_URL,
  DEFAULT_MODEL_ID,
  DEFAULT_PROVIDER,
  SETTINGS_KEY,
  loadSettings,
  persistedSettings,
  saveSettings,
  type AppSettings,
  type SettingsStorage,
} from "../src/providers/settings.ts";
import {
  MCP_CONFIG_STORAGE_KEY,
  McpServerConfigStore,
  maskMcpSecret,
  type McpStorageLike,
} from "../src/mcp/serverConfig.ts";
import { SESSION_STORE_KEY, SessionStore, type SessionStorageLike } from "../src/app/sessionStore.ts";
import {
  MCP_AUTH_HEADER_KEY_PREFIX,
  MemorySecretSink,
  SETTINGS_CREDENTIAL_KEY,
  configureSecretSink,
  defaultSecretSink,
  mcpAuthHeaderSecretKey,
  payloadCarriesSecret,
  resetSecretSink,
} from "../src/execution/secret-sink.ts";

/** FAKE values only — never a real credential. */
const W1_KEY = "sk-FAKE-W1-PLACEHOLDER-NOT-A-REAL-KEY";
const W2_VALUE = "mcp-FAKE-W2-PLACEHOLDER-NOT-A-REAL-KEY";

class MemoryStorage implements SettingsStorage, McpStorageLike {
  private readonly rows = new Map<string, string>();
  getItem(key: string): string | null {
    return this.rows.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.rows.set(key, String(value));
  }
  removeItem(key: string): void {
    this.rows.delete(key);
  }
  /** Everything that is physically in "localStorage", keys and values. */
  raw(): string {
    return Array.from(this.rows.entries())
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");
  }
  keys(): string[] {
    return Array.from(this.rows.keys());
  }
}

function baseSettings(apiKey: string): AppSettings {
  return {
    provider: DEFAULT_PROVIDER,
    modelId: DEFAULT_MODEL_ID,
    baseUrl: DEFAULT_GATEWAY_BASE_URL,
    thinkingLevel: "off",
    apiKey,
  };
}

/** Fresh sink per test so session state cannot leak between cases. */
function freshSink(): MemorySecretSink {
  const sink = new MemorySecretSink();
  configureSecretSink(sink);
  return sink;
}

test("W1 settings: apiKey never reaches localStorage, same session still resolves it", () => {
  const sink = freshSink();
  const storage = new MemoryStorage();
  saveSettings(baseSettings(W1_KEY), storage, sink);

  assert.ok(!storage.raw().includes(W1_KEY), "apiKey plaintext must not be in localStorage");
  assert.ok(!storage.raw().includes("apiKey"), "the apiKey field must not even exist in the payload");
  assert.ok(storage.raw().includes(DEFAULT_PROVIDER), "non-secret fields still persist");
  assert.equal(sink.get(SETTINGS_CREDENTIAL_KEY), W1_KEY, "value lives in the session sink");

  const reloaded = loadSettings(storage, sink);
  assert.equal(reloaded.apiKey, W1_KEY, "same-session reload keeps working");
  assert.equal(reloaded.provider, DEFAULT_PROVIDER);
});

test("W1 settings: after the session sink is dropped the key is gone (memory only)", () => {
  const sink = freshSink();
  const storage = new MemoryStorage();
  saveSettings(baseSettings(W1_KEY), storage, sink);

  const afterReload = loadSettings(storage, new MemorySecretSink());
  assert.equal(afterReload.apiKey, "", "a new session has no key");
  assert.equal(afterReload.modelId, DEFAULT_MODEL_ID, "non-secret settings survive the reload");
  assert.ok(!storage.raw().includes(W1_KEY));
});

test("W1 settings: clearing the key removes it from the session sink", () => {
  const sink = freshSink();
  const storage = new MemoryStorage();
  saveSettings(baseSettings(W1_KEY), storage, sink);
  saveSettings(baseSettings(""), storage, sink);
  assert.equal(sink.get(SETTINGS_CREDENTIAL_KEY), undefined);
  assert.ok(!storage.raw().includes(W1_KEY));
});

test("W1 settings: legacy plaintext payload is migrated into the sink and scrubbed", () => {
  const sink = freshSink();
  const storage = new MemoryStorage();
  // Exactly what a pre-contract build wrote (the trace-1496 W1 line).
  storage.setItem(
    SETTINGS_KEY,
    JSON.stringify({ provider: DEFAULT_PROVIDER, modelId: DEFAULT_MODEL_ID, baseUrl: DEFAULT_GATEWAY_BASE_URL, apiKey: W1_KEY }),
  );
  assert.ok(storage.raw().includes(W1_KEY), "precondition: legacy payload carries plaintext");

  const loaded = loadSettings(storage, sink);
  assert.equal(loaded.apiKey, W1_KEY, "migration must not lose the operator's key this session");
  assert.equal(sink.get(SETTINGS_CREDENTIAL_KEY), W1_KEY);
  assert.ok(!storage.raw().includes(W1_KEY), "scrub must remove the plaintext from localStorage");
  assert.ok(!storage.raw().includes("apiKey"), "scrubbed payload has no apiKey field");

  // Idempotent: reading again changes nothing and still resolves the key.
  const again = loadSettings(storage, sink);
  assert.equal(again.apiKey, W1_KEY);
  assert.ok(!storage.raw().includes(W1_KEY));
});

test("W2 mcp configs: authHeader.value never reaches localStorage", () => {
  const sink = freshSink();
  const storage = new MemoryStorage();
  const store = new McpServerConfigStore(storage, MCP_CONFIG_STORAGE_KEY, sink);
  store.add({
    name: "Scan Server",
    url: "https://scan.example.test/mcp",
    authHeader: { name: "X-Scan-Key", value: W2_VALUE },
  });

  assert.ok(!storage.raw().includes(W2_VALUE), "auth header value plaintext must not be in localStorage");
  assert.ok(!storage.raw().includes('"value"'), "the value field must not even exist in the payload");
  assert.ok(storage.raw().includes("X-Scan-Key"), "header name metadata stays in localStorage");
  assert.equal(sink.get(mcpAuthHeaderSecretKey("scan_server", "X-Scan-Key")), W2_VALUE);

  // Same-session store instance rehydration (this is what the UI does on remount).
  const sameSession = new McpServerConfigStore(storage, MCP_CONFIG_STORAGE_KEY, sink);
  assert.equal(sameSession.get("scan_server")?.authHeader?.value, W2_VALUE);

  // A new session sees the configuration metadata but not the secret.
  const nextSession = new McpServerConfigStore(storage, MCP_CONFIG_STORAGE_KEY, new MemorySecretSink());
  const restored = nextSession.get("scan_server");
  assert.equal(restored?.name, "Scan Server");
  assert.equal(restored?.authHeader?.name, "X-Scan-Key");
  assert.equal(restored?.authHeader?.value, "", "value is not recoverable from localStorage");
});

test("W2 mcp configs: legacy plaintext record is migrated into the sink and scrubbed", () => {
  const sink = freshSink();
  const storage = new MemoryStorage();
  // Exactly what a pre-contract build wrote (the trace-1496 W2 line).
  storage.setItem(
    MCP_CONFIG_STORAGE_KEY,
    JSON.stringify([
      {
        id: "scan_server",
        name: "Scan Server",
        url: "https://scan.example.test/mcp",
        authHeader: { name: "X-Scan-Key", value: W2_VALUE },
      },
    ]),
  );
  assert.ok(storage.raw().includes(W2_VALUE), "precondition: legacy payload carries plaintext");

  const store = new McpServerConfigStore(storage, MCP_CONFIG_STORAGE_KEY, sink);
  assert.equal(store.get("scan_server")?.authHeader?.value, W2_VALUE, "migration keeps the value this session");
  assert.equal(sink.get(mcpAuthHeaderSecretKey("scan_server", "X-Scan-Key")), W2_VALUE);
  assert.ok(!storage.raw().includes(W2_VALUE), "scrub must remove the plaintext from localStorage");
  assert.ok(!storage.raw().includes('"value"'));
});

test("W2 mcp configs: removing or renaming the header drops the session secret", () => {
  const sink = freshSink();
  const storage = new MemoryStorage();
  const store = new McpServerConfigStore(storage, MCP_CONFIG_STORAGE_KEY, sink);
  store.add({
    name: "Scan Server",
    url: "https://scan.example.test/mcp",
    authHeader: { name: "X-Scan-Key", value: W2_VALUE },
  });
  const oldKey = mcpAuthHeaderSecretKey("scan_server", "X-Scan-Key");
  assert.equal(sink.get(oldKey), W2_VALUE);

  store.update("scan_server", { authHeader: { name: "X-Other-Key", value: W2_VALUE } });
  assert.equal(sink.get(oldKey), undefined, "renamed header must not leave the old secret behind");
  const newKey = mcpAuthHeaderSecretKey("scan_server", "X-Other-Key");
  assert.equal(sink.get(newKey), W2_VALUE);
  assert.ok(!storage.raw().includes(W2_VALUE));

  assert.equal(store.remove("scan_server", { confirmed: true }), true);
  assert.equal(sink.get(newKey), undefined, "deleting the server drops its secret");
  assert.ok(!storage.raw().includes(W2_VALUE));
});

test("storage scan: a full write cycle leaves no secret-class plaintext anywhere", () => {
  const sink = freshSink();
  const storage = new MemoryStorage();
  saveSettings(baseSettings(W1_KEY), storage, sink);
  const store = new McpServerConfigStore(storage, MCP_CONFIG_STORAGE_KEY, sink);
  store.add({ name: "Scan Server", url: "https://scan.example.test/mcp", authHeader: { name: "X-Scan-Key", value: W2_VALUE } });

  const raw = storage.raw();
  for (const secret of [W1_KEY, W2_VALUE]) {
    assert.ok(!raw.includes(secret), `localStorage must not contain ${secret.slice(0, 6)}… plaintext`);
  }
  assert.deepEqual(storage.keys().sort(), [MCP_CONFIG_STORAGE_KEY, SETTINGS_KEY].sort());
});

test("contract projection: persisted settings/servers are structurally secret-free", () => {
  const projected = persistedSettings(baseSettings(W1_KEY));
  assert.deepEqual(Object.keys(projected).sort(), ["baseUrl", "modelId", "provider", "thinkingLevel"]);
  assert.ok(!JSON.stringify(projected).includes(W1_KEY));
  assert.equal(payloadCarriesSecret(JSON.stringify(projected), W1_KEY), false);
  assert.equal(payloadCarriesSecret(`{"leak":"${W1_KEY}"}`, W1_KEY), true, "guard detects a regression");

  const sink = freshSink();
  const storage = new MemoryStorage();
  const store = new McpServerConfigStore(storage, MCP_CONFIG_STORAGE_KEY, sink);
  store.add({ name: "Scan Server", url: "https://scan.example.test/mcp", authHeader: { name: "X-Scan-Key", value: W2_VALUE } });
  const persisted = JSON.parse(storage.getItem(MCP_CONFIG_STORAGE_KEY) ?? "[]") as Array<Record<string, unknown>>;
  assert.equal(persisted.length, 1);
  assert.deepEqual(persisted[0].authHeader, { name: "X-Scan-Key" }, "only the header name is persisted");
});

test("secret sink: in-memory only, non-serializable, keys carry no secret", () => {
  const sink = new MemorySecretSink();
  sink.put(SETTINGS_CREDENTIAL_KEY, W1_KEY);
  assert.equal(sink.has(SETTINGS_CREDENTIAL_KEY), true);
  assert.deepEqual(sink.keys(), [SETTINGS_CREDENTIAL_KEY]);
  assert.deepEqual(JSON.parse(JSON.stringify(sink)), {}, "a stray stringify must not emit secrets");
  sink.put(SETTINGS_CREDENTIAL_KEY, "");
  assert.equal(sink.has(SETTINGS_CREDENTIAL_KEY), false, "empty value deletes");
  sink.put(mcpAuthHeaderSecretKey("scan_server", "X-Scan-Key"), W2_VALUE);
  assert.ok(!mcpAuthHeaderSecretKey("scan_server", "X-Scan-Key").includes(W2_VALUE));
  assert.ok(mcpAuthHeaderSecretKey("scan_server", "X-Scan-Key").startsWith(MCP_AUTH_HEADER_KEY_PREFIX));
  sink.clear();
  assert.deepEqual(sink.keys(), []);
  assert.throws(() => sink.put("", "x"), /non-empty/);
});

test("secret sink: configure returns a restore hook and the default stays session memory", () => {
  const previous = defaultSecretSink();
  const scoped = new MemorySecretSink();
  const restore = configureSecretSink(scoped);
  assert.equal(defaultSecretSink(), scoped);
  restore();
  assert.equal(defaultSecretSink(), previous);
  resetSecretSink();
  assert.deepEqual(defaultSecretSink().keys(), []);
});

test("mask text tells the truth about where the value lives", () => {
  assert.equal(maskMcpSecret(""), "未配置");
  const text = maskMcpSecret("saved");
  assert.ok(!/localStorage/i.test(text), "mask must not claim localStorage storage");
  assert.ok(text.includes("本次会话内存"));
});

/* ------------------------------------------------------------------------- *
 * A4 registration lane (reports/oa-a4-registration-write-20261202.md).
 *
 * The two cases below are **known-residual lock-ins**, not PASS items. They
 * pin the two write paths that still fail silently, using the pack's own
 * degraded-but-honest assertion form (§3.1 ② "若坚持「纯测试可落地」" and
 * §3.4 ②): the write IS attempted, fail-open IS preserved, and the failure IS
 * invisible. That last clause is the residual, and asserting it keeps it
 * registered.
 *
 * Why lock-in instead of "is visible": both paths need a code knife
 * (`loadSettings` has no field to carry a migration result; `SessionStore`'s
 * `commit()` returns summaries and has no `lastWriteError()`). This lane is
 * scoped to registration + regression tests, so the knife is deliberately NOT
 * landed. When it is, these cases fail loudly and get rewritten into the
 * "reported instead of swallowed" form the pack specifies — that is the point
 * of a lock-in. Assertions are throwing (`node:assert/strict`); nothing here
 * degrades a failure to a log line.
 * ------------------------------------------------------------------------- */

/**
 * Reads normally, throws `QuotaExceededError` on every write (pack §3.1 ② shape,
 * same as `ThrowingStorage` in `tests/oa_vault_failfix2.test.tsx`).
 * `MemoryStorage` above never throws, which is why W1 only covered happy paths.
 */
class ThrowingSettingsStorage implements SettingsStorage {
  private readonly rows: Map<string, string>;
  setItemCalls = 0;

  constructor(seed: Map<string, string> = new Map()) {
    this.rows = seed;
  }

  getItem(key: string): string | null {
    return this.rows.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.setItemCalls += 1;
    void key;
    void value;
    const error = new Error("QuotaExceededError");
    error.name = "QuotaExceededError";
    throw error;
  }

  /** Everything physically in storage (the pre-contract plaintext survives). */
  raw(): string {
    return Array.from(this.rows.entries())
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");
  }
}

/** Same twin, for the `SessionStore` mirror key. */
class ThrowingSessionStorage implements SessionStorageLike {
  private readonly rows: Map<string, string>;
  setItemCalls = 0;

  constructor(seed: Map<string, string> = new Map()) {
    this.rows = seed;
  }

  getItem(key: string): string | null {
    return this.rows.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.setItemCalls += 1;
    void key;
    void value;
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

function jsonlFor(text: string): string {
  return [
    JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "好的。" }] } }),
  ].join("\n");
}

/** The pre-contract payload a shipped build wrote (trace-1496 W1 line). */
function legacySettingsPayload(): string {
  return JSON.stringify({
    provider: DEFAULT_PROVIDER,
    modelId: DEFAULT_MODEL_ID,
    baseUrl: DEFAULT_GATEWAY_BASE_URL,
    apiKey: W1_KEY,
  });
}

test("A4 R-a: a failed legacy-migration rewrite stays invisible (known residual lock-in)", () => {
  const sink = freshSink();
  const storage = new ThrowingSettingsStorage(new Map([[SETTINGS_KEY, legacySettingsPayload()]]));
  assert.ok(storage.raw().includes(W1_KEY), "precondition: the legacy payload carries plaintext");

  const loaded = loadSettings(storage, sink);

  // Leg 1 — fail-open must survive any future fix, so it is asserted first.
  assert.equal(loaded.apiKey, W1_KEY, "the turn keeps running on the in-memory value");
  assert.equal(sink.get(SETTINGS_CREDENTIAL_KEY), W1_KEY, "the legacy value did move into the sink");

  // Leg 2 — the rewrite really was attempted (not "we never tried").
  assert.equal(storage.setItemCalls, 1, "the migration attempted exactly one scrubbing rewrite");

  // Leg 3a — KNOWN RESIDUAL: the plaintext is still on disk.
  assert.equal(
    storage.raw().includes(W1_KEY),
    true,
    "known residual: a failed migration leaves the pre-contract plaintext in storage",
  );
  assert.equal(
    storage.raw().includes("apiKey"),
    true,
    "known residual: the stale payload still has its apiKey field",
  );

  // Leg 3b — KNOWN RESIDUAL: and the return value has no place to report it.
  // `loadSettings` returns `AppSettings`, so there is no `migration` result to
  // read; this is the exact gap the pack's knife would close.
  assert.equal(
    (loaded as unknown as { migration?: unknown }).migration,
    undefined,
    "known residual: loadSettings exposes no migration result, so the caller cannot notice the failure",
  );

  // Reverse assertion (pack §3.1 ②): nothing may claim success either.
  assert.notEqual(
    (loaded as unknown as { migration?: { ok?: boolean } }).migration?.ok,
    true,
    "no channel exists that could pretend the migration succeeded",
  );
});

test("A4 R-d': a failed mirror write stays invisible (known residual lock-in)", () => {
  const sink = freshSink();
  sink.put(SETTINGS_CREDENTIAL_KEY, W1_KEY);
  const storage = new ThrowingSessionStorage();
  const store = new SessionStore(storage);

  const summaries = store.save({
    id: "d1",
    opencodeSessionId: "d1",
    title: "A4 R-d'",
    updatedAt: 1,
    jsonl: jsonlFor("x"),
  });

  // Leg 1 — the write was attempted.
  assert.equal(storage.setItemCalls, 1, "commit() attempted exactly one mirror write");

  // Leg 2 — fail-open: the sidebar keeps showing the record from memory.
  assert.deepEqual(summaries.map((item) => item.id), ["d1"], "in-memory state still works (fail-open)");
  assert.deepEqual(store.list().map((item) => item.id), ["d1"]);

  // Leg 3 — KNOWN RESIDUAL: nothing landed, and nothing reports it.
  assert.equal(storage.raw(), "", "known residual: no bytes reached storage");
  assert.equal(
    typeof (store as unknown as { lastWriteError?: unknown }).lastWriteError,
    "undefined",
    "known residual: SessionStore has no lastWriteError() getter (unlike session-history's WRITE_FAILED)",
  );
});

test("A4 R-d': the read-time scrub cleans the view but not the disk, and says nothing (known residual lock-in)", () => {
  const sink = freshSink();
  sink.put(SETTINGS_CREDENTIAL_KEY, W1_KEY);
  // A mirror written by a pre-F1 build: plaintext in both fields.
  const seed = new Map([
    [
      SESSION_STORE_KEY,
      JSON.stringify([
        {
          id: "legacy",
          opencodeSessionId: "legacy",
          title: `旧标题 ${W1_KEY}`,
          updatedAt: 1,
          jsonl: jsonlFor(`旧 transcript 回显 ${W1_KEY}`),
        },
      ]),
    ],
  ]);
  const storage = new ThrowingSessionStorage(seed);
  const store = new SessionStore(storage);

  const records = store.all();

  // The returned view is already clean — this half of F1 works.
  assert.equal(records.length, 1);
  assert.equal(records[0].jsonl.includes(W1_KEY), false, "the returned view is scrubbed");
  assert.equal(records[0].title.includes(W1_KEY), false, "the returned title is scrubbed");

  // The compensating rewrite was attempted and failed.
  assert.equal(storage.setItemCalls, 1, "the read-time compensation attempted its rewrite");

  // KNOWN RESIDUAL: "view clean, disk dirty" and the caller cannot tell.
  assert.equal(
    storage.raw().includes(W1_KEY),
    true,
    "known residual: the disk still holds the plaintext after the compensating rewrite failed",
  );
  assert.equal(
    typeof (store as unknown as { lastWriteError?: unknown }).lastWriteError,
    "undefined",
    "known residual: nothing on the store marks the mirror as unsaved",
  );
});
