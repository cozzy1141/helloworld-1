/**
 * Durable, browser-local session history (⑤ 会话历史持久化).
 *
 * Rationale for IndexedDB over localStorage: a session snapshot is one JSONL
 * string that grows with the transcript (easily hundreds of KB). localStorage
 * is synchronous, capped near 5 MB and — as the previous SessionStore did —
 * rewrites one giant key on every append, so a single quota error silently
 * drops the whole history. IndexedDB stores one record per session, so a write
 * failure or a corrupt record can never take the rest down with it, and quota
 * can be probed through `navigator.storage.estimate()`.
 *
 * Contract (deliberately small):
 *   - save(record)     upsert one session, then evict by count + bytes (LRU)
 *   - list()/get(id)   newest-first, corrupt records are quarantined per key
 *   - remove(id)       transactional delete
 *   - secret boundary  a persisted payload never contains a credential value
 *
 * Failure posture: every operation resolves; nothing here throws into render.
 * When IndexedDB is unavailable the caller keeps using the localStorage
 * SessionStore — this module never fakes a durable write.
 *
 * Ownership: App shell (persistence), same as SessionStore.
 */

import { createIdbAdapter, IdbAdapterError, type IdbAdapter } from "../execution/idb-adapter.ts";
import { activeSecretValues, scrubText, REDACTED } from "../execution/secret-redaction.ts";

export { redactSecrets, REDACTED } from "../execution/secret-redaction.ts";

export interface HistoryRecord {
  id: string;
  opencodeSessionId: string;
  title: string;
  updatedAt: number;
  /** `SessionManager.toJsonl()` snapshot (already secret-free by contract). */
  jsonl: string;
}

export interface HistoryWriteResult {
  stored: boolean;
  /** Machine-readable reason when `stored === false`; never contains payload. */
  reason?: "EMPTY" | "TOO_LARGE" | "BACKEND_UNAVAILABLE" | "WRITE_FAILED";
  /** true when a secret appeared in the transcript and was redacted before write. */
  redacted?: boolean;
  /** Sessions dropped by the post-write eviction pass. */
  evicted: string[];
}

export interface HistoryListResult {
  records: HistoryRecord[];
  /** Session ids whose stored payload could not be read/parsed (quarantined). */
  corrupt: string[];
}

/** Async string KV surface; satisfies both IDB and localStorage adapters. */
export interface HistoryBackend {
  readonly kind: "indexeddb" | "localstorage" | "memory";
  readonly durable: boolean;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export const HISTORY_KEY_PREFIX = "oa.history.session.v1.";
export const HISTORY_INDEX_KEY = "oa.history.index.v1";
/** Keep the persisted corpus bounded; UI list uses the same ceiling. */
export const MAX_HISTORY_RECORDS = 30;
/** 3 MiB total keeps the localStorage fallback (≈5 MB) inside quota. */
export const MAX_HISTORY_BYTES = 3 * 1024 * 1024;
/** One oversized snapshot is refused rather than evicting everything else. */
export const MAX_RECORD_BYTES = 1.5 * 1024 * 1024;

const encoder = new TextEncoder();
const bytesOf = (text: string): number => encoder.encode(text).length;

/* ------------------------------------------------------------------ backends */

export function createMemoryBackend(): HistoryBackend {
  const map = new Map<string, string>();
  return {
    kind: "memory",
    durable: false,
    async get(key) {
      return map.has(key) ? (map.get(key) as string) : null;
    },
    async set(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
    async keys() {
      return [...map.keys()];
    },
  };
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
  key?(index: number): string | null;
  readonly length?: number;
}

/** localStorage fallback — same key namespace, still one record per session. */
export function createStorageBackend(storage: StorageLike): HistoryBackend {
  return {
    kind: "localstorage",
    durable: true,
    async get(key) {
      return storage.getItem(key);
    },
    async set(key, value) {
      // A4 session-history.ts:116 review (no change needed): `setItem` is not
      // wrapped here on purpose. The throw propagates to `save()`'s try at
      // `:313`, which returns `{ stored: false, reason: "WRITE_FAILED" }` — a
      // visible result the caller renders. Swallowing it here would be the
      // silent-failure bug this lane exists to prevent.
      storage.setItem(key, value);
    },
    async delete(key) {
      storage.removeItem?.(key);
    },
    async keys() {
      const out: string[] = [];
      const count = storage.length ?? 0;
      for (let index = 0; index < count; index += 1) {
        const key = storage.key?.(index);
        if (key) out.push(key);
      }
      return out;
    },
  };
}

export function createIdbBackend(options: { dbName?: string; storeName?: string; maxEntries?: number; maxBytes?: number } = {}): HistoryBackend {
  const adapter: IdbAdapter = createIdbAdapter({
    dbName: options.dbName ?? "one-agent-session-history",
    storeName: options.storeName ?? "sessions",
    version: 1,
    // Store-level safety net; the history layer evicts by its own policy first.
    maxEntries: options.maxEntries ?? MAX_HISTORY_RECORDS * 2,
    maxBytes: options.maxBytes ?? MAX_HISTORY_BYTES * 2,
  });
  return {
    kind: "indexeddb",
    durable: true,
    get: (key) => adapter.get<string>(key),
    async set(key, value) {
      await adapter.put(key, value);
    },
    async delete(key) {
      await adapter.delete(key);
    },
    async keys() {
      const records = await adapter.list<string>();
      return records.map((record) => record.key);
    },
  };
}

/** Resolve a backend once: IndexedDB → localStorage → memory (never throws). */
export function resolveHistoryBackend(scope: {
  indexedDB?: IDBFactory | null;
  localStorage?: StorageLike | null;
} = globalThis as never): HistoryBackend {
  const factory = (scope as { indexedDB?: IDBFactory | null }).indexedDB;
  if (factory && typeof factory.open === "function") return createIdbBackend();
  const storage = (scope as { localStorage?: StorageLike | null }).localStorage;
  if (storage && typeof storage.getItem === "function") return createStorageBackend(storage);
  return createMemoryBackend();
}

/* -------------------------------------------------------------------- secrets */

// Redaction lives in `secret-redaction.ts` so every sink (this store, the
// localStorage mirror, task/cron documents) shares one boundary. `redactSecrets`
// and `REDACTED` are re-exported above for existing callers/tests.

/* ---------------------------------------------------------------------- store */

export interface SessionHistoryStoreOptions {
  backend?: HistoryBackend;
  now?: () => number;
  maxRecords?: number;
  maxBytes?: number;
  maxRecordBytes?: number;
}

function isRecord(value: unknown): value is HistoryRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<HistoryRecord>;
  return (
    typeof record.id === "string" &&
    record.id.length > 0 &&
    typeof record.title === "string" &&
    typeof record.jsonl === "string" &&
    typeof record.updatedAt === "number" &&
    Number.isFinite(record.updatedAt)
  );
}

interface IndexEntry {
  id: string;
  updatedAt: number;
  bytes: number;
}

function parseIndex(raw: string | null): IndexEntry[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is IndexEntry => {
      if (!entry || typeof entry !== "object") return false;
      const item = entry as Partial<IndexEntry>;
      return typeof item.id === "string" && typeof item.updatedAt === "number" && typeof item.bytes === "number";
    });
  } catch {
    // A corrupt index is rebuildable from the record keys, never fatal.
    return [];
  }
}

