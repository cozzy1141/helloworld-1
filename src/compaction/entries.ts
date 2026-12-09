/**
 * Session entries, cut-point walking, and transcript rebuild.
 *
 * Shapes follow Pi v1.6.1 (`CompactionEntry`, `BranchSummaryEntry`), including
 * `firstKeptEntryId`, `tokensBefore`, optional `usage`, and
 * `details: { readFiles, modifiedFiles }`. Entries are only ever appended to the
 * session JSONL; rebuilding is a pure projection:
 *
 *     system prompt + summary + messages from firstKeptEntryId
 */

import type { Usage } from "../contracts/usage.ts";
import type { CompactionMaskSettings, CompactionSettings, ResolvedCompactionSettings } from "./settings.ts";
import { resolveCompactionSettings } from "./settings.ts";
import {
  estimateMessageTokens,
  type TokenizableMessage,
  type Tokenizer,
} from "./shouldCompact.ts";

export type EntryTimestamp = string | number;

export interface TranscriptMessage extends TokenizableMessage {
  role: string;
  content?: string | Array<{ type: string; text?: string; [key: string]: unknown }>;
  timestamp?: EntryTimestamp;
}

export interface CompactionDetails {
  readFiles: string[];
  modifiedFiles: string[];
}

interface EntryBase {
  id: string;
  parentId: string | null;
  timestamp: EntryTimestamp;
}

export interface MessageEntry extends EntryBase {
  type: "message";
  message: TranscriptMessage;
}

export interface CompactionEntry<TDetails = CompactionDetails> extends EntryBase {
  type: "compaction";
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  usage?: Usage;
  /** Pi keeps this legacy field for session-file compatibility. */
  fromHook?: boolean;
  details?: TDetails;
  systemMessage?: string;
}

export interface BranchSummaryEntry<TDetails = CompactionDetails> extends EntryBase {
  type: "branch_summary";
  summary: string;
  /** Entry we navigated away from. */
  fromId: string;
  usage?: Usage;
  fromHook?: boolean;
  details?: TDetails;
}

export interface CustomMessageEntry extends EntryBase {
  type: "custom_message";
  customType: string;
  content: string | Array<{ type: string; text?: string }>;
  display?: boolean;
  details?: unknown;
}

export interface ContextEditEntry extends EntryBase {
  type: "context_edit";
  targetId: string;
  replacement: null | string | Array<{ type: string; text?: string }>;
}

export interface MetadataEntry extends EntryBase {
  type:
    | "model_change"
    | "thinking_level_change"
    | "label"
    | "session_info"
    | "custom"
    | "system_checkpoint";
  [key: string]: unknown;
}

export type SessionEntry =
  | MessageEntry
  | CompactionEntry
  | BranchSummaryEntry
  | CustomMessageEntry
  | ContextEditEntry
  | MetadataEntry;

export interface SessionState {
  entries: SessionEntry[];
  leafId: string | null;
  /** Optional header line of Pi session JSONL files. */
  header?: Record<string, unknown>;
}

export const COMPACTION_SUMMARY_PREFIX = "[此前对话的压缩摘要]\n";
export const BRANCH_SUMMARY_PREFIX = "[此前分支摘要]\n";

export interface CreateCompactionEntryInput {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  usage?: Usage;
  details?: CompactionDetails;
  parentId?: string | null;
  id?: string;
  timestamp?: EntryTimestamp;
  fromHook?: boolean;
  systemMessage?: string;
}

export interface CreateBranchSummaryEntryInput {
  summary: string;
  fromId: string;
  usage?: Usage;
  details?: CompactionDetails;
  parentId?: string | null;
  id?: string;
  timestamp?: EntryTimestamp;
  fromHook?: boolean;
}

function newId(prefix: string): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createCompactionEntry(input: CreateCompactionEntryInput): CompactionEntry {
  return {
    type: "compaction",
    id: input.id ?? newId("compaction"),
    parentId: input.parentId ?? null,
    timestamp: input.timestamp ?? new Date().toISOString(),
    summary: input.summary,
    firstKeptEntryId: input.firstKeptEntryId,
    tokensBefore: input.tokensBefore,
    ...(input.usage ? { usage: input.usage } : {}),
    ...(input.details ? { details: input.details } : {}),
    ...(input.fromHook !== undefined ? { fromHook: input.fromHook } : {}),
    ...(input.systemMessage !== undefined ? { systemMessage: input.systemMessage } : {}),
  };
}

