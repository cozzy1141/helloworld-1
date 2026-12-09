/**
 * JSONL session tree manager.
 *
 * A thin, in-memory (and JSONL-serialisable) owner of a Pi-style session: a flat
 * list of append-only entries linked by `parentId`, a movable `leafId`, tree
 * navigation (revert), and branching (fork) that records a `BranchSummaryEntry`
 * for the abandoned continuation.
 *
 * Entry shapes are reused verbatim from `src/compaction/entries.ts`
 * (`CompactionEntry` / `BranchSummaryEntry` / `MessageEntry` …), so a session
 * written here is the same JSONL the compaction runtime consumes and the Wave 0
 * backtest validates. Nothing here duplicates that projection logic — transcript
 * rebuild and branch walking delegate to `entries.ts`.
 *
 * `SessionManager.inMemory()` backs tests and the UI without touching disk.
 *
 * Ownership: UI group (session manager).
 */

import {
  appendEntry,
  appendJsonlLine,
  createBranchSummaryEntry,
  getBranchEntries,
  rebuildTranscript,
  parseSessionJsonl,
  serializeSessionEntry,
  type BranchSummaryEntry,
  type EntryTimestamp,
  type MessageEntry,
  type MetadataEntry,
  type SessionEntry,
  type SessionState,
  type TranscriptMessage,
} from "../compaction/entries.ts";

export interface SessionTreeNode {
  entry: SessionEntry;
  children: SessionTreeNode[];
  /** On the path from a root to the current leaf. */
  active: boolean;
  /** The current leaf. */
  leaf: boolean;
}

export interface NavigateResult {
  fromLeafId: string | null;
  toEntryId: string;
  /** Number of children of the target entry — >1 means it is a branch point. */
  branches: number;
}

export interface ForkOptions {
  /** Summary text; auto-derived from the abandoned branch when omitted. */
  summary?: string;
  /** Entry to attach the new branch to. Defaults to the current leaf. */
  atId?: string | null;
  /** Tip of the abandoned branch being summarised. Defaults to the reverted tip. */
  fromId?: string;
  parentId?: string | null;
  timestamp?: EntryTimestamp;
}

function newId(prefix: string): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block) {
      const typed = block as { type?: string; text?: string };
      if (typed.type === "text" && typeof typed.text === "string") text += typed.text;
    }
  }
  return text;
}

function entryText(entry: SessionEntry): string {
  switch (entry.type) {
    case "message":
      return textOfContent(entry.message?.content);
    case "custom_message":
      return textOfContent(entry.content);
    case "branch_summary":
    case "compaction":
      return entry.summary;
    default:
      return "";
  }
}

export interface SessionManagerOptions {
  systemPrompt?: string;
  entries?: SessionEntry[];
  header?: Record<string, unknown>;
  /**
   * Explicit write pointer (OA-GAP-Q6). Honoured only when it names an
   * existing entry; otherwise the legacy fallback (last entry) applies.
   * This is what makes a navigate-then-export round-trip lossless: the
   * flat JSONL entry order alone cannot encode a leaf in the middle.
   */
  leafId?: string | null;
}

/**
 * `leafId` travels in the export header line as transport metadata, but the
 * manager's own leaf lives in `state.leafId`. Strip it from the stored
 * header so a stale value can never be re-emitted by `toJsonl()` (which
 * writes the stored header verbatim) and mislead a later `fromJsonl`.
 */
