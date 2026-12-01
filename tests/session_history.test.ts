/**
 * ⑤ session history persistence — durable save/restore/delete, capacity
 * eviction, corruption tolerance and the secret boundary.
 *
 * Every test drives the real store through an injected backend, so assertions
 * are made against the persisted bytes, not against in-memory state.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_HISTORY_RECORDS,
  REDACTED,
  SessionHistoryStore,
  createMemoryBackend,
  createSessionHistory,
  createStorageBackend,
  redactSecrets,
  resolveHistoryBackend,
  HISTORY_KEY_PREFIX,
  type HistoryBackend,
  type HistoryRecord,
} from "../src/app/session-history.ts";
import { SessionStore, ACTIVE_SESSION_KEY, SESSION_STORE_KEY } from "../src/app/sessionStore.ts";
import {
  MemorySecretSink,
  SETTINGS_CREDENTIAL_KEY,
  configureSecretSink,
  mcpAuthHeaderSecretKey,
  resetSecretSink,
} from "../src/execution/secret-sink.ts";

const jsonlFor = (id: string, texts: string[]): string =>
  [
    JSON.stringify({ type: "header", id, opencodeSessionId: id }),
    ...texts.map((text, index) =>
      JSON.stringify({
        type: "message",
        id: `${id}-m${index}`,
        parentId: null,
        timestamp: "2026-12-01T00:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text }] },
      }),
    ),
  ].join("\n");

const recordFor = (id: string, updatedAt: number, texts: string[] = [`hello ${id}`]): HistoryRecord => ({
  id,
  opencodeSessionId: id,
  title: `会话 ${id}`,
  updatedAt,
  jsonl: jsonlFor(id, texts),
});

function rawKeys(backend: HistoryBackend): Promise<string[]> {
  return backend.keys();
}

test("save → list → get round-trips the exact JSONL through the backend", async () => {
  const backend = createMemoryBackend();
  const store = new SessionHistoryStore({ backend });
  const record = recordFor("s1", 1_000, ["第一问", "第二问"]);

  const result = await store.save(record);
  assert.equal(result.stored, true);
  assert.deepEqual(result.evicted, []);

  const { records, corrupt } = await store.list();
  assert.deepEqual(corrupt, []);
  assert.equal(records.length, 1);
  assert.equal(records[0].id, "s1");
  assert.equal(records[0].jsonl, record.jsonl, "JSONL survives byte-for-byte");
  assert.equal(records[0].title, "会话 s1");

  const fetched = await store.get("s1");
  assert.equal(fetched?.jsonl, record.jsonl);
  assert.equal(await store.get("missing"), undefined);
});

test("records are stored one key per session and listed newest-first", async () => {
  const backend = createMemoryBackend();
  const store = new SessionHistoryStore({ backend });
  await store.save(recordFor("old", 100));
  await store.save(recordFor("new", 900));
  await store.save(recordFor("mid", 500));

  const keys = (await rawKeys(backend)).filter((key) => key !== "oa.history.index.v1").sort();
  assert.deepEqual(keys, [`${HISTORY_KEY_PREFIX}mid`, `${HISTORY_KEY_PREFIX}new`, `${HISTORY_KEY_PREFIX}old`]);

  const ids = (await store.list()).records.map((record) => record.id);
  assert.deepEqual(ids, ["new", "mid", "old"]);
});

test("remove drops the record and its index entry; unknown ids are a no-op", async () => {
  const backend = createMemoryBackend();
  const store = new SessionHistoryStore({ backend });
  await store.save(recordFor("keep", 200));
  await store.save(recordFor("drop", 100));

  assert.equal(await store.remove("drop"), true);
  assert.deepEqual((await store.list()).records.map((record) => record.id), ["keep"]);
  assert.equal(await store.get("drop"), undefined);
  assert.equal(await store.remove("drop"), true, "deleting a missing id does not throw");

  const keys = await rawKeys(backend);
  assert.ok(!keys.includes(`${HISTORY_KEY_PREFIX}drop`), "payload key really deleted");
});

test("a corrupt payload is quarantined, other sessions still restore", async () => {
  const backend = createMemoryBackend();
  const store = new SessionHistoryStore({ backend });
  await store.save(recordFor("good", 300));
  await store.save(recordFor("broken", 200));
  // Simulate bit-rot on one record only.
  await backend.set(`${HISTORY_KEY_PREFIX}broken`, '{"id":"broken","title":?');

  const { records, corrupt } = await store.list();
  assert.deepEqual(records.map((record) => record.id), ["good"]);
  assert.deepEqual(corrupt, ["broken"]);
  assert.equal(await backend.get(`${HISTORY_KEY_PREFIX}broken`), null, "quarantined record is cleaned up");
});

test("a corrupt index is rebuilt from record keys instead of showing an empty list", async () => {
  const backend = createMemoryBackend();
  const store = new SessionHistoryStore({ backend });
  await store.save(recordFor("a", 100));
  await store.save(recordFor("b", 200));
  await backend.set("oa.history.index.v1", "not-json{");

  const { records } = await store.list();
  assert.deepEqual(records.map((record) => record.id).sort(), ["a", "b"]);
});

test("a structurally invalid record is refused at save time", async () => {
  const store = new SessionHistoryStore({ backend: createMemoryBackend() });
  const result = await store.save({ id: "", title: "x", updatedAt: 1, opencodeSessionId: "", jsonl: "y" });
  assert.equal(result.stored, false);
  assert.equal(result.reason, "EMPTY");
  assert.deepEqual((await store.list()).records, []);
});

test("secret values never reach the persisted bytes", async () => {
  const backend = createMemoryBackend();
  const store = new SessionHistoryStore({ backend });
  const apiKey = "sk-live-9f8e7d6c5b4a3210";
  const record = recordFor("s-secret", 400, [`用这个 key 调用：${apiKey}`, "其余对话正常"]);

  const result = await store.save(record, { secrets: [apiKey] });
  assert.equal(result.stored, true);
  assert.equal(result.redacted, true);

  // Assert on the bytes the backend actually holds, not on the store's view.
  const rawPayload = await backend.get(`${HISTORY_KEY_PREFIX}s-secret`);
  assert.ok(rawPayload, "record was written");
  assert.ok(!rawPayload!.includes(apiKey), "API key is absent from persisted bytes");
  assert.ok(rawPayload!.includes(REDACTED), "redaction marker present");

  const restored = (await store.get("s-secret"))!;
  assert.ok(!restored.jsonl.includes(apiKey));
  assert.ok(restored.jsonl.includes("其余对话正常"), "non-secret transcript text is preserved");

  // Redaction also covers every record reachable through list().
  const listed = JSON.stringify((await store.list()).records);
  assert.ok(!listed.includes(apiKey));
});

test("redactSecrets ignores trivial strings and leaves clean text untouched", () => {
  assert.deepEqual(redactSecrets("no secret here", []), { text: "no secret here", redacted: false });
  assert.deepEqual(redactSecrets("token ab", ["ab"]), { text: "token ab", redacted: false });
  const two = redactSecrets("a sk-123456 b sk-abcdef", ["sk-123456", "sk-abcdef"]);
  assert.equal(two.redacted, true);
  assert.ok(!two.text.includes("sk-123456") && !two.text.includes("sk-abcdef"));
});

test("count ceiling evicts the oldest sessions and keeps the newest", async () => {
  const backend = createMemoryBackend();
  const store = new SessionHistoryStore({ backend, maxRecords: 3 });
  for (let index = 0; index < 5; index += 1) await store.save(recordFor(`s${index}`, 100 + index));

  const ids = (await store.list()).records.map((record) => record.id);
  assert.deepEqual(ids, ["s4", "s3", "s2"]);
  // Each save evicts what it overflows: the last write dropped s1 only.
  assert.deepEqual(store.evictedByLastWrite(), ["s1"]);
  assert.equal(await backend.get(`${HISTORY_KEY_PREFIX}s0`), null, "evicted payload deleted");
});

test("byte ceiling evicts oldest records but never the newest", async () => {
  const backend = createMemoryBackend();
  const store = new SessionHistoryStore({ backend, maxBytes: 900, maxRecordBytes: 100_000 });
  await store.save(recordFor("big1", 100, ["x".repeat(300)]));
  await store.save(recordFor("big2", 200, ["y".repeat(300)]));
  await store.save(recordFor("big3", 300, ["z".repeat(300)]));

  const ids = (await store.list()).records.map((record) => record.id);
  assert.ok(ids.includes("big3"), "newest survives the byte ceiling");
  assert.ok(ids.length < 3, "older records were evicted to respect maxBytes");
  assert.deepEqual(ids, ["big3"], "keeping only what fits the budget");
});

test("an oversized single snapshot is refused, not silently truncated", async () => {
  const store = new SessionHistoryStore({ backend: createMemoryBackend(), maxRecordBytes: 200 });
  const result = await store.save(recordFor("huge", 1, ["x".repeat(500)]));
  assert.equal(result.stored, false);
  assert.equal(result.reason, "TOO_LARGE");
  assert.deepEqual((await store.list()).records, []);
});

test("no backend degrades to an honest no-op, never a fake durable write", async () => {
  const store = new SessionHistoryStore();
  assert.equal(store.durable, false);
  assert.equal((await store.save(recordFor("s", 1))).reason, "BACKEND_UNAVAILABLE");
  assert.deepEqual(await store.list(), { records: [], corrupt: [] });
  assert.equal(await store.remove("s"), false);
});

test("write failures are reported, not swallowed as success", async () => {
  const backend = createMemoryBackend();
  const failing: HistoryBackend = {
    ...backend,
    async set() {
      throw new Error("quota exceeded");
    },
  };
  const store = new SessionHistoryStore({ backend: failing });
  assert.equal((await store.save(recordFor("s", 1))).reason, "WRITE_FAILED");
});

test("backend resolution prefers IndexedDB, then localStorage, then memory", () => {
  const fakeFactory = { open: () => ({}) } as unknown as IDBFactory;
  assert.equal(resolveHistoryBackend({ indexedDB: fakeFactory }).kind, "indexeddb");
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined, key: () => null, length: 0 };
  assert.equal(resolveHistoryBackend({ indexedDB: null, localStorage: storage }).kind, "localstorage");
  assert.equal(resolveHistoryBackend({ indexedDB: null, localStorage: null }).kind, "memory");
  assert.equal(createSessionHistory().kind, "memory", "Node scope has neither backend");
});

test("localStorage fallback keeps one key per session and deletes on remove", async () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
  };
  const store = new SessionHistoryStore({ backend: createStorageBackend(storage) });
  await store.save(recordFor("ls", 10));
  assert.ok(map.has(`${HISTORY_KEY_PREFIX}ls`));
  assert.equal((await store.list()).records[0].id, "ls");
  await store.remove("ls");
  assert.ok(!map.has(`${HISTORY_KEY_PREFIX}ls`));
});

/* ------------------------------ SessionStore mirror ------------------------------ */

function memorySessionStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
  };
}

test("SessionStore.remove erases one session and keeps the rest persisted", () => {
  const storage = memorySessionStorage();
  const store = new SessionStore(storage);
  store.save({ id: "a", opencodeSessionId: "a", title: "A", updatedAt: 100, jsonl: "x" });
  store.save({ id: "b", opencodeSessionId: "b", title: "B", updatedAt: 200, jsonl: "y" });

  assert.deepEqual(store.remove("a").map((item) => item.id), ["b"]);
  const persisted = JSON.parse(storage.map.get(SESSION_STORE_KEY)!) as Array<{ id: string }>;
  assert.deepEqual(persisted.map((item) => item.id), ["b"], "deletion is persisted, not just in memory");
  assert.deepEqual(store.remove("nope").map((item) => item.id), ["b"]);
});

test("SessionStore hovers to the byte ceiling instead of growing past it", () => {
  const store = new SessionStore(memorySessionStorage());
  const big = "z".repeat(2 * 1024 * 1024);
  store.save({ id: "old", opencodeSessionId: "old", title: "old", updatedAt: 1, jsonl: big });
  store.save({ id: "new", opencodeSessionId: "new", title: "new", updatedAt: 2, jsonl: big });
  const ids = store.list().map((item) => item.id);
  assert.deepEqual(ids, ["new"], "oldest record evicted to respect the 3 MiB ceiling");
});