export function createBranchSummaryEntry(input: CreateBranchSummaryEntryInput): BranchSummaryEntry {
  return {
    type: "branch_summary",
    id: input.id ?? newId("branch-summary"),
    parentId: input.parentId ?? null,
    timestamp: input.timestamp ?? new Date().toISOString(),
    summary: input.summary,
    fromId: input.fromId,
    ...(input.usage ? { usage: input.usage } : {}),
    ...(input.details ? { details: input.details } : {}),
    ...(input.fromHook !== undefined ? { fromHook: input.fromHook } : {}),
  };
}

/** Append is the only write operation: never insert into the middle. */
export function appendEntry<T extends SessionEntry>(session: SessionState, entry: T): T {
  if (entry.parentId === null && session.leafId !== null) {
    entry = { ...entry, parentId: session.leafId } as T;
  }
  session.entries.push(entry);
  session.leafId = entry.id;
  return entry;
}

export function appendCompactionEntry(
  session: SessionState,
  entry: CompactionEntry | CreateCompactionEntryInput,
): CompactionEntry {
  const value = "type" in entry ? (entry as CompactionEntry) : createCompactionEntry(entry);
  return appendEntry(session, value);
}

export function appendBranchSummaryEntry(
  session: SessionState,
  entry: BranchSummaryEntry | CreateBranchSummaryEntryInput,
): BranchSummaryEntry {
  const value = "type" in entry ? (entry as BranchSummaryEntry) : createBranchSummaryEntry(entry);
  return appendEntry(session, value);
}

export function serializeSessionEntry(entry: SessionEntry): string {
  return JSON.stringify(entry);
}

/** Append one JSONL line, adding the separating newline only when needed. */
export function appendJsonlLine(jsonl: string, entry: SessionEntry): string {
  const line = serializeSessionEntry(entry);
  if (!jsonl) return `${line}\n`;
  return jsonl.endsWith("\n") ? `${jsonl}${line}\n` : `${jsonl}\n${line}\n`;
}

/** Entry `type` values that denote a session entry (vs. the typeless header line). */
export const SESSION_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "message",
  "compaction",
  "branch_summary",
  "custom_message",
  "context_edit",
  "model_change",
  "thinking_level_change",
  "label",
  "session_info",
  "custom",
  "system_checkpoint",
]);

const ENTRY_TYPES = SESSION_ENTRY_TYPES;

/** Parse a Pi-style session JSONL, skipping the optional header and blank lines. */
export function parseSessionJsonl(jsonl: string): { entries: SessionEntry[]; header?: Record<string, unknown> } {
  const entries: SessionEntry[] = [];
  let header: Record<string, unknown> | undefined;
  for (const raw of jsonl.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof value.type !== "string") continue;
    if (!ENTRY_TYPES.has(value.type)) {
      if (!header) header = value;
      continue;
    }
    entries.push(value as unknown as SessionEntry);
  }
  return header ? { entries, header } : { entries };
}

export function findEntryById(entries: SessionEntry[], id: string | null | undefined): SessionEntry | undefined {
  if (!id) return undefined;
  return entries.find((entry) => entry.id === id);
}

export function findEntryIndex(entries: SessionEntry[], id: string | null | undefined): number {
  if (!id) return -1;
  return entries.findIndex((entry) => entry.id === id);
}

/** Walk parent links from `leafId`; returns chronological (root-first) entries. */
export function getBranchEntries(entries: SessionEntry[], leafId: string | null | undefined): SessionEntry[] {
  if (!leafId) return [];
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch: SessionEntry[] = [];
  const seen = new Set<string>();
  let current: SessionEntry | undefined = byId.get(leafId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    branch.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return branch.reverse();
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block) {
      const typed = block as { type?: string; text?: string };
      if (typed.type === "text") text += typed.text ?? "";
    }
  }
  return text;
}

/**
 * Convert a session entry to a transcript message. Context metadata and
 * compaction controls produce no message of their own.
 */