function sanitizeSessionHeader(header: Record<string, unknown>): Record<string, unknown> | undefined {
  const { leafId: _transportLeafId, ...rest } = header;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/** First content line when it is a typeless header object, else undefined. */
function firstTypelessHeaderLine(jsonl: string): Record<string, unknown> | undefined {
  for (const raw of jsonl.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    // A typed first line is an entry (or a typed-session header already
    // captured by the parser); only a typeless object is our header line.
    return typeof (value as Record<string, unknown>).type === "string" ? undefined : (value as Record<string, unknown>);
  }
  return undefined;
}

export class SessionManager {
  readonly state: SessionState;
  private readonly systemPrompt: string;
  private abandonedTip: string | null = null;

  private constructor(state: SessionState, systemPrompt: string) {
    this.state = state;
    this.systemPrompt = systemPrompt;
  }

  static inMemory(options: SessionManagerOptions = {}): SessionManager {
    const entries = (options.entries ?? []).slice();
    const requestedLeaf =
      typeof options.leafId === "string" && entries.some((entry) => entry.id === options.leafId)
        ? options.leafId
        : undefined;
    const leafId = requestedLeaf ?? (entries.length > 0 ? entries[entries.length - 1].id : null);
    const header = options.header ? sanitizeSessionHeader(options.header) : undefined;
    const state: SessionState = {
      entries,
      leafId,
      ...(header ? { header } : {}),
    };
    return new SessionManager(state, options.systemPrompt ?? "");
  }

  static fromJsonl(jsonl: string, systemPrompt = ""): SessionManager {
    const parsed = parseSessionJsonl(jsonl);
    // `parseSessionJsonl` captures typed-session headers but skips typeless
    // lines entirely — and the typeless first line is exactly where our
    // export header (opencodeSessionId/title/leafId) lives. Scan for it
    // explicitly so the leaf/title survive a plain `fromJsonl` replay.
    const header = parsed.header ?? firstTypelessHeaderLine(jsonl);
    const headerLeafId =
      header && typeof header.leafId === "string" ? header.leafId : undefined;
    return SessionManager.inMemory({
      systemPrompt,
      entries: parsed.entries,
      ...(header ? { header } : {}),
      ...(headerLeafId ? { leafId: headerLeafId } : {}),
    });
  }

  /**
   * Deep copy (OA-GAP-Q6 clone semantics): entries round-trip through the
   * same JSON normalisation that lands on disk, header and — crucially —
   * the current leaf carry over even when the leaf is not the last entry.
   */
  clone(): SessionManager {
    const header = this.state.header ? { ...this.state.header } : undefined;
    return SessionManager.inMemory({
      systemPrompt: this.systemPrompt,
      entries: this.state.entries.map((entry) => SessionManager.normalize(entry)),
      ...(header ? { header } : {}),
      leafId: this.state.leafId,
    });
  }

  get entries(): SessionEntry[] {
    return this.state.entries.slice();
  }

  get leafId(): string | null {
    return this.state.leafId;
  }

  get header(): Record<string, unknown> | undefined {
    return this.state.header;
  }

  hasEntry(id: string): boolean {
    return this.state.entries.some((entry) => entry.id === id);
  }

  /** Append an already-built entry, defaulting its parent to the current leaf. */
  append(entry: SessionEntry): SessionEntry {
    const stored = appendEntry(this.state, {
      ...entry,
      parentId: entry.parentId ?? this.state.leafId,
    } as SessionEntry);
    return stored;
  }

  appendMessage(message: TranscriptMessage): MessageEntry {
    const entry: MessageEntry = {
      type: "message",
      id: newId("msg"),
      parentId: this.state.leafId,
      timestamp: new Date().toISOString(),
      message,
    };
    appendEntry(this.state, entry);
    return entry;
  }

  appendBranchSummary(input: { summary: string; fromId: string; atId?: string | null }): BranchSummaryEntry {
    const entry = createBranchSummaryEntry({
      summary: input.summary,
      fromId: input.fromId,
      parentId: input.atId ?? this.state.leafId,
    });
    appendEntry(this.state, entry);
    return entry;
  }

  /**
   * OA-GAP-Q5 producer for Pi's `thinking_level_change` metadata entry.
   * This is the first production writer of that entry type: `entries.ts`
   * already parses/renders it and `SessionTree` already displays it, but
   * nothing emitted it before. The level is stored verbatim (validation
   * against the settings ladder lives in `providers/settings.ts`); the
   * resolved/clamped level, not the raw request, is what callers append.
   */
  appendThinkingLevelChange(thinkingLevel: string): MetadataEntry {
    const entry: MetadataEntry = {
      type: "thinking_level_change",
      id: newId("thinking"),
      parentId: this.state.leafId,
      timestamp: new Date().toISOString(),
      thinkingLevel,
    };
    appendEntry(this.state, entry);
    return entry;
  }

  /**
   * OA-GAP-Q5 reader: the thinking level in force on the active branch —
   * the latest `thinking_level_change` entry on the root→leaf path, or
   * `"off"` when the branch never recorded one. Walking the active branch
   * (not the flat list) makes replay semantics branch-correct: reverting
   * past a change restores the earlier level. This is the restore half of
   * "replay restores the level" (acceptance ②).
   */
  currentThinkingLevel(): string {
    const branch = this.activeBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type === "thinking_level_change") {
        const level = (entry as MetadataEntry).thinkingLevel;
        return typeof level === "string" && level ? level : "off";
      }
    }
    return "off";
  }

  /**
   * Move the write pointer to `entryId` (revert). Subsequent appends branch from
   * there. Records the tip we left so `fork()` can summarise the abandoned path.
   */
  navigateTree(entryId: string): NavigateResult {
    if (!this.hasEntry(entryId)) throw new Error(`navigateTree: unknown entry ${entryId}`);
    const fromLeafId = this.state.leafId;
    this.abandonedTip = fromLeafId && fromLeafId !== entryId ? fromLeafId : null;
    this.state.leafId = entryId;
    return { fromLeafId, toEntryId: entryId, branches: this.childCount(entryId) };
  }

  /**
   * Fork at the current leaf (or `atId`): record a branch summary for the
   * abandoned continuation, then move the leaf onto the new branch so future
   * messages grow it.
   */
  fork(options: ForkOptions = {}): BranchSummaryEntry {
    const atId = options.atId !== undefined ? options.atId : this.state.leafId;
    const fromId = options.fromId ?? this.abandonedTip ?? null;
    if (!fromId) throw new Error("fork: no abandoned tip (call navigateTree first or pass fromId)");
    const summary = options.summary ?? this.summarizeBranch(atId, fromId);
    const entry = createBranchSummaryEntry({
      summary,
      fromId,
      parentId: options.parentId !== undefined ? options.parentId : atId,
      ...(options.timestamp !== undefined ? { timestamp: options.timestamp } : {}),
    });
    appendEntry(this.state, entry);
    this.abandonedTip = null;
    return entry;
  }

  /** Build the parent/child tree, marking the active branch and current leaf. */
  buildTree(): SessionTreeNode[] {
    const byParent = new Map<string | null, SessionEntry[]>();
    for (const entry of this.state.entries) {
      const key = entry.parentId ?? null;
      const list = byParent.get(key);
      if (list) list.push(entry);
      else byParent.set(key, [entry]);
    }
    const activeIds = new Set(getBranchEntries(this.state.entries, this.state.leafId).map((entry) => entry.id));

    const build = (entry: SessionEntry, seen: Set<string>): SessionTreeNode => {
      seen.add(entry.id);
      const children = (byParent.get(entry.id) ?? [])
        .filter((child) => !seen.has(child.id))
        .map((child) => build(child, seen));
      return {
        entry,
        children,
        active: activeIds.has(entry.id),
        leaf: entry.id === this.state.leafId,
      };
    };

    return (byParent.get(null) ?? []).map((entry) => build(entry, new Set<string>()));
  }

  /** Every node whose children count exceeds one (a branch point). */
  branchPoints(): Array<{ id: string; children: number }> {
    const counts = new Map<string, number>();
    for (const entry of this.state.entries) {
      if (entry.parentId) counts.set(entry.parentId, (counts.get(entry.parentId) ?? 0) + 1);
    }
    const points: Array<{ id: string; children: number }> = [];
    for (const [id, children] of counts) if (children > 1) points.push({ id, children });
    return points;
  }

  /** Model-visible transcript for the current leaf (system + branch). */
  transcript(): TranscriptMessage[] {
    return rebuildTranscript({ systemPrompt: this.systemPrompt, entries: this.state.entries, leafId: this.state.leafId }).messages;
  }

  /** Entries on the path from root to the current leaf. */
  activeBranch(): SessionEntry[] {
    return getBranchEntries(this.state.entries, this.state.leafId);
  }

  toJsonl(): string {
    let jsonl = "";
    if (this.state.header) jsonl = `${JSON.stringify(this.state.header)}\n`;
    for (const entry of this.state.entries) jsonl = appendJsonlLine(jsonl, entry);
    return jsonl;
  }

  private childCount(id: string): number {
    return this.state.entries.filter((entry) => entry.parentId === id).length;
  }

  private summarizeBranch(atId: string | null | undefined, fromId: string): string {
    const branch = getBranchEntries(this.state.entries, fromId);
    let start = 0;
    if (atId) {
      const index = branch.findIndex((entry) => entry.id === atId);
      if (index >= 0) start = index + 1;
    }
    const abandoned = branch.slice(start);
    const text = abandoned
      .map((entry) => entryText(entry))
      .filter((value) => value.length > 0)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240);
    const fromLabel = atId ?? "root";
    return text ? `回退到 ${fromLabel} 的分支摘要：${text}` : `回退到 ${fromLabel} 的空分支摘要`;
  }

  /** Round-trips one entry through JSON to mirror what lands on disk. */
  static normalize(entry: SessionEntry): SessionEntry {
    return JSON.parse(serializeSessionEntry(entry)) as SessionEntry;
  }
}

export default SessionManager;