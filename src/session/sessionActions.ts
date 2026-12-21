/**
 * Session actions: tree navigation / fork + JSONL export/import (OA-GAP-Q6).
 *
 * Pure-frontend surface over `SessionManager`: navigation and fork delegate
 * to `navigateTree`/`fork` (single source of tree truth), export is a Blob
 * download, import is a file-picker read — neither touches the Worker or
 * any gateway route.
 *
 * Import is deliberately stricter than the lenient `parseSessionJsonl`
 * (which silently skips unparseable lines for transcript rebuilds): a bad
 * file must fail with a structured error and leave the caller's current
 * session untouched, so validation completes before a manager is built.
 *
 * Export format: the usual entry lines plus a header line carrying
 * `opencodeSessionId` (when known), optional `title`, and `leafId`. The
 * leaf cannot be recovered from flat entry order after a navigate/fork
 * (the last entry is the abandoned tip), so the header is its only channel;
 * `SessionManager.fromJsonl` honours it and strips it from stored state.
 */

import { serializeSessionEntry, SESSION_ENTRY_TYPES, type BranchSummaryEntry, type SessionEntry } from "../compaction/entries.ts";
import { SessionManager } from "./manager.ts";

// ---------------------------------------------------------------------------
// Navigation / fork
// ---------------------------------------------------------------------------

export type SessionActionErrorCode = "UNKNOWN_ENTRY" | "NO_ABANDONED_BRANCH" | "NAVIGATE_FAILED" | "FORK_FAILED";

export interface SessionActionError {
  code: SessionActionErrorCode;
  message: string;
}

export type NavigateSessionResult =
  | { ok: true; fromLeafId: string | null; toEntryId: string; branches: number }
  | { ok: false; error: SessionActionError };

export function navigateSessionTo(manager: SessionManager, entryId: string): NavigateSessionResult {
  if (!manager.hasEntry(entryId)) {
    return { ok: false, error: { code: "UNKNOWN_ENTRY", message: `条目 ${entryId} 不存在，无法跳转。` } };
  }
  try {
    const result = manager.navigateTree(entryId);
    return { ok: true, fromLeafId: result.fromLeafId, toEntryId: result.toEntryId, branches: result.branches };
  } catch (error) {
    return {
      ok: false,
      error: { code: "NAVIGATE_FAILED", message: error instanceof Error ? error.message : "跳转失败。" },
    };
  }
}

/**
 * Thinking level the UI should adopt after a tree move. The active branch is
 * the source of truth when it recorded a level; otherwise the caller's saved
 * preference is returned unchanged, so a fresh session never clobbers it.
 */
export function branchThinkingLevel(manager: SessionManager, saved: string): string {
  const branch = manager.activeBranch();
  if (!branch.some((entry) => entry.type === "thinking_level_change")) return saved;
  return manager.currentThinkingLevel();
}

export type ForkSessionResult =
  | { ok: true; entry: BranchSummaryEntry; fromLeafId: string | null; toEntryId: string }
  | { ok: false; error: SessionActionError };

/**
 * Fork at `entryId` in one action: navigate there (recording the abandoned
 * tip), then `fork()` stamps the branch-summary boundary entry. Forking at
 * the current leaf is a structured error — there is no abandoned branch to
 * summarise — and performs no mutation.
 */
