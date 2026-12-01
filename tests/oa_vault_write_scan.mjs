/**
 * localStorage plaintext scan for the vault write-side contract.
 *
 * Drives the two known secret write points with FAKE placeholder secrets and
 * then scans every localStorage key/value for those placeholders:
 *
 *   W1  src/providers/settings.ts   saveSettings({ apiKey })
 *   W2  src/mcp/serverConfig.ts     McpServerConfigStore.add({ authHeader.value })
 *
 * Usage: node tests/oa_vault_write_scan.mjs <compiled-src-out-dir>
 * (the out dir is a tsc --outDir build of `src/`, JSON fixtures copied in).
 *
 * Exit code 0 = both write points are clean; 1 = plaintext found (regression).
 * No real credential is used anywhere in this file.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const OUT = process.argv[2];
if (!OUT) {
  console.error("usage: node tests/oa_vault_write_scan.mjs <compiled-src-out-dir>");
  process.exit(2);
}

const W1_TOKEN = "sk-FAKE-W1-PLACEHOLDER-NOT-A-REAL-KEY";
const W2_TOKEN = "mcp-FAKE-W2-PLACEHOLDER-NOT-A-REAL-KEY";

class MemoryStorage {
  constructor() {
    this.rows = new Map();
  }
  getItem(key) {
    return this.rows.has(key) ? this.rows.get(key) : null;
  }
  setItem(key, value) {
    this.rows.set(key, String(value));
  }
  removeItem(key) {
    this.rows.delete(key);
  }
  clear() {
    this.rows.clear();
  }
  key(index) {
    return Array.from(this.rows.keys())[index] ?? null;
  }
  get length() {
    return this.rows.size;
  }
  entries() {
    return Array.from(this.rows.entries());
  }
}

const storage = new MemoryStorage();
Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });

const settingsMod = await import(pathToFileURL(join(OUT, "src/providers/settings.js")).href);
const mcpMod = await import(pathToFileURL(join(OUT, "src/mcp/serverConfig.js")).href);

settingsMod.saveSettings({
  provider: settingsMod.DEFAULT_PROVIDER,
  modelId: settingsMod.DEFAULT_MODEL_ID,
  baseUrl: settingsMod.DEFAULT_GATEWAY_BASE_URL,
  apiKey: W1_TOKEN,
});

const store = new mcpMod.McpServerConfigStore(storage);
store.add({
  name: "Scan Server",
  url: "https://scan.example.test/mcp",
  authHeader: { name: "X-Scan-Key", value: W2_TOKEN },
});

const entries = storage.entries().map(([key, value]) => ({ key, value }));
const w1 = entries.filter((row) => row.value.includes(W1_TOKEN)).map((row) => row.key);
const w2 = entries.filter((row) => row.value.includes(W2_TOKEN)).map((row) => row.key);
const clean = w1.length === 0 && w2.length === 0;

const lines = [];
lines.push(`scan build: ${OUT}`);
lines.push(`storage entries (${entries.length}):`);
for (const row of entries) lines.push(`  ${row.key} = ${row.value}`);
lines.push(`W1 (settings apiKey) plaintext localStorage keys: ${JSON.stringify(w1)}`);
lines.push(`W2 (mcp authHeader.value) plaintext localStorage keys: ${JSON.stringify(w2)}`);
lines.push(`result: ${clean ? "CLEAN — no secret-class plaintext in localStorage" : "PLAINTEXT FOUND"}`);
console.log(lines.join("\n"));
process.exit(clean ? 0 : 1);
