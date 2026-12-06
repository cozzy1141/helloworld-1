/**
 * OA-Pyodide 工具面接线门（2026-12-03）。
 *
 * 该 lane 把 agent 工具面的 `python` 执行从「主线程 Pyodide」换成「Worker 里的
 * Pyodide」，以便 timeout/signal 能真正生效（CPU 密集 Python 阻塞主线程时
 * 定时器永远不会触发）。本文件锁三类东西：
 *
 *   1. 真实 worker bootstrap（`pyodideWorkerMain` 的编译产物）在 Node 里用一个
 *      假的 pyodide 模块（data: URL）跑通：stdout / Python traceback / 包加载
 *      失败三种语义都按协议回传。这是「错误回传/包加载失败可见」的可执行证据，
 *      不是源码字符串断言。
 *   2. `PyodideWorkerBackend` 的硬超时：定时器到点 terminate worker，返回
 *      timedOut=true / exitCode=null / ETIMEOUT 可见；下一次调用自动重建 worker。
 *   3. 工具面接线：python→pyodide、bash→webcontainer 并列；超时/异常经
 *      toolLoop 变成 isError=true 的 tool result；main.tsx 注入 worker 工厂，
 *      wave3-app 优先用 worker 后端，ASSET_CSP 放行 Blob worker。
 *
 * 只用假运行时，不联网、不启浏览器、不碰 data/*。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  createPyodideWorkerBackend,
  importedModules,
  pyodideWorkerSource,
  type PyodideWorkerLike,
} from "../src/execution/pyodide-worker.ts";
import { createToolLoop } from "../src/agent/toolLoop.ts";
import { routeToolCall } from "../src/agent/toolRouter.ts";
import {
  createExecutionBackends,
  WebContainerBackend,
  type WebContainerLike,
  type WebContainerProcessLike,
} from "../src/execution/backends.ts";

const repo = process.env.OA_REPO_ROOT ?? process.cwd();

function read(path: string): string {
  try {
    return readFileSync(join(repo, path), "utf8");
  } catch {
    return readFileSync(join(process.cwd(), path), "utf8");
  }
}

// ---------------------------------------------------------------------------
// 1. 真实 bootstrap（pyodideWorkerMain 编译产物 + 假 pyodide 模块）
// ---------------------------------------------------------------------------

/**
 * 假 pyodide 模块。用 data: URL 交给 bootstrap 的 `import(moduleURL)`，因此
 * 被测代码就是浏览器里那份 bootstrap，只是把运行时替换成可控的假货。
 */
function fakePyodideModuleURL(): string {
  const body = `
    export async function loadPyodide(options) {
      const out = { batched: () => {} };
      const err = { batched: () => {} };
      // Instrument the FS so a test can prove which paths are mounted to
      // IDBFS and that syncfs(false) runs after every execution.
      const record = { mounts: [], syncs: [] };
      globalThis.__PYODIDE_FS_RECORD__ = record;
      const runtime = {
        FS: {
          filesystems: { IDBFS: {} },
          mkdir(path) { record.mkdirs = (record.mkdirs || []).concat(String(path)); },
          mount(_filesystem, _options, path) { record.mounts.push(String(path)); },
          syncfs(populate, callback) { record.syncs.push(Boolean(populate)); queueMicrotask(() => callback()); },
        },
        setStdout(stream) { Object.assign(out, stream); },
        setStderr(stream) { Object.assign(err, stream); },
        async loadPackagesFromImports(code) {
          const match = /^[\\t ]*import[\\t ]+([A-Za-z_][\\w.]*)/m.exec(code);
          if (match && match[1] === "six") {
            throw new Error("Couldn't find a pure Python 3 wheel for 'six'");
          }
        },
        async runPythonAsync(code) {
          if (/raise\\s+ValueError/.test(code)) {
            const error = new Error(
              'Traceback (most recent call last):\\n  File "<exec>", line 1, in <module>\\nValueError: boom'
            );
            error.name = "PythonError";
            throw error;
          }
          if (/print\\(1\\s*\\+\\s*1\\)/.test(code)) {
            out.batched("2");
            return 2;
          }
          if (/while True/.test(code)) {
            return new Promise(() => {});
          }
          out.batched("index=" + options.indexURL);
          return undefined;
        },
      };
      return runtime;
    }
  `;
  return `data:text/javascript;charset=utf-8,${encodeURIComponent(body)}`;
}

