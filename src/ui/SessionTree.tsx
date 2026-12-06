/**
 * Session tree view.
 *
 * Renders the JSONL session as a parent/child tree: the active branch (root to
 * current leaf) is highlighted, branch points are labelled with their child
 * count, and `branch_summary` / `compaction` entries render their summary text
 * inline so a revert+fork is visible in the tree.
 *
 * Pure projection over `SessionManager.buildTree()`; ownership: UI group.
 *
 * OA-GAP-Q6 actions: when the host passes `onNavigate`/`onFork`, each row
 * gains explicit action buttons (navigate always, fork only off-leaf — at
 * the leaf there is no abandoned branch to summarise). Without callbacks
 * the tree stays a pure display, as before.
 */

import { useMemo } from "react";
import type { CSSProperties, ReactElement } from "react";

import type { SessionEntry } from "../compaction/entries.ts";
import { SessionManager, type SessionTreeNode } from "../session/manager.ts";

const TYPE_MARKER: Record<string, string> = {
  message: "·",
  compaction: "∑",
  branch_summary: "⑂",
  custom_message: "✦",
  context_edit: "✎",
  model_change: "⚙",
  thinking_level_change: "◐",
  label: "#",
  session_info: "ℹ",
  custom: "◈",
  system_checkpoint: "⚑",
};

/**
 * Metadata entries are informational nodes, not transcript turns. Each paired
 * type gets its own accent so the four payload kinds stay distinguishable at a
 * glance (same row shape as the other seven markers).
 */
const META_ACCENT: Record<string, { marker: string; preview: CSSProperties }> = {
  thinking_level_change: {
    marker: "var(--oa-accent,#4f6f6a)",
    preview: { color: "var(--oa-accent,#4f6f6a)", background: "var(--oa-accent-bg,#e7eded)", border: "1px solid var(--oa-accent-border,#b5c1be)" },
  },
  label: {
    marker: "var(--oa-accent,#4f6f6a)",
    preview: { color: "var(--oa-accent,#4f6f6a)", background: "var(--oa-accent-bg,#e7eded)", border: "1px solid var(--oa-accent-border,#b5c1be)" },
  },
  custom: {
    marker: "var(--oa-accent,#4f6f6a)",
    preview: { color: "var(--oa-accent,#4f6f6a)", background: "var(--oa-accent-bg,#e7eded)", border: "1px solid var(--oa-accent-border,#b5c1be)" },
  },
  system_checkpoint: {
    marker: "var(--oa-text-secondary,#3d3d3d)",
    preview: { color: "var(--oa-text-secondary,#3d3d3d)", background: "var(--oa-accent-bg,#e7eded)", border: "1px solid var(--oa-accent-border,#b5c1be)" },
  },
};

function roleOf(entry: SessionEntry): string {
  if (entry.type === "message") return entry.message?.role ?? "message";
  return entry.type;
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => Boolean(block) && (block as { type?: string }).type === "text")
    .map((block) => block.text)
    .join("");
}

/** `system_checkpoint.message` is a full system message in Pi sessions. */
function textOfCheckpointMessage(message: unknown): string {
  if (typeof message === "string") return message;
  if (message && typeof message === "object" && "content" in message) {
    return textOfContent((message as { content?: unknown }).content);
  }
  return "";
}

