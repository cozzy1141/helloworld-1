/**
 * I3 real-browser verification harness.
 *
 * This is NOT the live app entry. It imports the branch's real execution layer
 * (backends / router / toolLoop / VFS) and injects REAL browser runtimes:
 *   - WebContainer via @webcontainer/api (esm.sh), booted with COEP require-corp
 *   - Pyodide via jsdelivr pyodide v0.27.7
 *   - QuickJS via quickjs-wasi WebAssembly
 * No noop / fake runtime is used anywhere in this file.
 */
import {
  createExecutionBackends,
  type PyodideLike,
  type QuickJsRuntimeLike,
  type WebContainerLike,
  type WebContainerProcessLike,
} from "../../src/execution/backends.ts";
import { createToolLoop } from "../../src/agent/toolLoop.ts";
import { routeToolCall } from "../../src/agent/toolRouter.ts";
import { Budget } from "../../src/execution/budget.ts";
import { createVfsFromConfig } from "../../src/vfs/adapters.ts";
import { QuickJS } from "quickjs-wasi";

const WC_MODULE = "https://esm.sh/@webcontainer/api@1.6.4";
const PY_INDEX = "https://cdn.jsdelivr.net/pyodide/v0.27.7/full/";
const PY_MODULE = `${PY_INDEX}pyodide.mjs`;
const WHEEL = `${PY_INDEX}regex-2024.9.11-cp312-cp312-pyodide_2024_0_wasm32.whl`;

type Dict = Record<string, unknown>;

// Kept only so the browser driver can inspect raw WebContainer output chunks
// when diagnosing a routing/consumption mismatch (no substitute runtime).
let rawWebContainer: { spawn: WebContainerLike["spawn"] } | null = null;

const state: Dict = {
  ready: false,
  crossOriginIsolated: false,
  wcBoot: null as Dict | null,
  pyBoot: null as Dict | null,
  qjBoot: null as Dict | null,
  events: [] as Dict[],
};

const statusEl = document.getElementById("status");
const logEl = document.getElementById("log");
function status(text: string): void {
  if (statusEl) statusEl.textContent = text;
  if (logEl) logEl.textContent += `${new Date().toISOString()} ${text}\n`;
}

function safeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function webContainerFactory(): Promise<WebContainerLike> {
  status("boot: WebContainer");
  const mod = await import(/* @vite-ignore */ WC_MODULE);
  const WC = (mod as Dict).WebContainer as {
    boot(options: { coep: string }): Promise<{
      spawn: WebContainerLike["spawn"];
      fs?: WebContainerLike["fs"];
      url?: string;
    }>;
  };
  if (typeof WC?.boot !== "function") throw new Error("esm.sh module did not export WebContainer.boot");
  const instance = await WC.boot({ coep: "require-corp" });
  state.wcBoot = {
    booted: true,
    crossOriginIsolated,
    url: instance.url ?? null,
    module: WC_MODULE,
  };
  status("boot: WebContainer ready");
  // WebContainer 1.6.x emits raw strings on process.output; the branch's
  // WebContainerLike contract expects { stream, data } chunks. Normalize in the
  // injected runtime adapter only — the real process/exit are untouched.
  const spawn: WebContainerLike["spawn"] = async (command, args, options) => {
    const proc = await instance.spawn(command, args, options);
    const source = proc.output as unknown as ReadableStream<unknown> | undefined;
    const output = source
      ? (new ReadableStream({
          async start(controller) {
            const reader = source.getReader();
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                controller.enqueue(
                  typeof value === "string" ? { stream: "stdout", data: value } : value,
                );
              }
              controller.close();
            } finally {
              reader.releaseLock();
            }
          },
          cancel(reason) {
            return source.cancel(reason);
          },
        }) as unknown as WebContainerProcessLike["output"])
      : undefined;
    return { ...proc, output };
  };
  const wrapped = { spawn, ...(instance.fs ? { fs: instance.fs } : {}) };
  rawWebContainer = wrapped;
  return wrapped;
}

async function pyodideFactory(): Promise<PyodideLike> {
  status("boot: Pyodide");
  const mod = await import(/* @vite-ignore */ PY_MODULE);
  const loadPyodide = (mod as Dict).loadPyodide as (options: { indexURL: string }) => Promise<PyodideLike>;
  if (typeof loadPyodide !== "function") throw new Error("pyodide.mjs did not export loadPyodide");
  const py = await loadPyodide({ indexURL: PY_INDEX });
  state.pyBoot = { booted: true, indexURL: PY_INDEX };
  status("boot: Pyodide ready");
  return py;
}

