/**
 * Node-side contract tests for the async SnapshotStorage <- IDB wiring.
 *
 * No new npm dependency: the structural fake IDB follows the 1305 adapter
 * test, and Node's built-in WebCrypto drives the pinned vault at 2000 test
 * iterations only (production KDF parameters are untouched).
 */
import test from "node:test";
import assert from "node:assert/strict";

import { takeCapabilitySnapshot, SNAPSHOT_STORAGE_KEY, loadSnapshot, saveSnapshot } from "../src/execution/capability-snapshot.ts";
import { IdbAdapterError, type IdbRecord } from "../src/execution/idb-adapter.ts";
import { entryStorageKey } from "../src/execution/secret-vault.ts";
import {
  createIdbSnapshotStorage,
  createVaultSnapshotStorage,
  loadSnapshotAsync,
  saveSnapshotAsync,
  SnapshotStorageError,
  type AsyncSnapshotStorage,
} from "../src/execution/snapshot-storage-async.ts";

/* ----------------------------------------------------- structural fake IDB */

type Row = IdbRecord<unknown>;
interface FakeShape {
  rows: Map<string, Row>;
  faultQuota: boolean;
  openFails: boolean;
}

class FakeRequest<T> {
  result: T | undefined;
  error: unknown = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ok(value: T): void {
    this.result = value;
    queueMicrotask(() => this.onsuccess?.());
  }
  fail(error: unknown): void {
    this.error = error;
    queueMicrotask(() => this.onerror?.());
  }
}

class FakeTransaction {
  error: unknown = null;
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private failed = false;
  private timerQueued = false;
  constructor(
    readonly shape: FakeShape,
    readonly mode: IDBTransactionMode,
  ) {}
  objectStore(): FakeStore {
    return new FakeStore(this);
  }
  enqueue(job: () => void): void {
    queueMicrotask(job);
    if (!this.timerQueued) {
      this.timerQueued = true;
      setTimeout(() => {
        if (!this.failed) this.oncomplete?.();
      }, 0);
    }
  }
  fail(error: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.error = error;
    this.onerror?.();
    this.onabort?.();
  }
}

class FakeStore {
  constructor(private readonly tx: FakeTransaction) {}
  private get rows(): Map<string, Row> {
    return this.tx.shape.rows;
  }
  private clone<T>(value: T): T {
    return structuredClone(value);
  }
  put(record: Row, key: string): FakeRequest<string> {
    const request = new FakeRequest<string>();
    this.tx.enqueue(() => {
      if (this.tx.shape.faultQuota && this.tx.mode === "readwrite") {
        const error = new Error("fake quota exhausted");
        (error as { name: string }).name = "QuotaExceededError";
        request.fail(error);
        this.tx.fail(error);
        return;
      }
      this.rows.set(key, this.clone(record));
      request.ok(key);
    });
    return request;
  }
  get(key: string): FakeRequest<Row | undefined> {
    const request = new FakeRequest<Row | undefined>();
    this.tx.enqueue(() => request.ok(this.clone(this.rows.get(key))));
    return request;
  }
  getAll(): FakeRequest<Row[]> {
    const request = new FakeRequest<Row[]>();
    this.tx.enqueue(() => request.ok([...this.rows.values()].map((row) => this.clone(row))));
    return request;
  }
  delete(key: string): FakeRequest<undefined> {
    const request = new FakeRequest<undefined>();
    this.tx.enqueue(() => {
      this.rows.delete(key);
      request.ok(undefined);
    });
    return request;
  }
  clear(): FakeRequest<undefined> {
    const request = new FakeRequest<undefined>();
    this.tx.enqueue(() => {
      this.rows.clear();
      request.ok(undefined);
    });
    return request;
  }
}

