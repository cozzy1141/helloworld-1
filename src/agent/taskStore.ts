/**
 * TaskStore — durable goal ledger for the agent (blueprint Phase 2).
 *
 * Storage contract matches the Phase 5 single-writer rules:
 *   - the store persists whole task documents through one `TaskPersistence`;
 *   - every mutation is serialized through a single promise queue;
 *   - the caller supplies a writer lease (navigator.locks / lock file); when
 *     the lease is not held the store is read-only and mutations throw.
 *
 * Until the OPFS VFS is mounted, callers use the in-memory + localStorage
 * shim (`createLocalStorageTaskPersistence`). The interface is identical, so
 * switching to `createVfsTaskPersistence(vfs, path)` is a one-line change.
 *
 * No DOM access at module scope; localStorage is probed lazily.
 */

import { activeSecretValues, redactSecrets } from "../execution/secret-redaction.ts";

import {
  buildTaskTree,
  createTask,
  deriveProgress,
  flattenTaskTree,
  formatTaskLine,
  isTaskBlocked,
  isTaskStatus,
  newTaskId,
  unresolvedBlockers,
  type CreateTaskInput,
  type Task,
  type TaskNode,
  type TaskProgress,
  type UpdateTaskInput,
} from "./task.ts";

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

export interface TaskPersistence {
  /** A stable label for diagnostics/tests ("memory" | "local-storage" | "vfs"). */
  readonly kind: string;
  /** False when the durable medium rejected a write (memory fallback active). */
  readonly durable: boolean;
  load(): Promise<Task[]>;
  save(tasks: Task[]): Promise<void>;
}

interface SerializedTasks {
  version: 1;
  updatedAt: number;
  tasks: Task[];
}

const DOC_VERSION = 1;

function serializeTasks(tasks: readonly Task[], now: number): string {
  const secrets = activeSecretValues();
  const doc: SerializedTasks = { version: DOC_VERSION, updatedAt: now, tasks: tasks.map((task) => scrubTask(task, secrets)) };
  return JSON.stringify(doc);
}

/** Task title/goal/acceptance are user text; a secret echoed there is scrubbed. */
function scrubTask(task: Task, secrets: readonly string[]): Task {
  const clean = cloneTask(task);
  clean.title = redactSecrets(clean.title, secrets).text;
  clean.goal = redactSecrets(clean.goal, secrets).text;
  clean.acceptance = clean.acceptance.map((item) => ({ ...item, text: redactSecrets(item.text, secrets).text }));
  return clean;
}

function parseTasks(raw: string | null | undefined): Task[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as SerializedTasks).tasks)
      ? (parsed as SerializedTasks).tasks
      : [];
  const seen = new Set<string>();
  const out: Task[] = [];
  for (const value of list) {
    const task = normalizePersistedTask(value);
    if (!task || seen.has(task.id)) continue;
    seen.add(task.id);
    out.push(task);
  }
  return out;
}

function normalizePersistedTask(value: unknown): Task | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<Task>;
  if (typeof raw.id !== "string" || typeof raw.title !== "string") return null;
  const status = isTaskStatus(raw.status) ? raw.status : "open";
  const now = Date.now();
  return {
    id: raw.id,
    title: raw.title,
    goal: typeof raw.goal === "string" ? raw.goal : "",
    status,
    acceptance: Array.isArray(raw.acceptance)
      ? raw.acceptance
          .filter((item) => item && typeof item.text === "string")
          .map((item, index) => ({
            id: typeof item.id === "string" ? item.id : `ac-${index + 1}`,
            text: item.text,
            done: Boolean(item.done),
          }))
      : [],
    parentId: typeof raw.parentId === "string" ? raw.parentId : null,
    blockedBy: Array.isArray(raw.blockedBy) ? raw.blockedBy.filter((id) => typeof id === "string") : [],
    sessionIds: Array.isArray(raw.sessionIds) ? raw.sessionIds.filter((id) => typeof id === "string") : [],
    compactionEntryIds: Array.isArray(raw.compactionEntryIds)
      ? raw.compactionEntryIds.filter((id) => typeof id === "string")
      : [],
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : now,
    completedAt: typeof raw.completedAt === "number" ? raw.completedAt : null,
  };
}

function cloneTask(task: Task): Task {
  return {
    ...task,
    acceptance: task.acceptance.map((item) => ({ ...item })),
    blockedBy: [...task.blockedBy],
    sessionIds: [...task.sessionIds],
    compactionEntryIds: [...task.compactionEntryIds],
  };
}

