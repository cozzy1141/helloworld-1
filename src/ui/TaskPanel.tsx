/**
 * Task tree panel (blueprint Phase 2).
 *
 * Renders the durable task store, not a transient chat list. Progress comes
 * from two places and they are shown side by side:
 *   - the task store (`deriveProgress`) — authoritative;
 *   - the compaction summary's `## Progress` block (`parseCompactionProgress`)
 *     — what the model will believe after a reload.
 *
 * When the tab lost the writer lease (`readOnly`), a banner is rendered and
 * mutations are already rejected by `TaskStore`.
 *
 * This is the only file Group B owns under `src/ui/`.
 */

import { useSyncExternalStore } from "react";

import type { TaskStore } from "../agent/taskStore.ts";
import {
  buildTaskTree,
  checkTasksAgainstSummary,
  deriveProgress,
  parseCompactionProgress,
  type Task,
  type TaskNode,
  type TaskSummaryState,
} from "../agent/task.ts";

export interface TaskPanelProps {
  store: TaskStore;
  /** Latest compaction summary text; optional. */
  summary?: string;
  /** True when another tab holds the writer lease. */
  readOnly?: boolean;
  title?: string;
  emptyText?: string;
}

const STATUS_COLOR: Record<Task["status"], string> = {
  open: "var(--oa-text-muted,#5c5c5c)",
  "in-progress": "var(--oa-accent,#4f6f6a)",
  blocked: "var(--oa-error,#7c4a4a)",
  done: "var(--oa-success,#476b4f)",
};

const STATUS_MARKER: Record<Task["status"], string> = {
  open: "[ ]",
  "in-progress": "[~]",
  blocked: "[!]",
  done: "[x]",
};

const SUMMARY_LABEL: Record<TaskSummaryState, string> = {
  done: "summary: Done",
  "in-progress": "summary: In Progress",
  blocked: "summary: Blocked",
  unknown: "",
};

export function TaskPanel(props: TaskPanelProps): React.JSX.Element {
  const { store, summary = "", readOnly = false, title = "Task ledger", emptyText = "No tasks yet." } = props;
  const tasks = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const progress = deriveProgress(tasks);
  const summaryProgress = parseCompactionProgress(summary);
  const checks = checkTasksAgainstSummary(tasks, summaryProgress);
  const mismatches = checks.filter((check) => !check.consistent);
  const roots = buildTaskTree(tasks);
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const checkById = new Map(checks.map((check) => [check.taskId, check]));

  return (
    <section
      aria-label={title}
      style={{ font: "13px/1.45 ui-sans-serif, system-ui, sans-serif", color: "var(--oa-text,#1a1a1a)", padding: 12 }}
    >
      <header style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12 }}>
        <h2 style={{ margin: 0, fontSize: 15 }}>{title}</h2>
        <span style={{ color: "var(--oa-text-secondary,#3d3d3d)", fontVariantNumeric: "tabular-nums" }}>
          {progress.done}/{progress.total} done · {progress.percent}%
          {progress.inProgress ? ` · ${progress.inProgress} in progress` : ""}
          {progress.blocked ? ` · ${progress.blocked} blocked` : ""}
        </span>
      </header>

      {readOnly ? (
        <div
          role="status"
          style={{
            marginTop: 8,
            padding: "6px 10px",
            border: "1px solid var(--oa-warning-border,#c9bda0)",
            background: "var(--oa-warning-bg,#f1efe8)",
            color: "var(--oa-warning,#73613a)",
            borderRadius: 6,
          }}
        >
          只读模式：另一个标签页持有写锁。关闭其他标签页后刷新即可写入。
        </div>
      ) : null}

      <ProgressBar progress={progress} />

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
          gap: 8,
          margin: "10px 0 4px",
          color: "var(--oa-text-secondary,#3d3d3d)",
        }}
      >
        <SummaryBucket label="Done" items={summaryProgress.done} storeCount={progress.done} />
        <SummaryBucket
          label="In Progress"
          items={summaryProgress.inProgress}
          storeCount={progress.inProgress}
        />
        <SummaryBucket label="Blocked" items={summaryProgress.blocked} storeCount={progress.blocked} />
      </div>
      {summary && mismatches.length ? (
        <p style={{ margin: "4px 0 8px", color: "var(--oa-warning,#73613a)" }}>
          {mismatches.length} task(s) disagree with the summary Progress section:{" "}
          {mismatches.map((check) => check.title).join(", ")}
        </p>
      ) : null}

      {roots.length === 0 ? (
        <p style={{ color: "var(--oa-text-muted,#5c5c5c)" }}>{emptyText}</p>
      ) : (
        <ul style={{ listStyle: "none", margin: "8px 0 0", padding: 0 }}>
          {roots.map((node) => (
            <TaskBranch key={node.task.id} node={node} byId={byId} checkById={checkById} />
          ))}
        </ul>
      )}
    </section>
  );
}