export function entryToMessage(entry: SessionEntry, edit?: ContextEditEntry): TranscriptMessage | undefined {
  switch (entry.type) {
    case "message": {
      if (!entry.message || entry.message.role === "system") return undefined;
      return applyContextEdit(entry.message, edit);
    }
    case "custom_message":
      return applyContextEdit(
        {
          role: "user",
          content: entry.content,
          timestamp: entry.timestamp,
        },
        edit,
      );
    case "branch_summary":
      return applyContextEdit(
        {
          role: "user",
          content: `${BRANCH_SUMMARY_PREFIX}${entry.summary}`,
          timestamp: entry.timestamp,
        },
        edit,
      );
    case "compaction":
      return applyContextEdit(
        {
          role: "user",
          content: `${COMPACTION_SUMMARY_PREFIX}${entry.summary}`,
          timestamp: entry.timestamp,
        },
        edit,
      );
    case "context_edit":
    case "model_change":
    case "thinking_level_change":
    case "label":
    case "session_info":
    case "custom":
    case "system_checkpoint":
      return undefined;
  }
}

export function applyContextEdit(message: TranscriptMessage, edit?: ContextEditEntry): TranscriptMessage {
  if (!edit) return message;
  if (edit.replacement === null) return message;
  return { ...message, content: edit.replacement };
}

function latestContextEdits(entries: SessionEntry[]): Map<string, ContextEditEntry> {
  const edits = new Map<string, ContextEditEntry>();
  for (const entry of entries) {
    if (entry.type === "context_edit") edits.set(entry.targetId, entry);
  }
  return edits;
}

export function messagesFromEntries(entries: SessionEntry[]): TranscriptMessage[] {
  const edits = latestContextEdits(entries);
  const messages: TranscriptMessage[] = [];
  for (const entry of entries) {
    if (entry.type === "compaction") continue;
    if (entry.type === "context_edit") continue;
    const edit = edits.get(entry.id);
    if (edit && edit.replacement === null) continue;
    const message = entryToMessage(entry, edit);
    if (message) messages.push(message);
  }
  return messages;
}

export interface RebuildOptions {
  systemPrompt: string;
  entries: SessionEntry[];
  /** Latest compaction entry. If omitted, the newest compaction in the branch is used. */
  compaction?: CompactionEntry;
  /** Defaults to the last entry's id. */
  leafId?: string | null;
}

export interface RebuildResult {
  messages: TranscriptMessage[];
  firstKeptEntryId: string | null;
  summary: string | null;
}

/**
 * Rebuild the model-visible transcript.
 *
 * Pi semantics: the summary replaces everything before `firstKeptEntryId`; the
 * kept tail is replayed verbatim. If `firstKeptEntryId` cannot be resolved (for
 * example after a migration), Pi falls back to the entry after the previous
 * compaction, which here means starting at the compaction entry itself.
 */
export function rebuildTranscript(options: RebuildOptions): RebuildResult {
  const leafId = options.leafId !== undefined ? options.leafId : options.entries[options.entries.length - 1]?.id ?? null;
  const branch = getBranchEntries(options.entries, leafId);
  const byId = new Map(options.entries.map((entry) => [entry.id, entry]));
  const compaction =
    options.compaction ??
    [...branch].reverse().find((entry): entry is CompactionEntry => entry.type === "compaction");

  const messages: TranscriptMessage[] = [];
  if (options.systemPrompt) {
    messages.push({ role: "system", content: options.systemPrompt, timestamp: 0 });
  }

  if (!compaction) {
    messages.push(...messagesFromEntries(branch));
    return { messages, firstKeptEntryId: null, summary: null };
  }

  const compactionIndexInBranch = branch.findIndex((entry) => entry.id === compaction.id);
  const entriesBeforeCompaction =
    compactionIndexInBranch >= 0 ? branch.slice(0, compactionIndexInBranch) : branch;
  let startIndex = findEntryIndex(entriesBeforeCompaction, compaction.firstKeptEntryId);
  if (startIndex < 0) {
    // Fallback: the entry after the previous compaction. The current compaction
    // is appended at the end, so this is `0` for the first compaction.
    const previousCompactionIndex = entriesBeforeCompaction.findIndex(
      (entry) => entry.type === "compaction" && entry.id !== compaction.id,
    );
    startIndex = previousCompactionIndex >= 0 ? previousCompactionIndex + 1 : 0;
  }

  const kept = entriesBeforeCompaction.slice(startIndex);

  messages.push({
    role: "user",
    content: `${COMPACTION_SUMMARY_PREFIX}${compaction.summary}`,
    timestamp: compaction.timestamp as EntryTimestamp,
  });

  const edits = latestContextEdits(kept);
  for (const entry of kept) {
    if (entry.type === "compaction") continue;
    if (entry.type === "context_edit") continue;
    const edit = edits.get(entry.id);
    if (edit && edit.replacement === null) continue;
    const message = entryToMessage(entry, edit);
    if (message) messages.push(message);
  }

  // The compaction entry itself may have been appended after the leaf we
  // traversed; surface its id even when it is not in `branch`.
  if (compactionIndexInBranch < 0) byId.delete(compaction.id);

  return { messages, firstKeptEntryId: compaction.firstKeptEntryId, summary: compaction.summary };
}