interface FakeWorkerScope {
  onmessage: ((event: { data?: unknown }) => void) | null;
  postMessage: (message: unknown) => void;
  messages: Array<Record<string, unknown>>;
}

/**
 * 在 Node 里实例化 bootstrap：设置 globalThis.self，执行编译后的源码。
 */
async function bootRealBootstrap(): Promise<{
  scope: FakeWorkerScope;
  send: (data: unknown) => void;
  waitFor: (type: string) => Promise<Record<string, unknown>>;
  restore: () => void;
}> {
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    type: string;
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: Error) => void;
  }> = [];
  const scope: FakeWorkerScope = {
    onmessage: null,
    messages,
    postMessage: (message: unknown) => {
      const record = message as Record<string, unknown>;
      messages.push(record);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i];
        if (waiter.type === record.type) {
          waiters.splice(i, 1);
          waiter.resolve(record);
        } else if (record.type === "crash") {
          // 等 ready/done 时收到 crash：立刻失败，不让测试挂到事件循环耗尽。
          waiters.splice(i, 1);
          waiter.reject(new Error(`worker crashed while waiting for ${waiter.type}: ${String(record.message)}`));
        }
      }
    },
  };
  const globals = globalThis as unknown as { self?: unknown };
  globals.self = scope;
  // eslint-disable-next-line no-new-func
  new Function(pyodideWorkerSource())();
  return {
    scope,
    send: (data: unknown) => {
      assert.ok(scope.onmessage, "bootstrap must install self.onmessage");
      scope.onmessage({ data });
    },
    waitFor: (type: string) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const hit = messages.find((message) => message.type === type);
        if (hit) {
          resolve(hit);
          return;
        }
        const timer = setTimeout(() => reject(new Error(`timed out waiting for worker message "${type}"`)), 5_000);
        waiters.push({
          type,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
      }),
    restore: () => {
      delete globals.self;
    },
  };
}

test("P1 bootstrap: print(1+1) 在 worker 里跑出 2（stdout + done）", async () => {
  const harness = await bootRealBootstrap();
  try {
    harness.send({ type: "boot", indexURL: "/proxy/pyodide/v314.0.7/full/", moduleURL: fakePyodideModuleURL() });
    await harness.waitFor("ready");
    harness.send({ type: "exec", id: "e1", code: "print(1+1)" });
    const done = await harness.waitFor("done");
    assert.equal(done.id, "e1");
    const stdout = harness.scope.messages.filter((message) => message.type === "stdout" && message.id === "e1");
    assert.deepEqual(
      stdout.map((message) => message.text),
      ["2\n", "2\n"],
      "stdout must carry print output, and the trailing expression value is echoed separately",
    );
  } finally {
    harness.restore();
  }
});

test("P2 bootstrap: Python 异常把完整 traceback 回传（pyerror），不静默", async () => {
  const harness = await bootRealBootstrap();
  try {
    harness.send({ type: "boot", indexURL: "/proxy/pyodide/v314.0.7/full/", moduleURL: fakePyodideModuleURL() });
    await harness.waitFor("ready");
    harness.send({ type: "exec", id: "e2", code: "raise ValueError('boom')" });
    const failure = await harness.waitFor("pyerror");
    assert.equal(failure.id, "e2");
    assert.equal(failure.name, "PythonError");
    assert.match(String(failure.traceback), /Traceback \(most recent call last\)/);
    assert.match(String(failure.traceback), /ValueError: boom/);
  } finally {
    harness.restore();
  }
});

