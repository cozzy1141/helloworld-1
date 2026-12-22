/**
 * ⑤ session history — the app-facing entry points (list / restore / delete).
 *
 * `session-history.ts` owns the durable store and `sessionStore.ts` owns the
 * synchronous localStorage mirror. Neither of them alone is the history the
 * shell shows: before this module the sidebar read the mirror only, the restore
 * path read the mirror only, and delete fired the durable remove into the void.
 * That produced three visible lies on a machine where the two layers disagree
 * (mirror quota-evicted, mirror cleared, another tab wrote the durable record):
 *
 *   - list:   a session present in IndexedDB but missing from the mirror was
 *             invisible, even though the mount hydration had just read it;
 *   - restore: `sessionStore.get(id)` → `undefined` → silent no-op (click did
 *             nothing, no message);
 *   - delete: `void history.remove(id)` → the list dropped the row, the durable
 *             record survived, so the next reload resurrected it.
 *
 * This gateway is the single place those three entry points resolve, so the
 * precedence rules live in one testable function instead of in JSX:
 *
 *   list    durable ∪ mirror, newest-per-id wins, mirror-only rows preserved
 *   restore mirror first (sync, same page), durable fallback; the chosen record
 *           is merged back into the mirror so later sync reads agree
 *   delete  mirror + durable as one operation; a durable failure is *reverted*
 *           (the record is merged back) so the UI cannot show a deletion that
 *           a reload will undo
 *
 * Secret boundary: every record entering or leaving this module has already
 * passed `scrubText` inside the two stores; the gateway adds no new write path
 * and performs no payload transformation of its own.
 *
 * Ownership: App shell (history UI contract).
 */

import type { HistoryRecord, SessionHistoryStore } from "./session-history.ts";
import type { SessionStore, SessionSummary, StoredSession } from "./sessionStore.ts";
import { SessionManager } from "../session/manager.ts";

/** Where a restored record came from; `durable` means the mirror had no copy. */
export type HistoryRestoreSource = "mirror" | "durable";

export type HistoryListSource = "durable+mirror" | "mirror";

export interface HistoryListSnapshot {
  /** Sidebar rows, newest first, deduplicated by id. */
  summaries: SessionSummary[];
  /** Records hydrated from the durable layer this call (0 when unavailable). */
  hydrated: number;
  /** Durable ids whose stored bytes could not be parsed (quarantined by store). */
  corrupt: string[];
  /** `mirror` means the durable layer was absent/failing; the list is honest but shorter. */
  source: HistoryListSource;
}

export interface HistoryRestoreResult {
  ok: boolean;
  id: string;
  /** Present when `ok`; the exact record the shell should open. */
  record?: StoredSession;
  source?: HistoryRestoreSource;
  /** Entries recovered from the JSONL (fidelity probe for the UI/report). */
  entries?: number;
  reason?: "NOT_FOUND" | "PARSE_FAILED";
  /** Decoder message for `PARSE_FAILED`; never contains payload text. */
  detail?: string;
}

export interface HistoryDeleteResult {
  ok: boolean;
  id: string;
  /** Sidebar rows after the operation (empty when the id was unknown). */
  summaries: SessionSummary[];
  removedFromMirror: boolean;
  removedFromDurable: boolean;
  /** false when the id existed in neither layer — delete is idempotent, not an error. */
  existed: boolean;
  reason?: "NOT_FOUND" | "DELETE_FAILED";
}

/** Structural decoder seam: lets tests (and the shell) use the real SessionManager. */
export type HistoryDecoder = (jsonl: string) => { entries: number; sessionId?: string };

export interface SessionHistoryGatewayDeps {
  history: Pick<SessionHistoryStore, "get" | "list" | "remove" | "kind"> & {
    readonly durable?: boolean;
  };
  sessions: Pick<SessionStore, "all" | "get" | "merge" | "remove" | "list">;
  /** Defaults to a line-count probe; the shell passes `SessionManager.fromJsonl`. */
  decode?: HistoryDecoder;
}

