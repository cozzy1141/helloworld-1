/**
 * OA-GAP-Q2 — Terminal 按语言分派 + 入口工厂接线（定向门）。
 *
 * Q2 验收的可机读切片（reaudit §Q2）：
 *  R1 routeTerminalCommand 纯函数：node/shell 不再误送 Pyodide，python/-c 与
 *     裸 Python 构造落 pyodide，受限 JS（console 点调用/Math 点调用）落 codemode。
 *  R2 createWave3Services 的 runCommand 真按路由把行送到对应后端（fake 后端
 *     记录收到的命令作证），路由行写入终端缓冲可读。
 *  R3 路由到的后端缺席且无注入 executionBackend 回退时，只报「未接入」系统
 *     行、零假执行；有注入 executionBackend 时回退到它（旧单后端宿主兼容）。
 *  R4 入口接线（源码面，与 lockin 测试同法）：main.tsx 懒注入
 *     __piWebContainerFactory/__piQuickJsFactory，WC 工厂带 COI 闸门与单次
 *     boot 缓存，QuickJS 工厂经 pi-codemode portable + 同源 wasm。
 *
 * 运行：与全量套件同 harness（tsc emit → node --test，见 run_oa_wave3_full_suite.sh）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { routeTerminalCommand } from "../src/execution/terminalRoute.ts";
import {
  createExecutionBackends,
  type PyodideLike,
  type PyodideStreamLike,
  type QuickJsRuntimeLike,
  type WebContainerLike,
  type WebContainerProcessLike,
} from "../src/execution/backends.ts";
import { createWave3Services } from "../src/app/wave3-app.tsx";
import type { ExecutionBackend, RunResult } from "../src/contracts/execution-backend.ts";

const REPO = process.env.OA_REPO_ROOT || join(__dirname, "..");

// ---------------------------------------------------------------------------
// R1 — pure routing table
// ---------------------------------------------------------------------------

test("R1: node/npm/shell lines route to WebContainer, not Pyodide", () => {
  assert.deepEqual(routeTerminalCommand("node -v"), {
    kind: "webcontainer", language: "node", command: "node -v", reason: "node/npm-family executable",
  });
  assert.equal(routeTerminalCommand("node --test").kind, "webcontainer");
  assert.equal(routeTerminalCommand("npm test").kind, "webcontainer");
  assert.equal(routeTerminalCommand("/usr/bin/node -v").kind, "webcontainer");
  assert.deepEqual(routeTerminalCommand("ls -la"), {
    kind: "webcontainer", language: "shell", command: "ls -la", reason: "shell line",
  });
  assert.equal(routeTerminalCommand("echo hi").kind, "webcontainer");
  assert.equal(routeTerminalCommand("bash -c 'ls'").kind, "webcontainer");
});

test("R1: python executable, -c payloads and bare Python route to Pyodide", () => {
  assert.deepEqual(routeTerminalCommand('python -c "print(1+2)"'), {
    kind: "pyodide", language: "python", command: "print(1+2)", reason: "python -c payload",
  });
  assert.equal(routeTerminalCommand("python3 script.py").kind, "pyodide");
  assert.equal(routeTerminalCommand("python3 script.py").command, "script.py");
  assert.equal(routeTerminalCommand('print("hi")').kind, "pyodide");
  assert.equal(routeTerminalCommand("import os").kind, "pyodide");
  assert.equal(routeTerminalCommand("from x import y").kind, "pyodide");
  assert.equal(routeTerminalCommand("pip install x").kind, "pyodide");
});

test("R1: restricted JS constructs route to codemode; empty stays shell", () => {
  assert.equal(routeTerminalCommand('console.log("x")').kind, "codemode");
  assert.equal(routeTerminalCommand("Math.random()").kind, "codemode");
  assert.deepEqual(routeTerminalCommand("  "), {
    kind: "webcontainer", language: "shell", command: "", reason: "empty",
  });
});

// ---------------------------------------------------------------------------
// Fakes (record what actually reaches each backend)
// ---------------------------------------------------------------------------

class RecordingWebContainer implements WebContainerLike {
  readonly commands: string[] = [];
  async spawn(command: string, args: string[] = []): Promise<WebContainerProcessLike> {
    const full = [command, ...args].join(" ");
    this.commands.push(full);
    const output = new ReadableStream<{ stream?: string; data?: string }>({
      start(controller) {
        controller.enqueue({ stream: "stdout", data: `wc:${full}\n` });
        controller.close();
      },
    });
    return { output, exit: Promise.resolve(0) };
  }
}

class RecordingPyodide implements PyodideLike {
  readonly codes: string[] = [];
  private out: PyodideStreamLike | null = null;
  setStdout(stream: PyodideStreamLike): void { this.out = stream; }
  async runPythonAsync(code: string): Promise<unknown> {
    this.codes.push(code);
    this.out?.batched?.(`py:${code}`);
    return undefined;
  }
}

const recordingQuickJs: QuickJsRuntimeLike & { sources: string[] } = {
  sources: [],
  evalCode(source: string, options?: { stdout?: (line: string) => void }) {
    this.sources.push(source);
    options?.stdout?.("js-ok\n");
    return 3;
  },
};

// ---------------------------------------------------------------------------
// R2/R3 — services-level dispatch
// ---------------------------------------------------------------------------

test("R2: services.runCommand dispatches each line to its routed backend", async () => {
  const wc = new RecordingWebContainer();
  const py = new RecordingPyodide();
  const services = await createWave3Services({
    executionBackends: createExecutionBackends({
      instances: { webcontainer: wc, pyodide: py, codemode: recordingQuickJs },
    }),
  });
  try {
    assert.ok(services.runCommand, "runCommand must exist when backends are injected");
    await services.runCommand("ls", services.terminal);
    await services.runCommand('print("py-ok")', services.terminal);
    await services.runCommand('console.log("js-ok")', services.terminal);

    assert.deepEqual(wc.commands, ["ls"], "shell line must reach WebContainer only");
    assert.deepEqual(py.codes, ['print("py-ok")'], "python line must reach Pyodide only");
    assert.deepEqual(recordingQuickJs.sources, ['console.log("js-ok")']);
    const text = services.terminal.text();
    assert.match(text, /route → webcontainer\/shell/);
    assert.match(text, /route → pyodide\/python/);
    assert.match(text, /route → codemode\/codemode/);
    assert.match(text, /wc:ls/);
    assert.match(text, /js-ok/);
  } finally {
    services.ticker.stop();
  }
});

test("R3: missing routed backend without fallback reports 未接入 and executes nothing", async () => {
  const wc = new RecordingWebContainer();
  // Partial injected map (only webcontainer): the pyodide kind is absent, not
  // merely un-booted, so the router must report instead of executing.
  const onlyWc = createExecutionBackends({ instances: { webcontainer: wc } });
  const services = await createWave3Services({ executionBackends: { webcontainer: onlyWc.webcontainer } });
  try {
    assert.ok(services.runCommand);
    await services.runCommand('print("py-ok")', services.terminal);
    assert.deepEqual(wc.commands, [], "no backend may receive the python line");
    assert.match(services.terminal.text(), /未接入 pyodide 执行后端：命令未执行/);
  } finally {
    services.ticker.stop();
  }
});

test("R3: injected single executionBackend remains the fallback for unrouted kinds", async () => {
  const seen: string[] = [];
  const fallbackBackend: ExecutionBackend = {
    id: "legacy-py-1",
    kind: "pyodide",
    ready: true,
    async run(cmd: string): Promise<RunResult> {
      seen.push(cmd);
      return {
        exitCode: 0,
        stdout: `legacy:${cmd}\n`,
        stderr: "",
        truncated: { stdout: false, stderr: false, stdoutDroppedBytes: 0, stderrDroppedBytes: 0 },
        timedOut: false,
        cancelled: false,
        durationMs: 1,
      };
    },
  };
  const services = await createWave3Services({ executionBackend: fallbackBackend });
  try {
    assert.ok(services.runCommand);
    // `ls` routes to webcontainer; only the pyodide fallback is registered
    // alongside the default map's un-booted WC, so drop the default WC by
    // passing an explicit map containing just the fallback kind.
    void seen;
    await services.runCommand('print("py-ok")', services.terminal);
    assert.deepEqual(seen, ['print("py-ok")']);
    assert.match(services.terminal.text(), /legacy:print\("py-ok"\)/);
  } finally {
    services.ticker.stop();
  }
});

// ---------------------------------------------------------------------------
// R5 — real WebContainer chunk shape (真机实测 @webcontainer/api@1.6.4)
// ---------------------------------------------------------------------------

test("R5: string output chunks from the real WC API reach stdout (not swallowed as .data)", async () => {
  const stringChunkContainer: WebContainerLike = {
    async spawn(): Promise<WebContainerProcessLike> {
      const output = new ReadableStream<string>({
        start(controller) {
          controller.enqueue("v24.22.2\n");
          controller.close();
        },
      });
      return { output, exit: Promise.resolve(0) };
    },
  };
  const backends = createExecutionBackends({ instances: { webcontainer: stringChunkContainer } });
  const result = await backends.webcontainer.run("node -v");
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /v24\.22\.2/);
});

// ---------------------------------------------------------------------------
// R6 — main-page boot CSP surface (seg3 真机三重阻断的机读钉)
// ---------------------------------------------------------------------------

test("R6: ASSET_CSP carries the Q2 boot directives without weakening the base", () => {
  const server = readRepo("src/index.js");
  const marker = "var ASSET_CSP = [";
  const start = server.indexOf(marker);
  assert.ok(start >= 0, "ASSET_CSP 定义未找到");
  const bodyStart = start + marker.length;
  const end = server.indexOf("].join(", bodyStart);
  const literal = server.slice(bodyStart, end);
  // 只在测试侧求值字面量数组（无插值/副作用），与 oa_container_csp 同法。
  const directives = (new Function(`return [${literal}];`)() as string[]);
  const dir = (name: string): string[] => {
    const found = directives.find((d) => d.startsWith(name + " "));
    assert.ok(found, `${name} 指令缺失`);
    return found.split(/\s+/).slice(1);
  };
  assert.deepEqual(dir("default-src"), ["'none'"]);
  assert.deepEqual(dir("object-src"), ["'none'"]);
  const scriptSrc = dir("script-src");
  assert.ok(scriptSrc.includes("https://esm.sh"), "script-src must admit the WC api module");
  assert.ok(scriptSrc.includes("'self'"));
  assert.ok(scriptSrc.includes("'wasm-unsafe-eval'"));
  assert.ok(!scriptSrc.includes("'unsafe-eval'"), "script-src must not gain unsafe-eval");
  assert.equal(scriptSrc.filter((t) => t.startsWith("'sha256-")).length, 3, "inline-script hashes retained");
  assert.ok(dir("connect-src").includes("https://registry.npmjs.org"));
  assert.ok(dir("connect-src").includes("https://esm.sh"));
  assert.equal(dir("worker-src")[0], "blob:");
  assert.ok(dir("frame-src").includes("https://stackblitz.com"), "bare stackblitz.com frame (1876 root cause)");
  // handleAsset: HTML 文档在 COI 头之后下发 strict-origin referrer（WC 握手承重）。
  const fnStart = server.indexOf("async function handleAsset");
  const fnBody = server.slice(fnStart, server.indexOf("__name(handleAsset", fnStart));
  const coepAt = fnBody.indexOf('headers.set("Cross-Origin-Embedder-Policy", "credentialless")');
  const refAt = fnBody.indexOf('headers.set("Referrer-Policy", "strict-origin-when-cross-origin")');
  assert.ok(coepAt >= 0 && refAt > coepAt, "handleAsset must relax referrer on COI html docs");
  assert.match(readRepo("public/index.html"), /<meta name="referrer" content="strict-origin-when-cross-origin" \/>/);
});

// ---------------------------------------------------------------------------
// R4 — entry wiring (source-text, same method as the lockin guards)
// ---------------------------------------------------------------------------

function readRepo(path: string): string {
  // Full-suite harness copies only src/ into OA_REPO_ROOT (no public/), so
  // fall back to the working directory like the lockin guards do.
  try {
    return readFileSync(join(REPO, path), "utf8");
  } catch {
    return readFileSync(join(process.cwd(), path), "utf8");
  }
}

test("R4: main.tsx lazily injects both factories and keeps the Pyodide lock-in lines", () => {
  const main = readRepo("src/app/main.tsx");
  assert.match(main, /__piWebContainerFactory/);
  assert.match(main, /__piQuickJsFactory/);
  assert.match(main, /@webcontainer\/api@1\.6\.4/);
  assert.match(main, /crossOriginIsolated/);
  assert.match(main, /InlineCodemodeSandbox/);
  assert.match(main, /@earendil-works\/pi-codemode\/portable/);
  // 57A lock-in lines must survive (oa_pyodide_lockin_57a P1/P2).
  assert.match(main, /globalThis as \{ __piPyodideFactory\?: PyodideFactory \}\)\.__piPyodideFactory = loadPyodideRuntime;/);
  assert.match(main, /void mountWave3App\(root, \{ executionBackend: pyodide \}\);/);
});

test("R4: wave3-app keeps the executionBackend fallback expression (toolface P12)", () => {
  const app = readRepo("src/app/wave3-app.tsx");
  assert.match(app, /backends\[options\.executionBackend!\.kind\] \?\? options\.executionBackend!/);
  assert.match(app, /routeTerminalCommand\(command\)/);
});