function cloneTasks(tasks: readonly Task[]): Task[] {
  return tasks.map(cloneTask);
}

/** Shared backplane for the in-memory shim; reuse it to simulate a reload. */
export class MemoryTaskStorage {
  readonly entries = new Map<string, string>();
  load(key: string): string | null {
    return this.entries.get(key) ?? null;
  }
  save(key: string, raw: string): void {
    this.entries.set(key, raw);
  }
}

export function createMemoryTaskPersistence(
  options: { storage?: MemoryTaskStorage; key?: string } = {},
): TaskPersistence & { storage: MemoryTaskStorage } {
  const storage = options.storage ?? new MemoryTaskStorage();
  const key = options.key ?? "tasks";
  return {
    kind: "memory",
    durable: false,
    storage,
    async load() {
      return parseTasks(storage.load(key));
    },
    async save(tasks) {
      storage.save(key, serializeTasks(tasks, Date.now()));
    },
  };
}

export interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface LocalStorageTaskPersistence extends TaskPersistence {
  /** True when the backing medium accepted every write so far. */
  readonly durable: boolean;
  /** Last write/parse error, if the shim degraded to memory. */
  readonly lastError: Error | null;
}

/**
 * In-memory + localStorage shim. Mirrors into memory first, then attempts the
 * Web Storage write. If storage is missing or throws (quota / privacy mode),
 * the store keeps working in memory and reports `durable === false`.
 */
export function createLocalStorageTaskPersistence(
  key = "oa.tasks.v1",
  options: { storage?: WebStorageLike | null; now?: () => number } = {},
): LocalStorageTaskPersistence {
  const now = options.now ?? (() => Date.now());
  const resolveStorage = (): WebStorageLike | null => {
    if (options.storage !== undefined) return options.storage;
    try {
      const candidate = (globalThis as { localStorage?: WebStorageLike }).localStorage;
      return candidate ?? null;
    } catch {
      return null;
    }
  };
  const storage = resolveStorage();
  let memory: string | null = null;
  let durable = false;
  let lastError: Error | null = null;

  if (storage) {
    try {
      memory = storage.getItem(key);
      durable = true;
    } catch (error) {
      lastError = toError(error);
    }
  }

  return {
    kind: "local-storage",
    get durable() {
      return durable;
    },
    get lastError() {
      return lastError;
    },
    async load() {
      if (storage) {
        try {
          const value = storage.getItem(key);
          if (value !== null) memory = value;
          durable = true;
        } catch (error) {
          lastError = toError(error);
          durable = false;
        }
      }
      return parseTasks(memory);
    },
    async save(tasks) {
      memory = serializeTasks(tasks, now());
      if (!storage) {
        durable = false;
        return;
      }
      try {
        storage.setItem(key, memory);
        durable = true;
        lastError = null;
      } catch (error) {
        durable = false;
        lastError = toError(error);
      }
    },
  };
}

/** Minimal VFS surface needed by the task store (satisfied by `Vfs`). */
export interface TaskStoreVfs {
  read(path: string): Promise<string>;
  write(path: string, data: string, opts?: { createParents?: boolean }): Promise<void>;
  mkdir?(path: string, opts?: { recursive?: boolean }): Promise<void>;
  exists?(path: string): Promise<boolean>;
}

export function sessionTasksPath(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]+/g, "_") || "default";
  return `/workspace/sessions/${safe}/tasks.json`;
}

/**
 * Session-scoped persistence in the VFS. The path lives next to the session
 * transcript so a session backup moves tasks with it.
 */
export function createVfsTaskPersistence(
  vfs: TaskStoreVfs,
  path: string = sessionTasksPath("default"),
): TaskPersistence {
  return {
    kind: "vfs",
    durable: true,
    async load() {
      try {
        return parseTasks(await vfs.read(path));
      } catch {
        return [];
      }
    },
    async save(tasks) {
      const slash = path.lastIndexOf("/");
      if (slash > 0 && vfs.mkdir) {
        await vfs.mkdir(path.slice(0, slash), { recursive: true });
      }
      await vfs.write(path, serializeTasks(tasks, Date.now()), { createParents: true });
    },
  };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class TaskStoreError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TaskStoreError";
    this.code = code;
  }
}

export class TaskNotFoundError extends TaskStoreError {
  constructor(id: string) {
    super("ENOENT", `task not found: ${id}`);
    this.name = "TaskNotFoundError";
  }
}