test("SessionStore.merge hydrates IDB records, newest wins, malformed ignored", () => {
  const storage = memorySessionStorage();
  storage.map.set(
    SESSION_STORE_KEY,
    JSON.stringify([{ id: "a", opencodeSessionId: "a", title: "local", updatedAt: 100, jsonl: "local" }]),
  );
  const store = new SessionStore(storage);

  const merged = store.merge([
    { id: "a", opencodeSessionId: "a", title: "durable", updatedAt: 300, jsonl: "durable" },
    { id: "c", opencodeSessionId: "c", title: "C", updatedAt: 250, jsonl: "c" },
    // @ts-expect-error deliberately malformed record from a damaged backend
    { id: "bad", title: "no jsonl", updatedAt: 999 },
  ]);
  assert.deepEqual(merged.map((item) => item.id), ["a", "c"]);
  assert.equal(store.get("a")?.title, "durable", "newer durable copy wins over the stale mirror");
});

test("SessionStore tracks the active session id for refresh restore", () => {
  const storage = memorySessionStorage();
  const store = new SessionStore(storage);
  assert.equal(store.readActiveId(), undefined);
  store.writeActiveId("s-42");
  assert.equal(store.readActiveId(), "s-42");
  assert.equal(storage.map.get(ACTIVE_SESSION_KEY), "s-42");
  assert.equal(new SessionStore(storage).readActiveId(), "s-42", "survives a reload (new instance)");
});

