/**
 * Browser-local session registry for the WorkBuddy-style shell.
 *
 * The shell previously rendered five hard-coded "recent tasks". This store is
 * the honest replacement: it keeps one JSONL snapshot per real SessionManager
 * in localStorage (no key material) and derives the sidebar list from it. When
 * nothing has been saved the sidebar shows an empty state instead of invented
 * history. Under SSR / storage-disabled browsers it degrades to memory-only.
 *
 * Ownership: App shell (session persistence for the UI).
 */

import { activeSecretValues, scrubText } from "../execution/secret-redaction.ts";

export interface StoredSession {
  /** Stable id of this session; also the x-opencode-session header value. */
  id: string;
  opencodeSessionId: string;
  title: string;
  updatedAt: number;
  /** SessionManager.toJsonl() — the same JSONL the runtime consumes. */
  jsonl: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
}

export interface SessionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const SESSION_STORE_KEY = "oa.wave3.sessions.v1";
/** Key holding the id of the session that must be reopened after a refresh. */
export const ACTIVE_SESSION_KEY = "oa.wave3.active.v1";
export const MAX_SESSIONS = 30;
/**
 * Byte ceiling for the localStorage mirror. localStorage is ≈5 MB per origin;
 * a session JSONL can be hundreds of KB, so the mirror evicts oldest records
 * instead of letting one quota error wipe the whole list (that failure mode is
 * why the durable copy lives in IndexedDB — see `session-history.ts`).
 */
export const MAX_STORE_BYTES = 3 * 1024 * 1024;

function browserStorage(): SessionStorageLike | undefined {
  try {
    const storage = globalThis.localStorage as SessionStorageLike | undefined;
    if (!storage || typeof storage.getItem !== "function" || typeof storage.setItem !== "function") return undefined;
    // Probe: some privacy modes expose the API but throw on access.
    storage.getItem(SESSION_STORE_KEY);
    return storage;
  } catch {
    return undefined;
  }
}

function isStoredSession(value: unknown): value is StoredSession {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<StoredSession>;
  return (
    typeof record.id === "string" &&
    typeof record.title === "string" &&
    typeof record.jsonl === "string" &&
    typeof record.updatedAt === "number"
  );
}

/**
 * First line of the first prompt, trimmed to a readable sidebar title.
 *
 * F1-V2: the secret boundary used to run *after* this truncation, so a secret
 * cut at 47 chars was no longer recognisable and its prefix landed on disk.
 * Cleaning happens on the **full** text first, then the title is cut from the
 * clean string; the fragment fallback in `redactSecrets` is the second net for
 * any caller that still hands a pre-truncated title to a sink.
 */