export class SessionHistoryStore {
  private readonly backend: HistoryBackend | undefined;
  private readonly now: () => number;
  private readonly maxRecords: number;
  private readonly maxBytes: number;
  private readonly maxRecordBytes: number;
  private lastEvicted: string[] = [];

  constructor(options: SessionHistoryStoreOptions = {}) {
    this.backend = options.backend;
    this.now = options.now ?? (() => Date.now());
    this.maxRecords = options.maxRecords ?? MAX_HISTORY_RECORDS;
    this.maxBytes = options.maxBytes ?? MAX_HISTORY_BYTES;
    this.maxRecordBytes = options.maxRecordBytes ?? MAX_RECORD_BYTES;
  }

  get durable(): boolean {
    return this.backend?.durable === true;
  }

  get kind(): string {
    return this.backend?.kind ?? "none";
  }

  private get store(): HistoryBackend {
    if (this.backend) return this.backend;
    throw new IdbAdapterError("IDB_UNAVAILABLE", "session history: no backend");
  }

  private hasBackend(): boolean {
    return Boolean(this.backend);
  }

  private recordKey(id: string): string {
    return `${HISTORY_KEY_PREFIX}${id}`;
  }

  /** Index is an optimization; every read falls back to the record keys. */
  private async readIndex(): Promise<IndexEntry[]> {
    const entries = parseIndex(await this.store.get(HISTORY_INDEX_KEY));
    if (entries.length > 0) return entries;
    const rebuilt: IndexEntry[] = [];
    for (const key of await this.store.keys()) {
      if (!key.startsWith(HISTORY_KEY_PREFIX)) continue;
      const raw = await this.store.get(key);
      if (!raw) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed)) continue;
        rebuilt.push({ id: parsed.id, updatedAt: parsed.updatedAt, bytes: bytesOf(raw) });
      } catch {
        rebuilt.push({ id: key.slice(HISTORY_KEY_PREFIX.length), updatedAt: 0, bytes: 0 });
      }
    }
    return rebuilt.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private async writeIndex(entries: readonly IndexEntry[]): Promise<void> {
    const sorted = entries.slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, this.maxRecords);
    await this.store.set(HISTORY_INDEX_KEY, JSON.stringify(sorted));
  }

  /**
   * Persist one session. The redaction whitelist defaults to every value in the
   * session `SecretSink` (provider key + MCP auth headers); `options.secrets`
   * adds caller-specific values. Both the transcript and the sidebar title are
   * scrubbed before encoding, so a secret echoed into either can never reach
   * the backend bytes.
   */
  async save(record: HistoryRecord, options: { secrets?: readonly string[] } = {}): Promise<HistoryWriteResult> {
    if (!this.hasBackend()) return { stored: false, reason: "BACKEND_UNAVAILABLE", evicted: [] };
    if (!record || typeof record.id !== "string" || !record.id || typeof record.jsonl !== "string") {
      return { stored: false, reason: "EMPTY", evicted: [] };
    }
    const secrets = activeSecretValues(options.secrets ?? []);
    const jsonl = scrubText(record.jsonl, secrets);
    const title = scrubText(record.title, secrets);
    const payload: HistoryRecord = { ...record, title: title.text, jsonl: jsonl.text };
    const redacted = jsonl.redacted || title.redacted;
    const encoded = JSON.stringify(payload);
    const bytes = bytesOf(encoded);
    if (bytes > this.maxRecordBytes) return { stored: false, reason: "TOO_LARGE", evicted: [] };

    try {
      await this.store.set(this.recordKey(record.id), encoded);
      const index = (await this.readIndex()).filter((entry) => entry.id !== record.id);
      index.push({ id: record.id, updatedAt: record.updatedAt, bytes });
      const evicted = await this.evict(index);
      this.lastEvicted = evicted;
      return { stored: true, evicted, ...(redacted ? { redacted: true } : {}) };
    } catch {
      return { stored: false, reason: "WRITE_FAILED", evicted: [] };
    }
  }

  /** Count + byte LRU eviction, oldest `updatedAt` first. Never evicts the newest. */
  private async evict(index: IndexEntry[]): Promise<string[]> {
    let entries = index.slice().sort((a, b) => b.updatedAt - a.updatedAt);
    const evicted: string[] = [];
    const totalBytes = (): number => entries.reduce((sum, entry) => sum + entry.bytes, 0);
    while (entries.length > this.maxRecords || (totalBytes() > this.maxBytes && entries.length > 1)) {
      const victim = entries.pop();
      if (!victim) break;
      evicted.push(victim.id);
      try {
        await this.store.delete(this.recordKey(victim.id));
      } catch {
        // A failed delete leaves an orphan key; the index stays authoritative.
      }
    }
    entries = entries.slice(0, this.maxRecords);
    try {
      await this.writeIndex(entries);
    } catch {
      // Index write failure must not fail the caller's save.
    }
    return evicted;
  }

  /** Newest-first valid records; unreadable payloads are quarantined+removed. */
  async list(): Promise<HistoryListResult> {
    if (!this.hasBackend()) return { records: [], corrupt: [] };
    const records: HistoryRecord[] = [];
    const corrupt: string[] = [];
    let index: IndexEntry[];
    try {
      index = await this.readIndex();
    } catch {
      return { records: [], corrupt: [] };
    }
    const seen = new Set<string>();
    for (const entry of index) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      let raw: string | null = null;
      try {
        raw = await this.store.get(this.recordKey(entry.id));
      } catch {
        corrupt.push(entry.id);
        continue;
      }
      if (raw === null) continue; // index/record drift: nothing to show, no crash
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        corrupt.push(entry.id);
        await this.forget(entry.id);
        continue;
      }
      if (!isRecord(parsed)) {
        corrupt.push(entry.id);
        await this.forget(entry.id);
        continue;
      }
      records.push(parsed);
    }
    return { records: records.sort((a, b) => b.updatedAt - a.updatedAt), corrupt };
  }

  async get(id: string): Promise<HistoryRecord | undefined> {
    if (!this.hasBackend() || !id) return undefined;
    try {
      const raw = await this.store.get(this.recordKey(id));
      if (!raw) return undefined;
      const parsed: unknown = JSON.parse(raw);
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  async remove(id: string): Promise<boolean> {
    if (!this.hasBackend() || !id) return false;
    try {
      await this.store.delete(this.recordKey(id));
      const index = (await this.readIndex()).filter((entry) => entry.id !== id);
      await this.writeIndex(index);
      return true;
    } catch {
      return false;
    }
  }

  async clear(): Promise<void> {
    if (!this.hasBackend()) return;
    try {
      for (const key of await this.store.keys()) {
        if (key.startsWith(HISTORY_KEY_PREFIX) || key === HISTORY_INDEX_KEY) await this.store.delete(key);
      }
    } catch {
      // Best-effort; a failed clear is reported by an empty list(), not a throw.
    }
  }

  /** Diagnostic: ids dropped by the most recent save's eviction pass. */
  evictedByLastWrite(): readonly string[] {
    return this.lastEvicted;
  }

  private async forget(id: string): Promise<void> {
    try {
      await this.store.delete(this.recordKey(id));
      const index = (await this.readIndex()).filter((entry) => entry.id !== id);
      await this.writeIndex(index);
    } catch {
      // Quarantine is best-effort; list() already excluded the record.
    }
  }
}

/** Store bound to the best backend this scope offers (IDB → localStorage → memory). */
export function createSessionHistory(options: SessionHistoryStoreOptions = {}): SessionHistoryStore {
  if (options.backend) return new SessionHistoryStore(options);
  let backend: HistoryBackend;
  try {
    backend = resolveHistoryBackend();
  } catch {
    backend = createMemoryBackend();
  }
  return new SessionHistoryStore({ ...options, backend });
}

export default SessionHistoryStore;
