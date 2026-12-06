/**
 * Agent-facing VFS file tools — OA-GAP-Q3 (3627 reaudit §Q3).
 *
 * Shapes follow the frozen `src/contracts/tool.ts` contract (same as
 * `src/tools/taskTools.ts`), so the host passes them straight to
 * `adaptTool()` via `runGenerationTurn` without changes.
 *
 *   read   -> text of one file (verbatim unless paging/truncation applies)
 *   list   -> non-recursive directory listing (recursive on request)
 *   grep   -> regex (or literal) line search over a file or tree
 *   find   -> recursive filename search by glob pattern
 *   write  -> create/overwrite a text file (gated, see below)
 *   edit   -> replace an exact oldText occurrence (gated, see below)
 *
 * Gate semantics (the Q3 draft, §3-Q3):
 *   - read/list/grep/find are pure reads and never ask.
 *   - write/edit are fail-closed: without an `approveWrite` callback they
 *     write nothing. When the callback approves, the change is first handed
 *     to `onProposeChange` (the DiffPreview surface — preview and landed
 *     bytes are the same object) and only then written to the VFS. A
 *     rejection means zero bytes land. `writeMode: "propose-only"` instead
 *     stages the change for a later explicit Apply and lands nothing yet.
 *   - A read-only VFS (lost single-writer lease in another tab) rejects
 *     writes with EROFS + the existing READ_ONLY_BANNER copy, zero writes.
 *   - Paths go through the VFS resolver: `..` escaping the session root is
 *     a structured EACCES, NUL is EINVAL. Absolute paths are clamped under
 *     the session root by the frozen VFS contract (see
 *     `src/vfs/vfs.ts:normalizeVfsPath`) — never outside it.
 *
 * Backend: none. These tools talk to the host-owned VFS only (OPFS in the
 * browser via `src/vfs/opfs.ts`, memory in tests). No Worker route, no
 * server sandbox. WebContainer process-side fs is deliberately not touched
 * here: with no Q2 boot surface in this baseline, the sync boundary is
 * "OPFS VFS is the single writer; toolLoop flushes it via `vfs.sync()`".
 */

import type { JsonValue, Tool, ToolResult } from "../contracts/tool.ts";
import type { VFS, VfsStat } from "../contracts/vfs.ts";
import { VfsError, normalizeVfsPath } from "../vfs/vfs.ts";
import { READ_ONLY_BANNER } from "../vfs/sync.ts";

export const FILE_TOOL_NAMES = ["read", "list", "grep", "find", "write", "edit"] as const;
export type FileToolName = (typeof FILE_TOOL_NAMES)[number];

export const READ_ONLY_FILE_TOOL_NAMES = ["read", "list", "grep", "find"] as const;
export type ReadOnlyFileToolName = (typeof READ_ONLY_FILE_TOOL_NAMES)[number];

export const WRITE_FILE_TOOL_NAMES = ["write", "edit"] as const;
export type WriteFileToolName = (typeof WRITE_FILE_TOOL_NAMES)[number];

export function isReadOnlyFileTool(name: string): name is ReadOnlyFileToolName {
  return (READ_ONLY_FILE_TOOL_NAMES as readonly string[]).includes(name);
}

export function isWriteFileTool(name: string): name is WriteFileToolName {
  return (WRITE_FILE_TOOL_NAMES as readonly string[]).includes(name);
}

/** Structural twin of DiffPreview's FileChange (tools do not import UI). */
export interface FileToolChange {
  /** Workspace-relative path shown in the preview header. */
  path: string;
  oldText: string;
  newText: string;
  language?: string;
}

export interface FileWriteApprovalRequest {
  toolName: WriteFileToolName;
  /** Workspace-relative path being written. */
  path: string;
  change: FileToolChange;
  /** Unified-diff style preview for the approver UI. */
  preview: string;
}

