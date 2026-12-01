/**
 * F1fix2 read-only probe — asserts the secret is absent from every persisted
 * byte string. Fake values only; the script prints booleans/counts, never the
 * secret value itself.
 *
 * Usage:
 *   OUT=/tmp/oa-f1fix2-build node reports/oa-f1fix2-20261201/evidence/f1fix2_probe.mjs
 *   (OUT must be the tsc `--outDir` produced by tests/run_oa_wave3_full_suite.sh)
 */

const OUT = process.env.PROBE_OUT ?? "/tmp/oa-f1fix2-build";

const { SessionStore, SESSION_STORE_KEY } = await import(`${OUT}/src/app/sessionStore.js`);
const { SessionHistoryStore, createMemoryBackend, createStorageBackend, HISTORY_KEY_PREFIX } = await import(
  `${OUT}/src/app/session-history.js`
);
const {
  MemorySecretSink,
  configureSecretSink,
  mcpAuthHeaderSecretKey,
  SETTINGS_CREDENTIAL_KEY,
  resetSecretSink,
} = await import(`${OUT}/src/execution/secret-sink.js`);

const PROVIDER_KEY = "sk-FAKE-F1FIX2-PROVIDER-0123456789";
const MCP_KEY = "mcp-FAKE-F1FIX2-HEADER-0123456789";
const MARKER = "[REDACTED]";

const sink = new MemorySecretSink();
const restore = configureSecretSink(sink);
sink.put(SETTINGS_CREDENTIAL_KEY, PROVIDER_KEY);
sink.put(mcpAuthHeaderSecretKey("scan_server", "X-Scan-Key"), MCP_KEY);

const jsonl = [
  JSON.stringify({ type: "header", id: "s-probe", opencodeSessionId: "s-probe" }),
  JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: `key=${PROVIDER_KEY}` }] } }),
  JSON.stringify({ type: "message", message: { role: "tool", content: [{ type: "text", text: `header=${MCP_KEY}` }] } }),
].join("\n");

function report(path, key, bytes) {
  const secretPresent = bytes.includes(PROVIDER_KEY) || bytes.includes(MCP_KEY);
  const markerPresent = bytes.includes(MARKER);
  console.log(
    JSON.stringify({
      path,
      key,
      bytes: bytes.length,
      secretPresentInPersistedBytes: secretPresent,
      redactedMarkerPresent: markerPresent,
    }),
  );
  return secretPresent;
}

let dirty = false;

// PATH1 — localStorage mirror (`SessionStore.save` → oa.wave3.sessions.v1)
const mirrorMap = new Map();
const mirrorStorage = {
  getItem: (key) => mirrorMap.get(key) ?? null,
  setItem: (key, value) => void mirrorMap.set(key, value),
};
const mirror = new SessionStore(mirrorStorage);
mirror.save({
  id: "s-probe",
  opencodeSessionId: "s-probe",
  title: `title ${PROVIDER_KEY}`,
  updatedAt: 1,
  jsonl,
});
dirty = report("localStorage mirror", SESSION_STORE_KEY, mirrorMap.get(SESSION_STORE_KEY) ?? "") || dirty;

// PATH2 — durable history (IndexedDB-shaped memory backend), no explicit secrets:
// the default whitelist must be the live sink.
const idbBackend = createMemoryBackend();
const idbStore = new SessionHistoryStore({ backend: idbBackend });
await idbStore.save({
  id: "s-probe",
  opencodeSessionId: "s-probe",
  title: `title ${MCP_KEY}`,
  updatedAt: 2,
  jsonl,
});
dirty = report("history IDB", `${HISTORY_KEY_PREFIX}s-probe`, (await idbBackend.get(`${HISTORY_KEY_PREFIX}s-probe`)) ?? "") || dirty;

// PATH3 — history localStorage fallback, again without explicit secrets.
const fallbackMap = new Map();
const fallbackStorage = {
  getItem: (key) => fallbackMap.get(key) ?? null,
  setItem: (key, value) => void fallbackMap.set(key, value),
  removeItem: (key) => void fallbackMap.delete(key),
  key: (index) => [...fallbackMap.keys()][index] ?? null,
  get length() {
    return fallbackMap.size;
  },
};
const fallbackStore = new SessionHistoryStore({ backend: createStorageBackend(fallbackStorage) });
await fallbackStore.save({
  id: "s-probe",
  opencodeSessionId: "s-probe",
  title: `title ${PROVIDER_KEY}`,
  updatedAt: 3,
  jsonl,
});
dirty = report("history localStorage fallback", `${HISTORY_KEY_PREFIX}s-probe`, fallbackMap.get(`${HISTORY_KEY_PREFIX}s-probe`) ?? "") || dirty;

restore();
resetSecretSink();

console.log(`VERDICT=${dirty ? "SECRET-STILL-ON-DISK" : "NO-SECRET-IN-ANY-PERSISTED-SINK"}`);
process.exit(dirty ? 1 : 0);
