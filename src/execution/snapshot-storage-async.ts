/**
 * Async-only wiring from the Worker/page IndexedDB KV backend to the 14C
 * capability snapshot storage path (OA-CS04 wiring slice).
 *
 * The pinned synchronous module (`capability-snapshot.ts`) keeps its exact
 * `SnapshotStorage` / `saveSnapshot` / `loadSnapshot` signatures and behaviour.
 * This file only ADDS explicit asynchronous functions and storage adapters;
 * there is no in-memory cache pretending that an IDB transaction or a quota
 * decision has completed. See reports/oa-idb-wiring-plan-20261130.md.
 *
 * Snapshots are plain JSON records in the page/Worker IndexedDB store. Older
 * passphrase-encrypted snapshots are simply unreadable here: they are treated
 * as "no snapshot yet" and are never surfaced as an error or a prompt.
 */

import {
  isCapabilitySnapshot,
  SNAPSHOT_STORAGE_KEY,
  type CapabilitySnapshot,
} from "./capability-snapshot.ts";
import {
  createIdbAdapter,
  IdbAdapterError,
  type EvictionReport,
  type IdbAdapter,
  type IdbAdapterOptions,
} from "./idb-adapter.ts";

/** Explicit async surface; never passed to the pinned synchronous functions. */
export interface AsyncSnapshotStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem?(key: string): Promise<void>;
}

export type SnapshotStorageErrorCode =
  | "SNAPSHOT_INVALID_DATA"
  | "SNAPSHOT_STORAGE_FAILURE"
  | "SNAPSHOT_UNSUPPORTED"
  | "SNAPSHOT_INVALID_CONFIG";

/** Secret-free error: messages carry codes only, never snapshot plaintext. */
export class SnapshotStorageError extends Error {
  readonly code: SnapshotStorageErrorCode;

  constructor(code: SnapshotStorageErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "SnapshotStorageError";
    this.code = code;
  }
}

export interface IdbSnapshotStorage extends AsyncSnapshotStorage {
  readonly kind: "indexeddb";
  readonly durable: true;
  readonly adapter: IdbAdapter;
  open(): Promise<void>;
  lastEviction(): EvictionReport | null;
  close(): void;
}

/**
 * Base async path: one IDB record per key. `getItem` keeps the documented
 * missing-key `null`, but transaction/open/quota failures are thrown as
 * `IdbAdapterError` and are never turned into an empty read.
 */
export function createIdbSnapshotStorage(options: IdbAdapterOptions = {}): IdbSnapshotStorage {
  const adapter = createIdbAdapter(options);
  return {
    kind: "indexeddb",
    durable: true,
    adapter,
    open: () => adapter.open(),
    async getItem(key: string): Promise<string | null> {
      if (typeof key !== "string" || key.length === 0) {
        throw new SnapshotStorageError("SNAPSHOT_INVALID_DATA", "snapshot storage: key must be non-empty");
      }
      const value = await adapter.get<unknown>(key);
      if (value === null) return null;
      if (typeof value !== "string") {
        throw new SnapshotStorageError(
          "SNAPSHOT_INVALID_DATA",
          "snapshot storage: stored record is not a string",
        );
      }
      return value;
    },
    async setItem(key: string, value: string): Promise<void> {
      if (typeof key !== "string" || key.length === 0 || typeof value !== "string") {
        throw new SnapshotStorageError("SNAPSHOT_INVALID_DATA", "snapshot storage: invalid key or value");
      }
      await adapter.put(key, value);
    },
    async removeItem(key: string): Promise<void> {
      await adapter.delete(key);
    },
    lastEviction: () => adapter.lastEviction(),
    close: () => adapter.close(),
  };
}

/** Re-throw every failure class without leaking plaintext or faking success. */
function rethrowFailClosed(error: unknown): never {
  if (error instanceof SnapshotStorageError || error instanceof IdbAdapterError) throw error;
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
  if (cause instanceof IdbAdapterError || cause instanceof SnapshotStorageError) throw cause;
  throw new SnapshotStorageError("SNAPSHOT_STORAGE_FAILURE", "snapshot storage: operation failed");
}

/** Persist a validated snapshot through an explicitly async storage adapter. */
export async function saveSnapshotAsync(
  snapshot: CapabilitySnapshot,
  storage: AsyncSnapshotStorage,
): Promise<void> {
  if (!isCapabilitySnapshot(snapshot)) {
    throw new SnapshotStorageError("SNAPSHOT_INVALID_DATA", "snapshot storage: refusing invalid snapshot");
  }
  if (!storage || typeof storage.setItem !== "function") {
    throw new SnapshotStorageError("SNAPSHOT_STORAGE_FAILURE", "snapshot storage: storage adapter required");
  }
  try {
    await storage.setItem(SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshot));
  } catch (error) {
    rethrowFailClosed(error);
  }
}

/**
 * Read through an explicitly async storage adapter. Absent record is `null`;
 * every read/decode/validation failure throws instead of returning `null`.
 */
export async function loadSnapshotAsync(
  storage: AsyncSnapshotStorage,
): Promise<CapabilitySnapshot | null> {
  if (!storage || typeof storage.getItem !== "function") {
    throw new SnapshotStorageError("SNAPSHOT_STORAGE_FAILURE", "snapshot storage: storage adapter required");
  }
  let raw: string | null;
  try {
    raw = await storage.getItem(SNAPSHOT_STORAGE_KEY);
  } catch (error) {
    rethrowFailClosed(error);
  }
  if (raw === null) return null;
  if (typeof raw !== "string") {
    throw new SnapshotStorageError("SNAPSHOT_INVALID_DATA", "snapshot storage: snapshot is not a string");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SnapshotStorageError("SNAPSHOT_INVALID_DATA", "snapshot storage: snapshot JSON is invalid");
  }
  if (!isCapabilitySnapshot(parsed)) {
    throw new SnapshotStorageError("SNAPSHOT_INVALID_DATA", "snapshot storage: snapshot schema is invalid");
  }
  return parsed;
}
