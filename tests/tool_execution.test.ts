/**
 * OA-Wave7 tool-execution suite.
 *
 * No browser is available in the container: the three real backends are driven
 * with injected runtimes — a fake WebContainer spawn/fs, a fake Pyodide with
 * stdout hooks, and a Node `vm` QuickJS sandbox — using the same message-and-
 * stream protocol as the browser hosts. The modules under test are the real
 * router / loop / backend / VFS code, not mocks of those modules.
 *
 * Discovered automatically by tests/run_oa_wave3_full_suite.sh (tests/*.test.ts).
 */

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

import { Budget, BudgetExhaustedError } from "../src/execution/budget.ts";
import {
  createExecutionBackends,
  keepTailUtf8,
  type PyodideLike,
  type PyodideStreamLike,
  type QuickJsEvalOptions,
  type QuickJsRuntimeLike,
  type WebContainerLike,
  type WebContainerProcessLike,
} from "../src/execution/backends.ts";
import { routeToolCall } from "../src/agent/toolRouter.ts";
import {
  createToolLoop,
  projectToolOutput,
  type ToolLoopEvent,
} from "../src/agent/toolLoop.ts";
import { MemoryStorage, createVfsFromConfig } from "../src/vfs/adapters.ts";
import type { JsonValue, ToolResult } from "../src/contracts/tool.ts";

type Args = Record<string, JsonValue>;

function call(name: string, args: Args = {}, id = `call-${name}`) {
  return { type: "toolCall" as const, id, name, arguments: args };
}