function previewOf(entry: SessionEntry): string {
  let text = "";
  if (entry.type === "message") {
    text = textOfContent(entry.message?.content);
  } else if (entry.type === "branch_summary" || entry.type === "compaction") {
    text = entry.summary;
  } else if (entry.type === "custom_message") {
    text = typeof entry.content === "string" ? entry.content : textOfContent(entry.content);
  } else if (entry.type === "thinking_level_change") {
    text = `思考级别 ${typeof entry.thinkingLevel === "string" && entry.thinkingLevel ? entry.thinkingLevel : "off"}`;
  } else if (entry.type === "label") {
    text = `标签 ${typeof entry.label === "string" && entry.label ? entry.label : "（清除）"}`;
  } else if (entry.type === "custom") {
    const customType = typeof entry.customType === "string" && entry.customType ? entry.customType : "（未命名）";
    const data = entry.data === undefined ? "" : ` · ${JSON.stringify(entry.data)}`;
    text = `扩展状态 ${customType}${data}`;
  } else if (entry.type === "system_checkpoint") {
    const message = textOfCheckpointMessage(entry.message);
    text = message ? `系统配置检查点 · ${message}` : "系统配置检查点（未标记）";
  }
  return text.replace(/\s+/g, " ").trim().slice(0, 120);
}

/** One-line label for a tree row (used by the renderer and tests). */
export function treeNodeLabel(entry: SessionEntry): string {
  const marker = TYPE_MARKER[entry.type] ?? "?";
  const preview = previewOf(entry);
  return `${marker} ${roleOf(entry)}${preview ? `: ${preview}` : ""}`;
}

export interface SessionTreeProps {
  manager: SessionManager;
  title?: string;
  showIds?: boolean;
  /** Move the session leaf to this entry (revert). */
  onNavigate?: (entryId: string) => void;
  /** Fork a new branch at this entry (navigate + branch-summary boundary). */
  onFork?: (entryId: string) => void;
}

