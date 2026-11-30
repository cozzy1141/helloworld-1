/**
 * Worker-side IndexedDB KV adapter (OA-CS04).
 *
 * Contract: every storage operation is async and rejects with `IdbAdapterError`
 * on open/quota/transaction failure. There is deliberately NO in-memory
 * fallback: a failed write must never look successful. The eviction policy and
 * threshold provenance are frozen in
 * `reports/oa-idb-worker-design-20261130.md` (write-time LRU, 256 entries /
 * 4 MiB defaults, caller-overridable; estimate() is advisory only).
 *
 * No DOM access at module scope: the IDB factory and StorageManager are
 * resolved lazily and can be injected, so this module loads in a Worker, a
 * page and Node tests. It does not import or modify any existing store.
 */

export type IdbErrorCode =
  | "IDB_UNAVAILABLE"
  | "IDB_OPEN_FAILED"
  | "IDB_QUOTA_EXCEEDED"
  | "IDB_WRITE_FAILED"
  | "IDB_READ_FAILED"
  | "IDB_EVICTION_FAILED";

export class IdbAdapterError extends Error {
  readonly code: IdbErrorCode;
  readonly detail: unknown;
  constructor(code: IdbErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = "IdbAdapterError";
    this.code = code;
    this.detail = detail;
  }
}

export interface IdbRecord<T = unknown> {
  key: string;
  value: T;
  updatedAt: number;
  /** UTF-8 bytes of key + JSON(value), the unit used by the byte threshold. */
  bytes: number;
}

export interface CapacityProbe {
  available: boolean;
  usage?: number;
  quota?: number;
  error?: string;
  readonly source: "navigator.storage.estimate";
}

export interface StorageEstimateLike {
  estimate?(): Promise<{ usage?: number; quota?: number }> | { usage?: number; quota?: number };
}

export interface IdbAdapterOptions {
  dbName?: string;
  version?: number;
  storeName?: string;
  /** Explicit `null` disables the global lookup; useful for negative tests. */
  factory?: IDBFactory | null;
  /** Explicit `null` disables capacity probing; default is navigator.storage. */
  storage?: StorageEstimateLike | null;
  now?: () => number;
  /** Caller overrides of the documented defaults. */
  maxEntries?: number;
  maxBytes?: number;
}

export interface EvictionReport {
  at: number;
  /** null = post-write check ran but nothing had to be removed. */
  reason: "entries" | "bytes" | null;
  before: number;
  after: number;
  removed: string[];
  bytesBefore: number;
  bytesAfter: number;
}

export interface IdbAdapter {
  readonly kind: "indexeddb";
  readonly durable: true;
  readonly dbName: string;
  readonly storeName: string;
  readonly maxEntries: number;
  readonly maxBytes: number;
  open(): Promise<void>;
  put<T>(key: string, value: T): Promise<IdbRecord<T>>;
  get<T>(key: string): Promise<T | null>;
  delete(key: string): Promise<boolean>;
  list<T>(): Promise<IdbRecord<T>[]>;
  clear(): Promise<void>;
  estimate(): Promise<CapacityProbe>;
  /** Diagnostic snapshot of the last post-write eviction check. */
  lastEviction(): EvictionReport | null;
  close(): void;
}

export const DEFAULT_MAX_ENTRIES = 256;
export const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

function errorName(error: unknown): string {
  if (error && typeof error === "object" && "name" in error) return String((error as { name: unknown }).name);
  return "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isQuota(error: unknown): boolean {
  return /QuotaExceeded/i.test(errorName(error)) || /quota|exceeded the quota/i.test(errorMessage(error));
}

