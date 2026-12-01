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
  assert.deepEqual(Object.keys(projected).sort(), ["baseUrl", "modelId", "provider"]);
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