export interface FileToolsContext {
  vfs: VFS;
  /** True when this tab lost the single-writer lease (multi-tab read-only). */
  isReadOnly?: () => boolean;
  /**
   * Approval gate for write/edit. Absent = fail-closed (nothing writes).
   * Resolve true to allow the write, false to reject with zero writes.
   */
  approveWrite?: (request: FileWriteApprovalRequest) => Promise<boolean>;
  /** Called with the exact change about to land (approved writes only). */
  onProposeChange?: (change: FileToolChange) => void;
  /**
   * "approve-and-apply" (default): approval lands the bytes immediately.
   * "propose-only": stage via onProposeChange, land nothing; the host lands
   * accepted changes later through applyProposedFileChanges (DiffPreview Apply).
   */
  writeMode?: "approve-and-apply" | "propose-only";
  maxReadChars?: number;
  maxListEntries?: number;
  maxFindResults?: number;
  maxMatches?: number;
  maxWalkEntries?: number;
}

export const DEFAULT_MAX_READ_CHARS = 200_000;
export const DEFAULT_MAX_LIST_ENTRIES = 500;
export const DEFAULT_MAX_FIND_RESULTS = 200;
export const DEFAULT_MAX_MATCHES = 200;
export const DEFAULT_MAX_WALK_ENTRIES = 5_000;
const MAX_LINE_CHARS = 300;
const DEFAULT_MAX_DEPTH = 8;

interface VfsLike extends VFS {
  root?: string;
  resolve?: (path: string) => string;
  sync?: () => Promise<void>;
}

function rootOf(vfs: VFS): string {
  const root = (vfs as VfsLike).root;
  return typeof root === "string" && root ? root : "/workspace";
}

function resolveOf(vfs: VFS, path: string): string {
  const vfsLike = vfs as VfsLike;
  if (typeof vfsLike.resolve === "function") return vfsLike.resolve(path);
  return normalizeVfsPath(path, rootOf(vfs));
}

/** Absolute resolved path -> workspace-relative display path ("." for root). */
export function relativeToRoot(resolved: string, root: string): string {
  if (resolved === root) return ".";
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return resolved.startsWith(prefix) ? resolved.slice(prefix.length) : resolved;
}

function fail(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function codeOf(error: unknown): string {
  if (error instanceof VfsError) return error.code;
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code: unknown }).code);
    if (code) return code;
  }
  return "EIO";
}

function result(text: string, details: Record<string, JsonValue> = {}): ToolResult {
  return { content: [{ type: "text", text }], details };
}

function errorResult(code: string, message: string, details: Record<string, JsonValue> = {}): ToolResult {
  return {
    content: [{ type: "text", text: `${code}: ${message}` }],
    details: { code, ...details },
    isError: true,
  };
}

async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const path = error && typeof error === "object" && "path" in error ? String((error as { path?: unknown }).path ?? "") : "";
    return errorResult(codeOf(error), message, path ? { path } : {});
  }
}

