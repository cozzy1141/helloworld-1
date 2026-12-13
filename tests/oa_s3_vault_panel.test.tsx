/**
 * S3-B read-only vault/snapshot panel backtest.
 *
 * Covers the four required faces of `src/ui/SnapshotStoragePanel.tsx`:
 *   1. record list + metadata detail (id / captured-at / size / status),
 *   2. explicit empty state,
 *   3. explicit error state (code visible, never a silent blank panel),
 *   4. locked vault state (no read of the ciphertext envelope pre-unlock),
 * plus the #203 redaction assertion: no passphrase and no ciphertext bytes in
 * the rendered output, and the mount in the Wave 3 shell (SSR).
 *
 * Read-only by construction: the fake/staging storages below are only ever read
 * by the panel; the single `setItem` that seeds data goes through the pinned
 * `saveSnapshotAsync` of the storage module itself, not through the panel.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  SNAPSHOT_STORAGE_KEY,
  takeCapabilitySnapshot,
} from "../src/execution/capability-snapshot.ts";
import {
  createVaultSnapshotStorage,
  loadSnapshotAsync,
  saveSnapshotAsync,
  SnapshotStorageError,
  type AsyncSnapshotStorage,
} from "../src/execution/snapshot-storage-async.ts";
import { ENVELOPE_VERSION } from "../src/execution/secret-vault.ts";
import {
  SnapshotVaultPanelView,
  initialSnapshotPanelModel,
  loadSnapshotVaultPanelModel,
  storageBackend,
  type SnapshotVaultPanelModel,
} from "../src/ui/SnapshotStoragePanel.tsx";
import { Wave3App, createWave3Services } from "../src/app/wave3-app.tsx";

const PASSPHRASE = "s3-panel-test-passphrase-do-not-render";
const FIXED_TIME = 1_767_225_600_000; // 2026-01-01T00:00:00Z

function snapshotFixture() {
  return takeCapabilitySnapshot({
    clock: () => FIXED_TIME,
    health: {
      hostVersion: "host-9.9.9",
      capabilities: {
        "pyodide.python": { status: "available", version: "0.26.0" },
        "webcontainer.node": { status: "degraded", reasonCode: "CAPABILITY_DEGRADED" },
      },
    },
  });
}

/** Async KV fake: counts reads so "no read while locked" is provable. */
class CountingKv implements AsyncSnapshotStorage {
  readonly rows = new Map<string, string>();
  reads = 0;
  writes = 0;
  constructor(readonly kind?: string) {}
  async getItem(key: string): Promise<string | null> {
    this.reads += 1;
    return this.rows.get(key) ?? null;
  }
  async setItem(key: string, value: string): Promise<void> {
    this.writes += 1;
    this.rows.set(key, value);
  }
  async removeItem(key: string): Promise<void> {
    this.rows.delete(key);
  }
  payload(): string {
    return Array.from(this.rows.values()).join("\n");
  }
}

/** Adapter whose read fails: the panel must show the code, never a blank. */
class FailingKv implements AsyncSnapshotStorage {
  constructor(
    readonly kind: string | undefined,
    private readonly failure: unknown,
  ) {}
  async getItem(): Promise<string | null> {
    throw this.failure;
  }
  async setItem(): Promise<void> {
    throw new Error("panel must never write");
  }
}

function render(model: SnapshotVaultPanelModel): string {
  return renderToStaticMarkup(createElement(SnapshotVaultPanelView, { model }));
}

/* ------------------------------------------------------------- ready / list */