export function forkSessionAt(
  manager: SessionManager,
  entryId: string,
  options: { summary?: string } = {},
): ForkSessionResult {
  if (!manager.hasEntry(entryId)) {
    return { ok: false, error: { code: "UNKNOWN_ENTRY", message: `条目 ${entryId} 不存在，无法 fork。` } };
  }
  if (entryId === manager.leafId) {
    return {
      ok: false,
      error: {
        code: "NO_ABANDONED_BRANCH",
        message: "当前条目就是活动叶，没有可被摘要放弃的分支；请先跳转到更早的条目再 fork。",
      },
    };
  }
  const navigated = navigateSessionTo(manager, entryId);
  if (!navigated.ok) return navigated;
  try {
    const entry = manager.fork(options.summary ? { summary: options.summary } : {});
    return { ok: true, entry, fromLeafId: navigated.fromLeafId, toEntryId: entryId };
  } catch (error) {
    return {
      ok: false,
      error: { code: "FORK_FAILED", message: error instanceof Error ? error.message : "fork 失败。" },
    };
  }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export interface SessionExportOptions {
  title?: string;
}

/** Serialise a session for download/storage: header (id/title/leaf) + entries. */
export function serializeSessionExport(manager: SessionManager, options: SessionExportOptions = {}): string {
  const header: Record<string, unknown> = { ...(manager.header ?? {}) };
  const title = typeof options.title === "string" ? options.title.trim() : "";
  if (title) header.title = title;
  if (manager.leafId) header.leafId = manager.leafId;
  else delete header.leafId;
  const lines = [JSON.stringify(header), ...manager.entries.map((entry) => serializeSessionEntry(entry))];
  return `${lines.join("\n")}\n`;
}

/** Deterministic download filename: sanitised title slug, else session-id based. */
export function sessionExportFilename(manager: SessionManager, title?: string): string {
  const headerTitle = typeof manager.header?.title === "string" ? manager.header.title : "";
  const rawTitle = (title ?? headerTitle).trim();
  const slug = rawTitle
    .replace(/[\\/:*?"<>|\u0000-\u001F]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  if (slug) return `${slug}.jsonl`;
  const headerId = typeof manager.header?.opencodeSessionId === "string" ? manager.header.opencodeSessionId : "";
  const fallbackId = headerId.slice(0, 8) || (manager.leafId ?? "").slice(0, 8) || "new";
  return `one-agent-session-${fallbackId}.jsonl`;
}

export type SessionDownloadResult =
  | { ok: true; filename: string; size: number }
  | { ok: false; filename: string; error: { code: "DOWNLOAD_UNAVAILABLE" | "DOWNLOAD_FAILED"; message: string } };

/** Browser download via Blob + temporary anchor. Pure frontend; no network. */
export function downloadSessionExport(manager: SessionManager, options: SessionExportOptions = {}): SessionDownloadResult {
  const filename = sessionExportFilename(manager, options.title);
  const content = serializeSessionExport(manager, options);
  const doc = (globalThis as { document?: Document }).document;
  const urlApi = (globalThis as { URL?: typeof URL }).URL;
  const BlobCtor = (globalThis as { Blob?: typeof Blob }).Blob;
  if (!doc || !urlApi?.createObjectURL || !BlobCtor) {
    return {
      ok: false,
      filename,
      error: { code: "DOWNLOAD_UNAVAILABLE", message: "当前环境不支持文件下载（缺少 document/Blob/URL）。" },
    };
  }
  let objectUrl: string | undefined;
  try {
    const blob = new BlobCtor([content], { type: "text/plain;charset=utf-8" });
    objectUrl = urlApi.createObjectURL(blob);
    const anchor = doc.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.style.display = "none";
    doc.body?.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return { ok: true, filename, size: blob.size };
  } catch (error) {
    return {
      ok: false,
      filename,
      error: { code: "DOWNLOAD_FAILED", message: error instanceof Error ? error.message : "下载失败。" },
    };
  } finally {
    if (objectUrl) urlApi.revokeObjectURL?.(objectUrl);
  }
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export type SessionImportErrorCode =
  | "EMPTY"
  | "INVALID_JSON"
  | "INVALID_LINE"
  | "INVALID_HEADER"
  | "UNKNOWN_ENTRY_TYPE"
  | "MISSING_ENTRY_ID"
  | "DUPLICATE_ENTRY_ID"
  | "UNKNOWN_PARENT"
  | "UNKNOWN_LEAF";

export interface SessionImportError {
  code: SessionImportErrorCode;
  /** User-facing message; never echoes payload content beyond ids/types. */
  message: string;
  line?: number;
}

export type SessionImportResult =
  | { ok: true; manager: SessionManager; entries: number; leafId: string | null; title?: string; sessionId?: string }
  | { ok: false; error: SessionImportError };

function importFailure(code: SessionImportErrorCode, message: string, line?: number): SessionImportResult {
  return { ok: false, error: { code, message, ...(line !== undefined ? { line } : {}) } };
}

/**
 * Strictly parse an exported session JSONL into a new manager.
 *
 * The caller's manager is never touched: on any error the result is
 * `{ ok: false, error }` and no manager is adopted. Header forms accepted:
 * the typeless first line this app writes, or a Pi-style
 * `{type:"session", id}` first line.
 */
export function parseSessionImport(jsonl: string, systemPrompt = ""): SessionImportResult {
  if (typeof jsonl !== "string" || jsonl.trim() === "") {
    return importFailure("EMPTY", "导入内容为空：没有可解析的会话条目。");
  }
  const lines = jsonl.split(/\r?\n/);
  let header: Record<string, unknown> | undefined;
  let sawContentLine = false;
  const entries: SessionEntry[] = [];
  const ids = new Set<string>();

  for (let index = 0; index < lines.length; index += 1) {
    const lineNo = index + 1;
    const raw = lines[index].trim();
    if (!raw) continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return importFailure("INVALID_JSON", `第 ${lineNo} 行不是合法 JSON，导入已取消。`, lineNo);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return importFailure("INVALID_LINE", `第 ${lineNo} 行不是 JSON 对象，导入已取消。`, lineNo);
    }
    const record = value as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : undefined;
    const isFirstContentLine = !sawContentLine;
    sawContentLine = true;

    if (type === undefined || (type === "session" && isFirstContentLine)) {
      if (!isFirstContentLine) {
        return importFailure("INVALID_LINE", `第 ${lineNo} 行缺少 type：不是会话条目，导入已取消。`, lineNo);
      }
      if ("leafId" in record && record.leafId !== null && typeof record.leafId !== "string") {
        return importFailure("INVALID_HEADER", `第 ${lineNo} 行头中的 leafId 不是字符串，导入已取消。`, lineNo);
      }
      header = record;
      continue;
    }
    if (!SESSION_ENTRY_TYPES.has(type)) {
      return importFailure("UNKNOWN_ENTRY_TYPE", `第 ${lineNo} 行的条目类型「${type}」不受支持，导入已取消。`, lineNo);
    }
    const id = record.id;
    if (typeof id !== "string" || id.length === 0) {
      return importFailure("MISSING_ENTRY_ID", `第 ${lineNo} 行条目缺少字符串 id，导入已取消。`, lineNo);
    }
    if (ids.has(id)) {
      return importFailure("DUPLICATE_ENTRY_ID", `条目 id「${id}」重复出现（第 ${lineNo} 行），导入已取消。`, lineNo);
    }
    ids.add(id);
    const parentId = record.parentId;
    if (parentId !== undefined && parentId !== null && typeof parentId !== "string") {
      return importFailure("INVALID_LINE", `第 ${lineNo} 行条目「${id}」的 parentId 不是字符串，导入已取消。`, lineNo);
    }
    if (type === "message") {
      const message = record.message;
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        return importFailure("INVALID_LINE", `第 ${lineNo} 行消息条目「${id}」缺少 message 对象，导入已取消。`, lineNo);
      }
      if (typeof (message as { role?: unknown }).role !== "string") {
        return importFailure("INVALID_LINE", `第 ${lineNo} 行消息条目「${id}」的 message.role 不是字符串，导入已取消。`, lineNo);
      }
    }
    if ((type === "branch_summary" || type === "compaction") && typeof record.summary !== "string") {
      return importFailure("INVALID_LINE", `第 ${lineNo} 行条目「${id}」缺少字符串 summary，导入已取消。`, lineNo);
    }
    entries.push(record as unknown as SessionEntry);
  }

  if (entries.length === 0) {
    return importFailure("EMPTY", "导入内容没有任何会话条目，导入已取消。");
  }
  for (const entry of entries) {
    if (entry.parentId != null && !ids.has(entry.parentId)) {
      return importFailure(
        "UNKNOWN_PARENT",
        `条目「${entry.id}」的 parentId「${entry.parentId}」不在导入文件中，导入已取消。`,
      );
    }
  }
  const headerLeafId = header && typeof header.leafId === "string" ? header.leafId : undefined;
  if (headerLeafId && !ids.has(headerLeafId)) {
    return importFailure("UNKNOWN_LEAF", `导出头记录的 leafId「${headerLeafId}」不在导入条目中，导入已取消。`);
  }
  const sessionId =
    header && typeof header.opencodeSessionId === "string"
      ? header.opencodeSessionId
      : header && typeof header.id === "string"
        ? header.id
        : undefined;
  const title =
    header && typeof header.title === "string" && header.title.trim() ? header.title : undefined;
  const manager = SessionManager.inMemory({
    systemPrompt,
    entries,
    ...(header ? { header } : {}),
    ...(headerLeafId ? { leafId: headerLeafId } : {}),
  });
  return {
    ok: true,
    manager,
    entries: entries.length,
    leafId: manager.leafId,
    ...(title ? { title } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

/** Read a picker-chosen file as text (Blob.text with a FileReader fallback). */
export async function readSessionFileText(file: Blob): Promise<string> {
  const maybeText = (file as { text?: unknown }).text;
  if (typeof maybeText === "function") {
    return (maybeText as () => Promise<string>).call(file);
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败。"));
    reader.readAsText(file);
  });
}
