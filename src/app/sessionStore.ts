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
const MAX_SESSIONS = 30;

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

/** First line of the first prompt, trimmed to a readable sidebar title. */
export function titleFromPrompt(text: string): string {
  const firstLine = text.trim().split(/\r?\n/, 1)[0] ?? "";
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
  private memory: StoredSession[] = [];

  constructor(storage: SessionStorageLike | undefined = browserStorage()) {
    this.storage = storage;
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
    return records.slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SESSIONS);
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
    const next = [record, ...this.all().filter((item) => item.id !== record.id)]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_SESSIONS);
    this.memory = next;
    if (this.storage) {
      try {
        this.storage.setItem(SESSION_STORE_KEY, JSON.stringify(next));
      } catch {
        // Storage may be full or blocked; in-memory state still works.
      }
    }
    return this.list();
  }
}

export default SessionStore;