test("P3 bootstrap: 包加载失败回传 pkgerror（包名 + 原因），不落到通用 EIO", async () => {
  const harness = await bootRealBootstrap();
  try {
    harness.send({ type: "boot", indexURL: "/proxy/pyodide/v314.0.7/full/", moduleURL: fakePyodideModuleURL() });
    await harness.waitFor("ready");
    const pkgCode = "import six\nprint(six.__version__)";
    harness.send({ type: "exec", id: "e3", code: pkgCode, packages: importedModules(pkgCode) });
    const failure = await harness.waitFor("pkgerror");
    assert.equal(failure.id, "e3");
    assert.deepEqual(failure.packages, ["six"]);
    assert.match(String(failure.message), /pure Python 3 wheel/);
  } finally {
    harness.restore();
  }
});

test("P4b bootstrap: HOME/CWD `/home/pyodide` 与 `/tmp` 都挂载到 IDBFS，且每次执行后 syncfs(false) 持久化（3257 刷新丢文件的根因）", async () => {
  const globals = globalThis as unknown as { __PYODIDE_FS_RECORD__?: { mounts: string[]; syncs: boolean[] } };
  delete globals.__PYODIDE_FS_RECORD__;
  const harness = await bootRealBootstrap();
  try {
    harness.send({ type: "boot", indexURL: "/proxy/pyodide/v314.0.7/full/", moduleURL: fakePyodideModuleURL() });
    await harness.waitFor("ready");
    const record = globals.__PYODIDE_FS_RECORD__;
    assert.ok(record, "fake FS must record mounts/syncs");
    assert.deepEqual(
      [...record.mounts].sort(),
      ["/home/pyodide", "/tmp"],
      "IDBFS must be mounted at HOME (/home/pyodide) as well as /tmp; mounting only /tmp loses open('f','w') on reload",
    );
    assert.equal(record.syncs.at(-1), true, "boot must populate from IDBFS (syncfs(true)) before ready");

    harness.send({ type: "exec", id: "e4b", code: "open('probe.txt','w').write('x')" });
    await harness.waitFor("done");
    assert.equal(record.syncs.at(-1), false, "every exec must end with syncfs(false) so writes persist");
    assert.ok(record.syncs.filter((p) => p === false).length >= 1);
  } finally {
    harness.restore();
    delete globals.__PYODIDE_FS_RECORD__;
  }
});

test("P4 bootstrap: boot 失败是 crash 而不是静默挂死", async () => {
  const harness = await bootRealBootstrap();
  try {
    harness.send({
      type: "boot",
      indexURL: "/proxy/pyodide/v314.0.7/full/",
      moduleURL: "data:text/javascript,export const nope = 1;",
    });
    const crash = await harness.waitFor("crash");
    assert.match(String(crash.message), /did not export loadPyodide/);
  } finally {
    harness.restore();
  }
});

// ---------------------------------------------------------------------------
// 2. PyodideWorkerBackend：硬超时 / 错误回传 / 主动取消
// ---------------------------------------------------------------------------

type Behaviour = (message: { type: string; id?: string; code?: string }, post: (message: unknown) => void) => void;

class FakeWorker implements PyodideWorkerLike {
  static created = 0;
  readonly index: number;
  terminated = false;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(private readonly behaviour: Behaviour) {
    this.index = ++FakeWorker.created;
  }

  postMessage(message: unknown): void {
    const data = message as { type: string; id?: string; code?: string };
    if (data.type === "boot") {
      setTimeout(() => this.emit("message", { data: { type: "ready" } }), 0);
      return;
    }
    this.behaviour(data, (reply) => this.emit("message", { data: reply }));
  }