export function SessionTree(props: SessionTreeProps): ReactElement {
  const { manager, title = "Session tree", showIds = false, onNavigate, onFork } = props;
  const roots = useMemo(() => manager.buildTree(), [manager, manager.entries.length, manager.leafId]);
  const branches = useMemo(() => manager.branchPoints(), [manager, manager.entries.length]);

  return (
    <section data-testid="session-tree" style={styles.root}>
      <header style={styles.header}>
        <h3 style={styles.title}>{title}</h3>
        <span data-testid="session-tree-meta" style={styles.muted}>
          {manager.entries.length} entries · {branches.length} branch point{branches.length === 1 ? "" : "s"}
        </span>
      </header>
      <div data-testid="session-tree-scroll" style={styles.scroll}>
        {roots.length === 0 ? (
          <p style={styles.muted} data-testid="session-tree-empty">
            会话为空。
          </p>
        ) : (
          <ul style={styles.list}>
            {roots.map((node) => (
              <TreeBranch key={node.entry.id} node={node} depth={0} showIds={showIds} onNavigate={onNavigate} onFork={onFork} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function TreeBranch({
  node,
  depth,
  showIds,
  onNavigate,
  onFork,
}: {
  node: SessionTreeNode;
  depth: number;
  showIds: boolean;
  onNavigate?: (entryId: string) => void;
  onFork?: (entryId: string) => void;
}): ReactElement {
  const entry = node.entry;
  const marker = TYPE_MARKER[entry.type] ?? "?";
  const accent = META_ACCENT[entry.type];
  const isSummary = entry.type === "branch_summary" || entry.type === "compaction";
  return (
    <li style={styles.node}>
      <div
        data-testid="tree-node"
        data-entry-id={entry.id}
        data-type={entry.type}
        data-kind={accent ? "meta" : "entry"}
        data-active={node.active}
        data-leaf={node.leaf}
        data-branch-count={node.children.length}
        style={{
          display: "flex",
          alignItems: "baseline",
          gap: 6,
          paddingLeft: depth * 16,
          minWidth: 260,
          width: "fit-content",
          opacity: node.active ? 1 : 0.6,
        }}
      >
        <span style={accent ? { ...styles.marker, color: accent.marker } : styles.marker}>{marker}</span>
        <span style={{ ...styles.role, fontWeight: node.leaf ? 700 : 400 }}>{roleOf(entry)}</span>
        {node.leaf ? (
          <span data-testid="tree-leaf" style={styles.leafBadge}>
            leaf
          </span>
        ) : null}
        {node.children.length > 1 ? (
          <span data-testid="tree-branch" style={styles.branchBadge}>
            {node.children.length} branches
          </span>
        ) : null}
        {showIds ? <code style={styles.id}>{entry.id.slice(0, 8)}</code> : null}
        <span
          data-testid={isSummary ? "tree-summary" : "tree-preview"}
          title={previewOf(entry)}
          style={accent ? { ...styles.preview, ...accent.preview, borderRadius: 4, padding: "0 4px" } : isSummary ? styles.summary : styles.preview}
        >
          {previewOf(entry) || <span style={styles.muted}>（无文本）</span>}
        </span>
        {onNavigate ? (
          <button
            type="button"
            data-testid="tree-navigate"
            data-entry-id={entry.id}
            aria-label={`跳转到条目 ${entry.id.slice(0, 8)}`}
            title="跳转到此条目（后续写入从这里分支）"
            disabled={node.leaf}
            onClick={() => onNavigate(entry.id)}
            style={styles.action}
          >
            跳转
          </button>
        ) : null}
        {onFork && !node.leaf ? (
          <button
            type="button"
            data-testid="tree-fork"
            data-entry-id={entry.id}
            aria-label={`在条目 ${entry.id.slice(0, 8)} fork 新分支`}
            title="在此条目 fork 新分支（原分支写入摘要边界）"
            onClick={() => onFork(entry.id)}
            style={styles.action}
          >
            fork
          </button>
        ) : null}
      </div>
      {node.children.length > 0 ? (
        <ul style={styles.list}>
          {node.children.map((child) => (
            <TreeBranch key={child.entry.id} node={child} depth={depth + 1} showIds={showIds} onNavigate={onNavigate} onFork={onFork} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

const styles = {
  root: { font: "13px/1.45 ui-sans-serif, system-ui, sans-serif", color: "var(--oa-text,#1a1a1a)" } as const,
  header: { display: "flex", alignItems: "baseline", gap: 12, marginBottom: 6 } as const,
  title: { margin: 0, fontSize: 15 } as const,
  muted: { color: "var(--oa-text-muted,#5c5c5c)", fontSize: 12 } as const,
  list: { listStyle: "none", margin: 0, padding: 0 } as const,
  scroll: { maxWidth: "100%", overflowX: "auto", overflowY: "hidden", paddingBottom: 4 } as const,
  node: { margin: "2px 0" } as const,
  marker: { width: 14, color: "var(--oa-text-muted,#5c5c5c)" } as const,
  role: { fontFamily: "ui-monospace, monospace", color: "var(--oa-text-secondary,#3d3d3d)", whiteSpace: "nowrap" as const } as const,
  leafBadge: { fontSize: 10, color: "var(--oa-success,#476b4f)", border: "1px solid var(--oa-success-border,#b7c2ba)", borderRadius: 4, padding: "0 4px" } as const,
  branchBadge: { fontSize: 10, color: "var(--oa-warning,#73613a)", border: "1px solid var(--oa-warning-border,#c9bda0)", borderRadius: 4, padding: "0 4px" } as const,
  id: { fontFamily: "ui-monospace, monospace", fontSize: 11, color: "var(--oa-text-muted,#5c5c5c)" } as const,
  preview: { flex: 1, minWidth: 60, maxWidth: 240, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, color: "var(--oa-text-secondary,#3d3d3d)" } as const,
  action: { flex: "none", fontSize: 11, lineHeight: 1.4, padding: "0 6px", cursor: "pointer", color: "var(--oa-text-secondary,#3d3d3d)", background: "transparent", border: "1px solid var(--oa-border,#d9d9d9)", borderRadius: 4 } as const,
  summary: { flex: 1, minWidth: 60, maxWidth: 240, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, color: "var(--oa-warning,#73613a)", background: "var(--oa-warning-bg,#f1efe8)", border: "1px solid var(--oa-warning-border,#c9bda0)", borderRadius: 4, padding: "0 4px" } as const,
};

export default SessionTree;