function requireString(value: JsonValue | undefined, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw fail("EINVAL", `${name} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: JsonValue | undefined, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw fail("EINVAL", `${name} must be a string`);
  return value;
}

/** Like optionalString, but "" counts as absent (model-emitted empty path). */
function optionalPathString(value: JsonValue | undefined, name: string): string | undefined {
  const text = optionalString(value, name);
  return text === undefined || text.trim() === "" ? undefined : text;
}

function optionalBoolean(value: JsonValue | undefined, name: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw fail("EINVAL", `${name} must be a boolean`);
  return value;
}

function optionalBoundedInt(
  value: JsonValue | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw fail("EINVAL", `${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw fail("EABORTED", "tool call aborted");
}

/** Glob with `/` awareness: `**` crosses separators, `*`/`?` stay inside one. */
export function matchGlob(pattern: string, value: string): boolean {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i++;
        if (pattern[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re).test(value);
}

function matchesPattern(pattern: string | undefined, relPath: string, basename: string): boolean {
  if (!pattern) return true;
  return matchGlob(pattern, relPath) || matchGlob(pattern, basename);
}

interface WalkResult {
  files: VfsStat[];
  visited: number;
  truncated: boolean;
}

/**
 * Recursive file collection under `start` (file or directory), depth- and
 * entry-capped. Shared by find/grep so both have identical traversal bounds.
 */
async function collectFiles(
  vfs: VFS,
  start: string,
  options: { maxDepth: number; maxWalkEntries: number; signal?: AbortSignal },
): Promise<WalkResult> {
  const files: VfsStat[] = [];
  let visited = 0;
  let truncated = false;
  const startStat = await vfs.stat(start);
  if (startStat.type !== "directory") {
    return { files: startStat.type === "file" ? [startStat] : [], visited: 1, truncated: false };
  }
  const queue: Array<{ path: string; depth: number }> = [{ path: start, depth: 0 }];
  while (queue.length > 0) {
    assertNotAborted(options.signal);
    const current = queue.shift() as { path: string; depth: number };
    let entries: VfsStat[];
    try {
      entries = await vfs.list(current.path);
    } catch {
      continue;
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    for (const entry of entries) {
      visited++;
      if (visited > options.maxWalkEntries) {
        truncated = true;
        return { files, visited, truncated };
      }
      if (entry.type === "directory") {
        if (current.depth + 1 <= options.maxDepth) queue.push({ path: entry.path, depth: current.depth + 1 });
      } else if (entry.type === "file") {
        files.push(entry);
      }
    }
  }
  return { files, visited, truncated };
}

function basenameOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(index + 1) : path;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  for (;;) {
    const at = haystack.indexOf(needle, index);
    if (at < 0) return count;
    count++;
    index = at + Math.max(1, needle.length);
  }
}

function buildPreview(change: FileToolChange): string {
  const lines: string[] = [`--- a/${change.path}`, `+++ b/${change.path}`];
  const push = (prefix: string, text: string) => {
    for (const line of text.split("\n")) {
      if (lines.length >= 42) return;
      lines.push(prefix + line.slice(0, MAX_LINE_CHARS));
    }
  };
  if (change.oldText) push("-", change.oldText.replace(/\n$/, ""));
  if (change.newText) push("+", change.newText.replace(/\n$/, ""));
  return lines.join("\n");
}

/**
 * Land accepted preview changes on the VFS (DiffPreview Apply path).
 * Paths resolve through the same root clamp/escape rules as the tools.
 * Returns the resolved paths actually written, in input order.
 */
export async function applyProposedFileChanges(
  vfs: VFS,
  changes: readonly FileToolChange[],
): Promise<string[]> {
  const applied: string[] = [];
  for (const change of changes) {
    const resolved = resolveOf(vfs, change.path);
    if (resolved === rootOf(vfs)) throw fail("EISDIR", `cannot write a file at the session root: ${change.path}`);
    await vfs.write(resolved, change.newText, { createParents: true });
    applied.push(resolved);
  }
  if (typeof (vfs as VfsLike).sync === "function") await (vfs as VfsLike).sync!();
  return applied;
}

export function createFileTools(context: FileToolsContext): Tool[] {
  const { vfs } = context;
  const root = rootOf(vfs);
  const maxReadChars = context.maxReadChars ?? DEFAULT_MAX_READ_CHARS;
  const maxListEntries = context.maxListEntries ?? DEFAULT_MAX_LIST_ENTRIES;
  const maxFindResults = context.maxFindResults ?? DEFAULT_MAX_FIND_RESULTS;
  const maxMatches = context.maxMatches ?? DEFAULT_MAX_MATCHES;
  const maxWalkEntries = context.maxWalkEntries ?? DEFAULT_MAX_WALK_ENTRIES;
  const writeMode = context.writeMode ?? "approve-and-apply";

  const rel = (resolved: string): string => relativeToRoot(resolved, root);

  async function gatedWrite(
    toolName: WriteFileToolName,
    resolved: string,
    oldText: string,
    newText: string,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    assertNotAborted(signal);
    if (resolved === root) {
      return errorResult("EISDIR", `cannot write a file at the session root`, { path: resolved });
    }
    if (context.isReadOnly?.()) {
      return errorResult("EROFS", READ_ONLY_BANNER, { path: resolved, readOnly: true });
    }
    const change: FileToolChange = { path: rel(resolved), oldText, newText };
    if (writeMode === "propose-only") {
      context.onProposeChange?.(change);
      return result(`staged ${change.path} for preview approval (not written yet)`, {
        path: resolved,
        pending: true,
        staged: true,
      });
    }
    if (!context.approveWrite) {
      return errorResult(
        "EACCES",
        `${toolName} requires approval but no approver is configured; nothing was written`,
        { path: resolved, rejected: true },
      );
    }
    const approved = await context.approveWrite({
      toolName,
      path: change.path,
      change,
      preview: buildPreview(change),
    });
    assertNotAborted(signal);
    if (!approved) {
      return errorResult("EREJECTED", `${toolName} rejected by user; nothing was written`, {
        path: resolved,
        rejected: true,
      });
    }
    context.onProposeChange?.(change);
    await vfs.write(resolved, newText, { createParents: true });
    if (typeof (vfs as VfsLike).sync === "function") await (vfs as VfsLike).sync!();
    const bytes = new TextEncoder().encode(newText).byteLength;
    return result(`wrote ${change.path} (${bytes} bytes)`, {
      path: resolved,
      bytes,
      oldBytes: new TextEncoder().encode(oldText).byteLength,
      pending: false,
    });
  }

  const readTool: Tool = {
    name: "read",
    label: "读取文件",
    description:
      "Read a text file from the workspace VFS and return its contents verbatim. " +
      "Optional offset (1-based first line) and limit (line count) page large files.",
    paramsSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace file path, e.g. notes/a.md." },
        offset: { type: "number", description: "1-based first line to return." },
        limit: { type: "number", description: "Maximum number of lines to return." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal): Promise<ToolResult> {
      return guard(async () => {
        assertNotAborted(signal);
        const resolved = resolveOf(vfs, requireString(params.path, "path"));
        const stat = await vfs.stat(resolved);
        if (stat.type !== "file") throw fail("EISDIR", `not a file: ${rel(resolved)}`);
        const content = await vfs.read(resolved);
        const offset = params.offset === undefined ? undefined : optionalBoundedInt(params.offset, "offset", 1, 1, Number.MAX_SAFE_INTEGER);
        const limit = params.limit === undefined ? undefined : optionalBoundedInt(params.limit, "limit", Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER);
        let text = content;
        let truncated = false;
        if (offset !== undefined || limit !== undefined) {
          const lines = content.split("\n");
          const from = (offset ?? 1) - 1;
          text = lines.slice(from, limit === undefined ? undefined : from + limit).join("\n");
        }
        if (text.length > maxReadChars) {
          text = text.slice(0, maxReadChars);
          truncated = true;
        }
        const body = truncated ? `${text}\n[truncated at ${maxReadChars} chars]` : text;
        return result(body, {
          path: resolved,
          bytes: stat.size,
          truncated,
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
      });
    },
  };

  const listTool: Tool = {
    name: "list",
    label: "列出目录",
    description:
      "List a workspace directory (non-recursive by default; set recursive=true for a bounded tree walk).",
    paramsSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path; omit for the workspace root." },
        recursive: { type: "boolean", description: "Walk subdirectories too (default false)." },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal): Promise<ToolResult> {
      return guard(async () => {
        assertNotAborted(signal);
        const raw = optionalPathString(params.path, "path");
        const resolved = resolveOf(vfs, raw ?? root);
        const recursive = optionalBoolean(params.recursive, "recursive") ?? false;
        const stat = await vfs.stat(resolved);
        if (stat.type !== "directory") throw fail("ENOTDIR", `not a directory: ${rel(resolved)}`);
        let entries: VfsStat[];
        let truncated = false;
        if (recursive) {
          const walked = await collectFiles(vfs, resolved, {
            maxDepth: DEFAULT_MAX_DEPTH,
            maxWalkEntries,
            signal,
          });
          entries = [stat, ...walked.files];
          truncated = walked.truncated;
          entries = entries.slice(0, maxListEntries);
          if (walked.files.length + 1 > maxListEntries) truncated = true;
        } else {
          entries = (await vfs.list(resolved)).sort((a, b) => a.path.localeCompare(b.path));
          if (entries.length > maxListEntries) {
            entries = entries.slice(0, maxListEntries);
            truncated = true;
          }
        }
        const lines = entries.map((entry) =>
          entry.type === "directory"
            ? `dir  ${rel(entry.path)}/`
            : `${entry.type === "symlink" ? "link " : "file "}${rel(entry.path)} (${entry.size} bytes)`,
        );
        return result(lines.join("\n") || "(empty)", {
          path: resolved,
          count: entries.length,
          recursive,
          truncated,
        });
      });
    },
  };

  const findTool: Tool = {
    name: "find",
    label: "查找文件",
    description:
      "Find files by name glob (e.g. *.ts, **/*.md, src/**) under a workspace path. Pure read.",
    paramsSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory to search; omit for the workspace root." },
        pattern: { type: "string", description: "Glob matched against relative path and basename." },
        maxResults: { type: "number", description: "Result cap (default 200, max 1000)." },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal): Promise<ToolResult> {
      return guard(async () => {
        assertNotAborted(signal);
        const raw = optionalPathString(params.path, "path");
        const resolved = resolveOf(vfs, raw ?? root);
        const pattern = optionalPathString(params.pattern, "pattern");
        const cap = optionalBoundedInt(params.maxResults, "maxResults", maxFindResults, 1, 1000);
        const walked = await collectFiles(vfs, resolved, {
          maxDepth: DEFAULT_MAX_DEPTH,
          maxWalkEntries,
          signal,
        });
        const matched = walked.files.filter((file) =>
          matchesPattern(pattern, rel(file.path), basenameOf(file.path)),
        );
        const shown = matched.slice(0, cap);
        return result(shown.map((file) => rel(file.path)).join("\n") || "(no matches)", {
          path: resolved,
          count: shown.length,
          truncated: walked.truncated || matched.length > cap,
        });
      });
    },
  };

  const grepTool: Tool = {
    name: "grep",
    label: "搜索内容",
    description:
      "Search file contents by regex pattern (set literal=true for a plain string). " +
      "Returns path:line:text matches. Pure read.",
    paramsSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regex pattern, or literal string when literal=true." },
        path: { type: "string", description: "File or directory to search; omit for the workspace root." },
        include: { type: "string", description: "Only scan files whose name matches this glob, e.g. *.ts." },
        literal: { type: "boolean", description: "Treat pattern as a literal string (default false)." },
        maxMatches: { type: "number", description: "Match cap (default 200, max 1000)." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal): Promise<ToolResult> {
      return guard(async () => {
        assertNotAborted(signal);
        const patternText = requireString(params.pattern, "pattern");
        const literal = optionalBoolean(params.literal, "literal") ?? false;
        let regex: RegExp;
        try {
          regex = literal
            ? new RegExp(patternText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
            : new RegExp(patternText);
        } catch (error) {
          throw fail("EINVAL", `invalid pattern: ${error instanceof Error ? error.message : String(error)}`);
        }
        const raw = optionalPathString(params.path, "path");
        const resolved = resolveOf(vfs, raw ?? root);
        const include = optionalPathString(params.include, "include");
        const cap = optionalBoundedInt(params.maxMatches, "maxMatches", maxMatches, 1, 1000);
        const walked = await collectFiles(vfs, resolved, {
          maxDepth: DEFAULT_MAX_DEPTH,
          maxWalkEntries,
          signal,
        });
        const hits: string[] = [];
        let filesScanned = 0;
        let truncated = walked.truncated;
        for (const file of walked.files) {
          assertNotAborted(signal);
          if (include && !matchesPattern(include, rel(file.path), basenameOf(file.path))) continue;
          filesScanned++;
          let content: string;
          try {
            content = await vfs.read(file.path);
          } catch {
            continue;
          }
          if (content.includes("\0")) continue;
          const lines = content.split("\n");
          for (let i = 0; i < lines.length; i++) {
            regex.lastIndex = 0;
            if (!regex.test(lines[i])) continue;
            hits.push(`${rel(file.path)}:${i + 1}:${lines[i].slice(0, MAX_LINE_CHARS)}`);
            if (hits.length >= cap) {
              truncated = true;
              break;
            }
          }
          if (truncated && hits.length >= cap) break;
        }
        return result(hits.join("\n") || "(no matches)", {
          path: resolved,
          count: hits.length,
          filesScanned,
          truncated,
        });
      });
    },
  };

  const writeTool: Tool = {
    name: "write",
    label: "写入文件",
    description:
      "Create or overwrite a workspace text file. Requires user approval in the host UI; " +
      "a rejection writes nothing. Parent directories are created as needed.",
    paramsSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace file path, e.g. notes/a.md." },
        content: { type: "string", description: "Full file content (may be empty)." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal): Promise<ToolResult> {
      return guard(async () => {
        const resolved = resolveOf(vfs, requireString(params.path, "path"));
        if (typeof params.content !== "string") throw fail("EINVAL", "content must be a string");
        let oldText = "";
        if (await vfs.exists(resolved)) {
          const stat = await vfs.stat(resolved);
          if (stat.type !== "file") throw fail("EISDIR", `not a file: ${rel(resolved)}`);
          oldText = await vfs.read(resolved);
        }
        return gatedWrite("write", resolved, oldText, params.content, signal);
      });
    },
  };

  const editTool: Tool = {
    name: "edit",
    label: "编辑文件",
    description:
      "Replace an exact oldText occurrence with newText in a workspace file. Requires user " +
      "approval in the host UI; a rejection writes nothing. Set replaceAll=true to replace every occurrence.",
    paramsSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace file path, e.g. notes/a.md." },
        oldText: { type: "string", description: "Exact text to replace (must occur at least once)." },
        newText: { type: "string", description: "Replacement text (may be empty)." },
        replaceAll: { type: "boolean", description: "Replace every occurrence (default false)." },
      },
      required: ["path", "oldText", "newText"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal): Promise<ToolResult> {
      return guard(async () => {
        const resolved = resolveOf(vfs, requireString(params.path, "path"));
        const oldText = requireString(params.oldText, "oldText");
        if (typeof params.newText !== "string") throw fail("EINVAL", "newText must be a string");
        const replaceAll = optionalBoolean(params.replaceAll, "replaceAll") ?? false;
        const stat = await vfs.stat(resolved);
        if (stat.type !== "file") throw fail("EISDIR", `not a file: ${rel(resolved)}`);
        const content = await vfs.read(resolved);
        const occurrences = countOccurrences(content, oldText);
        if (occurrences === 0) {
          return errorResult("ENOTFOUND", `oldText not found in ${rel(resolved)}`, { path: resolved });
        }
        if (occurrences > 1 && !replaceAll) {
          return errorResult(
            "EINVAL",
            `oldText occurs ${occurrences} times in ${rel(resolved)}; set replaceAll=true or use a longer unique snippet`,
            { path: resolved, occurrences },
          );
        }
        const newContent = replaceAll
          ? content.split(oldText).join(params.newText)
          : content.replace(oldText, params.newText);
        return gatedWrite("edit", resolved, content, newContent, signal);
      });
    },
  };

  return [readTool, listTool, grepTool, findTool, writeTool, editTool];
}