  terminate(): void {
    this.terminated = true;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  private emit(type: string, event: unknown): void {
    if (this.terminated) return;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

test("P5 硬超时：CPU 卡死被 terminate，timedOut=true / exitCode=124 / ETIMEOUT 可见，下次自动重建", async () => {
  FakeWorker.created = 0;
  const workers: FakeWorker[] = [];
  const backend = createPyodideWorkerBackend({
    factory: () => {
      const worker = new FakeWorker((message, post) => {
        if (message.type !== "exec") return;
        if (/print\(1\s*\+\s*1\)/.test(String(message.code ?? ""))) {
          post({ type: "stdout", id: message.id, text: "2\n" });
          post({ type: "done", id: message.id });
          return;
        }
        post({ type: "stdout", id: message.id, text: "before-loop\n" });
        // 之后什么都不发：模拟 `while True: pass`（主线程定时器不可能抢到执行权）
      });
      workers.push(worker);
      return worker;
    },
    defaultTimeoutMs: 25,
  });
  await backend.boot();
  const result = await backend.run("while True: pass");
  assert.equal(result.timedOut, true, "a stuck Python cell must report timedOut");
  assert.equal(result.exitCode, 124);
  assert.equal(result.terminationReason, "timeout");
  assert.equal(result.cancelled, false);
  assert.match(result.stdout, /before-loop/, "streamed output before the hang must be kept");
  assert.match(result.stderr, /ETIMEOUT: python execution exceeded 25ms/);
  assert.equal(workers[0].terminated, true, "the worker must be hard-killed");
  assert.equal(backend.ready, false, "a killed worker is no longer ready");

  // 下一次调用：toolLoop 会 boot()，后端必须能重建 worker 而不是永久损坏。
  await backend.boot();
  assert.equal(backend.ready, true);
  assert.equal(workers.length, 2);
  const again = await backend.run("print(1+1)", { timeoutMs: 1_000 });
  assert.equal(again.timedOut, false);
});

test("P6 Python 异常：traceback 原样进 stderr，exitCode=1（工具面 isError）", async () => {
  const backend = createPyodideWorkerBackend({
    factory: () =>
      new FakeWorker((message, post) => {
        post({
          type: "pyerror",
          id: message.id,
          name: "PythonError",
          message: "ValueError: boom",
          traceback: 'Traceback (most recent call last):\n  File "<exec>", line 1, in <module>\nValueError: boom',
        });
      }),
    defaultTimeoutMs: 500,
  });
  await backend.boot();
  const loop = createToolLoop({ backends: { pyodide: backend } });
  const toolResult = await loop.execute({ name: "python", arguments: { code: "raise ValueError('boom')" } });
  assert.equal(toolResult.isError, true, "a failed Python cell must be isError");
  const text = toolResult.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
  assert.match(text, /Traceback \(most recent call last\)/);
  assert.match(text, /ValueError: boom/);
  assert.equal(toolResult.details?.exitCode, 1);
  assert.equal(toolResult.details?.backend, "pyodide");
});

test("P7 包加载失败：EPKG 带包名，exitCode=1，模型能看懂原因", async () => {
  const backend = createPyodideWorkerBackend({
    factory: () =>
      new FakeWorker((message, post) => {
        post({
          type: "pkgerror",
          id: message.id,
          packages: importedModules(String(message.code ?? "")),
          message: "Couldn't find a pure Python 3 wheel for 'six'",
        });
      }),
    defaultTimeoutMs: 500,
  });
  await backend.boot();
  const result = await backend.run("import six\nprint(six.__version__)");
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /EPKG: python package load failed \[six\]/);
  assert.match(result.stderr, /pure Python 3 wheel/);
});

test("P8 主动取消：signal 中止立刻 terminate，cancelled=true 且 ECANCEL 可见", async () => {
  const workers: FakeWorker[] = [];
  const backend = createPyodideWorkerBackend({
    factory: () => {
      const worker = new FakeWorker(() => {
        /* never answers */
      });
      workers.push(worker);
      return worker;
    },
    defaultTimeoutMs: 5_000,
  });
  await backend.boot();
  const controller = new AbortController();
  const pending = backend.run("while True: pass", { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const result = await pending;
  assert.equal(result.cancelled, true);
  assert.equal(result.exitCode, 130);
  assert.equal(result.terminationReason, "cancelled");
  assert.match(result.stderr, /ECANCEL/);
  assert.equal(workers[0].terminated, true);
});

test("P9 worker 崩溃：EWORKER 可见，不让调用挂死", async () => {
  const backend = createPyodideWorkerBackend({
    factory: () =>
      new FakeWorker((message, post) => {
        post({ type: "crash", id: message.id, message: "pyodide worker is not booted" });
      }),
    defaultTimeoutMs: 500,
  });
  await backend.boot();
  const result = await backend.run("print(1)");
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /EWORKER: pyodide worker is not booted/);
});

// ---------------------------------------------------------------------------
// 3. 工具面接线：python 与 bash 并列
// ---------------------------------------------------------------------------

class SilentWebContainer implements WebContainerLike {
  async spawn(command: string): Promise<WebContainerProcessLike> {
    return { exit: Promise.resolve(0), output: undefined, __command: command } as WebContainerProcessLike;
  }
}

test("P10 路由：python 走 pyodide、bash/shell 走 webcontainer，二者并列", () => {
  const python = routeToolCall({ name: "python", arguments: { code: "print(1+1)" } });
  assert.equal(python.ok, true);
  assert.equal(python.ok && python.kind, "pyodide");
  assert.equal(python.ok && python.language, "python");

  const bash = routeToolCall({ name: "bash", arguments: { command: "echo hi" } });
  assert.equal(bash.ok, true);
  assert.equal(bash.ok && bash.kind, "webcontainer");

  const byLanguage = routeToolCall({ name: "execute", arguments: { language: "python", code: "print(2)" } });
  assert.equal(byLanguage.ok, true);
  assert.equal(byLanguage.ok && byLanguage.kind, "pyodide");
});

test("P11 createExecutionBackends 保留 webcontainer 与 pyodide 两个 kind（工具面并列不互斥）", () => {
  const backends = createExecutionBackends({ instances: { webcontainer: new SilentWebContainer() } });
  assert.equal(backends.webcontainer.kind, "webcontainer");
  assert.ok(backends.webcontainer instanceof WebContainerBackend);
  assert.equal(backends.pyodide.kind, "pyodide");
  assert.equal(backends.codemode.kind, "codemode");
});

test("P12 main.tsx 注入 worker 工厂 + 供给链索引；wave3-app 优先 worker 后端", () => {
  const mainSource = read("src/app/main.tsx");
  assert.match(mainSource, /__piPyodideWorkerFactory/);
  assert.match(mainSource, /__piPyodideIndexURL/);
  assert.match(mainSource, /createPyodideWorkerFactory\(\)/);

  const appSource = read("src/app/wave3-app.tsx");
  assert.match(appSource, /createPyodideWorkerBackend\(\{ factory: pyodideWorkerFactory \}\)/);
  assert.match(appSource, /backends\[options\.executionBackend!\.kind\] \?\? options\.executionBackend!/);
});

test("P13 ASSET_CSP 放行 Blob worker（否则 createPyodideWorkerFactory 在 live shell 被 CSP 拦）", () => {
  const serverSource = read("src/index.js");
  const start = serverSource.indexOf("var ASSET_CSP = [");
  assert.ok(start >= 0);
  const end = serverSource.indexOf("].join(\"; \")", start);
  const assetCsp = serverSource.slice(start, end);
  // OA-GAP-Q2: worker-src 在 blob: 之后追加了 webcontainer/stackblitz 域
  // （与 CONTAINER_CSP 同集），故只钉 blob: 起始、不再要求引号紧邻。
  assert.match(assetCsp, /"worker-src blob:/);
  assert.match(assetCsp, /'wasm-unsafe-eval'/);
});