test("MAX_HISTORY_RECORDS stays aligned with the UI list ceiling", () => {
  assert.equal(MAX_HISTORY_RECORDS, 30);
});

/* ------------------------- every persistence sink ------------------------- */

test("localStorage mirror never persists secret bytes (F1 sink A)", () => {
  const storage = memorySessionStorage();
  const apiKey = "sk-live-mirror-9f8e7d6c5b4a3210";
  const store = new SessionStore(storage, () => [apiKey]);
  store.save({
    id: "mirror-secret",
    opencodeSessionId: "mirror-secret",
    title: `调用 ${apiKey}`,
    updatedAt: 500,
    jsonl: jsonlFor("mirror-secret", [`用这个 key：${apiKey}`, "其余对话正常"]),
  });

  const raw = storage.map.get(SESSION_STORE_KEY)!;
  assert.ok(raw, "mirror was written");
  assert.equal(raw.includes(apiKey), false, "secretPresentInPersistedBytes:false (mirror)");
  assert.ok(raw.includes(REDACTED), "redaction marker present in mirror bytes");
  assert.ok(raw.includes("其余对话正常"), "non-secret transcript text is preserved");
});

test("structural credential shapes are scrubbed even without a whitelist entry", () => {
  const storage = memorySessionStorage();
  const unknown = "sk-unknown-shape-0123456789abcdef";
  // Empty whitelist: only the structural shape can catch this value.
  const store = new SessionStore(storage, () => []);
  store.save({
    id: "shape",
    opencodeSessionId: "shape",
    title: "shape",
    updatedAt: 550,
    jsonl: jsonlFor("shape", [`unknown=${unknown}`]),
  });
  const raw = storage.map.get(SESSION_STORE_KEY)!;
  assert.equal(raw.includes(unknown), false, "structural redaction covers an unregistered sk- value");
  assert.ok(raw.includes(REDACTED));
});

test("history localStorage fallback never persists secret bytes (F1 sink B)", async () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
  };
  const apiKey = "sk-live-fallback-9f8e7d6c5b4a3210";
  const store = new SessionHistoryStore({ backend: createStorageBackend(storage) });
  const result = await store.save(recordFor("fallback-secret", 600, [`key=${apiKey}`]), { secrets: [apiKey] });
  assert.equal(result.stored, true);
  assert.equal(result.redacted, true);

  const recordKey = `${HISTORY_KEY_PREFIX}fallback-secret`;
  const rawRecord = map.get(recordKey)!;
  const rawIndex = map.get("oa.history.index.v1")!;
  assert.equal(rawRecord.includes(apiKey), false, "secretPresentInPersistedBytes:false (history fallback)");
  assert.equal(rawIndex.includes(apiKey), false, "index bytes carry no secret");
  assert.ok(rawRecord.includes(REDACTED));
});

test("expanded whitelist covers provider key and every MCP auth header", async () => {
  const sink = new MemorySecretSink();
  const restore = configureSecretSink(sink);
  try {
    const providerKey = "sk-live-provider-9f8e7d6c5b4a3210";
    const mcpKey = "mcp-header-value-9f8e7d6c5b4a3210";
    sink.put(SETTINGS_CREDENTIAL_KEY, providerKey);
    sink.put(mcpAuthHeaderSecretKey("scan_server", "X-Scan-Key"), mcpKey);

    const storage = memorySessionStorage();
    // No explicit provider: the store's default whitelist is the live sink.
    const mirror = new SessionStore(storage);
    mirror.save({
      id: "sink",
      opencodeSessionId: "sink",
      title: "sink",
      updatedAt: 700,
      jsonl: jsonlFor("sink", [`provider=${providerKey}`, `mcp=${mcpKey}`]),
    });
    const rawMirror = storage.map.get(SESSION_STORE_KEY)!;
    assert.equal(rawMirror.includes(providerKey), false, "provider key absent from mirror bytes");
    assert.equal(rawMirror.includes(mcpKey), false, "MCP header value absent from mirror bytes");

    const backend = createMemoryBackend();
    const history = new SessionHistoryStore({ backend });
    await history.save(recordFor("sink-idb", 800, [`provider=${providerKey}`, `mcp=${mcpKey}`]));
    const rawHistory = await backend.get(`${HISTORY_KEY_PREFIX}sink-idb`);
    assert.ok(rawHistory);
    assert.equal(rawHistory!.includes(providerKey), false, "provider key absent from history bytes");
    assert.equal(rawHistory!.includes(mcpKey), false, "MCP value absent even without an explicit secrets arg");
  } finally {
    restore();
    resetSecretSink();
  }
});