const defaultDecode: HistoryDecoder = (jsonl) => {
  const lines = jsonl.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length === 0) throw new Error("EMPTY_JSONL");
  let entries = 0;
  let sessionId: string | undefined;
  for (const line of lines) {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object") throw new Error("NON_OBJECT_LINE");
    const type = (parsed as { type?: unknown }).type;
    if (type === "header") {
      const headerId = (parsed as { opencodeSessionId?: unknown }).opencodeSessionId;
      if (typeof headerId === "string") sessionId = headerId;
      continue;
    }
    if (typeof type !== "string") throw new Error("MISSING_ENTRY_TYPE");
    entries += 1;
  }
  return { entries, ...(sessionId ? { sessionId } : {}) };
};

/**
 * The typeless first line a session JSONL starts with (`{"opencodeSessionId":…}`).
 *
 * `SessionManager.toJsonl()` emits it. `parseSessionJsonl()` skips every
 * line without a `type`; since OA-GAP-Q6 `SessionManager.fromJsonl()`
 * itself retains that typeless header (it carries export `leafId`/`title`),
 * but this helper remains the shell's explicit re-attachment point and
 * supplies the record-id fallback when the header line is missing.
 */
export function jsonlHeader(jsonl: string): { opencodeSessionId?: string } | undefined {
  for (const raw of jsonl.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (!value || typeof value !== "object") return undefined;
    const object = value as Record<string, unknown>;
    if (typeof object.type === "string") return undefined; // first entry → header was absent
    return object as { opencodeSessionId?: string };
  }
  return undefined;
}

/**
 * Build the manager a restored record should open: entries from the real
 * parser, header re-attached so the fidelity round-trip is not lossy. Falls back
 * to the record's own `opencodeSessionId` when the header line is missing.
 * (Since OA-GAP-Q6 `fromJsonl` already retains a typeless header; the
 * re-attachment here is idempotent and covers the fallback-id case.)
 */
export function restoreSessionManager(
  jsonl: string,
  systemPrompt = "",
  fallbackSessionId?: string,
): SessionManager {
  const parsed = SessionManager.fromJsonl(jsonl, systemPrompt);
  const header =
    jsonlHeader(jsonl) ??
    (fallbackSessionId ? ({ opencodeSessionId: fallbackSessionId } as Record<string, unknown>) : undefined);
  if (!header) return parsed;
  // `parsed` already resolved the leaf (export header `leafId` when present,
  // else the last entry); carry it explicitly so the header-preserving
  // rebuild below does not silently jump the leaf back to the last entry
  // after a navigate/fork was persisted (OA-GAP-Q6).
  return SessionManager.inMemory({ systemPrompt, entries: parsed.entries, header, leafId: parsed.leafId });
}

function newest(a: StoredSession, b: StoredSession): StoredSession {
  return a.updatedAt >= b.updatedAt ? a : b;
}

/**
 * A fresh, untouched session snapshot is a header-only export:
 * `{"opencodeSessionId":"…","title":"未命名会话"}\n` with zero entries.
 * That is a valid restorable session (empty pane), not corrupt bytes. Only a
 * single typeless JSON object line carrying an opencodeSessionId qualifies;
 * garbage like `{not jsonl` still fails as PARSE_FAILED/NO_ENTRIES.
 */
function isHeaderOnlyExport(jsonl: string): boolean {
  const lines = jsonl.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length !== 1) return false;
  let value: unknown;
  try {
    value = JSON.parse(lines[0]);
  } catch {
    return false;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const object = value as Record<string, unknown>;
  if (typeof object.type === "string") return false;
  return typeof object.opencodeSessionId === "string" && object.opencodeSessionId.length > 0;
}

export class SessionHistoryGateway {
  private readonly history: SessionHistoryGatewayDeps["history"];
  private readonly sessions: SessionHistoryGatewayDeps["sessions"];
  private readonly decode: HistoryDecoder;
  /** In-flight deletes, so a double click cannot interleave two index rewrites. */
  private readonly deleting = new Map<string, Promise<HistoryDeleteResult>>();