function fakeFactory(shape: FakeShape): IDBFactory {
  return {
    open(): IDBOpenDBRequest {
      const request = new FakeRequest<unknown>();
      queueMicrotask(() => {
        if (shape.openFails) {
          const error = new Error("fake open failure");
          (error as { name: string }).name = "VersionError";
          request.fail(error);
          return;
        }
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => undefined,
          transaction: (_name: string, mode: IDBTransactionMode) => new FakeTransaction(shape, mode),
          close: () => undefined,
          onversionchange: null,
        };
        request.ok(db);
      });
      return request as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

function makeStorage(overrides: Partial<FakeShape> = {}, maxEntries = 256) {
  const shape: FakeShape = { rows: new Map(), faultQuota: false, openFails: false, ...overrides };
  let clock = 1;
  const storage = createIdbSnapshotStorage({
    factory: fakeFactory(shape),
    now: () => clock++,
    maxEntries,
    maxBytes: 100_000_000,
    storage: null,
  });
  return { storage, shape };
}

const MARKER = "OA-CS04-WIRING-PLAINTEXT-MARKER";
const snapshotAt = (capturedAt: number) =>
  takeCapabilitySnapshot({ health: { hostVersion: MARKER }, clock: () => capturedAt });

function expectCode(code: string): (error: unknown) => true {
  return (error: unknown) => {
    assert.ok(error instanceof Error, "expected an Error");
    const actual = (error as { code?: string }).code;
    assert.equal(actual, code, `expected code ${code}, got ${String(actual)} (${error.message})`);
    return true;
  };
}

/* ------------------------------------------------------------------ cases */

test("1/12 async IDB save/load round trip and overwrite", async () => {
  const { storage, shape } = makeStorage();
  const first = snapshotAt(100);
  await saveSnapshotAsync(first, storage);
  assert.deepEqual(await loadSnapshotAsync(storage), first);
  const second = snapshotAt(200);
  await saveSnapshotAsync(second, storage);
  const loaded = await loadSnapshotAsync(storage);
  assert.equal(loaded?.capturedAt, 200);
  assert.equal(shape.rows.size, 1, "one canonical snapshot record");
});

test("2/12 absent async record is null, not a fabricated snapshot", async () => {
  const { storage } = makeStorage();
  assert.equal(await loadSnapshotAsync(storage), null);
});

test("3/12 write-time LRU eviction is observable through the snapshot storage", async () => {
  const { storage } = makeStorage({}, 2);
  for (const key of ["a", "b", "c", "d"]) await storage.setItem(key, key);
  const report = storage.lastEviction();
  assert.equal(report?.reason, "entries");
  assert.deepEqual(report?.removed, ["b"]);
  assert.equal(report?.after, 2);
  assert.equal(await storage.getItem("a"), null);
  assert.equal(await storage.getItem("d"), "d");
});

test("4/12 quota rejection keeps the previous snapshot and propagates IDB_QUOTA_EXCEEDED", async () => {
  const { storage, shape } = makeStorage();
  const vault = createVaultSnapshotStorage({
    storage,
    passphrase: "wiring-test-passphrase",
    iterations: 2000,
  });
  await saveSnapshotAsync(snapshotAt(300), vault);
  const rowsBefore = shape.rows.size;
  const logs: string[] = [];
  const originals = [console.log, console.info, console.warn, console.error];
  for (const name of ["log", "info", "warn", "error"] as const) {
    console[name] = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
  }
  try {
    shape.faultQuota = true;
    await assert.rejects(
      () => saveSnapshotAsync(snapshotAt(400), vault),
      (error: unknown) => {
        assert.ok(error instanceof IdbAdapterError);
        assert.equal(error.code, "IDB_QUOTA_EXCEEDED");
        return true;
      },
    );
  } finally {
    shape.faultQuota = false;
    for (let i = 0; i < originals.length; i += 1) {
      const name = (["log", "info", "warn", "error"] as const)[i];
      console[name] = originals[i];
    }
  }
  assert.equal((await loadSnapshotAsync(vault))?.capturedAt, 300);
  assert.equal(shape.rows.size, rowsBefore);
  assert.equal(logs.join(" ").includes(MARKER), false, "no plaintext in logs");
});

test("5/12 locked vault rejects reads and writes before touching storage", async () => {
  const { storage, shape } = makeStorage();
  const vault = createVaultSnapshotStorage({ storage });
  assert.equal(vault.locked, true);
  await assert.rejects(() => saveSnapshotAsync(snapshotAt(500), vault), expectCode("SNAPSHOT_LOCKED"));
  await assert.rejects(() => loadSnapshotAsync(vault), expectCode("SNAPSHOT_LOCKED"));
  assert.equal(shape.rows.size, 0);
});

test("6/12 missing vault key rejects instead of returning a fallback snapshot", async () => {
  const { storage } = makeStorage();
  const writer = createVaultSnapshotStorage({ storage, passphrase: "p1", iterations: 2000 });
  await saveSnapshotAsync(snapshotAt(600), writer);
  const other = createVaultSnapshotStorage({ storage, passphrase: "p1", iterations: 2000, key: "oa.test.other" });
  await assert.rejects(() => loadSnapshotAsync(other), expectCode("SNAPSHOT_KEY_MISSING"));
});

test("7/12 wrong passphrase rejects decryption with a secret-free error", async () => {
  const { storage } = makeStorage();
  const writer = createVaultSnapshotStorage({ storage, passphrase: "right-passphrase", iterations: 2000 });
  await saveSnapshotAsync(snapshotAt(700), writer);
  const wrong = createVaultSnapshotStorage({ storage, passphrase: "wrong-passphrase", iterations: 2000 });
  await assert.rejects(
    () => loadSnapshotAsync(wrong),
    (error: unknown) => {
      expectCode("SNAPSHOT_DECRYPT_FAILED")(error);
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(MARKER), false);
      return true;
    },
  );
});

test("8/12 tampered ciphertext rejects decryption instead of yielding null", async () => {
  const { storage, shape } = makeStorage();
  const vault = createVaultSnapshotStorage({ storage, passphrase: "p2", iterations: 2000 });
  await saveSnapshotAsync(snapshotAt(800), vault);
  const key = entryStorageKey(SNAPSHOT_STORAGE_KEY);
  const row = shape.rows.get(key);
  assert.ok(row && typeof row.value === "string");
  const envelope = JSON.parse(row.value) as { ciphertext: string };
  const replacement = envelope.ciphertext[0] === "a" ? "b" : "a";
  envelope.ciphertext = replacement + envelope.ciphertext.slice(1);
  shape.rows.set(key, { ...row, value: JSON.stringify(envelope) });
  await assert.rejects(() => loadSnapshotAsync(vault), expectCode("SNAPSHOT_DECRYPT_FAILED"));
});

test("9/12 invalid snapshot and corrupt async reads fail closed", async () => {
  const { storage } = makeStorage();
  await assert.rejects(
    () => saveSnapshotAsync({ ...snapshotAt(900), boundary: "server" } as never, storage),
    expectCode("SNAPSHOT_INVALID_DATA"),
  );
  await storage.setItem(SNAPSHOT_STORAGE_KEY, "{not-json");
  await assert.rejects(() => loadSnapshotAsync(storage), expectCode("SNAPSHOT_INVALID_DATA"));
  await storage.setItem(SNAPSHOT_STORAGE_KEY, JSON.stringify({ schemaVersion: "wrong" }));
  await assert.rejects(() => loadSnapshotAsync(storage), expectCode("SNAPSHOT_INVALID_DATA"));
});

test("10/12 synchronous SnapshotStorage callers keep their original behaviour", () => {
  const values = new Map<string, string>();
  const syncStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  const snapshot = snapshotAt(1000);
  saveSnapshot(snapshot, syncStorage);
  assert.equal(values.get(SNAPSHOT_STORAGE_KEY), JSON.stringify(snapshot));
  assert.deepEqual(loadSnapshot(syncStorage), snapshot);
  values.set(SNAPSHOT_STORAGE_KEY, "{broken");
  assert.equal(loadSnapshot(syncStorage), null, "legacy sync path still degrades malformed data to null");
  assert.throws(() => loadSnapshot(), /localStorage unavailable/);
});

test("11/12 IDB unavailability/open failure is not converted to an empty snapshot", async () => {
  const missing = createIdbSnapshotStorage({ factory: null, storage: null });
  await assert.rejects(
    () => saveSnapshotAsync(snapshotAt(1100), missing),
    (error: unknown) => error instanceof IdbAdapterError && error.code === "IDB_UNAVAILABLE",
  );
  const shape: FakeShape = { rows: new Map(), faultQuota: false, openFails: true };
  const broken = createIdbSnapshotStorage({ factory: fakeFactory(shape), storage: null });
  await assert.rejects(
    () => loadSnapshotAsync(broken),
    (error: unknown) => error instanceof IdbAdapterError && error.code === "IDB_OPEN_FAILED",
  );
});

test("12/12 vault-backed writes never place plaintext in the IDB records", async () => {
  const { storage, shape } = makeStorage();
  const vault = createVaultSnapshotStorage({ storage, passphrase: "p3", iterations: 2000 });
  await saveSnapshotAsync(snapshotAt(1200), vault);
  const serialized = [...shape.rows.values()].map((row) => JSON.stringify(row.value)).join("\n");
  assert.equal(serialized.includes(MARKER), false);
  const envelope = JSON.parse(shape.rows.get(entryStorageKey(SNAPSHOT_STORAGE_KEY))!.value as string) as {
    v: string;
    kdf: string;
    ciphertext: string;
  };
  assert.equal(envelope.v, "oa-secret-vault/1");
  assert.equal(envelope.kdf, "PBKDF2-HMAC-SHA256");
  assert.ok(envelope.ciphertext.length > 0);
  assert.equal(typeof (storage as AsyncSnapshotStorage).getItem, "function");
});