async function quickJsFactory(): Promise<QuickJsRuntimeLike> {
  status("boot: QuickJS wasm");
  const response = await fetch("/quickjs.wasm");
  if (!response.ok) throw new Error(`quickjs.wasm fetch status ${response.status}`);
  const wasm = await response.arrayBuffer();
  const vm = await QuickJS.create({ wasm, maxStackSize: 256 * 1024 });
  const versions = vm.versions;
  state.qjBoot = { booted: true, versions };
  status(`boot: QuickJS wasm ready (${JSON.stringify(versions)})`);
  return {
    evalCode(code: string) {
      // Return the completion value; backends.run() appends it once to stdout.
      const handle = vm.evalCode(code, "i3-codemode.js");
      try {
        return vm.dump(handle);
      } finally {
        handle.dispose();
      }
    },
  };
}

const backends = createExecutionBackends({
  webcontainer: webContainerFactory,
  pyodide: pyodideFactory,
  quickjs: quickJsFactory,
});
const vfs = await createVfsFromConfig({ kind: "opfs" });
// Reset overflow once per verification run (shared by all tabs of this origin);
// a fresh tab must still see the spilled files.
const runId = new URLSearchParams(location.search).get("i3run") ?? "default";
const resetKey = `i3-reset:${runId}`;
if (localStorage.getItem(resetKey) !== "1") {
  await vfs.rm("/workspace/.oa/tool-overflow", { recursive: true, force: true });
  localStorage.setItem(resetKey, "1");
}
const loop = createToolLoop({
  backends,
  vfs,
  budget: new Budget({ maxToolCalls: 1000, maxWallClockMs: 20 * 60 * 1000 }),
  onEvent: (event) => state.events.push(event as unknown as Dict),
});

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
}

async function execute(name: string, args: Dict, id: string): Promise<Dict> {
  const started = performance.now();
  const decision = routeToolCall({ name, arguments: args as never, id });
  if (!decision.ok) return { id, name, args, routeError: decision, durationMs: performance.now() - started };
  const result = await loop.execute({ type: "toolCall", id, name, arguments: args as never });
  const text = firstText(result);
  status(`call ${id}: ${name} -> exit=${(result.details as Dict).exitCode}`);
  return {
    id,
    name,
    args,
    routedKind: decision.kind,
    isError: result.isError === true,
    exitCode: (result.details as Dict).exitCode,
    durationMs: Math.round(performance.now() - started),
    textLength: text.length,
    textHead: text.slice(0, 600),
    textTail: text.slice(-600),
    details: result.details,
  };
}

function summarize(result: Dict): Dict {
  return {
    id: result.id,
    name: result.name,
    routedKind: result.routedKind,
    exitCode: result.exitCode,
    isError: result.isError,
    durationMs: result.durationMs,
    textLength: result.textLength,
    textHead: result.textHead,
    textTail: result.textTail,
    details: result.details,
  };
}

const api: Dict = {
  ready: true,
  async state() {
    return { ...state, crossOriginIsolated, opfs: typeof navigator.storage?.getDirectory === "function" };
  },
  setStage(label: string) {
    status(`STAGE ${label}`);
  },
  async execute(name: string, args: Dict, id: string) {
    return summarize(await execute(name, args, id));
  },
  async qjRuntimeProbe() {
    const qj = await quickJsFactory();
    const code =
      'JSON.stringify({process: typeof process, require: typeof require, fetch: typeof fetch, ' +
      "globalThis: typeof globalThis, eval: typeof eval, Function: typeof Function, " +
      'WebAssembly: typeof WebAssembly})';
    const value = qj.evalCode(code);
    return { code, output: value === undefined ? "" : `${String(value)}\n` };
  },
  async readOverflow(path: string) {
    const exists = await vfs.exists(path);
    if (!exists) return { path, exists: false };
    const raw = await vfs.read(path);
    const stat = await vfs.stat(path);
    return {
      path,
      exists: true,
      size: stat.size,
      byteLength: new TextEncoder().encode(raw).byteLength,
      head: raw.slice(0, 200),
      tail: raw.slice(-200),
      lines: raw.split("\n").length,
    };
  },
  async rawShell(command: string) {
    if (!rawWebContainer) return { error: "WebContainer not booted" };
    const [head, ...args] = command.split(" ");
    const proc = await rawWebContainer.spawn(head, args);
    const chunks: Dict[] = [];
    const reader = (proc.output as ReadableStream<Dict>).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value as Dict);
    }
    return { chunks, exitCode: await proc.exit };
  },
  async overflowList() {
    return vfs.list("/workspace/.oa/tool-overflow");
  },
  status,
};

(globalThis as Dict).__i3 = api;
state.ready = true;
status(`ready crossOriginIsolated=${crossOriginIsolated}`);

export {};
