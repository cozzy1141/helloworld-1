/**
 * Agent-facing goal ledger tools (blueprint Phase 2).
 *
 * These are not a UI list: the agent uses them to plan a multi-step brief,
 * mark one item done at a time, and record blockers. Shapes follow the frozen
 * `src/contracts/tool.ts` contract, so the host can pass them to
 * `adaptTool()` in `src/agent/agent.ts` without changes.
 *
 *   create_task   -> open a task with optional parent / blockers / acceptance
 *   update_task   -> edit title, goal, status, blockers, acceptance
 *   complete_task -> mark done (refuses while blockers are open)
 *   list_tasks    -> tree view for the next planning turn
 */

import type { Tool, ToolResult, JsonValue } from "../contracts/tool.ts";
import type { TaskStore } from "../agent/taskStore.ts";
import { isTaskStatus, type Task, type TaskStatus } from "../agent/task.ts";

export const TASK_TOOL_NAMES = [
  "create_task",
  "update_task",
  "complete_task",
  "list_tasks",
] as const;

export interface TaskToolContext {
  store: TaskStore;
  /** Current session id; linked automatically to created/updated tasks. */
  sessionId?: string;
  /** Compaction entry currently being written, if any. */
  compactionEntryId?: string;
}

export function createTaskTools(context: TaskToolContext): Tool[] {
  const { store } = context;

  const createTask: Tool = {
    name: "create_task",
    label: "创建任务",
    description:
      "Create a task in the goal ledger before starting multi-step work. " +
      "Use one task per deliverable, set parentId for subtasks, and list " +
      "blockedBy task ids when work cannot start yet.",
    paramsSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short imperative task title." },
        goal: { type: "string", description: "What done looks like." },
        acceptance: {
          type: "array",
          items: { type: "string" },
          description: "Acceptance criteria (one string each).",
        },
        parentId: { type: "string", description: "Parent task id, if this is a subtask." },
        blockedBy: {
          type: "array",
          items: { type: "string" },
          description: "Task ids that must be done before this task can complete.",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params): Promise<ToolResult> {
      return guard(async () => {
        const title = requireString(params.title, "title");
        const acceptance = optionalStringArray(params.acceptance, "acceptance");
        const blockedBy = optionalStringArray(params.blockedBy, "blockedBy");
        const parentId = optionalString(params.parentId, "parentId");
        const task = await store.create({
          title,
          goal: optionalString(params.goal, "goal") ?? "",
          acceptance,
          parentId: parentId ?? null,
          blockedBy,
          sessionIds: context.sessionId ? [context.sessionId] : [],
          compactionEntryIds: context.compactionEntryId ? [context.compactionEntryId] : [],
        });
        return result(
          `created ${task.id}: ${task.title} [${task.status}]` +
            (task.blockedBy.length ? ` blockedBy=${task.blockedBy.join(",")}` : ""),
          { id: task.id, status: task.status },
        );
      });
    },
  };

  const updateTask: Tool = {
    name: "update_task",
    label: "更新任务",
    description:
      "Update a ledger task: title, goal, status (open|in-progress|blocked), " +
      "blockedBy, or append acceptance criteria. Use status=in-progress when " +
      "you start work and status=blocked when an external blocker appears. " +
      "Finishing a task should go through complete_task.",
    paramsSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        goal: { type: "string" },
        status: { type: "string", enum: ["open", "in-progress", "blocked"] },
        blockedBy: { type: "array", items: { type: "string" } },
        addAcceptance: { type: "array", items: { type: "string" } },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params): Promise<ToolResult> {
      return guard(async () => {
        const id = requireString(params.id, "id");
        const status = optionalString(params.status, "status");
        if (status !== undefined && !isTaskStatus(status)) {
          throw new Error(`invalid status: ${status}`);
        }
        if (status === "done") {
          const task = await store.complete(id);
          return result(`completed ${task.id}: ${task.title}`, { id: task.id, status: task.status });
        }
        const task = await store.update(id, {
          title: optionalString(params.title, "title"),
          goal: optionalString(params.goal, "goal"),
          status: status as TaskStatus | undefined,
          blockedBy: optionalStringArray(params.blockedBy, "blockedBy"),
          addAcceptance: optionalStringArray(params.addAcceptance, "addAcceptance"),
          sessionIds:
            context.sessionId && !store.get(id)?.sessionIds.includes(context.sessionId)
              ? [...(store.get(id)?.sessionIds ?? []), context.sessionId]
              : undefined,
        });
        return result(`updated ${task.id}: ${task.title} [${task.status}]`, {
          id: task.id,
          status: task.status,
        });
      });
    },
  };

  const completeTask: Tool = {
    name: "complete_task",
    label: "完成任务",
    description:
      "Mark a ledger task done after its acceptance criteria are met. " +
      "Fails with EBLOCKED when blockedBy tasks are not done yet.",
    paramsSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params): Promise<ToolResult> {
      return guard(async () => {
        const id = requireString(params.id, "id");
        const task = await store.complete(id);
        return result(`completed ${task.id}: ${task.title}`, {
          id: task.id,
          status: task.status,
          completedAt: task.completedAt ?? 0,
        });
      });
    },
  };

  const listTasks: Tool = {
    name: "list_tasks",
    label: "列出任务",
    description:
      "Read the goal ledger as a tree. Call it before planning or after a " +
      "compaction so the plan reflects durable task state, not chat memory.",
    paramsSchema: {
      type: "object",
      properties: {
        includeDone: { type: "boolean", description: "Include completed tasks (default false)." },
        parentId: { type: "string", description: "Only list children of this task." },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params): Promise<ToolResult> {
      return guard(async () => {
        const includeDone = params.includeDone === true;
        const parentId = optionalString(params.parentId, "parentId");
        const tasks = store.list({
          includeDone,
          parentId: parentId ?? undefined,
          sessionId: context.sessionId,
        });
        const text = tasks.length
          ? store.format({ includeDone, parentId: parentId ?? undefined, sessionId: context.sessionId })
          : "no tasks";
        const progress = store.progress();
        return result(text, {
          count: tasks.length,
          total: progress.total,
          done: progress.done,
          blocked: progress.blocked,
        });
      });
    },
  };

  return [createTask, updateTask, completeTask, listTasks];
}

/** Prompt snippet hosts can append when the ledger tools are enabled. */
export const TASK_TOOL_GUIDE =
  "Goal ledger: for multi-step work, call create_task per deliverable before " +
  "editing, mark the active one in-progress, call complete_task as soon as a " +
  "deliverable is verified, and use blockedBy instead of silently skipping.";

function result(text: string, details: Record<string, JsonValue> = {}): ToolResult {
  return { content: [{ type: "text", text }], details };
}

async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code: unknown }).code)
        : "EIO";
    return {
      content: [{ type: "text", text: `${code}: ${message}` }],
      details: { code },
      isError: true,
    };
  }
}

function requireString(value: JsonValue | undefined, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: JsonValue | undefined, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  return value;
}

function optionalStringArray(value: JsonValue | undefined, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${name} must be an array of strings`);
  }
  return value as string[];
}

/** Exported for tests/tools that need the same text without a store read. */
export function describeTask(task: Task): string {
  const blockers = task.blockedBy.length ? ` blockedBy=${task.blockedBy.join(",")}` : "";
  return `${task.id} ${task.title} [${task.status}]${blockers}`;
}