function ProgressBar({ progress }: { progress: ReturnType<typeof deriveProgress> }) {
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={progress.percent}
      style={{ height: 6, borderRadius: 3, background: "var(--oa-border,#d9d9d9)", marginTop: 10, overflow: "hidden" }}
    >
      <div
        style={{
          width: `${Math.min(100, Math.max(0, progress.percent))}%`,
          height: "100%",
          background: "var(--oa-success,#476b4f)",
        }}
      />
    </div>
  );
}

function SummaryBucket({
  label,
  items,
  storeCount,
}: {
  label: string;
  items: string[];
  storeCount: number;
}) {
  const consistent = items.length === storeCount;
  return (
    <div
      title={items.length ? items.join("\n") : "empty"}
      style={{
        border: `1px solid ${consistent ? "var(--oa-border-strong,#b8b8b8)" : "var(--oa-warning-border,#c9bda0)"}`,
        borderRadius: 6,
        padding: "4px 8px",
        background: consistent ? "var(--oa-surface,#ffffff)" : "var(--oa-warning-bg,#f1efe8)",
      }}
    >
      <strong>{label}</strong> {items.length}
      <span style={{ color: consistent ? "var(--oa-text-muted,#5c5c5c)" : "var(--oa-warning,#73613a)" }}> / store {storeCount}</span>
    </div>
  );
}

function TaskBranch({
  node,
  byId,
  checkById,
}: {
  node: TaskNode;
  byId: Map<string, Task>;
  checkById: Map<string, ReturnType<typeof checkTasksAgainstSummary>[number]>;
}) {
  const task = node.task;
  const acceptanceDone = task.acceptance.filter((item) => item.done).length;
  const blockers = task.blockedBy.map((id) => byId.get(id)?.title ?? id);
  const check = checkById.get(task.id);
  const summaryState = check?.summaryState ?? "unknown";

  return (
    <li style={{ margin: "2px 0" }}>
      <div
        style={{
          display: "flex",
          gap: 8,
          alignItems: "baseline",
          paddingLeft: node.depth * 16,
          opacity: task.status === "done" ? 0.72 : 1,
        }}
      >
        <span style={{ color: STATUS_COLOR[task.status], fontFamily: "ui-monospace, monospace" }}>
          {STATUS_MARKER[task.status]}
        </span>
        <span
          style={{
            fontWeight: task.status === "in-progress" ? 600 : 400,
            textDecoration: task.status === "done" ? "line-through" : "none",
          }}
        >
          {task.title}
        </span>
        <span style={{ color: "var(--oa-text-muted,#5c5c5c)", fontFamily: "ui-monospace, monospace", fontSize: 11 }}>{task.id}</span>
        {task.acceptance.length ? (
          <span style={{ color: "var(--oa-text-secondary,#3d3d3d)" }}>
            acceptance {acceptanceDone}/{task.acceptance.length}
          </span>
        ) : null}
        {blockers.length ? <span style={{ color: "var(--oa-error,#7c4a4a)" }}>blockedBy {blockers.join(", ")}</span> : null}
        {summaryState !== "unknown" ? (
          <span
            style={{
              color: check?.consistent ? "var(--oa-success,#476b4f)" : "var(--oa-warning,#73613a)",
              border: `1px solid ${check?.consistent ? "var(--oa-success-border,#b7c2ba)" : "var(--oa-warning-border,#c9bda0)"}`,
              borderRadius: 4,
              padding: "0 4px",
              fontSize: 11,
            }}
          >
            {SUMMARY_LABEL[summaryState]}
            {check?.consistent ? "" : " (mismatch)"}
          </span>
        ) : null}
      </div>
      {task.goal ? (
        <div style={{ paddingLeft: node.depth * 16 + 24, color: "var(--oa-text-secondary,#3d3d3d)" }}>{task.goal}</div>
      ) : null}
      {node.children.length ? (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {node.children.map((child) => (
            <TaskBranch key={child.task.id} node={child} byId={byId} checkById={checkById} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export default TaskPanel;