test("ready: list row carries id/time/size/status and the detail is metadata only", async () => {
  const kv = new CountingKv("indexeddb");
  const fixture = snapshotFixture();
  kv.rows.set(SNAPSHOT_STORAGE_KEY, JSON.stringify(fixture));

  const model = await loadSnapshotVaultPanelModel({ storage: kv });

  assert.equal(model.phase, "ready");
  assert.equal(model.records.length, 1);
  const record = model.records[0];
  assert.equal(record.id, SNAPSHOT_STORAGE_KEY);
  assert.equal(record.capturedAt, FIXED_TIME);
  assert.equal(record.capturedAtIso, "2026-01-01T00:00:00.000Z");
  assert.equal(record.sizeBytes, new TextEncoder().encode(JSON.stringify(fixture)).byteLength);
  assert.ok(record.sizeBytes > 0);
  assert.equal(record.status, "degraded"); // one degraded entry present
  assert.match(record.statusLabel, /可用 1 · 降级 1 · 不支持 4/);
  assert.equal(record.schemaVersion, fixture.schemaVersion);
  assert.equal(record.hostContractVersion, fixture.hostContractVersion);
  assert.equal(record.hostVersion, "host-9.9.9");
  assert.equal(record.capabilities, 6);
  assert.deepEqual(model.selected, record);

  const html = render(model);
  assert.match(html, /data-testid="snapshot-vault-panel" data-phase="ready"/);
  assert.ok(html.includes(SNAPSHOT_STORAGE_KEY), "snapshot id missing from list");
  assert.ok(html.includes("2026-01-01T00:00:00.000Z"), "captured-at missing");
  assert.ok(html.includes(record.sizeLabel), "size missing");
  assert.ok(html.includes("可用 1 · 降级 1 · 不支持 4"), "status summary missing");
  assert.ok(html.includes('data-testid="snapshot-detail"'), "metadata detail missing");
  assert.ok(html.includes("host-9.9.9"), "host version missing from detail");
  assert.ok(html.includes("6 项"), "capability count missing");
  // Backend + encryption posture are stated, not inferred by the reader.
  assert.ok(html.includes("IndexedDB KV"), "backend label missing");
  assert.ok(html.includes("未加密：快照 JSON 明文写入 KV（无信封）"), "plaintext KV posture missing");
  assert.equal(model.storage.encryption, "none");
  assert.equal(model.storage.locked, false);
  assert.ok(html.includes("OA_SECRET_SOURCE（默认 vault"), "vault credential default not stated");
  // Reverse guard: `env` is the explicit one-version rollback, never the default.
  // The env-rollback copy says "回滚态"/"env 源"; it must never read as a default.
  assert.ok(
    !html.includes("OA_SECRET_SOURCE=env（默认"),
    "stale env-default copy must not come back",
  );
  // The detail is metadata only: no snapshot payload is dumped into the DOM.
  assert.ok(!html.includes('"capabilities"'), "raw snapshot payload rendered");
  assert.ok(!html.includes('"hostVersion":"host-9.9.9"'), "raw snapshot JSON rendered");
  assert.equal(kv.writes, 0, "read-only panel performed a write");
});

test("narrow screens: list is wrapped for horizontal overflow with a fixed layout", async () => {
  const kv = new CountingKv("indexeddb");
  kv.rows.set(SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshotFixture()));
  const html = render(await loadSnapshotVaultPanelModel({ storage: kv }));
  assert.match(html, /data-testid="snapshot-list-wrap"[^>]*style="[^"]*overflow-x:auto/, "list is not overflow-wrapped");
  assert.match(html, /data-testid="snapshot-list"[^>]*style="[^"]*table-layout:fixed/, "list has no fixed layout");
});

/* -------------------------------------------------------------------- empty */

test("empty: an absent record is the explicit empty state, not a blank panel", async () => {
  const kv = new CountingKv("indexeddb");
  const model = await loadSnapshotVaultPanelModel({ storage: kv });

  assert.equal(model.phase, "empty");
  assert.equal(model.records.length, 0);
  assert.equal(model.selected, null);
  assert.ok(model.note.includes(SNAPSHOT_STORAGE_KEY), "empty note does not name the key");

  const html = render(model);
  assert.ok(html.includes('data-testid="snapshot-panel-empty"'), "explicit empty state missing");
  assert.ok(html.includes("尚未保存过快照"), "empty copy missing");
  assert.ok(!html.includes('data-testid="snapshot-list"'), "empty state rendered a list");
  assert.ok(!html.includes('data-testid="snapshot-panel-error"'), "empty state looks like an error");
  assert.equal(kv.writes, 0);
});

/* -------------------------------------------------------------------- error */