  constructor(deps: SessionHistoryGatewayDeps) {
    this.history = deps.history;
    this.sessions = deps.sessions;
    this.decode = deps.decode ?? defaultDecode;
  }

  /** True when the durable layer exists (IDB or memory fallback in tests/SSR). */
  durableAvailable(): boolean {
    return this.history.kind !== "none";
  }

  /**
   * Read the history for the sidebar: durable ∪ mirror.
   *
   * The durable read is authoritative for records the mirror lost; the mirror
   * still holds the freshest bytes for a session saved this page (its write is
   * synchronous, the durable write is fire-and-forget). Per id the newer
   * `updatedAt` wins, mirror-only and durable-only rows both survive.
   */
  async list(): Promise<HistoryListSnapshot> {
    let mirrored: StoredSession[] = [];
    try {
      mirrored = this.sessions.all();
    } catch {
      mirrored = [];
    }
    if (!this.durableAvailable()) {
      return { summaries: sortSummaries(mirrored), hydrated: 0, corrupt: [], source: "mirror" };
    }
    let durableRecords: HistoryRecord[] = [];
    let corrupt: string[] = [];
    try {
      const result = await this.history.list();
      durableRecords = result.records;
      corrupt = result.corrupt;
    } catch {
      // A failing durable read must not empty the sidebar: fall back to the
      // mirror and say so, rather than presenting "no history" as a fact.
      return { summaries: sortSummaries(mirrored), hydrated: 0, corrupt: [], source: "mirror" };
    }
    if (durableRecords.length === 0) {
      return { summaries: sortSummaries(mirrored), hydrated: 0, corrupt, source: "durable+mirror" };
    }
    // Hydrate the mirror so every synchronous reader (list/get on the same
    // render) sees the durable rows too; `merge` is newest-wins per id.
    let summaries: SessionSummary[] = sortSummaries(mirrored);
    try {
      summaries = this.sessions.merge(durableRecords.map(toStored));
    } catch {
      summaries = sortSummaries(mirrored);
    }
    return { summaries, hydrated: durableRecords.length, corrupt, source: "durable+mirror" };
  }

  /**
   * Resolve one session for restore.
   *
   * Mirror first so the common same-page click stays synchronous-ish and picks
   * up unsaved-to-durable changes; then the durable record (the whole point of
   * this lane: a durable-only session must restore instead of silently doing
   * nothing). The chosen record is validated by the decoder, and a durable hit
   * is merged back into the mirror on success so the next sync read agrees.
   */
  async restore(id: string): Promise<HistoryRestoreResult> {
    if (!id) return { ok: false, id, reason: "NOT_FOUND" };
    const mirrored = this.sessions.get(id);
    let durable: StoredSession | undefined;
    if (this.durableAvailable()) {
      try {
        const record = await this.history.get(id);
        if (record) durable = toStored(record);
      } catch {
        durable = undefined;
      }
    }
    const candidates: Array<{ record: StoredSession; source: HistoryRestoreSource }> = [];
    if (mirrored) candidates.push({ record: mirrored, source: "mirror" });
    if (durable) candidates.push({ record: durable, source: "durable" });
    if (candidates.length === 0) return { ok: false, id, reason: "NOT_FOUND" };

    const chosen =
      candidates.length === 1
        ? candidates[0]
        : newest(candidates[0].record, candidates[1].record) === candidates[0].record
          ? candidates[0]
          : candidates[1];

    let decoded: { entries: number; sessionId?: string };
    try {
      decoded = this.decode(chosen.record.jsonl);
    } catch (error) {
      return {
        ok: false,
        id,
        source: chosen.source,
        reason: "PARSE_FAILED",
        detail: error instanceof Error ? error.message : "DECODE_FAILED",
      };
    }
    if (decoded.entries === 0 && !isHeaderOnlyExport(chosen.record.jsonl)) {
      // A corrupt record with no parsable entries cannot restore to anything
      // the shell can render; a legitimate header-only empty session can.
      return { ok: false, id, source: chosen.source, reason: "PARSE_FAILED", detail: "NO_ENTRIES" };
    }
    if (chosen.source === "durable") {
      // Fidelity: the durable bytes are now the source of truth for this id;
      // mirror them so a later synchronous `get()` cannot return a stale copy.
      try {
        this.sessions.merge([chosen.record]);
      } catch {
        // Mirror write failure does not invalidate the restore we just validated.
      }
    }
    return { ok: true, id, record: chosen.record, source: chosen.source, entries: decoded.entries };
  }

