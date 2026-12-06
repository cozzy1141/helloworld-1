/**
 * Unified diff preview for multi-file agent edits.
 *
 * The agent may propose changes to several files in one turn. This panel renders
 * a per-file unified diff and lets the user accept/reject each file, accept all,
 * or collapse a file's hunks. Only the accepted files are handed back through
 * `onApply`, so a rejected file is simply never applied.
 *
 * The diff engine is a small LCS line diff (no third-party dependency, so there
 * is no license surface); see the report for why a bespoke diff was preferred
 * over the `diff` npm package for this P0 slice.
 *
 * Ownership: UI group.
 */

import { useState } from "react";
import type { ReactElement } from "react";

export interface FileChange {
  /** Workspace-relative path shown in the header. */
  path: string;
  /** Text before the change. */
  oldText: string;
  /** Text after the change. */
  newText: string;
  /** Optional hint for syntax coloring; unused by the P0 renderer. */
  language?: string;
}

export type DiffLineType = "context" | "add" | "del";

export interface DiffLine {
  type: DiffLineType;
  text: string;
  /** 1-based line number in the old file (present for context/del). */
  oldLine?: number;
  /** 1-based line number in the new file (present for context/add). */
  newLine?: number;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  changed: boolean;
}

const DEFAULT_CONTEXT = 3;

/** Split into lines without the trailing newline; empty text yields no lines. */
export function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
  return normalized.split("\n");
}

/** Classic LCS line diff; deterministic and adequate for source-sized files. */
function lcsOps(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: "context", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: "del", text: a[i] });
      i++;
    } else {
      ops.push({ type: "add", text: b[j] });
      j++;
    }
  }
  while (i < n) {
    ops.push({ type: "del", text: a[i] });
    i++;
  }
  while (j < m) {
    ops.push({ type: "add", text: b[j] });
    j++;
  }
  return ops;
}

/** Assign absolute 1-based line numbers for header reconstruction. */
function numberOps(ops: DiffLine[]): DiffLine[] {
  let o = 1;
  let n = 1;
  for (const op of ops) {
    if (op.type === "context") {
      op.oldLine = o++;
      op.newLine = n++;
    } else if (op.type === "del") {
      op.oldLine = o++;
    } else {
      op.newLine = n++;
    }
  }
  return ops;
}

/** Group ops into hunks with `context` unchanged lines around each change. */
export function buildHunks(ops: DiffLine[], context = DEFAULT_CONTEXT): DiffHunk[] {
  const changed: number[] = [];
  ops.forEach((op, index) => {
    if (op.type !== "context") changed.push(index);
  });
  if (changed.length === 0) return [];

  const ranges: Array<[number, number]> = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length - 1, index + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  return ranges.map(([start, end]) => {
    const lines = ops.slice(start, end + 1).map((op) => ({ ...op }));
    const oldLines = lines.filter((line) => line.type !== "add").length;
    const newLines = lines.filter((line) => line.type !== "del").length;
    const firstOld = lines.find((line) => line.oldLine !== undefined)?.oldLine ?? 1;
    const firstNew = lines.find((line) => line.newLine !== undefined)?.newLine ?? 1;
    return { oldStart: firstOld, oldLines, newStart: firstNew, newLines, lines };
  });
}

export function computeFileDiff(change: FileChange, context = DEFAULT_CONTEXT): FileDiff {
  const ops = numberOps(lcsOps(splitLines(change.oldText), splitLines(change.newText)));
  const additions = ops.filter((op) => op.type === "add").length;
  const deletions = ops.filter((op) => op.type === "del").length;
  return {
    path: change.path,
    hunks: buildHunks(ops, context),
    additions,
    deletions,
    changed: additions > 0 || deletions > 0,
  };
}

export function computeDiffs(changes: FileChange[], context = DEFAULT_CONTEXT): FileDiff[] {
  return changes.map((change) => computeFileDiff(change, context));
}

/** Render a unified-diff text block (git-style headers, one file). */
export function formatUnifiedDiff(diff: FileDiff): string {
  const head = [`--- a/${diff.path}`, `+++ b/${diff.path}`];
  const body: string[] = [];
  for (const hunk of diff.hunks) {
    body.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) {
      const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
      body.push(prefix + line.text);
    }
  }
  return [...head, ...body].join("\n");
}

export function summarizeDiffs(diffs: FileDiff[]): { files: number; additions: number; deletions: number } {
  return diffs.reduce(
    (acc, diff) => ({
      files: acc.files + 1,
      additions: acc.additions + diff.additions,
      deletions: acc.deletions + diff.deletions,
    }),
    { files: 0, additions: 0, deletions: 0 },
  );
}