export function titleFromPrompt(text: string, secrets: readonly string[] = activeSecretValues()): string {
  const cleaned = scrubText(text, secrets).text;
  const firstLine = cleaned.trim().split(/\r?\n/, 1)[0] ?? "";
  return firstLine.length > 48 ? `${firstLine.slice(0, 47)}…` : firstLine || "未命名会话";
}

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return "刚刚";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}小时前`;
  return new Date(timestamp).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

export class SessionStore {
  private readonly storage: SessionStorageLike | undefined;
  private readonly secrets: () => readonly string[];
  private memory: StoredSession[] = [];

  constructor(
    storage: SessionStorageLike | undefined = browserStorage(),
    secrets: () => readonly string[] = () => activeSecretValues(),
  ) {
    this.storage = storage;
    this.secrets = secrets;
  }

  /** Scrub both fields a secret can be echoed into (transcript + sidebar title). */
  private sanitize(record: StoredSession, secrets: readonly string[]): StoredSession {
    const jsonl = scrubText(record.jsonl, secrets);
    const title = scrubText(record.title, secrets);
    if (!jsonl.redacted && !title.redacted) return record;
    return { ...record, jsonl: jsonl.text, title: title.text };
  }

  /** All records, newest first. Malformed storage is ignored, never trusted as content. */
  all(): StoredSession[] {
    let records = this.memory;
    if (this.storage) {
      try {
        const raw = this.storage.getItem(SESSION_STORE_KEY);
        if (raw) {
          const parsed: unknown = JSON.parse(raw);
          if (Array.isArray(parsed)) records = parsed.filter(isStoredSession);
        }
      } catch {
        records = this.memory;
      }
    }
    const secrets = this.secrets();
    const sanitized = records.map((record) => this.sanitize(record, secrets));
    // A mirror written by an older build may still carry plaintext. Scrub it on
    // read as well, and rewrite the key so the plaintext does not survive until
    // the next save.
    if (this.storage && sanitized.some((record, index) => record !== records[index])) {
      try {
        this.storage.setItem(SESSION_STORE_KEY, JSON.stringify(sanitized));
      } catch {
        // Best-effort migration; the returned view is already clean.
        // Residual (A4 R-d', unregistered): the compensating rewrite can fail
        // with no signal, so "the plaintext was scrubbed" is true for the view
        // and false for the disk. Same lock-in case as the mirror write below —
        // see `tests/oa_vault_write_contract.test.ts` → "A4 R-d': ...".
      }
    }
    return sanitized.slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SESSIONS);
  }

  list(): SessionSummary[] {
    return this.all().map(({ id, title, updatedAt }) => ({ id, title, updatedAt }));
  }

  get(id: string): StoredSession | undefined {
    return this.all().find((record) => record.id === id);
  }

  /** Upsert one real session and return the refreshed summary list. */
  save(record: StoredSession): SessionSummary[] {
    if (!record.id || !record.jsonl) return this.list();
    const next = [record, ...this.all().filter((item) => item.id !== record.id)];
    return this.commit(next);
  }

  /**
   * Delete one session from the list (UI delete action). Returns the refreshed
   * summaries; deleting an unknown id is a no-op, never an error.
   */
  remove(id: string): SessionSummary[] {
    if (!id) return this.list();
    return this.commit(this.all().filter((item) => item.id !== id));
  }

  /**
   * Merge records restored from the durable (IndexedDB) layer. Newest wins per
   * id; the byte/count ceiling is applied afterwards, so hydration can never
   * exceed what the synchronous store is willing to hold.
   */
  merge(records: readonly StoredSession[]): SessionSummary[] {
    const byId = new Map<string, StoredSession>();
    for (const record of this.all()) byId.set(record.id, record);
    for (const record of records) {
      if (!isStoredSession(record) || !record.id || !record.jsonl) continue;
      const existing = byId.get(record.id);
      if (!existing || record.updatedAt >= existing.updatedAt) byId.set(record.id, record);
    }
    return this.commit([...byId.values()]);
  }

  /** Id of the session that was active when the page last unloaded (if any). */
  readActiveId(): string | undefined {
    if (!this.storage) return this.memoryActive;
    try {
      return this.storage.getItem(ACTIVE_SESSION_KEY) ?? undefined;
    } catch {
      return undefined;
    }
  }

  writeActiveId(id: string): void {
    this.memoryActive = id;
    if (!this.storage) return;
    try {
      this.storage.setItem(ACTIVE_SESSION_KEY, id);
    } catch {
      // Blocked storage: the in-memory id still drives this page's restore.
      // Residual (A4 R-d', unregistered): losing the active id is silent, so
      // after a reload the operator lands on the default session with no hint
      // that the pointer was dropped. Covered by the same lock-in case in
      // `tests/oa_vault_write_contract.test.ts` → "A4 R-d': ...".
    }
  }

  private memoryActive: string | undefined;

  /** Sort, cap by count and bytes, persist once. Shared by save/remove/merge. */
  private commit(records: readonly StoredSession[]): SessionSummary[] {
    const secrets = this.secrets();
    const sorted = records.map((record) => this.sanitize(record, secrets)).sort((a, b) => b.updatedAt - a.updatedAt);
    const kept: StoredSession[] = [];
    let bytes = 2; // JSON array brackets
    for (const record of sorted) {
      const size = record.jsonl.length;
      if (kept.length > 0 && (kept.length >= MAX_SESSIONS || bytes + size > MAX_STORE_BYTES)) continue;
      kept.push(record);
      bytes += size;
    }
    this.memory = kept;
    if (this.storage) {
      try {
        this.storage.setItem(SESSION_STORE_KEY, JSON.stringify(kept));
      } catch {
        // Storage may be full or blocked; in-memory state still works.
        //
        // Residual (A4 R-d', unregistered): the mirror write is swallowed while
        // the sidebar keeps showing the in-memory record, so "saved" and "not
        // saved" look identical after a reload — the whole session disappears
        // and nothing on screen ever said it might. `history.save` already
        // returns WRITE_FAILED (`session-history.ts:313-315`); this path has no
        // equivalent result type, so the two layers are asymmetric.
        // Registered, not fixed. Locked by `tests/oa_vault_write_contract.test.ts`
        // → "A4 R-d': a failed mirror write stays invisible (known residual
        // lock-in)", which is a known-residual lock-in, NOT a PASS. Making it
        // green needs a `lastWriteError()` channel on this class.
      }
    }
    return this.list();
  }
}

export default SessionStore;