// ============================================================================
// Cut point walking
// ============================================================================

export function isCutPointMessage(message: TranscriptMessage): boolean {
  switch (message.role) {
    case "user":
    case "assistant":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    case "toolResult":
      // Tool results must stay with their tool call. Never a cut point.
      return false;
    default:
      return false;
  }
}

export function isTurnStartMessage(message: TranscriptMessage): boolean {
  switch (message.role) {
    case "user":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    case "assistant":
    case "toolResult":
      return false;
    default:
      return false;
  }
}

function entryMessages(entry: SessionEntry): TranscriptMessage[] {
  if (entry.type === "message") return entry.message?.role === "system" ? [] : [entry.message];
  const message = entryToMessage(entry);
  return message ? [message] : [];
}

function isCutPointEntry(entry: SessionEntry): boolean {
  if (entry.type === "compaction" || entry.type === "context_edit") return false;
  return entryMessages(entry).some(isCutPointMessage);
}

function isTurnStartEntry(entry: SessionEntry): boolean {
  if (entry.type === "compaction" || entry.type === "context_edit") return false;
  return entryMessages(entry).some(isTurnStartMessage);
}

export interface CutPointResult {
  firstKeptEntryIndex: number;
  firstKeptEntryId: string | null;
  /** Index of the user-like message that starts a split turn, or -1. */
  turnStartIndex: number;
  isSplitTurn: boolean;
}

export function findValidCutPoints(entries: SessionEntry[], startIndex = 0, endIndex = entries.length): number[] {
  const points: number[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    if (isCutPointEntry(entries[i])) points.push(i);
  }
  return points;
}

export function findTurnStartIndex(entries: SessionEntry[], entryIndex: number, startIndex = 0): number {
  for (let i = entryIndex; i >= startIndex; i--) {
    if (isTurnStartEntry(entries[i])) return i;
  }
  return -1;
}

/**
 * Walk backwards accumulating estimated tokens until `keepRecentTokens`, then
 * cut at a valid cut point. Valid points are user/assistant-like messages only,
 * so a tool result span is never split.
 */
export function findCutPoint(
  entries: SessionEntry[],
  startIndex: number,
  endIndex: number,
  keepRecentTokens: number,
  tokenizer?: Tokenizer,
): CutPointResult {
  const cutPoints = findValidCutPoints(entries, startIndex, endIndex);
  if (cutPoints.length === 0) {
    return {
      firstKeptEntryIndex: startIndex,
      firstKeptEntryId: entries[startIndex]?.id ?? null,
      turnStartIndex: -1,
      isSplitTurn: false,
    };
  }

  let accumulated = 0;
  let cutIndex = cutPoints[0];
  for (let i = endIndex - 1; i >= startIndex; i--) {
    const tokens = entryMessages(entries[i]).reduce(
      (sum, message) => sum + estimateMessageTokens(message, tokenizer),
      0,
    );
    if (tokens === 0) continue;
    accumulated += tokens;
    if (accumulated >= keepRecentTokens) {
      cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
      break;
    }
  }

  // Include adjacent metadata entries that contribute no model context.
  while (cutIndex > startIndex) {
    const previous = entries[cutIndex - 1];
    if (previous.type === "compaction" || entryMessages(previous).length > 0) break;
    cutIndex--;
  }

  const cutEntry = entries[cutIndex];
  const startsTurn = isTurnStartEntry(cutEntry);
  const turnStartIndex = startsTurn ? -1 : findTurnStartIndex(entries, cutIndex, startIndex);

  return {
    firstKeptEntryIndex: cutIndex,
    firstKeptEntryId: cutEntry?.id ?? null,
    turnStartIndex,
    isSplitTurn: !startsTurn && turnStartIndex !== -1,
  };
}

