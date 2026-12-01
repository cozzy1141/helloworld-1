/**
 * Async-only wiring from the Worker/page IndexedDB KV backend to the 14C
 * capability snapshot storage path (OA-CS04 wiring slice).
 *
 * The pinned synchronous module (`capability-snapshot.ts`) keeps its exact
 * `SnapshotStorage` / `saveSnapshot` / `loadSnapshot` signatures and behaviour.
 * This file only ADDS explicit asynchronous functions and storage adapters;
 * there is no in-memory cache pretending that an IDB transaction or a quota
 * decision has completed. See reports/oa-idb-wiring-plan-20261130.md.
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
import { createVault, VaultError, type Vault, type VaultStorage } from "./secret-vault.ts";

/** Explicit async surface; never passed to the pinned synchronous functions. */
export interface AsyncSnapshotStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem?(key: string): Promise<void>;
}

export type SnapshotStorageErrorCode =
  | "SNAPSHOT_LOCKED"
  | "SNAPSHOT_KEY_MISSING"
  | "SNAPSHOT_DECRYPT_FAILED"
  | "SNAPSHOT_INVALID_DATA"
  | "SNAPSHOT_INDEX_INVALID"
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
  if (error instanceof VaultError) {
    switch (error.code) {
      case "ENVELOPE_NOT_FOUND":
        throw new SnapshotStorageError("SNAPSHOT_KEY_MISSING", "snapshot storage: key missing");
      case "DECRYPT_FAILED":
      case "AAD_MISMATCH":
      case "INVALID_ENVELOPE":
      case "UNKNOWN_VERSION":
      case "STALE_ENVELOPE":
        throw new SnapshotStorageError("SNAPSHOT_DECRYPT_FAILED", "snapshot storage: envelope verification failed");
      case "INDEX_CORRUPT":
        throw new SnapshotStorageError("SNAPSHOT_INDEX_INVALID", "snapshot storage: vault index is unusable");
      default:
        throw new SnapshotStorageError("SNAPSHOT_STORAGE_FAILURE", "snapshot storage: vault operation failed");
    }
  }
  throw new SnapshotStorageError("SNAPSHOT_STORAGE_FAILURE", "snapshot storage: operation failed");
}

export interface VaultSnapshotStorageOptions {
  /** The async IDB snapshot storage (or any equivalent async KV surface). */
  storage: AsyncSnapshotStorage;
  /** Omitted means locked: both reads and writes fail until unlock(). */
  passphrase?: string;
  /** Tests only; production default (310000) stays inside the pinned vault. */
  iterations?: number;
  /** Logical vault key; defaults to the canonical snapshot key. */
  key?: string;
}

export interface VaultSnapshotStorage extends AsyncSnapshotStorage {
  readonly kind: "vault+async";
  readonly key: string;
  readonly locked: boolean;
  unlock(passphrase: string): void;
  lock(): void;
}

/**
 * Encrypted async path: the pinned vault owns the KDF/AES-GCM envelope and the
 * key lifecycle; this wrapper owns the fail-closed mapping. Only ciphertext
 * envelopes reach the underlying storage, never snapshot plaintext.
 */
export function createVaultSnapshotStorage(options: VaultSnapshotStorageOptions): VaultSnapshotStorage {
  if (
    !options ||
    !options.storage ||
    typeof options.storage.getItem !== "function" ||
    typeof options.storage.setItem !== "function"
  ) {
    throw new SnapshotStorageError("SNAPSHOT_STORAGE_FAILURE", "snapshot storage: storage adapter required");
  }
  const key = options.key ?? SNAPSHOT_STORAGE_KEY;
  if (typeof key !== "string" || key.length === 0) {
    throw new SnapshotStorageError("SNAPSHOT_INVALID_CONFIG", "snapshot storage: logical key must be non-empty");
  }
  const storage = options.storage;
  const vaultStorage: VaultStorage = {
    getItem: (storageKey) => storage.getItem(storageKey),
    setItem: (storageKey, value) => storage.setItem(storageKey, value),
    ...(storage.removeItem ? { removeItem: (storageKey: string) => storage.removeItem!(storageKey) } : {}),
  };
  let vault: Vault | null = null;

  const unlock = (passphrase: string): void => {
    if (typeof passphrase !== "string" || passphrase.length === 0) {
      throw new SnapshotStorageError("SNAPSHOT_INVALID_CONFIG", "snapshot storage: passphrase required");
    }
    try {
      vault = createVault({
        storage: vaultStorage,
        kdf: {
          passphrase,
          ...(options.iterations === undefined ? {} : { iterations: options.iterations }),
        },
      });
    } catch (error) {
      vault = null;
      rethrowFailClosed(error);
    }
  };
  if (options.passphrase !== undefined) unlock(options.passphrase);

  const activeVault = (): Vault => {
    if (!vault) throw new SnapshotStorageError("SNAPSHOT_LOCKED", "snapshot storage: vault is locked");
    return vault;
  };

  return {
    kind: "vault+async",
    key,
    get locked() {
      return vault === null;
    },
    unlock,
    lock: () => {
      vault = null;
    },
    async getItem(): Promise<string | null> {
      const current = activeVault();
      try {
        // Missing/unreadable key is an error, never an empty snapshot.
        return await current.get(key);
      } catch (error) {
        rethrowFailClosed(error);
      }
    },
    async setItem(_requestedKey: string, value: string): Promise<void> {
      const current = activeVault();
      if (typeof value !== "string") {
        throw new SnapshotStorageError("SNAPSHOT_INVALID_DATA", "snapshot storage: invalid value");
      }
      try {
        await current.put(key, value);
      } catch (error) {
        rethrowFailClosed(error);
      }
    },
    async removeItem(): Promise<void> {
      throw new SnapshotStorageError(
        "SNAPSHOT_UNSUPPORTED",
        "snapshot storage: vault-backed removal is not available",
      );
    },
  };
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
  await storage.setItem(SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshot));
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
  const raw = await storage.getItem(SNAPSHOT_STORAGE_KEY);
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
