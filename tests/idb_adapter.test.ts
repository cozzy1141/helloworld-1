/**
 * Node-side contract tests for src/execution/idb-adapter.ts.
 *
 * No new npm dependency: a minimal structural fake of the IDB surface the
 * adapter uses is injected through `factory` (the real IDB is exercised in the
 * Chromium evidence runner instead).
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  createIdbAdapter,
  IdbAdapterError,
  type IdbRecord,
  type StorageEstimateLike,
} from "../src/execution/idb-adapter.ts";

type Row = IdbRecord<unknown>;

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

interface FakeShape {
  rows: Map<string, Row>;
  faultQuota: boolean;
  openFails: boolean;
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
        if (this.failed) return;
        this.oncomplete?.();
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
      const existed = this.rows.delete(key);
      request.ok(existed ? undefined : undefined);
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

function makeAdapter(overrides: Partial<FakeShape> = {}) {
  const shape: FakeShape = { rows: new Map(), faultQuota: false, openFails: false, ...overrides };
  let clock = 1;
  const adapter = createIdbAdapter({
    factory: fakeFactory(shape),
    now: () => clock++,
    storage: null,
  });
  return { adapter, shape, tick: () => clock++ };
}

function estimateStorage(quota: number): StorageEstimateLike {
  return { estimate: async () => ({ quota, usage: Math.floor(quota / 10) }) };
}

test("1/10 open + put + get round trip through the async contract", async () => {
  const { adapter } = makeAdapter();
  await adapter.open();
  await adapter.put("k1", { status: "ok", n: 1 });
  assert.deepEqual(await adapter.get("k1"), { status: "ok", n: 1 });
  assert.equal(adapter.kind, "indexeddb");
  assert.equal(adapter.durable, true);
  adapter.close();
});

test("2/10 overwrite write replaces the value and keeps one record", async () => {
  const { adapter } = makeAdapter();
  await adapter.put("k1", "old");
  await adapter.put("k1", "new");
  assert.equal(await adapter.get("k1"), "new");
  const rows = await adapter.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.value, "new");
});

test("3/10 list + delete: missing key reads back as null", async () => {
  const { adapter } = makeAdapter();
  for (const key of ["a", "b", "c"]) await adapter.put(key, key.toUpperCase());
  assert.deepEqual((await adapter.list()).map((row) => row.key).sort(), ["a", "b", "c"]);
  assert.equal(await adapter.delete("b"), true);
  assert.equal(await adapter.delete("b"), false);
  assert.equal(await adapter.get("b"), null);
  assert.deepEqual((await adapter.list()).map((row) => row.key).sort(), ["a", "c"]);
});

test("4/10 clear removes every record", async () => {
  const { adapter } = makeAdapter();
  await adapter.put("a", 1);
  await adapter.put("b", 2);
  await adapter.clear();
  assert.deepEqual(await adapter.list(), []);
  assert.equal(await adapter.get("a"), null);
});

test("5/10 LRU eviction by entry count keeps the newest N writes", async () => {
  const shape: FakeShape = { rows: new Map(), faultQuota: false, openFails: false };
  let clock = 1;
  const adapter = createIdbAdapter({
    factory: fakeFactory(shape),
    now: () => clock++,
    maxEntries: 3,
    maxBytes: 1_000_000,
    storage: null,
  });
  for (const key of ["old1", "old2", "mid", "new1", "new2"]) await adapter.put(key, key);
  // Each put reports only its own post-write eviction: new1 evicted old1,
  // new2 evicted old2 (one-at-a-time over a 3-entry threshold).
  const report = adapter.lastEviction();
  assert.deepEqual(report?.removed, ["old2"]);
  assert.equal(report?.reason, "entries");
  assert.equal(report?.before, 4);
  assert.equal(report?.after, 3);
  assert.deepEqual((await adapter.list()).map((row) => row.key).sort(), ["mid", "new1", "new2"]);
});

test("6/10 LRU eviction by byte threshold uses UTF-8 key+JSON size", async () => {
  const shape: FakeShape = { rows: new Map(), faultQuota: false, openFails: false };
  let clock = 1;
  const adapter = createIdbAdapter({
    factory: fakeFactory(shape),
    now: () => clock++,
    maxEntries: 100,
    maxBytes: 50,
    storage: null,
  });
  await adapter.put("small", "x"); // 5 + 3 = 8 bytes
  await adapter.put("big", "q".repeat(40)); // 3 + 42 = 45 bytes; 8+45 > 50
  const report = adapter.lastEviction();
  assert.equal(report?.reason, "bytes");
  assert.equal(report?.before, 2);
  assert.equal(report?.after, 1);
  assert.deepEqual(report?.removed, ["small"]);
  assert.equal(await adapter.get("big"), "q".repeat(40));
  assert.equal(await adapter.get("small"), null);
});

test("7/10 quota rejection throws a typed error and leaves the previous value intact", async () => {
  const { adapter, shape } = makeAdapter();
  await adapter.put("keep", { version: 1 });
  shape.faultQuota = true;
  await assert.rejects(
    () => adapter.put("huge", "x".repeat(1024)),
    (error: unknown) => {
      assert.ok(error instanceof IdbAdapterError);
      assert.equal(error.code, "IDB_QUOTA_EXCEEDED");
      return true;
    },
  );
  shape.faultQuota = false;
  assert.deepEqual(await adapter.get("keep"), { version: 1 });
  assert.equal(await adapter.get("huge"), null);
  assert.equal((await adapter.list()).length, 1, "no in-memory fake-success record");
});

test("8/10 IDB open failure throws IDB_OPEN_FAILED (fail-closed, no memory fallback)", async () => {
  const shape: FakeShape = { rows: new Map(), faultQuota: false, openFails: true };
  const adapter = createIdbAdapter({ factory: fakeFactory(shape), storage: null });
  await assert.rejects(
    () => adapter.put("k", "v"),
    (error: unknown) => {
      assert.ok(error instanceof IdbAdapterError);
      assert.equal(error.code, "IDB_OPEN_FAILED");
      return true;
    },
  );
  // Fail-closed also applies to reads: a broken connection is never pretended
  // to be an empty successful store.
  await assert.rejects(
    () => adapter.get("k"),
    (error: unknown) => error instanceof IdbAdapterError && error.code === "IDB_OPEN_FAILED",
  );
});

test("9/10 capacity probe degrades gracefully: numbers, missing and throwing storage", async () => {
  const ok = createIdbAdapter({ factory: null, storage: estimateStorage(123456789) });
  assert.deepEqual(await ok.estimate(), {
    available: true,
    usage: 12_345_678,
    quota: 123_456_789,
    source: "navigator.storage.estimate",
  });
  const missing = createIdbAdapter({ factory: null, storage: null });
  const probe = await missing.estimate();
  assert.equal(probe.available, false);
  assert.match(probe.error ?? "", /unavailable/);
  const throwing = createIdbAdapter({
    factory: null,
    storage: { estimate: () => Promise.reject(new Error("blocked by policy")) },
  });
  assert.equal((await throwing.estimate()).available, false);
});

test("10/10 absent indexedDB throws IDB_UNAVAILABLE instead of simulating success", async () => {
  const adapter = createIdbAdapter({ factory: null, storage: null });
  await assert.rejects(
    () => adapter.put("k", "v"),
    (error: unknown) => {
      assert.ok(error instanceof IdbAdapterError);
      assert.equal(error.code, "IDB_UNAVAILABLE");
      return true;
    },
  );
});