// ============================================================================
// Compaction preparation
// ============================================================================

export interface CompactionPreparation {
  firstKeptEntryId: string;
  messagesToSummarize: TranscriptMessage[];
  turnPrefixMessages: TranscriptMessage[];
  isSplitTurn: boolean;
  tokensBefore: number;
  previousSummary?: string;
  settings: ResolvedCompactionSettings;
}

export interface PrepareCompactionOptions {
  tokenizer?: Tokenizer;
}

/**
 * Prepare a compaction: previous summary boundary, cut point, split-turn data,
 * and `tokensBefore` recomputed from the current projection.
 */
export function prepareCompaction(
  pathEntries: SessionEntry[],
  settingsInput: CompactionSettings | ResolvedCompactionSettings,
  options: PrepareCompactionOptions = {},
): CompactionPreparation | undefined {
  const settings = "mask" in settingsInput && "summarize" in settingsInput && !("modelOverrides" in settingsInput)
    ? (settingsInput as ResolvedCompactionSettings)
    : resolveCompactionSettings(settingsInput as CompactionSettings);

  if (pathEntries.length === 0) return undefined;
  if (pathEntries[pathEntries.length - 1].type === "compaction") return undefined;

  let previousCompactionIndex = -1;
  for (let i = pathEntries.length - 1; i >= 0; i--) {
    if (pathEntries[i].type === "compaction") {
      previousCompactionIndex = i;
      break;
    }
  }
  const previous = previousCompactionIndex >= 0 ? (pathEntries[previousCompactionIndex] as CompactionEntry) : undefined;
  const boundaryStart = previous
    ? Math.max(0, findEntryIndex(pathEntries, previous.firstKeptEntryId) >= 0
        ? findEntryIndex(pathEntries, previous.firstKeptEntryId)
        : previousCompactionIndex + 1)
    : 0;

  let tokensBefore = 0;
  for (const entry of pathEntries) {
    if (entry.type === "compaction") continue;
    for (const message of entryMessages(entry)) tokensBefore += estimateMessageTokens(message, options.tokenizer);
  }

  const cut = findCutPoint(pathEntries, boundaryStart, pathEntries.length, settings.keepRecentTokens, options.tokenizer);
  const firstKept = pathEntries[cut.firstKeptEntryIndex];
  if (!firstKept) return undefined;

  const historyEnd = cut.isSplitTurn ? cut.turnStartIndex : cut.firstKeptEntryIndex;
  const messagesToSummarize: TranscriptMessage[] = [];
  for (const entry of pathEntries.slice(boundaryStart, historyEnd)) {
    const edits = latestContextEdits(pathEntries);
    if (entry.type === "context_edit") continue;
    const edit = edits.get(entry.id);
    if (edit && edit.replacement === null) continue;
    if (entry.type === "compaction") continue;
    const message = entryToMessage(entry, edit);
    if (message) messagesToSummarize.push(message);
  }

  const turnPrefixMessages: TranscriptMessage[] = [];
  if (cut.isSplitTurn && cut.turnStartIndex >= 0) {
    for (const entry of pathEntries.slice(cut.turnStartIndex, cut.firstKeptEntryIndex)) {
      if (entry.type === "compaction" || entry.type === "context_edit") continue;
      const message = entryToMessage(entry);
      if (message) turnPrefixMessages.push(message);
    }
  }

  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return undefined;

  return {
    firstKeptEntryId: firstKept.id,
    messagesToSummarize,
    turnPrefixMessages,
    isSplitTurn: cut.isSplitTurn,
    tokensBefore,
    ...(previous ? { previousSummary: previous.summary } : {}),
    settings,
  };
}

/** Convenience: a session with one compaction appended, for tests and hosts. */
export function appendCompactionResult(
  session: SessionState,
  result: {
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    usage?: Usage;
    details: CompactionDetails;
  },
): CompactionEntry {
  return appendCompactionEntry(session, createCompactionEntry(result));
}

/** Exported for the runtime's mask toggle; masking stays independent of summary. */
export type { CompactionMaskSettings };