test("error: a failing read keeps its code visible and never degrades to empty", async () => {
  const failing = new FailingKv(
    "indexeddb",
    new SnapshotStorageError("SNAPSHOT_STORAGE_FAILURE", "snapshot storage: operation failed"),
  );

  const model = await loadSnapshotVaultPanelModel({ storage: failing });
  assert.equal(model.phase, "error");
  assert.equal(model.error?.code, "SNAPSHOT_STORAGE_FAILURE");
  assert.equal(model.records.length, 0);

  const html = render(model);
  assert.ok(html.includes('data-testid="snapshot-panel-error"'), "error state not surfaced");
  assert.ok(html.includes('data-testid="snapshot-panel-error-code"'), "error code element missing");
  assert.ok(html.includes("SNAPSHOT_STORAGE_FAILURE"), "error code text missing");
  assert.match(html, /data-phase="error"/);
  assert.ok(!html.includes('data-testid="snapshot-panel-empty"'), "error was silently shown as empty");
});

test("error: a non-SnapshotStorageError still surfaces a code (no silent swallow)", async () => {
  const failing = new FailingKv(undefined, new Error("boom"));
  const model = await loadSnapshotVaultPanelModel({ storage: failing });
  assert.equal(model.phase, "error");
  assert.ok(model.error && model.error.code.length > 0);
  assert.ok(render(model).includes(model.error.code));
});

/* ------------------------------------------------------------------- locked */

test("locked: vault-backed storage reports locked and reads nothing", async () => {
  const kv = new CountingKv();
  const vault = createVaultSnapshotStorage({ storage: kv }); // no passphrase => locked
  assert.equal(vault.locked, true);

  const model = await loadSnapshotVaultPanelModel({ storage: vault });
  assert.equal(model.phase, "locked");
  assert.equal(model.storage.locked, true);
  assert.equal(model.records.length, 0);
  assert.equal(kv.reads, 0, "locked panel read the ciphertext envelope");

  const html = render(model);
  assert.ok(html.includes('data-testid="snapshot-panel-locked"'), "locked state missing");
  assert.ok(html.includes("vault 未解锁"), "locked copy missing");
  assert.match(html, /data-testid="snapshot-lock-state" data-locked="true"/);
  assert.ok(!html.includes('data-testid="snapshot-list"'), "locked state rendered a list");
});

test("locked: SNAPSHOT_LOCKED from the adapter maps to the locked phase, not to an error", async () => {
  const lockedAdapter = new FailingKv(
    "vault+async",
    new SnapshotStorageError("SNAPSHOT_LOCKED", "snapshot storage: vault is locked"),
  );
  // Pass through as "unknown kind" of lock declaration: the loader trusts the
  // adapter's thrown code and still reports the locked state.
  const model = await loadSnapshotVaultPanelModel({ storage: lockedAdapter, locked: false });
  assert.equal(model.phase, "locked");
  assert.equal(model.error, null);
  assert.match(render(model), /SNAPSHOT_LOCKED/);
});

/* ---------------------------------------------- encrypted backend + redaction */

