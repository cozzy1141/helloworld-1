/**
 * OA-Wave1-B backtest: task ledger + single-writer VFS.
 *
 * Run (Node 22, no tsx needed):
 *   bash tests/run_oa_wave1b_backtest.sh
 *
 * The runner compiles these sources to /tmp with `--rewriteRelativeImportExtensions`
 * (the repo root package.json is CommonJS, so Node's native .ts loader would
 * treat the files as CJS). Assertions exercise real modules, not copies.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { WaveAgent, adaptTool } from "../src/agent/agent.ts";

import {
  buildTaskTree,
  checkTasksAgainstSummary,
  deriveProgress,
  flattenTaskTree,
  parseCompactionProgress,
} from "../src/agent/task.ts";
import {
  TaskBlockedError,
  TaskStore,
  TaskStoreReadOnlyError,
  createLocalStorageTaskPersistence,
  createMemoryTaskPersistence,
  MemoryTaskStorage,
  openVfsTaskStore,
  sessionTasksPath,
  type TaskPersistence,
  type WebStorageLike,
} from "../src/agent/taskStore.ts";
import { createTaskTools } from "../src/tools/taskTools.ts";
import { VfsError, createVfs, normalizeVfsPath } from "../src/vfs/vfs.ts";
import {
  MemoryBackend,
  MemoryStorage,
  WcvmFsBackend,
  WebContainerFsBackend,
  createVfsFromConfig,
  type WcvmFsLike,
  type WebContainerFsLike,
} from "../src/vfs/adapters.ts";
import {
  AsyncQueue,
  MainThreadOps,
  OPFS_WORKER_SOURCE,
  OpfsBackend,
  OpfsWorkerClient,
  createOpfsBackend,
  type OpfsDirHandleLike,
  type OpfsFileHandleLike,
  type OpfsOps,
} from "../src/vfs/opfs.ts";
import {
  READ_ONLY_BANNER,
  SyncController,
  acquireWriterLease,
  requestPersistentStorage,
  type WebLockManagerLike,
} from "../src/vfs/sync.ts";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function toolByName(tools: ReturnType<typeof createTaskTools>, name: string) {
  const tool = tools.find((item) => item.name === name);
  assert.ok(tool, `tool ${name} exists`);
  return tool!;
}

function makeStore(persistence: TaskPersistence = createMemoryTaskPersistence(), lease?: { acquired: boolean }) {
  let seq = 0;
  return TaskStore.open({
    persistence,
    lease,
    idFactory: () => `task-${++seq}`,
    now: () => 1_700_000_000_000 + seq,
  });
}

// ===========================================================================
// Task family
// ===========================================================================

test("T0 real agent loop: multi-step brief creates a ledger and completes one item per turn", async () => {
  const persistence = createMemoryTaskPersistence();
  const store = await makeStore(persistence);
  const tools = createTaskTools({ store, sessionId: "brief-1" }).map(adaptTool);

  const faux = createFauxCore({
    models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("create_task", { title: "Scaffold storage" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage(
      [fauxToolCall("create_task", { title: "Implement VFS", blockedBy: ["task-1"] })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage([fauxToolCall("create_task", { title: "Backtest VFS" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxToolCall("complete_task", { id: "task-1" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("complete_task", { id: "task-2" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("complete_task", { id: "task-3" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("brief complete"),
  ]);

  const agent = new WaveAgent({
    model: faux.getModel() as any,
    streamFn: faux.streamSimple as any,
    tools,
  });
  await agent.prompt("Multi-step brief: plan storage, implement the VFS, then backtest it.");

  assert.deepEqual(
    store.snapshot().map((task) => [task.title, task.status]),
    [
      ["Scaffold storage", "done"],
      ["Implement VFS", "done"],
      ["Backtest VFS", "done"],
    ],
  );
  assert.equal(store.progress().done, 3);

  const reloaded = await makeStore(persistence);
  assert.equal(reloaded.snapshot().length, 3);

  const summary = [
    "## Progress",
    "### Done",
    "- [x] Scaffold storage",
    "- [x] Implement VFS",
    "- [x] Backtest VFS",
  ].join("\n");
  const checks = checkTasksAgainstSummary(reloaded.snapshot(), parseCompactionProgress(summary));
  assert.deepEqual(checks.map((check) => check.consistent), [true, true, true]);
});

test("T1 multi-step brief: create per deliverable, complete one at a time, reload restores", async () => {
  const persistence = createMemoryTaskPersistence();
  const store = await makeStore(persistence);
  const tools = createTaskTools({ store, sessionId: "session-1" });

  const t1 = await toolByName(tools, "create_task").execute("c1", {
    title: "Scaffold task ledger",
    acceptance: ["types compile", "store round-trips"],
  });
  assert.equal(t1.isError, undefined);
  const t2 = await toolByName(tools, "create_task").execute("c2", {
    title: "Implement OPFS VFS",
    blockedBy: ["task-1"],
  });
  const t3 = await toolByName(tools, "create_task").execute("c3", {
    title: "Run VFS backtest",
    blockedBy: ["task-2"],
  });
  assert.match(t2.content[0].text, /task-2/);
  assert.match(t3.content[0].text, /task-3/);

  const early = await toolByName(tools, "complete_task").execute("x", { id: "task-2" });
  assert.equal(early.isError, true);
  assert.match(early.content[0].text, /EBLOCKED/);

  await toolByName(tools, "complete_task").execute("x", { id: "task-1" });
  const started = await toolByName(tools, "update_task").execute("x", {
    id: "task-2",
    status: "in-progress",
  });
  assert.equal(started.isError, undefined);
  await toolByName(tools, "complete_task").execute("x", { id: "task-2" });
  await toolByName(tools, "complete_task").execute("x", { id: "task-3" });

  assert.deepEqual(store.progress(), {
    total: 3,
    open: 0,
    inProgress: 0,
    blocked: 0,
    done: 3,
    percent: 100,
  });

  const listed = await toolByName(tools, "list_tasks").execute("x", { includeDone: true });
  assert.match(listed.content[0].text, /\[x\] task-1 Scaffold task ledger/);
  assert.match(listed.content[0].text, /\[x\] task-3 Run VFS backtest/);

  const reloaded = await makeStore(persistence);
  assert.deepEqual(
    reloaded.snapshot().map((task) => [task.id, task.status]),
    [
      ["task-1", "done"],
      ["task-2", "done"],
      ["task-3", "done"],
    ],
  );
  assert.ok(reloaded.get("task-1")!.sessionIds.includes("session-1"));
});

test("T2 tools: parent/child tree, acceptance append, blockedBy update", async () => {
  const store = await makeStore();
  const tools = createTaskTools({ store });
  await toolByName(tools, "create_task").execute("1", { title: "Phase 5" });
  await toolByName(tools, "create_task").execute("2", {
    title: "OPFS writer",
    parentId: "task-1",
    acceptance: ["one queue"],
  });
  const added = await toolByName(tools, "update_task").execute("3", {
    id: "task-2",
    addAcceptance: ["flush per write"],
    status: "blocked",
    blockedBy: ["task-1"],
  });
  assert.equal(added.isError, undefined);

  const child = store.get("task-2")!;
  assert.equal(child.parentId, "task-1");
  assert.deepEqual(
    child.acceptance.map((item) => item.text),
    ["one queue", "flush per write"],
  );
  assert.equal(child.status, "blocked");
  assert.deepEqual(child.blockedBy, ["task-1"]);

  const tree = buildTaskTree(store.snapshot());
  assert.equal(tree.length, 1);
  assert.equal(tree[0].children.length, 1);
  assert.equal(flattenTaskTree(tree).length, 2);
});

test("T3 task store is read-only without the writer lease", async () => {
  const persistence = createMemoryTaskPersistence();
  const writer = await makeStore(persistence);
  await writer.create({ title: "owned by tab 1" });

  const reader = await makeStore(persistence, { acquired: false });
  assert.equal(reader.isReadOnly, true);
  await assert.rejects(() => reader.create({ title: "nope" }), TaskStoreReadOnlyError);
  await assert.rejects(() => reader.complete("task-1"), TaskStoreReadOnlyError);
  assert.equal(reader.snapshot().length, 1);
});

test("T4 localStorage shim survives reload and degrades to memory on quota errors", async () => {
  const backing = new Map<string, string>();
  let failWrites = false;
  const storage: WebStorageLike = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => {
      if (failWrites) throw new Error("QuotaExceededError");
      backing.set(key, value);
    },
    removeItem: (key) => void backing.delete(key),
  };
  const persistence = createLocalStorageTaskPersistence("oa.tasks.test", { storage });
  const store = await makeStore(persistence);
  await store.create({ title: "durable task" });
  assert.equal(persistence.durable, true);
  assert.ok(backing.get("oa.tasks.test")!.includes("durable task"));

  const reloaded = await makeStore(createLocalStorageTaskPersistence("oa.tasks.test", { storage }));
  assert.equal(reloaded.snapshot()[0].title, "durable task");

  const secondPersistence = createLocalStorageTaskPersistence("oa.tasks.test", { storage });
  const degraded = await makeStore(secondPersistence);
  failWrites = true;
  await degraded.create({ title: "memory only" });
  assert.equal(secondPersistence.durable, false);
  assert.equal(degraded.snapshot().length, 2);
});

test("T5 compaction Progress ↔ task store agreement for 3 sampled tasks", async () => {
  const store = await makeStore();
  await store.create({ title: "Write VFS interface" });
  await store.create({ title: "Wire OPFS worker" });
  await store.create({ title: "Run wcvm spike" });
  await store.update("task-1", { status: "done" });
  await store.update("task-2", { status: "in-progress" });
  await store.update("task-3", { status: "blocked" });

  const summary = [
    "## Goal",
    "Ship the storage layer.",
    "",
    "## Progress",
    "### Done",
    "- [x] Write VFS interface (`src/vfs/vfs.ts`)",
    "",
    "### In Progress",
    "- [ ] Wire OPFS worker",
    "",
    "### Blocked",
    "- Run wcvm spike (needs a browser)",
    "",
    "## Key Decisions",
    "- **OPFS**: one worker writer.",
  ].join("\r\n");

  const progress = parseCompactionProgress(summary);
  assert.deepEqual(progress.done, ["Write VFS interface (src/vfs/vfs.ts)"]);
  assert.deepEqual(progress.inProgress, ["Wire OPFS worker"]);
  assert.deepEqual(progress.blocked, ["Run wcvm spike (needs a browser)"]);

  const checks = checkTasksAgainstSummary(store.snapshot().slice(0, 3), progress);
  assert.deepEqual(
    checks.map((check) => [check.taskId, check.summaryState, check.consistent]),
    [
      ["task-1", "done", true],
      ["task-2", "in-progress", true],
      ["task-3", "blocked", true],
    ],
  );

  const drifted = store.snapshot().map((task) =>
    task.id === "task-2" ? { ...task, title: "Wire OPFS worker" } : task,
  );
  const badSummary = summary.replace("- [ ] Wire OPFS worker", "- [x] Wire OPFS worker");
  const mismatched = checkTasksAgainstSummary(drifted.slice(0, 2), parseCompactionProgress(badSummary));
  assert.equal(mismatched[1].consistent, false);
  assert.equal(mismatched[1].summaryState, "done");
  assert.equal(deriveProgress(drifted).inProgress, 1);
});

test("T6 parseCompactionProgress tolerates missing sections and checkbox drift", () => {
  const empty = parseCompactionProgress("");
  assert.deepEqual(empty, { done: [], inProgress: [], blocked: [] });
  const loose = parseCompactionProgress(
    ["## Progress", "### Done", "* [X] alpha", "### In Progress", "* [ ] beta"].join("\n"),
  );
  assert.deepEqual(loose.done, ["alpha"]);
  assert.deepEqual(loose.inProgress, ["beta"]);
  const noBlocked = parseCompactionProgress("## Progress\n### Done\n- [x] only");
  assert.deepEqual(noBlocked.blocked, []);
});

// ===========================================================================
// VFS core
// ===========================================================================

test("V1 write then reload: content survives via the same memory storage", async () => {
  const storage = new MemoryStorage();
  const first = createVfs(new MemoryBackend(storage), { root: "/workspace" });
  await first.mkdir("notes", { recursive: true });
  await first.write("notes/today.md", "line 1\nline 2");
  const before = await first.stat("notes/today.md");

  const second = createVfs(new MemoryBackend(storage), { root: "/workspace" });
  assert.equal(await second.read("notes/today.md"), "line 1\nline 2");
  const after = await second.stat("notes/today.md");
  assert.equal(after.size, 13);
  assert.ok(after.mtimeMs > 0);
});

test("V2 50 files then an immediate reload: all 50 are present", async () => {
  const storage = new MemoryStorage();
  const first = createVfs(new MemoryBackend(storage), { root: "/workspace" });
  const names = Array.from({ length: 50 }, (_, index) => `bulk/file-${String(index).padStart(2, "0")}.txt`);
  await first.mkdir("bulk", { recursive: true });
  await Promise.all(names.map((name, index) => first.write(name, `payload-${index}`)));
  await first.sync();
  assert.equal(first.pendingWrites(), 0);

  const second = createVfs(new MemoryBackend(storage), { root: "/workspace" });
  const contents = await Promise.all(names.map((name) => second.read(name)));
  assert.equal(contents.length, 50);
  contents.forEach((content, index) => assert.equal(content, `payload-${index}`));
  const listing = await second.list("bulk");
  assert.equal(listing.filter((entry) => entry.type === "file").length, 50);
});

test("V3 mkdir/rm/list/stat/watch poll mtime and unwatch stops callbacks", async () => {
  const vfs = createVfs(new MemoryBackend(new MemoryStorage()));
  await vfs.mkdir("a/b/c", { recursive: true });
  await vfs.write("a/b/c/file.txt", "one");
  const listing = await vfs.list("a/b/c");
  assert.deepEqual(
    listing.map((entry) => entry.path),
    ["/workspace/a/b/c/file.txt"],
  );

  const seen: number[] = [];
  const unwatch = vfs.watch("a/b/c/file.txt", (stat) => seen.push(stat.mtimeMs), {
    intervalMs: 15,
    immediate: true,
  });
  await waitFor(() => seen.length >= 1, 500);
  await vfs.write("a/b/c/file.txt", "two");
  await waitFor(() => seen.length >= 2, 500);
  unwatch();
  assert.ok(seen[1] > seen[0]);
  const count = seen.length;
  await vfs.write("a/b/c/file.txt", "three");
  await tick(60);
  assert.equal(seen.length, count);

  await vfs.rm("a", { recursive: true });
  assert.equal(await vfs.exists("a/b/c/file.txt"), false);
});

test("V4 path normalization stays inside /workspace and rejects traversal", () => {
  assert.equal(normalizeVfsPath("a.txt"), "/workspace/a.txt");
  assert.equal(normalizeVfsPath("/a.txt"), "/workspace/a.txt");
  assert.equal(normalizeVfsPath("/workspace/a.txt"), "/workspace/a.txt");
  assert.equal(normalizeVfsPath("./a/../b.txt"), "/workspace/b.txt");
  assert.throws(() => normalizeVfsPath("../etc/passwd"), VfsError);
  assert.throws(() => normalizeVfsPath("/workspace/../../etc"), VfsError);
});

test("V5 symlinks work on memory, fail with ENOTSUP on OPFS", async () => {
  const memory = createVfs(new MemoryBackend(new MemoryStorage()));
  await memory.write("real.txt", "target");
  await memory.symlink("real.txt", "link.txt");
  assert.equal(await memory.read("link.txt"), "target");
  assert.equal((await memory.stat("link.txt")).type, "symlink");

  const opfs = new OpfsBackend(new FakeOpfsOps());
  const vfs = createVfs(opfs);
  await assert.rejects(() => vfs.symlink("a", "b"), (error: unknown) => {
    return error instanceof VfsError && error.code === "ENOTSUP";
  });
});

// ===========================================================================
// OPFS single-writer
// ===========================================================================

test("O1 AsyncQueue is FIFO and never runs two operations at once", async () => {
  const queue = new AsyncQueue();
  const order: number[] = [];
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      queue.run(async () => {
        active++;
        peak = Math.max(peak, active);
        await tick(index % 3);
        order.push(index);
        active--;
      }),
    ),
  );
  assert.equal(peak, 1);
  assert.deepEqual(order, Array.from({ length: 20 }, (_, index) => index));
  await queue.idle();
  assert.equal(queue.peakActive, 1);
  assert.equal(queue.activeCount, 0);
});

test("O2 OpfsBackend serializes concurrent writes and MainThreadOps flushes on close", async () => {
  const root = new FakeOpfsRoot();
  FakeOpfsRoot.flushCount = 0;
  const backend = await createOpfsBackend({ rootHandle: root as unknown as OpfsDirHandleLike, forceMainThreadFallback: true });
  const vfs = createVfs(backend);
  await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      vfs.write(`files/f-${index}.txt`, `data-${index}`, { createParents: true }),
    ),
  );
  await backend.sync();
  assert.equal(backend.writerQueue.peakActive, 1);
  assert.equal(backend.writerQueue.activeCount, 0);
  assert.equal(FakeOpfsRoot.flushCount, 12);

  const reloaded = createVfs(
    new OpfsBackend(new MainThreadOps(root as unknown as OpfsDirHandleLike)),
  );
  const values = await Promise.all(
    Array.from({ length: 12 }, (_, index) => reloaded.read(`files/f-${index}.txt`)),
  );
  assert.deepEqual(values, Array.from({ length: 12 }, (_, index) => `data-${index}`));
});

test("O3 OPFS reads missing files as ENOENT instead of creating phantoms", async () => {
  const root = new FakeOpfsRoot();
  const backend = await createOpfsBackend({ rootHandle: root as unknown as OpfsDirHandleLike, forceMainThreadFallback: true });
  const vfs = createVfs(backend);
  await assert.rejects(() => vfs.read("does/not/exist.txt"), (error: unknown) => {
    return error instanceof VfsError && error.code === "ENOENT";
  });
  assert.equal(root.totalFileCount(), 0);
  assert.equal(await vfs.exists("does/not/exist.txt"), false);
});

test("O4 OPFS fallback mkdir/list/stat/rm conformance", async () => {
  const root = new FakeOpfsRoot();
  const vfs = createVfs(new OpfsBackend(new MainThreadOps(root as unknown as OpfsDirHandleLike)));
  await vfs.mkdir("session/docs", { recursive: true });
  await vfs.write("session/docs/readme.md", "# hi", { createParents: true });
  const stat = await vfs.stat("session/docs/readme.md");
  assert.equal(stat.type, "file");
  assert.equal(stat.size, 4);
  const listing = await vfs.list("session/docs");
  assert.deepEqual(listing.map((entry) => entry.path), ["/workspace/session/docs/readme.md"]);
  await vfs.rm("session", { recursive: true });
  assert.equal(await vfs.exists("session/docs/readme.md"), false);
});

test("O5 the browser writer is a worker-owned sync access handle; Node falls back", async () => {
  assert.match(OPFS_WORKER_SOURCE, /createSyncAccessHandle/);
  assert.match(OPFS_WORKER_SOURCE, /\.flush\(\)/);
  assert.match(OPFS_WORKER_SOURCE, /navigator\.storage\.getDirectory/);
  assert.match(OPFS_WORKER_SOURCE, /onmessage/);

  if (typeof Worker === "undefined") {
    assert.throws(() => new OpfsWorkerClient(), (error: unknown) => {
      return error instanceof VfsError && error.code === "ENOTSUP";
    });
  }
  const root = new FakeOpfsRoot();
  const backend = await createOpfsBackend({ rootHandle: root as unknown as OpfsDirHandleLike });
  const vfs = createVfs(backend);
  await vfs.write("fallback.txt", "ok", { createParents: true });
  assert.equal(await vfs.read("fallback.txt"), "ok");
});

// ===========================================================================
// Leases, persistence, unload
// ===========================================================================

test("S1 navigator.locks lease: first tab writes, second is read-only, release frees it", async () => {
  const locks = new FakeWebLocks();
  const first = await acquireWriterLease("oa.test", { locks });
  assert.equal(first.acquired, true);
  assert.equal(first.readOnly, false);
  assert.equal(first.kind, "locks");

  const second = await acquireWriterLease("oa.test", { locks });
  assert.equal(second.acquired, false);
  assert.equal(second.readOnly, true);
  assert.match(READ_ONLY_BANNER, /只读模式/);

  await first.release();
  await tick(0);
  const third = await acquireWriterLease("oa.test", { locks });
  assert.equal(third.acquired, true);
  await third.release();
});

test("S2 lock-file fallback: stale lease can be taken over, live lease cannot", async () => {
  const vfs = createVfs(new MemoryBackend(new MemoryStorage()));
  let now = 1_000;
  const options = {
    locks: null as WebLockManagerLike | null,
    vfs,
    lockPath: "/workspace/.oa-writer.lock",
    leaseMs: 5_000,
    now: () => now,
    tabId: "tab-a",
  };
  const first = await acquireWriterLease("oa.test", options);
  assert.equal(first.acquired, true);
  assert.equal(first.kind, "lock-file");

  const second = await acquireWriterLease("oa.test", { ...options, tabId: "tab-b" });
  assert.equal(second.acquired, false);
  assert.equal(second.readOnly, true);

  await first.release();
  const third = await acquireWriterLease("oa.test", { ...options, tabId: "tab-c" });
  assert.equal(third.acquired, true);

  now += 6_000;
  const takeover = await acquireWriterLease("oa.test", { ...options, tabId: "tab-d" });
  assert.equal(takeover.acquired, true);
  await takeover.release();
});

test("S3 SyncController flushes and beforeunload warns only while writes are pending", async () => {
  let pending = 2;
  let syncCalls = 0;
  const syncable = {
    async sync() {
      syncCalls++;
      pending = 0;
    },
    pendingWrites: () => pending,
  };
  const target = new FakeUnloadTarget();
  const controller = new SyncController(syncable, { target });
  const uninstall = controller.installUnloadGuard();

  const blocked = target.dispatch("beforeunload");
  assert.equal(blocked, true);
  assert.match(String(target.lastEvent?.returnValue), /Writes are still queued/);

  await controller.sync();
  assert.equal(syncCalls, 1);
  assert.equal(controller.pending(), 0);
  assert.equal(target.dispatch("beforeunload"), false);
  uninstall();
  assert.equal(target.listenerCount(), 0);
});

test("S4 requestPersistentStorage asks persist() and reports quota", async () => {
  let persistCalls = 0;
  const storage = {
    async persisted() {
      return false;
    },
    async persist() {
      persistCalls++;
      return true;
    },
    async estimate() {
      return { usage: 1024, quota: 8192 };
    },
  };
  const result = await requestPersistentStorage(storage);
  assert.deepEqual(result, { persisted: true, usage: 1024, quota: 8192 });
  assert.equal(persistCalls, 1);
  const missing = await requestPersistentStorage(null);
  assert.equal(missing.persisted, false);
  assert.ok(missing.error);
});

test("S5 Vfs.sync waits for the queue and calls the backend flush", async () => {
  const storage = new MemoryStorage();
  const backend = new MemoryBackend(storage);
  let flushCalls = 0;
  backend.sync = async () => {
    flushCalls++;
  };
  const vfs = createVfs(backend);
  await vfs.write("a.txt", "a");
  await vfs.sync();
  assert.equal(flushCalls, 1);
  assert.equal(vfs.pendingWrites(), 0);
});

// ===========================================================================
// Adapters
// ===========================================================================

test("A1 WebContainer fs adapter: write/read/list/stat/rm with monotonic mtime", async () => {
  const fs = new FakeWebContainerFs();
  const vfs = createVfs(new WebContainerFsBackend(fs));
  await vfs.write("app/main.js", "console.log(1)", { createParents: true });
  assert.equal(await vfs.read("app/main.js"), "console.log(1)");
  const before = await vfs.stat("app/main.js");
  await vfs.write("app/main.js", "console.log(2)");
  const after = await vfs.stat("app/main.js");
  assert.ok(after.mtimeMs > before.mtimeMs);
  assert.deepEqual((await vfs.list("app")).map((entry) => entry.path), ["/workspace/app/main.js"]);
  await vfs.rm("app", { recursive: true });
  assert.equal(await vfs.exists("app/main.js"), false);
});

test("A2 wcvm fs adapter: same interface, sync() forwarded", async () => {
  const fs = new FakeWcvmFs();
  const backend = new WcvmFsBackend(fs);
  const vfs = createVfs(backend);
  await vfs.write("pkg/index.js", "export {}", { createParents: true });
  assert.equal(await vfs.read("pkg/index.js"), "export {}");
  assert.equal((await vfs.stat("pkg/index.js")).size, 9);
  assert.deepEqual((await vfs.list("pkg")).map((entry) => entry.path), ["/workspace/pkg/index.js"]);
  await vfs.sync();
  assert.equal(fs.syncCalls, 1);
});

test("A3 one-line backend switch: createVfsFromConfig memory", async () => {
  const vfs = await createVfsFromConfig({ kind: "memory", root: "/workspace" });
  await vfs.write("config.txt", "one line");
  assert.equal(await vfs.read("config.txt"), "one line");
});

test("A4 task store persists beside the session in the VFS and reloads", async () => {
  const storage = new MemoryStorage();
  const vfs = createVfs(new MemoryBackend(storage));
  const store = await openVfsTaskStore(vfs, { sessionId: "sess/42", lease: { acquired: true } });
  await store.create({ title: "persist me" });
  await store.flush();
  assert.equal(await vfs.exists(sessionTasksPath("sess/42")), true);
  assert.match(await vfs.read(sessionTasksPath("sess/42")), /persist me/);

  const reopened = await openVfsTaskStore(createVfs(new MemoryBackend(storage)), {
    sessionId: "sess/42",
  });
  assert.equal(reopened.snapshot()[0].title, "persist me");
});

// ===========================================================================
// Fakes
// ===========================================================================

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timeout");
    await tick(5);
  }
}

class FakeUnloadTarget {
  lastEvent: { preventDefault?: () => void; returnValue?: unknown } | null = null;
  private readonly listeners = new Set<(event: any) => void>();
  addEventListener(_type: string, listener: (event: any) => void): void {
    this.listeners.add(listener);
  }
  removeEventListener(_type: string, listener: (event: any) => void): void {
    this.listeners.delete(listener);
  }
  listenerCount(): number {
    return this.listeners.size;
  }
  dispatch(event: string): boolean {
    let prevented = false;
    const payload = {
      preventDefault() {
        prevented = true;
      },
      returnValue: undefined as unknown,
    };
    this.lastEvent = payload;
    for (const listener of this.listeners) listener(payload);
    void event;
    return prevented;
  }
}

class FakeWebLocks implements WebLockManagerLike {
  private readonly held = new Map<string, { release: () => void }>();
  request(
    name: string,
    _options: { ifAvailable: boolean },
    callback: (lock: unknown) => Promise<unknown> | unknown,
  ): Promise<unknown> {
    if (this.held.has(name)) return Promise.resolve(callback(null));
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    this.held.set(name, {
      release: () => {
        this.held.delete(name);
        releaseGate();
      },
    });
    const returned = callback({ name });
    return Promise.resolve(returned).then(async (value) => {
      if (value && typeof (value as Promise<unknown>).then === "function") {
        await (value as Promise<unknown>);
      }
      // Release when the holder resolves its callback.
      const entry = this.held.get(name);
      if (entry) entry.release();
      return value;
    });
  }
}

class FakeOpfsFile {
  data = new Uint8Array();
  lastModified = 0;
}

class FakeOpfsFileHandle implements OpfsFileHandleLike {
  readonly kind = "file";
  readonly file: FakeOpfsFile;
  constructor(file: FakeOpfsFile) {
    this.file = file;
  }
  async getFile() {
    const file = this.file;
    return {
      size: file.data.byteLength,
      lastModified: file.lastModified,
      async arrayBuffer() {
        return file.data.slice().buffer;
      },
    };
  }
  async createWritable() {
    const target = this.file;
    let buffer = new Uint8Array();
    let closed = false;
    return {
      async write(data: Uint8Array) {
        const next = new Uint8Array(buffer.byteLength + data.byteLength);
        next.set(buffer, 0);
        next.set(data, buffer.byteLength);
        buffer = next;
      },
      async close() {
        target.data = buffer;
        target.lastModified = ++FakeOpfsRoot.clock;
        FakeOpfsRoot.flushCount++;
        closed = true;
        void closed;
      },
    };
  }
}

class FakeOpfsDirHandle implements OpfsDirHandleLike {
  readonly kind = "directory";
  readonly dirs = new Map<string, FakeOpfsDirHandle>();
  readonly files = new Map<string, FakeOpfsFile>();
  private readonly root: FakeOpfsRoot;
  constructor(root: FakeOpfsRoot) {
    this.root = root;
  }
  async getDirectoryHandle(name: string, options: { create?: boolean } = {}): Promise<FakeOpfsDirHandle> {
    const existing = this.dirs.get(name);
    if (existing) return existing;
    if (this.files.has(name)) throw fsError("TypeMismatchError");
    if (!options.create) throw fsError("NotFoundError");
    const dir = new FakeOpfsDirHandle(this.root);
    this.dirs.set(name, dir);
    return dir;
  }
  async getFileHandle(name: string, options: { create?: boolean } = {}): Promise<FakeOpfsFileHandle> {
    let file = this.files.get(name);
    if (!file) {
      if (this.dirs.has(name)) throw fsError("TypeMismatchError");
      if (!options.create) throw fsError("NotFoundError");
      file = new FakeOpfsFile();
      this.files.set(name, file);
    }
    return new FakeOpfsFileHandle(file);
  }
  async removeEntry(name: string, options: { recursive?: boolean } = {}): Promise<void> {
    const dir = this.dirs.get(name);
    if (dir) {
      if (!options.recursive && (dir.dirs.size || dir.files.size)) throw fsError("InvalidModificationError");
      this.dirs.delete(name);
      return;
    }
    if (this.files.delete(name)) return;
    throw fsError("NotFoundError");
  }
  async *entries(): AsyncIterable<[string, FakeOpfsDirHandle | FakeOpfsFileHandle]> {
    for (const [name, dir] of this.dirs) yield [name, dir];
    for (const [name, file] of this.files) yield [name, new FakeOpfsFileHandle(file)];
  }
}

class FakeOpfsRoot extends FakeOpfsDirHandle {
  static clock = 0;
  static flushCount = 0;
  constructor() {
    super(undefined as unknown as FakeOpfsRoot);
    (this as unknown as { root: FakeOpfsRoot }).root = this;
  }
  totalFileCount(): number {
    let count = this.files.size;
    for (const dir of this.dirs.values()) count += dir.files.size;
    return count;
  }
}

class FakeOpfsOps implements OpfsOps {
  private readonly files = new Map<string, Uint8Array>();
  async read(path: string): Promise<Uint8Array> {
    const data = this.files.get(path);
    if (!data) throw new VfsError("ENOENT", path);
    return data;
  }
  async write(path: string, data: Uint8Array): Promise<void> {
    this.files.set(path, data.slice());
  }
  async mkdir(): Promise<void> {}
  async rm(path: string): Promise<void> {
    this.files.delete(path);
  }
  async stat(path: string): Promise<any> {
    const data = this.files.get(path);
    if (!data) throw new VfsError("ENOENT", path);
    return { path, type: "file", size: data.byteLength, mtimeMs: 1 };
  }
  async list(): Promise<any[]> {
    return [];
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
  async sync(): Promise<void> {}
}

function fsError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

class FakeWebContainerFs implements WebContainerFsLike {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>(["/", "/workspace"]);
  async readFile(path: string): Promise<string> {
    const data = this.files.get(path);
    if (!data) throw fsError("ENOENT");
    return new TextDecoder().decode(data);
  }
  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    this.files.set(path, typeof data === "string" ? new TextEncoder().encode(data) : data.slice());
  }
  async mkdir(path: string): Promise<void> {
    this.dirs.add(path);
  }
  async rm(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    this.files.delete(path);
    this.dirs.delete(path);
    const prefix = `${path}/`;
    for (const key of [...this.files.keys()]) if (key.startsWith(prefix)) this.files.delete(key);
    for (const key of [...this.dirs]) if (key.startsWith(prefix)) this.dirs.delete(key);
    void options;
  }
  async readdir(path: string, options: { withFileTypes?: boolean } = {}) {
    if (path !== "/" && !this.dirs.has(path)) throw fsError("ENOENT");
    const prefix = path === "/" ? "/" : `${path}/`;
    const names = new Map<string, boolean>();
    for (const dir of this.dirs) {
      if (dir.startsWith(prefix) && dir !== path && !dir.slice(prefix.length).includes("/")) {
        names.set(dir.slice(prefix.length), true);
      }
    }
    for (const file of this.files.keys()) {
      if (file.startsWith(prefix) && !file.slice(prefix.length).includes("/")) {
        names.set(file.slice(prefix.length), false);
      }
    }
    const list = [...names.entries()].map(([name, isDir]) => ({
      name,
      isDirectory: () => isDir,
      isFile: () => !isDir,
    }));
    return options.withFileTypes ? list : list.map((entry) => entry.name);
  }
}

class FakeWcvmFs implements WcvmFsLike {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>(["/"]);
  syncCalls = 0;
  async readFile(path: string): Promise<Uint8Array> {
    const data = this.files.get(path);
    if (!data) throw fsError("ENOENT");
    return data;
  }
  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    this.files.set(path, typeof data === "string" ? new TextEncoder().encode(data) : data.slice());
  }
  async mkdir(path: string): Promise<void> {
    this.dirs.add(path);
  }
  async rm(path: string): Promise<void> {
    this.files.delete(path);
    this.dirs.delete(path);
  }
  async readdir(path: string) {
    const prefix = path === "/" ? "/" : `${path}/`;
    return [...this.files.keys()]
      .filter((file) => file.startsWith(prefix) && !file.slice(prefix.length).includes("/"))
      .map((file) => file.slice(prefix.length));
  }
  async stat(path: string) {
    const data = this.files.get(path);
    if (data) {
      return {
        size: data.byteLength,
        mtimeMs: 42,
        isFile: () => true,
        isDirectory: () => false,
      };
    }
    if (this.dirs.has(path)) {
      return {
        size: 0,
        mtimeMs: 42,
        isFile: () => false,
        isDirectory: () => true,
      };
    }
    throw fsError("ENOENT");
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.dirs.has(path);
  }
  async sync(): Promise<void> {
    this.syncCalls++;
  }
}

// Keep the blocked error type exercised directly too.
test("T7 complete() surfaces typed TaskBlockedError with blocker ids", async () => {
  const store = await makeStore();
  await store.create({ title: "a" });
  await store.create({ title: "b", blockedBy: ["task-1"] });
  await assert.rejects(() => store.complete("task-2"), (error: unknown) => {
    assert.ok(error instanceof TaskBlockedError);
    assert.deepEqual(error.blockers, ["task-1"]);
    return true;
  });
  await store.complete("task-1");
  const done = await store.complete("task-2");
  assert.equal(done.completedAt !== null, true);
});

// Keep MemoryTaskStorage exported surface exercised.
test("T8 MemoryTaskStorage backplane is shareable", async () => {
  const storage = new MemoryTaskStorage();
  const first = await makeStore(createMemoryTaskPersistence({ storage, key: "k" }));
  await first.create({ title: "shared" });
  const second = await makeStore(createMemoryTaskPersistence({ storage, key: "k" }));
  assert.equal(second.snapshot().length, 1);
});