function mapError(error: unknown, fallback: IdbErrorCode, context: string): IdbAdapterError {
  const code: IdbErrorCode = isQuota(error) ? "IDB_QUOTA_EXCEEDED" : fallback;
  return new IdbAdapterError(code, `idb adapter: ${context}: ${errorMessage(error)}`, error);
}

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function encodeBytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function createIdbAdapter(options: IdbAdapterOptions = {}): IdbAdapter {
  const dbName = options.dbName ?? "one-agent-idb";
  const storeName = options.storeName ?? "kv";
  const version = options.version ?? 1;
  const now = options.now ?? (() => Date.now());
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  let connection: Promise<IDBDatabase> | null = null;
  let opened: IDBDatabase | null = null;
  let eviction: EvictionReport | null = null;

  const factoryOf = (): IDBFactory => {
    const factory =
      options.factory !== undefined
        ? options.factory
        : (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    if (!factory || typeof factory.open !== "function") {
      throw new IdbAdapterError("IDB_UNAVAILABLE", "idb adapter: indexedDB is unavailable in this scope");
    }
    return factory;
  };

  const open = (): Promise<IDBDatabase> => {
    if (connection) return connection;
    connection = new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = factoryOf().open(dbName, version);
      } catch (error) {
        reject(error instanceof IdbAdapterError ? error : mapError(error, "IDB_OPEN_FAILED", "indexedDB.open"));
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          if (opened === db) {
            opened = null;
            connection = null;
          }
        };
        opened = db;
        resolve(db);
      };
      request.onerror = () => reject(mapError(request.error, "IDB_OPEN_FAILED", "open failed"));
      request.onblocked = () => reject(new IdbAdapterError("IDB_OPEN_FAILED", "idb adapter: open blocked"));
    }).catch((error) => {
      connection = null;
      throw error;
    });
    return connection;
  };

  const transactionDone = (tx: IDBTransaction, code: IdbErrorCode, context: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(mapError(tx.error, code, context));
      tx.onabort = () => reject(mapError(tx.error ?? new Error("transaction aborted"), code, context));
    });

  const begin = async (
    mode: IDBTransactionMode,
    code: IdbErrorCode,
    context: string,
  ): Promise<{ tx: IDBTransaction; store: IDBObjectStore }> => {
    try {
      const db = await open();
      const tx = db.transaction(storeName, mode);
      return { tx, store: tx.objectStore(storeName) };
    } catch (error) {
      throw error instanceof IdbAdapterError ? error : mapError(error, code, context);
    }
  };

  const readAll = async (): Promise<IdbRecord[]> => {
    const { store } = await begin("readonly", "IDB_READ_FAILED", "list");
    const rows = await new Promise<unknown>((resolve, reject) => {
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(mapError(request.error, "IDB_READ_FAILED", "getAll"));
    });
    if (!Array.isArray(rows)) return [];
    return (rows as IdbRecord[]).filter(
      (row) => row && typeof row.key === "string" && typeof row.updatedAt === "number",
    );
  };

  const runEviction = async (records: IdbRecord[]): Promise<void> => {
    const before = records.length;
    const bytesBefore = records.reduce((sum, row) => sum + row.bytes, 0);
    const ordered = [...records].sort((a, b) => a.updatedAt - b.updatedAt || a.key.localeCompare(b.key));
    const reason: EvictionReport["reason"] = before > maxEntries ? "entries" : bytesBefore > maxBytes ? "bytes" : null;
    const removed: string[] = [];
    let count = before;
    let bytes = bytesBefore;
    if (reason) {
      for (const row of ordered) {
        if (count <= maxEntries && bytes <= maxBytes) break;
        removed.push(row.key);
        count -= 1;
        bytes -= row.bytes;
      }
      try {
        const { tx, store } = await begin("readwrite", "IDB_EVICTION_FAILED", "eviction");
        const done = transactionDone(tx, "IDB_EVICTION_FAILED", "eviction commit");
        for (const key of removed) store.delete(key);
        await done;
      } catch (error) {
        throw error instanceof IdbAdapterError ? error : mapError(error, "IDB_EVICTION_FAILED", "eviction");
      }
    }
    eviction = {
      at: now(),
      reason,
      before,
      after: count,
      removed,
      bytesBefore,
      bytesAfter: bytes,
    };
  };

  return {
    kind: "indexeddb",
    durable: true,
    dbName,
    storeName,
    maxEntries,
    maxBytes,
    open: async () => {
      await open();
    },
    async put<T>(key: string, value: T): Promise<IdbRecord<T>> {
      if (typeof key !== "string" || key.length === 0) {
        throw new IdbAdapterError("IDB_WRITE_FAILED", "idb adapter: key must be a non-empty string");
      }
      let record: IdbRecord<T>;
      try {
        record = { key, value, updatedAt: now(), bytes: encodeBytes(key) + encodeBytes(JSON.stringify(value)) };
      } catch (error) {
        throw mapError(error, "IDB_WRITE_FAILED", "serialize value");
      }
      try {
        const { tx, store } = await begin("readwrite", "IDB_WRITE_FAILED", "put");
        const done = transactionDone(tx, "IDB_WRITE_FAILED", "put commit");
        store.put(record, key);
        await done;
      } catch (error) {
        // Never swallow a quota/open failure and never fall back to memory.
        throw error instanceof IdbAdapterError ? error : mapError(error, "IDB_WRITE_FAILED", "put");
      }
      await runEviction(await readAll());
      return record;
    },
    async get<T>(key: string): Promise<T | null> {
      const { store } = await begin("readonly", "IDB_READ_FAILED", "get");
      try {
        const row = await new Promise<IdbRecord<T> | undefined>((resolve, reject) => {
          const request = store.get(key);
          request.onsuccess = () => resolve(request.result as IdbRecord<T> | undefined);
          request.onerror = () => reject(mapError(request.error, "IDB_READ_FAILED", "get"));
        });
        return row && Object.prototype.hasOwnProperty.call(row, "value") ? row.value : null;
      } catch (error) {
        throw error instanceof IdbAdapterError ? error : mapError(error, "IDB_READ_FAILED", "get");
      }
    },
    async delete(key: string): Promise<boolean> {
      const existed = (await this.get(key)) !== null;
      const { tx, store } = await begin("readwrite", "IDB_WRITE_FAILED", "delete");
      const done = transactionDone(tx, "IDB_WRITE_FAILED", "delete commit");
      store.delete(key);
      await done;
      return existed;
    },
    async list<T>(): Promise<IdbRecord<T>[]> {
      return (await readAll()) as IdbRecord<T>[];
    },
    async clear(): Promise<void> {
      const { tx, store } = await begin("readwrite", "IDB_WRITE_FAILED", "clear");
      const done = transactionDone(tx, "IDB_WRITE_FAILED", "clear commit");
      store.clear();
      await done;
    },
    async estimate(): Promise<CapacityProbe> {
      const source = "navigator.storage.estimate" as const;
      try {
        const storage =
          options.storage !== undefined
            ? options.storage
            : (globalThis as { navigator?: { storage?: StorageEstimateLike } }).navigator?.storage;
        if (!storage || typeof storage.estimate !== "function") {
          return { available: false, error: "navigator.storage.estimate is unavailable", source };
        }
        const value = await storage.estimate();
        return {
          available: true,
          usage: finiteOrUndefined(value?.usage),
          quota: finiteOrUndefined(value?.quota),
          source,
        };
      } catch (error) {
        return { available: false, error: errorMessage(error), source };
      }
    },
    lastEviction: () => (eviction ? { ...eviction, removed: [...eviction.removed] } : null),
    close: () => {
      if (opened) opened.close();
      opened = null;
      connection = null;
    },
  };
}