test("encrypted vault: envelope metadata is stated, passphrase and ciphertext never render", async () => {
  const kv = new CountingKv();
  const vault = createVaultSnapshotStorage({ storage: kv, passphrase: PASSPHRASE, iterations: 1000 });
  const fixture = snapshotFixture();
  await saveSnapshotAsync(fixture, vault);
  assert.equal(vault.locked, false);

  // The stored payload really is an envelope, and really is not the plaintext.
  const stored = kv.payload();
  assert.ok(stored.includes(ENVELOPE_VERSION), "seeding did not produce an envelope");
  assert.ok(!stored.includes("host-9.9.9"), "plaintext snapshot leaked into storage");

  // Read-only round-trip through the panel: no write happened during the read.
  const writesBefore = kv.writes;
  const model = await loadSnapshotVaultPanelModel({ storage: vault });

  assert.equal(model.phase, "ready");
  assert.equal(model.storage.backend, "vault+async");
  assert.equal(model.storage.encryption, "aes-gcm-envelope");
  assert.equal(model.storage.envelopeVersion, ENVELOPE_VERSION);
  assert.equal(model.storage.locked, false);
  assert.ok(model.storage.kdfLabel && model.storage.kdfLabel.includes("PBKDF2-HMAC-SHA256"));
  assert.equal(model.records.length, 1);
  assert.equal(model.records[0].hostVersion, "host-9.9.9");
  assert.equal(kv.writes, writesBefore, "panel wrote during a read");

  const html = render(model);
  assert.ok(html.includes("AES-GCM 信封"), "envelope posture missing");
  assert.ok(html.includes(ENVELOPE_VERSION), "envelope version missing");
  assert.match(html, /data-testid="snapshot-encryption" data-encrypted="true"/);

  // #203: no passphrase, no key material, no ciphertext bytes in the DOM.
  assert.ok(!html.includes(PASSPHRASE), "passphrase rendered into the DOM");
  assert.ok(!html.includes(stored.slice(0, 48)), "ciphertext envelope rendered into the DOM");
  assert.ok(!/"(iv|salt|aad|ciphertext|wrapped)"\s*:/.test(html), "envelope fields rendered");
  assert.ok(html.includes("密钥明文不读入面板"), "key policy not stated");

  // And the value the panel showed is the module's own read path.
  assert.deepEqual(await loadSnapshotAsync(vault), fixture);
});

/* --------------------------------------------------------------- unavailable */

test("unavailable: no adapter yields an explicit state instead of a fake empty list", async () => {
  const model = await loadSnapshotVaultPanelModel({ storage: null });
  assert.equal(model.phase, "unavailable");
  assert.equal(model.storage.backend, "none");
  const html = render(model);
  assert.ok(html.includes('data-testid="snapshot-panel-unavailable"'));
  assert.ok(html.includes("存储未接入"));
});

test("backend inference never claims encryption for an unknown adapter", async () => {
  const kv = new CountingKv(); // no `kind`
  assert.equal(storageBackend(kv), "unknown");
  const model = await loadSnapshotVaultPanelModel({ storage: kv });
  assert.equal(model.storage.backend, "unknown");
  assert.equal(model.storage.encryption, "undeclared");
  assert.ok(render(model).includes("未声明"));
});

/* ------------------------------------------------------- SSR + shell mount */

test("loading model is renderable without I/O (SSR-safe)", async () => {
  const kv = new CountingKv("indexeddb");
  const model = initialSnapshotPanelModel({ storage: kv });
  assert.equal(model.phase, "loading");
  const html = render(model);
  assert.ok(html.includes('data-testid="snapshot-panel-loading"'));
  assert.equal(kv.reads, 0, "initial model performed a read");
});

test("wave3 shell mounts the read-only snapshot panel", async () => {
  const services = await createWave3Services({});
  // OA-HIDE-DEBUG: 快照面板在「高级 / 调试」里，默认不渲染，显式开启开发者模式。
  const html = renderToStaticMarkup(createElement(Wave3App, { services, devMode: true }));
  assert.ok(html.includes('data-testid="snapshot-vault-section"'), "panel section not mounted");
  assert.ok(html.includes('data-testid="snapshot-vault-panel"'), "panel not mounted");
  assert.ok(html.includes("快照与存储"), "panel title missing");
  assert.ok(html.includes('data-testid="snapshot-panel-refresh"'), "manual refresh missing");
  assert.ok(html.includes('data-testid="snapshot-key-policy"'), "key policy row missing");
  // The credential default is untouched by this panel, and it is `vault`.
  assert.ok(html.includes("OA_SECRET_SOURCE（默认 vault"), "vault credential default changed");
  // Reverse guard: `env` is the explicit rollback, never the default.
  assert.ok(
    !html.includes("OA_SECRET_SOURCE=env（默认"),
    "stale env-default copy must not come back",
  );
  // Double-state guard: the default (vault) shell renders the vault-state hint
  // for the unavailable vault panel, and must not claim the env rollback.
  assert.ok(html.includes("凭据路径保持 vault 默认"), "vault-source shell must show the vault hint");
  assert.equal(html.includes("env 回滚态"), false, "default vault shell must not claim env rollback");
  services.ticker.stop();
});