function textOf(result: ToolResult): string {
  return result.content.map((block) => block.text).join("\n");
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// Injected runtimes
// ---------------------------------------------------------------------------

class FakeWebContainer implements WebContainerLike {
  readonly files = new Map<string, string>();
  readonly commands: string[] = [];

  async spawn(
    command: string,
    args: string[] = [],
  ): Promise<WebContainerProcessLike> {
    const full = [command, ...args].join(" ");
    this.commands.push(full);
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    const write = full.match(/^(?:printf|echo)\s+(.+?)\s*>\s*(\S+)$/);
    if (write) {
      this.files.set(write[2], `${unquote(write[1])}\n`);
    } else if (full.startsWith("cat ")) {
      const path = full.slice(4).trim();
      const body = this.files.get(path);
      if (body === undefined) {
        stderr = `cat: no such file: ${path}\n`;
        exitCode = 1;
      } else stdout = body;
    } else if (full.startsWith("echo ")) {
      stdout = `${unquote(full.slice(5))}\n`;
    } else {
      stdout = "ok\n";
    }
    const output = new ReadableStream<{ stream: string; data: string }>({
      start(controller) {
        if (stdout) controller.enqueue({ stream: "stdout", data: stdout });
        if (stderr) controller.enqueue({ stream: "stderr", data: stderr });
        controller.close();
      },
    });
    return { output, exit: Promise.resolve(exitCode) };
  }
}

class FakePyodide implements PyodideLike {
  private out: PyodideStreamLike | null = null;
  private err: PyodideStreamLike | null = null;

  setStdout(stream: PyodideStreamLike): void {
    this.out = stream;
  }
  setStderr(stream: PyodideStreamLike): void {
    this.err = stream;
  }
  async runPythonAsync(code: string): Promise<unknown> {
    if (code.includes("raise RuntimeError")) throw new Error("RuntimeError: fake failure");
    const printed = code.match(/print\(([^)]*)\)/);
    if (printed) {
      // Fake sandbox evaluates just the printed expression, like Pyodide would.
      let value: unknown = printed[1];
      try {
        value = vm.runInNewContext(printed[1], {}, { timeout: 100 });
      } catch {
        value = printed[1].replace(/["']/g, "");
      }
      this.out?.batched?.(String(value));
    }
    if (code.includes("log_error")) this.err?.batched?.("fake python stderr");
    return undefined;
  }
}

const quickJsRuntime: QuickJsRuntimeLike = {
  evalCode(source: string, options?: QuickJsEvalOptions) {
    const sandbox = {
      console: {
        log: (...parts: unknown[]) => options?.stdout?.(`${parts.join(" ")}\n`),
        error: (...parts: unknown[]) => options?.stderr?.(`${parts.join(" ")}\n`),
      },
      Math,
      JSON,
      Date,
    };
    return vm.runInContext(source, vm.createContext(sandbox), {
      timeout: options?.timeoutMs ?? 1000,
    });
  },
};

function makeFixtures() {
  const webcontainer = new FakeWebContainer();
  const pyodide = new FakePyodide();
  const backends = createExecutionBackends({
    instances: { webcontainer, pyodide, codemode: quickJsRuntime },
  });
  return { webcontainer, pyodide, backends };
}

async function memoryVfs() {
  return createVfsFromConfig({ kind: "memory", memoryStorage: new MemoryStorage() });
}

// ---------------------------------------------------------------------------
// One real invocation per backend
// ---------------------------------------------------------------------------

test("WebContainer backend writes a file and reads it back through jsh-compatible spawn", async () => {
  const { webcontainer, backends } = makeFixtures();
  const loop = createToolLoop({ backends });

  const written = await loop.execute(call("shell", { command: "printf 'wave7-write' > /workspace/note.txt" }));
  assert.equal(written.isError, undefined);
  assert.equal(webcontainer.files.get("/workspace/note.txt"), "wave7-write\n");

  const read = await loop.execute(call("shell", { command: "cat /workspace/note.txt" }));
  assert.equal(read.isError, undefined);
  assert.match(textOf(read), /wave7-write/);
  assert.deepEqual(webcontainer.commands, [
    "printf wave7-write > /workspace/note.txt",
    "cat /workspace/note.txt",
  ]);
});

test("Pyodide backend prints through stdout hooks (stdlib path)", async () => {
  const { backends } = makeFixtures();
  const loop = createToolLoop({ backends });
  const result = await loop.execute(call("python", { code: "print(6*7)" }));
  assert.equal(result.isError, undefined);
  assert.match(textOf(result), /42/);
  assert.equal(result.details?.backend, "pyodide");
  assert.equal(result.details?.language, "python");
});

test("QuickJS backend evaluates restricted JavaScript in a vm sandbox", async () => {
  const { backends } = makeFixtures();
  const loop = createToolLoop({ backends });
  const result = await loop.execute(call("codemode", { code: 'console.log("quickjs-ok"); 1+2' }));
  assert.equal(result.isError, undefined);
  assert.match(textOf(result), /quickjs-ok/);
  assert.match(textOf(result), /3/);
  assert.equal(result.details?.backend, "codemode");
});

test("capability gaps are explicit errors, never fake successes", async () => {
  const { backends } = makeFixtures();
  const loop = createToolLoop({ backends });
  const wc = await loop.execute(call("shell", { command: "git status" }));
  assert.equal(wc.isError, true);
  assert.match(textOf(wc), /ECAP/);
  const py = await loop.execute(call("python", { code: "import subprocess" }));
  assert.equal(py.isError, true);
  assert.match(textOf(py), /ECAP/);
  const js = await loop.execute(call("codemode", { code: 'require("fs").readFileSync("x")' }));
  assert.equal(js.isError, true);
  assert.match(textOf(js), /ECAP/);
});

test("backend results identify cap truncation and signal-style termination", async () => {
  const { backends } = makeFixtures();
  const capped = await backends.pyodide.run("print('abcdefgh')", { maxOutputBytes: 4 });
  assert.equal(capped.truncated.stdout, true);
  assert.equal(capped.truncated.reason, "cap");
  assert.equal(capped.exitCode, 0);

  const controller = new AbortController();
  controller.abort();
  const cancelled = await backends.pyodide.run("print('cancelled')", { signal: controller.signal });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.exitCode, 130);
  assert.equal(cancelled.terminationReason, "cancelled");
});

test("keepTailUtf8 keeps the tail and never splits a code point", () => {
  const sliced = keepTailUtf8("a".repeat(20) + "\u{1F600}", 4);
  assert.equal(sliced.droppedBytes, 20);
  assert.equal(sliced.text, "\u{1F600}");
});

// ---------------------------------------------------------------------------
// Unknown tool / language semantics
// ---------------------------------------------------------------------------

test("unknown tool names and unknown languages return isError with a stable code", async () => {
  const unknownTool = routeToolCall(call("ruby", { code: "puts 1" }));
  assert.equal(unknownTool.ok, false);
  if (!unknownTool.ok) assert.equal(unknownTool.code, "ETOOL");

  const unknownLang = routeToolCall(call("execute", { language: "ruby", code: "puts 1" }));
  assert.equal(unknownLang.ok, false);
  if (!unknownLang.ok) assert.equal(unknownLang.code, "ELANG");

  const { backends } = makeFixtures();
  const loop = createToolLoop({ backends });
  const toolResult = await loop.execute(call("ruby", { code: "puts 1" }));
  assert.equal(toolResult.isError, true);
  assert.equal(toolResult.details?.code, "ETOOL");
  assert.match(textOf(toolResult), /unknown tool/);
  const langResult = await loop.execute(call("execute", { language: "ruby", code: "puts 1" }));
  assert.equal(langResult.isError, true);
  assert.equal(langResult.details?.code, "ELANG");
});

// ---------------------------------------------------------------------------
// Pi truncation boundaries (2000 lines / 50 KiB)
// ---------------------------------------------------------------------------

test("2000 lines and 50 KiB pass unchanged; the first extra line/byte overflows to OPFS", async () => {
  const vfs = await memoryVfs();
  const base = {
    toolCallId: "trunc-1",
    toolName: "shell",
    sequence: 1,
    vfs,
  };
  const exactLines = Array.from({ length: 2000 }, (_, i) => `line-${i}`).join("\n");
  const exactLineProjection = await projectToolOutput(exactLines, base);
  assert.equal(exactLineProjection.truncated, false);
  assert.equal(exactLineProjection.lines, 2000);

  const overLines = `${exactLines}\nline-2000`;
  const overLineProjection = await projectToolOutput(overLines, { ...base, sequence: 2 });
  assert.equal(overLineProjection.truncated, true);
  assert.equal(overLineProjection.droppedLines, 1);
  assert.ok(overLineProjection.overflowPath);
  const spilled = await vfs.read(overLineProjection.overflowPath!);
  assert.match(spilled, /line-2000/);

  const exactBytes = "a".repeat(50 * 1024);
  const exactByteProjection = await projectToolOutput(exactBytes, { ...base, sequence: 3 });
  assert.equal(exactByteProjection.truncated, false);
  assert.equal(exactByteProjection.bytes, 50 * 1024);

  const overByteProjection = await projectToolOutput(`${exactBytes}b`, { ...base, sequence: 4 });
  assert.equal(overByteProjection.truncated, true);
  assert.equal(overByteProjection.keptBytes, 50 * 1024);
  assert.equal(overByteProjection.droppedBytes, 1);
  assert.match(textOf({ content: [{ type: "text", text: overByteProjection.text }] }), /full output:/);
});

// ---------------------------------------------------------------------------
// Budget guard
// ---------------------------------------------------------------------------

test("budget guard refuses the next tool call before execution and records the denial", async () => {
  const { webcontainer, backends } = makeFixtures();
  const budget = new Budget({ maxToolCalls: 1 });
  const events: ToolLoopEvent[] = [];
  const loop = createToolLoop({ backends, budget, onEvent: (event) => events.push(event) });

  const first = await loop.execute(call("shell", { command: "echo one" }, "budget-1"));
  assert.equal(first.isError, undefined);
  const second = await loop.execute(call("shell", { command: "echo two" }, "budget-2"));
  assert.equal(second.isError, true);
  assert.equal(second.details?.code, "EBUDGET");
  assert.equal(second.details?.dimension, "toolCalls");
  assert.equal(webcontainer.commands.length, 1, "refused call must never reach the backend");
  assert.equal(budget.snapshot().usage.toolCalls, 1);
  assert.ok(events.some((event) => event.type === "budget-denied" && event.stage === "pre-execution"));
});

// ---------------------------------------------------------------------------
// VFS sync boundary + post-write lint/test gate
// ---------------------------------------------------------------------------

test("VFS syncs at both tool-call boundaries through the host-owned adapter", async () => {
  const { backends } = makeFixtures();
  const vfs = await memoryVfs();
  const events: ToolLoopEvent[] = [];
  let syncs = 0;
  const loop = createToolLoop({
    backends,
    vfs,
    syncController: {
      async sync() {
        syncs++;
      },
    },
    onEvent: (event) => events.push(event),
  });
  await loop.execute(call("shell", { command: "echo sync-check" }, "sync-1"));
  assert.equal(syncs, 2);
  assert.deepEqual(
    events.filter((event) => event.type === "sync").map((event) => `${event.type}:${event.phase}`),
    ["sync:before", "sync:after"],
  );
});

test("file writes trigger the budgeted lint/test gate; non-writes do not", async () => {
  const { backends } = makeFixtures();
  const vfs = await memoryVfs();
  let gateCalls = 0;
  const loop = createToolLoop({
    backends,
    vfs,
    lintTest: {
      runner: {
        hasGate: true,
        async runGate() {
          gateCalls++;
          return { ok: true };
        },
      },
    },
  });
  await loop.execute(call("shell", { command: "echo lint-check" }, "gate-1"));
  assert.equal(gateCalls, 0);
  const written = await loop.execute(call("shell", { command: "printf 'x' > /workspace/gate.txt" }, "gate-2"));
  assert.equal(gateCalls, 1);
  assert.equal(written.details?.gateOk, true);
});

test("lint/test gate budget exhaustion is surfaced as EBUDGET, not a silent pass", async () => {
  const { backends } = makeFixtures();
  const vfs = await memoryVfs();
  const loop = createToolLoop({
    backends,
    vfs,
    lintTest: {
      runner: {
        hasGate: true,
        async runGate() {
          throw new BudgetExhaustedError("testRuns");
        },
      },
    },
  });
  const result = await loop.execute(call("shell", { command: "printf 'x' > /workspace/gate.txt" }, "gate-3"));
  assert.equal(result.isError, true);
  assert.equal(result.details?.code, "EBUDGET");
  assert.equal(result.details?.stage, "lint-gate");
});
