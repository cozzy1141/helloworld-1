/**
 * OA-GAP-Q3 targeted gate: VFS file tools (read/list/grep/find/write/edit).
 *
 * Covers 3627 reaudit §Q3 acceptance:
 *  ① model/tool read of an OPFS-pre-seeded sentinel file, verbatim;
 *  ② unapproved/rejected write+edit leave bytes untouched, approval lands
 *     bytes identical to the DiffPreview change that was proposed;
 *  ③ read-only (lost writer lease) writes reject EROFS with the banner copy;
 *  ④ file tools enter the generation surface via createWave3Services
 *     (bundle readback is a separate build step in the report).
 * Plus: path-escape rejection, propose-only staging + Apply landing, and the
 * unchanged no-VFS generation surface ([execute] only, oa_i1 contract).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";

import { createFileTools, applyProposedFileChanges, isReadOnlyFileTool, isWriteFileTool, FILE_TOOL_NAMES, type FileToolChange } from "../src/tools/fileTools.ts";
import { MemoryBackend, MemoryStorage } from "../src/vfs/adapters.ts";
import { MainThreadOps, OpfsBackend, createOpfsBackend, type OpfsDirHandleLike, type OpfsFileHandleLike } from "../src/vfs/opfs.ts";
import { createVfs, type Vfs } from "../src/vfs/vfs.ts";
import { READ_ONLY_BANNER } from "../src/vfs/sync.ts";
import { computeDiffs } from "../src/ui/DiffPreview.tsx";
import { approvalBeforeToolCall, type ApprovalController, type ApprovalRequest } from "../src/ui/Approval.tsx";
import { createWave3Services } from "../src/app/wave3-app.tsx";
import { runGenerationTurn } from "../src/agent/turn.ts";
import type { Tool } from "../src/contracts/tool.ts";

// ---------------------------------------------------------------------------
// Minimal fake OPFS dir/file handles (same shape as oa_wave1b harness) so the
// OPFS arm runs the real OpfsBackend -> MainThreadOps code path.
// ---------------------------------------------------------------------------

class FakeFile {
  data = new Uint8Array();
  lastModified = 0;
}

const clock = { now: 0 };

function fsError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

class FakeFileHandle implements OpfsFileHandleLike {
  readonly kind = "file";
  constructor(private readonly file: FakeFile) {}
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
    let buffer = new Uint8Array();
    const file = this.file;
    return {
      async write(data: Uint8Array) {
        const next = new Uint8Array(buffer.byteLength + data.byteLength);
        next.set(buffer, 0);
        next.set(data, buffer.byteLength);
        buffer = next;
      },
      async close() {
        file.data = buffer;
        file.lastModified = ++clock.now;
      },
    };
  }
}

class FakeDirHandle implements OpfsDirHandleLike {
  readonly kind = "directory";
  readonly dirs = new Map<string, FakeDirHandle>();
  readonly files = new Map<string, FakeFile>();
  async getDirectoryHandle(name: string, options: { create?: boolean } = {}): Promise<FakeDirHandle> {
    const existing = this.dirs.get(name);
    if (existing) return existing;
    if (this.files.has(name)) throw fsError("TypeMismatchError");
    if (!options.create) throw fsError("NotFoundError");
    const dir = new FakeDirHandle();
    this.dirs.set(name, dir);
    return dir;
  }
  async getFileHandle(name: string, options: { create?: boolean } = {}): Promise<FakeFileHandle> {
    let file = this.files.get(name);
    if (!file) {
      if (this.dirs.has(name)) throw fsError("TypeMismatchError");
      if (!options.create) throw fsError("NotFoundError");
      file = new FakeFile();
      this.files.set(name, file);
    }
    return new FakeFileHandle(file);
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
  async *entries(): AsyncIterable<[string, FakeFileHandle | FakeDirHandle]> {
    for (const [name, dir] of this.dirs) yield [name, dir];
    for (const [name, file] of this.files) yield [name, new FakeFileHandle(file)];
  }
}

async function opfsVfs(): Promise<Vfs> {
  const backend = await createOpfsBackend({
    rootHandle: new FakeDirHandle() as unknown as OpfsDirHandleLike,
    forceMainThreadFallback: true,
  });
  return createVfs(backend);
}

function memoryVfs(): Vfs {
  return createVfs(new MemoryBackend(new MemoryStorage()));
}

function byName(tools: Tool[], name: string): Tool {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `tool ${name} must exist`);
  return tool;
}

async function call(tools: Tool[], name: string, params: Record<string, unknown>) {
  return byName(tools, name).execute(`q3-${name}`, params as never);
}

function textOf(result: Awaited<ReturnType<Tool["execute"]>>): string {
  return result.content.map((block) => block.text).join("\n");
}

function autoDecide(controller: ApprovalController, decision: "approve" | "reject", seen: ApprovalRequest[]): () => void {
  return controller.subscribe(() => {
    for (const request of controller.snapshot().pending) {
      seen.push(request);
      controller.resolve(request.id, decision);
    }
  });
}

// ---------------------------------------------------------------------------

test("tool surface is exactly read/list/grep/find/write/edit in draft order", () => {
  const tools = createFileTools({ vfs: memoryVfs(), approveWrite: async () => true });
  assert.deepEqual(tools.map((tool) => tool.name), [...FILE_TOOL_NAMES]);
  assert.deepEqual([...FILE_TOOL_NAMES], ["read", "list", "grep", "find", "write", "edit"]);
});

test("① OPFS sentinel reads back verbatim through OpfsBackend/MainThreadOps", async () => {
  const vfs = await opfsVfs();
  const sentinel = "SENTINEL-Q3\nsecond line — verbatim ✓\n";
  await vfs.write("notes/sentinel.md", sentinel, { createParents: true });
  // A fresh Vfs over a fresh MainThreadOps on the same root would need the
  // same handle tree; this instance is the OPFS-backed writer/reader pair.
  const tools = createFileTools({ vfs, approveWrite: async () => true });
  const result = await call(tools, "read", { path: "notes/sentinel.md" });
  assert.equal(Boolean(result.isError), false, textOf(result));
  assert.equal(textOf(result), sentinel, "read text must be the file bytes verbatim");
  assert.equal(result.details?.path, "/workspace/notes/sentinel.md");
});

test("read/list/grep/find are approval-free pure reads; grep/find semantics hold", async () => {
  const vfs = memoryVfs();
  await vfs.write("src/a.ts", "export const needle = 1;\nother\n", { createParents: true });
  await vfs.write("src/deep/b.md", "plain needle here\n", { createParents: true });
  await vfs.write("notes/c.txt", "nothing\n", { createParents: true });
  // No approveWrite at all: reads must still work (fail-closed applies to writes only).
  const tools = createFileTools({ vfs });

  const list = await call(tools, "list", { path: "src" });
  assert.equal(Boolean(list.isError), false, textOf(list));
  assert.match(textOf(list), /dir\s+src\/deep\//);
  assert.match(textOf(list), /file\s+src\/a\.ts \(/);

  const listRoot = await call(tools, "list", {});
  assert.match(textOf(listRoot), /notes\//);

  const found = await call(tools, "find", { pattern: "*.md" });
  assert.equal(textOf(found), "src/deep/b.md");
  assert.equal(found.details?.count, 1);

  const grep = await call(tools, "grep", { pattern: "needle" });
  assert.equal(Boolean(grep.isError), false, textOf(grep));
  assert.match(textOf(grep), /src\/a\.ts:1:export const needle = 1;/);
  assert.match(textOf(grep), /src\/deep\/b\.md:1:plain needle here/);
  assert.equal(grep.details?.filesScanned, 3);

  const grepLiteral = await call(tools, "grep", { pattern: "needle = 1", literal: true, include: "*.ts" });
  assert.match(textOf(grepLiteral), /src\/a\.ts:1:/);
  assert.doesNotMatch(textOf(grepLiteral), /b\.md/);

  const badRegex = await call(tools, "grep", { pattern: "(unterminated" });
  assert.equal(badRegex.isError, true);
  assert.equal(badRegex.details?.code, "EINVAL");
});

test("path escape is structured EACCES with zero writes; absolute paths clamp under root", async () => {
  const vfs = memoryVfs();
  await vfs.write("inside.txt", "inside\n", { createParents: true });
  const proposed: FileToolChange[] = [];
  const tools = createFileTools({
    vfs,
    approveWrite: async () => true,
    onProposeChange: (change) => proposed.push(change),
  });

  const escapedRead = await call(tools, "read", { path: "../secret.txt" });
  assert.equal(escapedRead.isError, true);
  assert.equal(escapedRead.details?.code, "EACCES");
  assert.match(textOf(escapedRead), /^EACCES:/);

  const escapedWrite = await call(tools, "write", { path: "a/../../evil.txt", content: "evil\n" });
  assert.equal(escapedWrite.isError, true);
  assert.equal(escapedWrite.details?.code, "EACCES");
  assert.equal(await vfs.exists("/workspace/evil.txt"), false);
  assert.equal(proposed.length, 0);

  const absolute = await call(tools, "read", { path: "/etc/passwd" });
  assert.equal(absolute.isError, true);
  assert.equal(absolute.details?.code, "ENOENT");
  assert.equal(absolute.details?.path, "/workspace/etc/passwd", "absolute input is clamped inside the root, never outside");
});

test("② rejected write/edit land nothing; approved write/edit land bytes equal to the proposed change", async () => {
  const vfs = memoryVfs();

  const rejectedProposals: FileToolChange[] = [];
  const rejecting = createFileTools({
    vfs,
    approveWrite: async () => false,
    onProposeChange: (change) => rejectedProposals.push(change),
  });
  const deniedWrite = await call(rejecting, "write", { path: "notes/new.md", content: "nope\n" });
  assert.equal(deniedWrite.isError, true);
  assert.equal(deniedWrite.details?.code, "EREJECTED");
  assert.equal(await vfs.exists("/workspace/notes/new.md"), false, "rejected write must not create the file");
  assert.equal(rejectedProposals.length, 0, "rejected changes are not proposed as landed previews");

  const proposals: FileToolChange[] = [];
  const approving = createFileTools({
    vfs,
    approveWrite: async () => true,
    onProposeChange: (change) => proposals.push(change),
  });
  const wrote = await call(approving, "write", { path: "notes/new.md", content: "hello q3\n" });
  assert.equal(Boolean(wrote.isError), false, textOf(wrote));
  assert.equal(await vfs.read("notes/new.md"), "hello q3\n");
  assert.equal(proposals.length, 1);
  assert.deepEqual(proposals[0], { path: "notes/new.md", oldText: "", newText: "hello q3\n" });
  // DiffPreview agreement: the previewed change computes to the landed bytes.
  const diffs = computeDiffs(proposals);
  assert.equal(diffs[0].additions, 1);
  assert.equal(diffs[0].changed, true);
  // Apply path (wave3 onApply) re-landing the same change is idempotent.
  await applyProposedFileChanges(vfs, proposals);
  assert.equal(await vfs.read("notes/new.md"), "hello q3\n");

  const deniedEdit = await call(rejecting, "edit", {
    path: "notes/new.md",
    oldText: "hello q3",
    newText: "changed",
  });
  assert.equal(deniedEdit.details?.code, "EREJECTED");
  assert.equal(await vfs.read("notes/new.md"), "hello q3\n");

  const edited = await call(approving, "edit", {
    path: "notes/new.md",
    oldText: "hello q3",
    newText: "hello q3 edited",
  });
  assert.equal(Boolean(edited.isError), false, textOf(edited));
  assert.equal(await vfs.read("notes/new.md"), "hello q3 edited\n");
  assert.deepEqual(proposals[1], {
    path: "notes/new.md",
    oldText: "hello q3\n",
    newText: "hello q3 edited\n",
  });
});

test("edit edge cases: not-found and ambiguous are structured errors with zero writes", async () => {
  const vfs = memoryVfs();
  await vfs.write("dup.txt", "same\nsame\n", { createParents: true });
  const tools = createFileTools({ vfs, approveWrite: async () => true });

  const missing = await call(tools, "edit", { path: "dup.txt", oldText: "absent", newText: "x" });
  assert.equal(missing.isError, true);
  assert.equal(missing.details?.code, "ENOTFOUND");

  const ambiguous = await call(tools, "edit", { path: "dup.txt", oldText: "same", newText: "x" });
  assert.equal(ambiguous.isError, true);
  assert.equal(ambiguous.details?.code, "EINVAL");
  assert.equal(await vfs.read("dup.txt"), "same\nsame\n");

  const all = await call(tools, "edit", { path: "dup.txt", oldText: "same", newText: "x", replaceAll: true });
  assert.equal(Boolean(all.isError), false, textOf(all));
  assert.equal(await vfs.read("dup.txt"), "x\nx\n");
});

test("write/edit without an approver are fail-closed (EACCES, zero writes)", async () => {
  const vfs = memoryVfs();
  await vfs.write("keep.txt", "keep\n", { createParents: true });
  const tools = createFileTools({ vfs });
  const write = await call(tools, "write", { path: "keep.txt", content: "overwritten\n" });
  assert.equal(write.isError, true);
  assert.equal(write.details?.code, "EACCES");
  const edit = await call(tools, "edit", { path: "keep.txt", oldText: "keep", newText: "gone" });
  assert.equal(edit.details?.code, "EACCES");
  assert.equal(await vfs.read("keep.txt"), "keep\n");
});

test("③ read-only VFS rejects writes EROFS with the existing banner; reads still work", async () => {
  const vfs = memoryVfs();
  await vfs.write("keep.txt", "keep\n", { createParents: true });
  const proposed: FileToolChange[] = [];
  const tools = createFileTools({
    vfs,
    isReadOnly: () => true,
    approveWrite: async () => true,
    onProposeChange: (change) => proposed.push(change),
  });
  const write = await call(tools, "write", { path: "keep.txt", content: "overwritten\n" });
  assert.equal(write.isError, true);
  assert.equal(write.details?.code, "EROFS");
  assert.match(textOf(write), /只读模式/);
  assert.ok(textOf(write).includes(READ_ONLY_BANNER));
  const edit = await call(tools, "edit", { path: "keep.txt", oldText: "keep", newText: "gone" });
  assert.equal(edit.details?.code, "EROFS");
  assert.equal(await vfs.read("keep.txt"), "keep\n");
  assert.equal(proposed.length, 0);
  const read = await call(tools, "read", { path: "keep.txt" });
  assert.equal(textOf(read), "keep\n");
});

test("propose-only mode stages without landing; Apply lands the staged change", async () => {
  const vfs = memoryVfs();
  const proposals: FileToolChange[] = [];
  const tools = createFileTools({
    vfs,
    writeMode: "propose-only",
    onProposeChange: (change) => proposals.push(change),
  });
  const staged = await call(tools, "write", { path: "staged/out.md", content: "staged bytes\n" });
  assert.equal(Boolean(staged.isError), false, textOf(staged));
  assert.equal(staged.details?.pending, true);
  assert.equal(staged.details?.staged, true);
  assert.equal(await vfs.exists("/workspace/staged/out.md"), false, "propose-only must not land before Apply");
  assert.equal(proposals.length, 1);
  const applied = await applyProposedFileChanges(vfs, proposals);
  assert.deepEqual(applied, ["/workspace/staged/out.md"]);
  assert.equal(await vfs.read("staged/out.md"), "staged bytes\n");
});

test("④ services wiring: injected vfs joins generationTools after execute (base set, ahead of Q1 task tools); no-vfs has no file tools", async () => {
  const vfs = memoryVfs();
  const withVfs = await createWave3Services({ vfs });
  try {
    assert.deepEqual(withVfs.fileTools.map((tool) => tool.name), ["read", "list", "grep", "find", "write", "edit"]);
    assert.deepEqual(withVfs.generationTools.map((tool) => tool.name), ["execute", "read", "list", "grep", "find", "write", "edit", "create_task", "update_task", "complete_task", "list_tasks"], "OA-GAPQ1 dynamic assembly: base(execute+fileTools) ahead of task tools");
    assert.equal(withVfs.vfs, vfs);
    assert.equal(withVfs.vfsKind, "injected");
  } finally {
    withVfs.ticker.stop();
  }

  const plain = await createWave3Services({});
  try {
    assert.deepEqual(plain.fileTools, []);
    assert.deepEqual(plain.generationTools.map((tool) => tool.name), ["execute", "create_task", "update_task", "complete_task", "list_tasks"], "oa_i1 contract revised by Q1: no VFS in node -> no file tools, surface is Q1 base+task only");
    assert.equal(plain.vfs, undefined);
  } finally {
    plain.ticker.stop();
  }

  const optedOut = await createWave3Services({ vfs: memoryVfs(), enableFileTools: false });
  try {
    assert.deepEqual(optedOut.fileTools, []);
    assert.deepEqual(optedOut.generationTools.map((tool) => tool.name), ["execute", "create_task", "update_task", "complete_task", "list_tasks"]);
  } finally {
    optedOut.ticker.stop();
  }

  const memory = await createWave3Services({ enableFileTools: true });
  try {
    assert.equal(memory.vfsKind, "memory");
    assert.deepEqual(memory.fileTools.map((tool) => tool.name), ["read", "list", "grep", "find", "write", "edit"]);
    assert.match(memory.terminal.text(), /内存 VFS/);
  } finally {
    memory.ticker.stop();
  }
});

test("④ generation turn: model read of a seeded file is approval-free and verbatim", async () => {
  const vfs = memoryVfs();
  await vfs.write("notes/sentinel.md", "GEN-SENTINEL\n", { createParents: true });
  const services = await createWave3Services({ vfs });
  const faux = createFauxCore({
    models: [{ id: "q3-faux", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read", { path: "notes/sentinel.md" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("read done"),
  ]);
  let pendingSeen = false;
  const unsubscribe = services.approvals.subscribe(() => {
    if (services.approvals.snapshot().pending.length > 0) pendingSeen = true;
  });
  try {
    const produced = await runGenerationTurn({
      model: faux.getModel(),
      systemPrompt: "q3 read test",
      messages: [],
      prompt: { role: "user", content: [{ type: "text", text: "read the sentinel" }], timestamp: Date.now() } as AgentMessage,
      apiKey: "",
      streamFn: faux.streamSimple as unknown as StreamFn,
      onEvent: () => {},
      tools: services.generationTools,
      beforeToolCall: approvalBeforeToolCall(services.approvals, undefined, {
        skipTool: (name) => isReadOnlyFileTool(name) || isWriteFileTool(name),
      }),
    });
    assert.equal(pendingSeen, false, "read must never raise an approval");
    assert.equal(services.approvals.snapshot().approved, 0);
    const toolResults = produced.filter((message) => message.role === "toolResult");
    assert.equal(toolResults.length, 1);
    assert.match(JSON.stringify(toolResults[0]), /GEN-SENTINEL/);
  } finally {
    unsubscribe();
    services.ticker.stop();
  }
});

test("④ generation turn: model write asks once (internal gate), lands, and proposes the identical change", async () => {
  const vfs = memoryVfs();
  const services = await createWave3Services({ vfs });
  const seen: ApprovalRequest[] = [];
  const unsubscribe = autoDecide(services.approvals, "approve", seen);
  const faux = createFauxCore({
    models: [{ id: "q3-faux-w", contextWindow: 128000, maxTokens: 512 }],
    tokensPerSecond: 0,
  });
  faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("write", { path: "gen/out.md", content: "generated-by-model\n" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("wrote it"),
  ]);
  try {
    const produced = await runGenerationTurn({
      model: faux.getModel(),
      systemPrompt: "q3 write test",
      messages: [],
      prompt: { role: "user", content: [{ type: "text", text: "write the file" }], timestamp: Date.now() } as AgentMessage,
      apiKey: "",
      streamFn: faux.streamSimple as unknown as StreamFn,
      onEvent: () => {},
      tools: services.generationTools,
      beforeToolCall: approvalBeforeToolCall(services.approvals, undefined, {
        skipTool: (name) => isReadOnlyFileTool(name) || isWriteFileTool(name),
      }),
    });
    assert.equal(seen.length, 1, "exactly one approval prompt for one write (no double gate)");
    assert.equal(seen[0].toolName, "write");
    assert.match(seen[0].preview ?? "", /\+generated-by-model/);
    assert.equal(await vfs.read("gen/out.md"), "generated-by-model\n");
    assert.deepEqual(services.proposedChanges, [
      { path: "gen/out.md", oldText: "", newText: "generated-by-model\n" },
    ]);
    const toolResults = produced.filter((message) => message.role === "toolResult");
    assert.match(JSON.stringify(toolResults[0]), /wrote gen\/out\.md/);
  } finally {
    unsubscribe();
    services.ticker.stop();
  }
});

test("MainThreadOps is the fallback actually wired when Worker is unavailable (ops smoke)", async () => {
  const ops = new MainThreadOps(new FakeDirHandle() as unknown as OpfsDirHandleLike);
  const vfs = createVfs(new OpfsBackend(ops));
  await vfs.write("smoke.txt", "smoke\n", { createParents: true });
  assert.equal(await vfs.read("smoke.txt"), "smoke\n");
  assert.equal((await vfs.list("/")).length, 1);
});