  /**
   * Delete one session from both layers.
   *
   * Order matters: the mirror is removed first (the row disappears immediately)
   * and the durable delete is awaited. When the durable delete fails the record
   * is merged back into the mirror and `ok: false` is returned — the row
   * reappears with an error instead of vanishing until the next reload.
   * Deleting an id that exists in neither layer is idempotent (`existed: false`).
   */
  async delete(id: string): Promise<HistoryDeleteResult> {
    if (!id) {
      return { ok: false, id, summaries: this.safeList(), removedFromMirror: false, removedFromDurable: false, existed: false, reason: "NOT_FOUND" };
    }
    const pending = this.deleting.get(id);
    if (pending) return pending;
    const run = this.deleteOnce(id).finally(() => this.deleting.delete(id));
    this.deleting.set(id, run);
    return run;
  }

  private async deleteOnce(id: string): Promise<HistoryDeleteResult> {
    const mirroredBefore = this.sessions.get(id);
    let durableBefore: StoredSession | undefined;
    if (this.durableAvailable()) {
      try {
        const record = await this.history.get(id);
        if (record) durableBefore = toStored(record);
      } catch {
        durableBefore = undefined;
      }
    }
    if (!mirroredBefore && !durableBefore) {
      return { ok: false, id, summaries: this.safeList(), removedFromMirror: false, removedFromDurable: false, existed: false, reason: "NOT_FOUND" };
    }

    let summaries = mirroredBefore ? this.sessions.remove(id) : this.safeList();
    const removedFromMirror = Boolean(mirroredBefore);

    if (!this.durableAvailable()) {
      // No durable layer: the mirror delete is the whole operation and is final.
      return { ok: true, id, summaries, removedFromMirror, removedFromDurable: false, existed: true };
    }

    let removedFromDurable = false;
    try {
      removedFromDurable = await this.history.remove(id);
    } catch {
      removedFromDurable = false;
    }
    if (!removedFromDurable && durableBefore) {
      // Roll back the optimistic mirror delete: showing "deleted" for a record
      // the durable layer still holds is exactly the resurrection bug.
      try {
        summaries = this.sessions.merge([durableBefore]);
      } catch {
        summaries = this.safeList();
      }
      return { ok: false, id, summaries, removedFromMirror: false, removedFromDurable: false, existed: true, reason: "DELETE_FAILED" };
    }
    return { ok: true, id, summaries, removedFromMirror, removedFromDurable, existed: true };
  }

  private safeList(): SessionSummary[] {
    try {
      return sortSummaries(this.sessions.all());
    } catch {
      return [];
    }
  }
}

function toStored(record: HistoryRecord): StoredSession {
  return {
    id: record.id,
    opencodeSessionId: record.opencodeSessionId || record.id,
    title: record.title,
    updatedAt: record.updatedAt,
    jsonl: record.jsonl,
  };
}

function sortSummaries(records: readonly StoredSession[]): SessionSummary[] {
  const seen = new Set<string>();
  const rows: SessionSummary[] = [];
  for (const record of records.slice().sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (!record.id || seen.has(record.id)) continue;
    seen.add(record.id);
    rows.push({ id: record.id, title: record.title, updatedAt: record.updatedAt });
  }
  return rows;
}

export function createSessionHistoryGateway(deps: SessionHistoryGatewayDeps): SessionHistoryGateway {
  return new SessionHistoryGateway(deps);
}

export default SessionHistoryGateway;