/**
 * Filter proposed changes down to the accepted ones. A missing decision means
 * "accept" (opt-out), so a user who rejects one of three files applies two.
 */
export function applyDecisions(
  changes: FileChange[],
  decisions: Record<string, boolean> = {},
): FileChange[] {
  return changes.filter((change) => decisions[change.path] !== false);
}

export interface DiffPreviewProps {
  changes: FileChange[];
  /** Initial per-file decisions (path -> accept). Defaults to all accepted. */
  decisions?: Record<string, boolean>;
  /** Called with the accepted changes when the user applies. */
  onApply?: (accepted: FileChange[]) => void;
  title?: string;
  /** Collapse every file initially. */
  defaultCollapsed?: boolean;
  contextLines?: number;
}

export function DiffPreview(props: DiffPreviewProps): ReactElement {
  const { changes, decisions, onApply, title = "Proposed changes", defaultCollapsed = false, contextLines } = props;
  // Deliberately NOT memoized on `changes` identity: the host shell owns a
  // single stable array for the session and mutates it in place (push on
  // propose, splice on apply — see createWave3Services in wave3-app.tsx).
  // An identity-keyed useMemo froze this preview at its mount-time contents
  // (browser walk OA-GAPQ3-R1: the panel kept rendering "No changes" while a
  // proposed change sat in the array, even though Apply could land it).
  // computeDiffs is a pure line diff over the current contents; the lists
  // here are one agent turn's files, so recomputing per render is cheap.
  const diffs = computeDiffs(changes, contextLines);
  const totals = summarizeDiffs(diffs);
  const [accepted, setAccepted] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    for (const change of changes) initial[change.path] = decisions?.[change.path] !== false;
    return initial;
  });
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    if (defaultCollapsed) for (const change of changes) initial[change.path] = true;
    return initial;
  });

  const acceptedCount = diffs.filter((diff) => accepted[diff.path] !== false).length;

  const toggleAccept = (path: string, value: boolean) => {
    setAccepted((prev) => ({ ...prev, [path]: value }));
  };

  const toggleCollapse = (path: string) => {
    setCollapsed((prev) => ({ ...prev, [path]: !prev[path] }));
  };

  const acceptAll = () => {
    const next: Record<string, boolean> = {};
    for (const change of changes) next[change.path] = true;
    setAccepted(next);
    if (onApply) onApply(changes.slice());
  };

  const applyAccepted = () => {
    if (onApply) onApply(applyDecisions(changes, accepted));
  };

  return (
    <section data-testid="diff-preview" style={styles.root}>
      <header style={styles.header}>
        <h3 style={styles.title}>{title}</h3>
        <span data-testid="diff-totals" style={styles.totals}>
          {totals.files} file{totals.files === 1 ? "" : "s"} · <span style={styles.add}>+{totals.additions}</span>{" "}
          <span style={styles.del}>-{totals.deletions}</span>
        </span>
        <button type="button" data-testid="diff-accept-all" style={styles.primary} onClick={acceptAll}>
          Accept all
        </button>
      </header>

      {diffs.length === 0 ? (
        <p style={styles.muted}>No changes.</p>
      ) : (
        <ul style={styles.list}>
          {diffs.map((diff) => {
            const isAccepted = accepted[diff.path] !== false;
            const isCollapsed = collapsed[diff.path] === true;
            return (
              <li key={diff.path} data-testid="diff-file" data-path={diff.path} data-accepted={isAccepted} style={styles.file}>
                <div style={styles.fileHeader}>
                  <button
                    type="button"
                    data-testid="diff-toggle"
                    aria-label={isCollapsed ? "Expand file" : "Collapse file"}
                    style={styles.toggle}
                    onClick={() => toggleCollapse(diff.path)}
                  >
                    {isCollapsed ? "▸" : "▾"}
                  </button>
                  <code style={styles.path}>{diff.path}</code>
                  <span style={styles.totals}>
                    <span style={styles.add}>+{diff.additions}</span> <span style={styles.del}>-{diff.deletions}</span>
                  </span>
                  <span data-testid="diff-status" style={isAccepted ? styles.ok : styles.rejected}>
                    {isAccepted ? "accepted" : "rejected"}
                  </span>
                  <button
                    type="button"
                    data-testid="diff-accept"
                    style={styles.button}
                    onClick={() => toggleAccept(diff.path, true)}
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    data-testid="diff-reject"
                    style={styles.danger}
                    onClick={() => toggleAccept(diff.path, false)}
                  >
                    Reject
                  </button>
                </div>

                {!isCollapsed ? (
                  <div style={styles.hunks}>
                    {diff.hunks.length === 0 ? (
                      <div style={styles.muted}>No textual change.</div>
                    ) : (
                      diff.hunks.map((hunk, hunkIndex) => (
                        <div key={`${diff.path}-${hunkIndex}`} data-testid="diff-hunk">
                          <div style={styles.hunkHeader}>
                            @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
                          </div>
                          <pre style={styles.pre}>
                            {hunk.lines.map((line, lineIndex) => (
                              <div
                                key={lineIndex}
                                data-testid="diff-line"
                                data-type={line.type}
                                style={{
                                  ...styles.line,
                                  ...(line.type === "add" ? styles.lineAdd : line.type === "del" ? styles.lineDel : {}),
                                }}
                              >
                                <span style={styles.gutter}>{line.oldLine ?? ""}</span>
                                <span style={styles.gutter}>{line.newLine ?? ""}</span>
                                <span style={styles.sign}>
                                  {line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
                                </span>
                                <span style={styles.code}>{line.text || " "}</span>
                              </div>
                            ))}
                          </pre>
                        </div>
                      ))
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <footer style={styles.footer}>
        <span style={styles.muted}>
          {acceptedCount}/{diffs.length} file{diffs.length === 1 ? "" : "s"} selected
        </span>
        <button type="button" data-testid="diff-apply" style={styles.primary} onClick={applyAccepted}>
          Apply {acceptedCount} file{acceptedCount === 1 ? "" : "s"}
        </button>
      </footer>
    </section>
  );
}

const styles = {
  root: { font: "13px/1.45 ui-sans-serif, system-ui, sans-serif", color: "var(--oa-text,#1a1a1a)" } as const,
  header: { display: "flex", alignItems: "center", gap: 12, marginBottom: 8 } as const,
  title: { margin: 0, fontSize: 15 } as const,
  totals: { color: "var(--oa-text-secondary,#3d3d3d)", fontVariantNumeric: "tabular-nums" as const } as const,
  add: { color: "var(--oa-success,#476b4f)" } as const,
  del: { color: "var(--oa-error,#7c4a4a)" } as const,
  list: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" as const, gap: 10 } as const,
  file: { border: "1px solid var(--oa-border-strong,#b8b8b8)", borderRadius: 8, overflow: "hidden" } as const,
  fileHeader: { display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", background: "var(--oa-surface-2,#ececec)", borderBottom: "1px solid var(--oa-border,#d9d9d9)" } as const,
  toggle: { border: "none", background: "transparent", cursor: "pointer", font: "inherit", width: 20 } as const,
  path: { fontFamily: "ui-monospace, monospace", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } as const,
  ok: { fontSize: 11, color: "var(--oa-success,#476b4f)", border: "1px solid var(--oa-success-border,#b7c2ba)", borderRadius: 4, padding: "0 4px" } as const,
  rejected: { fontSize: 11, color: "var(--oa-error,#7c4a4a)", border: "1px solid var(--oa-error-border,#cdb0b0)", borderRadius: 4, padding: "0 4px" } as const,
  hunks: { padding: "4px 0" } as const,
  hunkHeader: { fontFamily: "ui-monospace, monospace", fontSize: 11, color: "var(--oa-text-muted,#5c5c5c)", padding: "2px 8px", background: "var(--oa-surface-2,#ececec)" } as const,
  pre: { margin: 0, fontFamily: "ui-monospace, monospace", fontSize: 12 } as const,
  line: { display: "flex", gap: 4, padding: "0 8px", whiteSpace: "pre" as const } as const,
  lineAdd: { background: "var(--oa-success-bg,#e9edea)" } as const,
  lineDel: { background: "var(--oa-error-bg,#f2ebeb)" } as const,
  gutter: { width: 32, textAlign: "right" as const, color: "var(--oa-text-muted,#5c5c5c)", userSelect: "none" as const } as const,
  sign: { width: 8, color: "var(--oa-text-muted,#5c5c5c)" } as const,
  code: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } as const,
  button: { padding: "3px 8px", borderRadius: 6, border: "1px solid var(--oa-border-strong,#b8b8b8)", background: "var(--oa-surface,#ffffff)", cursor: "pointer", font: "inherit" } as const,
  primary: { padding: "3px 8px", borderRadius: 6, border: "1px solid var(--oa-accent-border,#b5c1be)", background: "var(--oa-accent-bg,#e7eded)", cursor: "pointer", font: "inherit" } as const,
  danger: { padding: "3px 8px", borderRadius: 6, border: "1px solid var(--oa-error-border,#cdb0b0)", background: "var(--oa-surface,#ffffff)", cursor: "pointer", font: "inherit" } as const,
  footer: { display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 10 } as const,
  muted: { color: "var(--oa-text-muted,#5c5c5c)" } as const,
};

export default DiffPreview;