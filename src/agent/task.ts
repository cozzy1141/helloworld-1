/**
 * Task family — the agent's goal ledger (blueprint Phase 2).
 *
 * A Task is the unit the agent plans, executes and reports against. The same
 * records drive the task tools (`src/tools/taskTools.ts`), the task store
 * (`src/agent/taskStore.ts`) and the task tree UI (`src/ui/TaskPanel.tsx`).
 *
 * The Progress section of a compaction summary uses the fixed shape from
 * `prompts/compaction-summary.md`:
 *
 *   ### Done        - [x] ...
 *   ### In Progress - [ ] ...
 *   ### Blocked     - ...
 *
 * `parseCompactionProgress` + `matchTaskInSummary` let the UI cross-check the
 * task store against the summary instead of keeping a second source of truth.
 *
 * Pure module: no runtime imports, no DOM access.
 */

export type TaskStatus = "open" | "in-progress" | "blocked" | "done";

export const TASK_STATUSES: readonly TaskStatus[] = ["open", "in-progress", "blocked", "done"];

export interface AcceptanceCriterion {
  id: string;
  text: string;
  done: boolean;
}

export interface Task {
  id: string;
  title: string;
  goal: string;
  status: TaskStatus;
  /** Acceptance criteria; a task is only "done" when the agent says so. */
  acceptance: AcceptanceCriterion[];
  parentId: string | null;
  /** Tasks that must be `done` before this one can complete. */
  blockedBy: string[];
  /** Session ids this task belongs to. */
  sessionIds: string[];
  /** Compaction entry ids that mention this task. */
  compactionEntryIds: string[];
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface CreateTaskInput {
  title: string;
  goal?: string;
  acceptance?: string[];
  parentId?: string | null;
  blockedBy?: string[];
  sessionIds?: string[];
  compactionEntryIds?: string[];
}

export interface UpdateTaskInput {
  title?: string;
  goal?: string;
  status?: TaskStatus;
  acceptance?: AcceptanceCriterion[];
  addAcceptance?: string[];
  parentId?: string | null;
  blockedBy?: string[];
  sessionIds?: string[];
  compactionEntryIds?: string[];
}

let taskSeq = 0;

/** Deterministic-enough id: time-ordered, collision-resistant within a tab. */
export function newTaskId(now: number = Date.now()): string {
  taskSeq = (taskSeq + 1) % 1_000_000;
  return `task-${now.toString(36)}-${taskSeq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createTask(
  input: CreateTaskInput,
  options: { id?: string; now?: number } = {},
): Task {
  const title = input.title.trim();
  if (!title) throw new Error("task title must not be empty");
  const now = options.now ?? Date.now();
  const id = options.id ?? newTaskId(now);
  return {
    id,
    title,
    goal: input.goal ?? "",
    status: "open",
    acceptance: (input.acceptance ?? []).map((text, index) => ({
      id: `ac-${index + 1}`,
      text,
      done: false,
    })),
    parentId: input.parentId ?? null,
    blockedBy: dedupe(input.blockedBy ?? []),
    sessionIds: dedupe(input.sessionIds ?? []),
    compactionEntryIds: dedupe(input.compactionEntryIds ?? []),
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

/** A task is effectively blocked when its status is blocked or a blocker is open. */
export function isTaskBlocked(task: Task, byId: (id: string) => Task | undefined): boolean {
  if (task.status === "done") return false;
  return task.blockedBy.some((blockerId) => byId(blockerId)?.status !== "done");
}

export function unresolvedBlockers(task: Task, byId: (id: string) => Task | undefined): string[] {
  return task.blockedBy.filter((blockerId) => byId(blockerId)?.status !== "done");
}

export interface TaskProgress {
  total: number;
  open: number;
  inProgress: number;
  blocked: number;
  done: number;
  /** 0..100, one decimal at most. */
  percent: number;
}

export function deriveProgress(tasks: readonly Task[]): TaskProgress {
  const total = tasks.length;
  let open = 0;
  let inProgress = 0;
  let blocked = 0;
  let done = 0;
  for (const task of tasks) {
    switch (task.status) {
      case "done":
        done++;
        break;
      case "in-progress":
        inProgress++;
        break;
      case "blocked":
        blocked++;
        break;
      default:
        open++;
        break;
    }
  }
  return {
    total,
    open,
    inProgress,
    blocked,
    done,
    percent: total === 0 ? 0 : Math.round((done / total) * 1000) / 10,
  };
}

// ---------------------------------------------------------------------------
// Compaction summary Progress parsing
// ---------------------------------------------------------------------------

export interface SummaryProgress {
  done: string[];
  inProgress: string[];
  blocked: string[];
}

export type TaskSummaryState = "done" | "in-progress" | "blocked" | "unknown";

const HEADING = /^#{2,3}\s+(.*)$/;
const CHECKED = /^[-*]\s*\[[xX]\]\s+(.*)$/;
const UNCHECKED = /^[-*]\s*\[\s*\]\s+(.*)$/;
const BULLET = /^[-*]\s+(.*)$/;

/**
 * Extract the Progress section (`## Progress` with `### Done` /
 * `### In Progress` / `### Blocked`) from a compaction summary. Tolerates
 * missing headings, CRLF and list markers other than `-`.
 */
export function parseCompactionProgress(summary: string): SummaryProgress {
  const out: SummaryProgress = { done: [], inProgress: [], blocked: [] };
  if (typeof summary !== "string" || summary.length === 0) return out;

  const lines = summary.replace(/\r\n?/g, "\n").split("\n");
  let inProgressSection = false;
  let bucket: keyof SummaryProgress | null = null;

  for (const raw of lines) {
    const line = raw.trimEnd();
    const heading = line.match(HEADING);
    if (heading) {
      const title = heading[1].trim().toLowerCase();
      const depth = (line.match(/^#+/) ?? [""])[0].length;
      if (depth === 2) {
        inProgressSection = title === "progress";
        bucket = null;
        continue;
      }
      if (depth === 3 && inProgressSection) {
        if (title === "done") bucket = "done";
        else if (title === "in progress") bucket = "inProgress";
        else if (title === "blocked") bucket = "blocked";
        else bucket = null;
        continue;
      }
      if (depth < 3) {
        bucket = null;
        continue;
      }
    }
    if (!inProgressSection || !bucket) continue;

    const checked = line.match(CHECKED);
    if (checked) {
      // A checked item belongs to Done even if the model put it in the wrong
      // subsection; the checkbox is the signal, the heading is advisory.
      out.done.push(cleanSummaryItem(checked[1]));
      continue;
    }
    const unchecked = line.match(UNCHECKED);
    if (unchecked) {
      out.inProgress.push(cleanSummaryItem(unchecked[1]));
      continue;
    }
    const bullet = line.match(BULLET);
    if (bullet && bucket === "blocked") out.blocked.push(cleanSummaryItem(bullet[1]));
  }
  return out;
}

function cleanSummaryItem(text: string): string {
  return text
    .replace(/`/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function listContains(list: readonly string[], title: string): boolean {
  const needle = normalizeForMatch(title);
  if (!needle) return false;
  return list.some((item) => normalizeForMatch(item).includes(needle));
}

/**
 * Cross-check a task against the summary's Progress lists. Precedence follows
 * the summary format: Done wins, then Blocked, then In Progress.
 */
export function matchTaskInSummary(task: Task, progress: SummaryProgress): TaskSummaryState {
  if (listContains(progress.done, task.title)) return "done";
  if (listContains(progress.blocked, task.title)) return "blocked";
  if (listContains(progress.inProgress, task.title)) return "in-progress";
  return "unknown";
}

export interface TaskSummaryCheck {
  taskId: string;
  title: string;
  storeStatus: TaskStatus;
  summaryState: TaskSummaryState;
  /** True when both sources agree (or the summary has nothing to say). */
  consistent: boolean;
}

export function checkTasksAgainstSummary(
  tasks: readonly Task[],
  progress: SummaryProgress,
): TaskSummaryCheck[] {
  return tasks.map((task) => {
    const summaryState = matchTaskInSummary(task, progress);
    const consistent =
      summaryState === "unknown" ||
      summaryState === task.status ||
      (summaryState === "in-progress" && task.status === "in-progress");
    return { taskId: task.id, title: task.title, storeStatus: task.status, summaryState, consistent };
  });
}

// ---------------------------------------------------------------------------
// Tree helpers (shared by the task panel and list_tasks)
// ---------------------------------------------------------------------------

export interface TaskNode {
  task: Task;
  children: TaskNode[];
  depth: number;
}

/** Build a parent/child forest. Cycles and missing parents become roots. */
export function buildTaskTree(tasks: readonly Task[]): TaskNode[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const nodes = new Map<string, TaskNode>();
  for (const task of tasks) nodes.set(task.id, { task, children: [], depth: 0 });

  const roots: TaskNode[] = [];
  for (const task of tasks) {
    const node = nodes.get(task.id)!;
    const parent = task.parentId ? nodes.get(task.parentId) : undefined;
    if (parent && parent !== node && !createsCycle(task, byId)) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const assignDepth = (node: TaskNode, depth: number): void => {
    node.depth = depth;
    for (const child of node.children) assignDepth(child, depth + 1);
  };
  for (const root of roots) assignDepth(root, 0);
  return roots;
}

function createsCycle(task: Task, byId: Map<string, Task>): boolean {
  const seen = new Set<string>([task.id]);
  let cursor: string | null = task.parentId;
  while (cursor) {
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
  }
  return false;
}

export function flattenTaskTree(roots: readonly TaskNode[]): TaskNode[] {
  const out: TaskNode[] = [];
  const walk = (node: TaskNode): void => {
    out.push(node);
    for (const child of node.children) walk(child);
  };
  for (const root of roots) walk(root);
  return out;
}

/** Text rendering used by `list_tasks` and the panel fallback. */
export function formatTaskLine(node: TaskNode): string {
  const marker =
    node.task.status === "done"
      ? "[x]"
      : node.task.status === "in-progress"
        ? "[~]"
        : node.task.status === "blocked"
          ? "[!]"
          : "[ ]";
  const indent = "  ".repeat(node.depth);
  const done = node.task.acceptance.filter((item) => item.done).length;
  const acceptance = node.task.acceptance.length
    ? ` (acceptance ${done}/${node.task.acceptance.length})`
    : "";
  return `${indent}${marker} ${node.task.id} ${node.task.title}${acceptance}`;
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => typeof value === "string" && value.length > 0))];
}