export class TaskValidationError extends TaskStoreError {
  constructor(message: string) {
    super("EINVAL", message);
    this.name = "TaskValidationError";
  }
}

export class TaskBlockedError extends TaskStoreError {
  readonly blockers: string[];
  constructor(id: string, blockers: string[]) {
    super("EBLOCKED", `task ${id} is blocked by: ${blockers.join(", ")}`);
    this.name = "TaskBlockedError";
    this.blockers = blockers;
  }
}

export class TaskStoreReadOnlyError extends TaskStoreError {
  constructor() {
    super("EROFS", "task store is read-only: another tab holds the writer lease");
    this.name = "TaskStoreReadOnlyError";
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface TaskWriterLease {
  readonly acquired: boolean;
}

export interface TaskStoreOptions {
  persistence: TaskPersistence;
  /** From `acquireWriterLease`; missing means single-tab/dev usage. */
  lease?: TaskWriterLease | null;
  now?: () => number;
  idFactory?: (now: number) => string;
}

export interface ListTasksOptions {
  includeDone?: boolean;
  parentId?: string | null;
  sessionId?: string;
}

export class TaskStore {
  private readonly persistence: TaskPersistence;
  private readonly now: () => number;
  private readonly idFactory: (now: number) => string;
  private readonly readOnly: boolean;
  private readonly listeners = new Set<() => void>();
  private state: Task[] = [];
  private snapshotValue: readonly Task[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private loaded = false;

  constructor(options: TaskStoreOptions) {
    this.persistence = options.persistence;
    this.now = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? ((now) => newTaskId(now));
    this.readOnly = options.lease ? options.lease.acquired === false : false;
  }

  static async open(options: TaskStoreOptions): Promise<TaskStore> {
    const store = new TaskStore(options);
    await store.load();
    return store;
  }

  async load(): Promise<void> {
    const tasks = await this.persistence.load();
    this.state = tasks;
    this.loaded = true;
    this.refreshSnapshot();
    this.emit();
  }

  get isReadOnly(): boolean {
    return this.readOnly;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  /** Stable snapshot for React's `useSyncExternalStore`. */
  readonly snapshot = (): readonly Task[] => this.snapshotValue;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get(id: string): Task | undefined {
    return this.state.find((task) => task.id === id);
  }

  list(options: ListTasksOptions = {}): Task[] {
    const includeDone = options.includeDone ?? true;
    return this.state
      .filter((task) => includeDone || task.status !== "done")
      .filter((task) => options.parentId === undefined || task.parentId === options.parentId)
      .filter((task) => !options.sessionId || task.sessionIds.includes(options.sessionId))
      .map(cloneTask);
  }

  tree(options: ListTasksOptions = {}): TaskNode[] {
    return buildTaskTree(this.list(options));
  }

  progress(): TaskProgress {
    return deriveProgress(this.state);
  }

  blockedTasks(): Task[] {
    const byId = (id: string) => this.get(id);
    return this.state.filter((task) => isTaskBlocked(task, byId)).map(cloneTask);
  }

  async create(input: CreateTaskInput): Promise<Task> {
    return this.mutate((draft) => {
      const parentId = input.parentId ?? null;
      if (parentId && !draft.some((task) => task.id === parentId)) {
        throw new TaskValidationError(`parent task not found: ${parentId}`);
      }
      for (const blocker of input.blockedBy ?? []) {
        if (!draft.some((task) => task.id === blocker)) {
          throw new TaskValidationError(`blockedBy task not found: ${blocker}`);
        }
      }
      const now = this.now();
      const task = createTask(input, { id: this.idFactory(now), now });
      draft.push(task);
      return cloneTask(task);
    });
  }

  async update(id: string, patch: UpdateTaskInput): Promise<Task> {
    return this.mutate((draft) => {
      const task = draft.find((item) => item.id === id);
      if (!task) throw new TaskNotFoundError(id);
      if (patch.title !== undefined) {
        const title = patch.title.trim();
        if (!title) throw new TaskValidationError("task title must not be empty");
        task.title = title;
      }
      if (patch.goal !== undefined) task.goal = patch.goal;
      if (patch.status !== undefined) {
        if (!isTaskStatus(patch.status)) {
          throw new TaskValidationError(`invalid task status: ${String(patch.status)}`);
        }
        task.status = patch.status;
        task.completedAt = patch.status === "done" ? (task.completedAt ?? this.now()) : null;
      }
      if (patch.parentId !== undefined) {
        if (patch.parentId === id) throw new TaskValidationError("task cannot be its own parent");
        if (patch.parentId && !draft.some((item) => item.id === patch.parentId)) {
          throw new TaskValidationError(`parent task not found: ${patch.parentId}`);
        }
        task.parentId = patch.parentId;
      }
      if (patch.blockedBy !== undefined) {
        if (patch.blockedBy.includes(id)) throw new TaskValidationError("task cannot block itself");
        for (const blocker of patch.blockedBy) {
          if (!draft.some((item) => item.id === blocker)) {
            throw new TaskValidationError(`blockedBy task not found: ${blocker}`);
          }
        }
        task.blockedBy = [...new Set(patch.blockedBy)];
      }
      if (patch.acceptance !== undefined) task.acceptance = patch.acceptance.map((item) => ({ ...item }));
      if (patch.addAcceptance?.length) {
        let next = task.acceptance.length;
        for (const text of patch.addAcceptance) {
          task.acceptance.push({ id: `ac-${++next}`, text, done: false });
        }
      }
      if (patch.sessionIds !== undefined) task.sessionIds = [...new Set(patch.sessionIds)];
      if (patch.compactionEntryIds !== undefined) {
        task.compactionEntryIds = [...new Set(patch.compactionEntryIds)];
      }
      task.updatedAt = this.now();
      return cloneTask(task);
    });
  }

  /**
   * Mark a task done. Unless `checkBlockers: false` is passed, unresolved
   * blockers raise `TaskBlockedError` so the agent cannot silently skip work.
   */
  async complete(id: string, options: { checkBlockers?: boolean } = {}): Promise<Task> {
    return this.mutate((draft) => {
      const task = draft.find((item) => item.id === id);
      if (!task) throw new TaskNotFoundError(id);
      if (options.checkBlockers !== false) {
        const byId = (blockerId: string) => draft.find((item) => item.id === blockerId);
        const blockers = unresolvedBlockers(task, byId);
        if (blockers.length) throw new TaskBlockedError(id, blockers);
      }
      task.status = "done";
      task.completedAt = task.completedAt ?? this.now();
      task.updatedAt = this.now();
      return cloneTask(task);
    });
  }

  async linkSession(id: string, sessionId: string): Promise<Task> {
    const current = this.get(id);
    if (!current) throw new TaskNotFoundError(id);
    return this.update(id, { sessionIds: [...current.sessionIds, sessionId] });
  }

  async linkCompactionEntry(id: string, entryId: string): Promise<Task> {
    const current = this.get(id);
    if (!current) throw new TaskNotFoundError(id);
    return this.update(id, { compactionEntryIds: [...current.compactionEntryIds, entryId] });
  }

  async remove(id: string): Promise<void> {
    await this.mutate((draft) => {
      const index = draft.findIndex((task) => task.id === id);
      if (index === -1) throw new TaskNotFoundError(id);
      draft.splice(index, 1);
      for (const task of draft) {
        if (task.parentId === id) task.parentId = null;
        if (task.blockedBy.includes(id)) task.blockedBy = task.blockedBy.filter((item) => item !== id);
      }
    });
  }

  /** Wait for the write queue; resolves once the last mutation is durable. */
  async flush(): Promise<void> {
    await this.queue;
  }

  /** Text tree used by `list_tasks`. */
  format(options: ListTasksOptions = {}): string {
    const roots = this.tree(options);
    if (!roots.length) return "no tasks";
    return flattenTaskTree(roots).map(formatTaskLine).join("\n");
  }

  private mutate<T>(fn: (draft: Task[]) => T): Promise<T> {
    if (this.readOnly) return Promise.reject(new TaskStoreReadOnlyError());
    const run = this.queue.then(async () => {
      const draft = cloneTasks(this.state);
      const result = fn(draft);
      await this.persistence.save(draft);
      this.state = draft;
      this.refreshSnapshot();
      this.emit();
      return result;
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private refreshSnapshot(): void {
    this.snapshotValue = Object.freeze(this.state.map(cloneTask));
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A UI listener must not break persistence.
      }
    }
  }
}

/** Convenience: open a session-scoped store backed by the VFS. */
export function openVfsTaskStore(
  vfs: TaskStoreVfs,
  options: { sessionId: string; lease?: TaskWriterLease | null; path?: string },
): Promise<TaskStore> {
  return TaskStore.open({
    persistence: createVfsTaskPersistence(vfs, options.path ?? sessionTasksPath(options.sessionId)),
    lease: options.lease,
  });
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}