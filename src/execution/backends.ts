/**
 * Browser-only execution backends (OA-Wave7 · tool execution layer).
 *
 * Every implementation satisfies the frozen `ExecutionBackend` contract and
 * runs *inside the browser*: WebContainer (jsh + Node), Pyodide (Python WASM,
 * stdlib + micropip wasm wheels) and QuickJS/codemode (restricted JS). There is
 * deliberately no Cloudflare Sandbox / E2B / Daytona / server-side exec path:
 * closing the tab stops all execution.
 *
 * Runtimes are injected (or supplied through a host global) so the same source
 * can be exercised under Node with Node `vm` / fake WebContainer / fake Pyodide
 * sandboxes. No runtime dependency is imported at module load time.
 */

import type {
  ExecutionBackend,
  ExecutionBackendKind,
  RunOptions,
  RunResult,
  TruncationInfo,
} from "../contracts/execution-backend.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const NO_TRUNCATION: Readonly<TruncationInfo> = Object.freeze({
  stdout: false,
  stderr: false,
  stdoutDroppedBytes: 0,
  stderrDroppedBytes: 0,
});

const TIMEOUT_EXIT_CODE = 124;
const CANCEL_EXIT_CODE = 130;

export interface TailSlice {
  text: string;
  droppedBytes: number;
}

/**
 * Contract-mandated tail retention. Slicing is done on UTF-8 bytes and moves
 * the start forward to the next code-point boundary, so an emoji can never be
 * cut in half.
 */
export function keepTailUtf8(text: string, maxBytes?: number): TailSlice {
  if (maxBytes === undefined || !Number.isFinite(maxBytes) || maxBytes < 0) {
    return { text, droppedBytes: 0 };
  }
  const cap = Math.floor(maxBytes);
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= cap) return { text, droppedBytes: 0 };
  if (cap <= 0) return { text: "", droppedBytes: bytes.byteLength };
  let start = bytes.byteLength - cap;
  while (start > 0 && (bytes[start] & 0xc0) === 0x80) start++;
  return { text: decoder.decode(bytes.subarray(start)), droppedBytes: start };
}

interface OutputBuffer {
  stdout: string;
  stderr: string;
}

type RaceStatus = "ok" | "timeout" | "cancel" | "error";

interface RaceOutcome {
  status: RaceStatus;
  exitCode?: number;
  error?: unknown;
  stdout: string;
  stderr: string;
}

function outcomeSnapshot(buffer: OutputBuffer, extra: Partial<RaceOutcome> = {}): RaceOutcome {
  return { status: "ok", stdout: buffer.stdout, stderr: buffer.stderr, ...extra };
}

/**
 * Respect both `signal` and `timeoutMs`. Command failures resolve with a code;
 * only backend unavailability rejects. On cancel/timeout the exit code is null
 * and whatever was streamed so far is returned (also truncated to the cap).
 */
function raceRun(
  opts: RunOptions | undefined,
  buffer: OutputBuffer,
  work: (signal: AbortSignal) => Promise<number>,
): Promise<RaceOutcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const snap = (extra: Partial<RaceOutcome>): RaceOutcome => outcomeSnapshot(buffer, extra);

  const timeout = new Promise<RaceOutcome>((resolve) => {
    const limit = opts?.timeoutMs;
    if (limit === undefined || !Number.isFinite(limit) || limit < 0) return;
    timer = setTimeout(() => {
      controller.abort();
      resolve(snap({ status: "timeout" }));
    }, limit);
  });

  const cancelled = new Promise<RaceOutcome>((resolve) => {
    const signal = opts?.signal;
    if (!signal) return;
    if (signal.aborted) {
      resolve(snap({ status: "cancel" }));
      return;
    }
    onAbort = () => {
      controller.abort();
      resolve(snap({ status: "cancel" }));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  const done = work(controller.signal).then(
    (exitCode) => snap({ status: "ok", exitCode }),
    (error: unknown) => snap({ status: "error", error }),
  );

  return Promise.race([done, timeout, cancelled]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort && opts?.signal) opts.signal.removeEventListener("abort", onAbort);
  });
}

function resultFrom(
  outcome: RaceOutcome,
  opts: RunOptions | undefined,
  startedAt: number,
): RunResult {
  let exitCode: number | null = outcome.exitCode ?? null;
  let stderr = outcome.stderr;
  let timedOut = false;
  let cancelled = false;
  let terminationReason: RunResult["terminationReason"];
  switch (outcome.status) {
    case "timeout":
      timedOut = true;
      terminationReason = "timeout";
      exitCode = TIMEOUT_EXIT_CODE;
      break;
    case "cancel":
      cancelled = true;
      terminationReason = "cancelled";
      exitCode = CANCEL_EXIT_CODE;
      break;
    case "error": {
      exitCode = 1;
      const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      stderr = `${stderr}${stderr ? "\n" : ""}EIO: ${message}`;
      break;
    }
    default:
      break;
  }
  const stdout = keepTailUtf8(outcome.stdout, opts?.maxOutputBytes);
  const err = keepTailUtf8(stderr, opts?.maxOutputBytes);
  return {
    exitCode,
    stdout: stdout.text,
    stderr: err.text,
    truncated: {
      stdout: stdout.droppedBytes > 0,
      stderr: err.droppedBytes > 0,
      stdoutDroppedBytes: stdout.droppedBytes,
      stderrDroppedBytes: err.droppedBytes,
      ...((stdout.droppedBytes > 0 || err.droppedBytes > 0) ? { reason: "cap" as const } : {}),
    },
    timedOut,
    cancelled,
    ...(terminationReason ? { terminationReason } : {}),
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}

function immediateResult(
  stderr: string,
  exitCode: number,
  opts: RunOptions | undefined,
  startedAt: number,
): RunResult {
  return resultFrom(
    { status: "ok", exitCode, stdout: "", stderr, durationMs: 0 } as RaceOutcome,
    opts,
    startedAt,
  );
}

// ---------------------------------------------------------------------------
// WebContainer (browser Node via jsh)
// ---------------------------------------------------------------------------

export interface WebContainerProcessLike {
  // Real @webcontainer/api@1.6.4 yields plain string chunks on `output`;
  // the {stream,data} object shape is kept for injected fakes/hosts that
  // use it. consumeOutput accepts both (OA-GAP-Q2 真机实测：string chunk
  // 若按 .data 读会把 stdout 吞成空串）。
  output?: ReadableStream<string | { stream?: string; data?: string }>; 
  exit: Promise<number>;
  kill?: () => void;
  input?: { getWriter(): { write(chunk: string | Uint8Array): Promise<void>; releaseLock(): void } };
}

export interface WebContainerLike {
  spawn(
    command: string,
    args?: string[],
    options?: { cwd?: string; env?: Record<string, string> },
  ): Promise<WebContainerProcessLike>;
  fs?: {
    readFile(path: string, encoding?: "utf-8" | "utf8"): Promise<string | Uint8Array>;
    writeFile(path: string, data: string | Uint8Array): Promise<void>;
  };
}

export type WebContainerFactory = () => Promise<WebContainerLike>;

/** Minimal shell tokenizer. No eval, no host shell. */
export function shellSplit(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) current += command[++i];
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[++i];
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) out.push(current);
      current = "";
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (quote) throw new Error("unterminated quote in command");
  if (started) out.push(current);
  return out;
}

/** jsh is not a full bash and has no git/pip; say so instead of pretending. */
function webcontainerArgv(command: string): string[] | null {
  let argv = shellSplit(command);
  if (argv.length === 0) return null;
  if (argv[0] === "bash" || argv[0] === "sh" || argv[0] === "shell") {
    const flag = argv.indexOf("-c");
    if (flag < 0 || !argv[flag + 1]) return null;
    argv = shellSplit(argv[flag + 1]);
    if (argv.length === 0) return null;
  }
  const head = argv[0].replace(/^.*\//, "");
  if (/^(git|pip|pip3|apt|apt-get|brew|sudo)$/.test(head)) return null;
  return argv;
}

const WC_CAP_MESSAGE =
  "ECAP: WebContainer uses jsh (browser Node) with no real bash/git/pip. " +
  "Use Node/jsh-compatible commands, Python via Pyodide, or wasm wheels via micropip.";

export class WebContainerBackend implements ExecutionBackend {
  readonly id: string;
  readonly kind: ExecutionBackendKind = "webcontainer";
  private instance: WebContainerLike | null;
  private readonly factory: WebContainerFactory;
  private bootPromise: Promise<WebContainerLike> | null = null;

  constructor(options: { id?: string; instance?: WebContainerLike; factory?: WebContainerFactory } = {}) {
    this.id = options.id ?? "wc-main";
    this.instance = options.instance ?? null;
    this.factory = options.factory ?? defaultWebContainerFactory;
  }

  get ready(): boolean {
    return this.instance !== null;
  }

  async boot(): Promise<void> {
    if (this.instance) return;
    if (!this.bootPromise) {
      this.bootPromise = this.factory().then((instance) => {
        if (!instance || typeof instance.spawn !== "function") {
          throw new Error("WebContainer factory did not return a usable instance");
        }
        this.instance = instance;
        return instance;
      });
    }
    try {
      await this.bootPromise;
    } finally {
      this.bootPromise = null;
    }
  }

  async dispose(): Promise<void> {
    this.instance = null;
  }

  async run(cmd: string, opts?: RunOptions): Promise<RunResult> {
    const startedAt = Date.now();
    if (!this.ready) throw new Error("WebContainer backend is not booted; call boot() first");
    let argv: string[] | null;
    try {
      argv = webcontainerArgv(cmd);
    } catch (error) {
      return immediateResult(`EARGS: ${String((error as Error)?.message ?? error)}`, 2, opts, startedAt);
    }
    if (!argv) return immediateResult(WC_CAP_MESSAGE, 127, opts, startedAt);

    const instance = this.instance as WebContainerLike;
    const buffer: OutputBuffer = { stdout: "", stderr: "" };
    const outcome = await raceRun(opts, buffer, async (signal) => {
      const process = await instance.spawn(argv[0], argv.slice(1), {
        ...(opts?.cwd ? { cwd: opts.cwd } : {}),
        ...(opts?.env ? { env: { ...opts.env } } : {}),
      });
      if (opts?.stdin && process.input) {
        try {
          const writer = process.input.getWriter();
          await writer.write(opts.stdin);
          writer.releaseLock();
        } catch {
          // stdin is best effort: not every jsh process exposes input.
        }
      }
      const readerTask = process.output
        ? consumeOutput(process.output, buffer, signal)
        : Promise.resolve();
      const exitCode = await process.exit;
      await readerTask;
      return exitCode;
    });
    return resultFrom(outcome, opts, startedAt);
  }
}

async function consumeOutput(
  stream: ReadableStream<string | { stream?: string; data?: string }>,
  buffer: OutputBuffer,
  signal: AbortSignal,
): Promise<void> {
  const reader = stream.getReader();
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (typeof value === "string") {
        buffer.stdout += value;
      } else {
        const chunk = value?.data ?? "";
        if (value?.stream === "stderr") buffer.stderr += chunk;
        else buffer.stdout += chunk;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // reader may already be released by the host runtime
    }
  }
}

function defaultWebContainerFactory(): Promise<WebContainerLike> {
  const globalFactory = (
    globalThis as { __piWebContainerFactory?: WebContainerFactory }
  ).__piWebContainerFactory;
  if (!globalFactory) {
    return Promise.reject(
      new Error(
        "WebContainer runtime unavailable: inject a factory or set window.__piWebContainerFactory before boot()",
      ),
    );
  }
  return globalFactory();
}

// ---------------------------------------------------------------------------
// Pyodide (browser Python WASM: stdlib + micropip wasm wheels only)
// ---------------------------------------------------------------------------

export interface PyodideStreamLike {
  batched?(line: string): void;
  write?(line: string): void;
}

export interface PyodideLike {
  runPythonAsync(code: string): Promise<unknown>;
  setStdout?(stream: PyodideStreamLike): void;
  setStderr?(stream: PyodideStreamLike): void;
  loadPackagesFromImports?(code: string): Promise<void>;
}

export type PyodideFactory = () => Promise<PyodideLike>;

const PY_DENIED =
  /(?:^|[^\w.])(?:import\s+(?:subprocess|socket|multiprocessing|ctypes|pip)\b|from\s+(?:subprocess|socket|multiprocessing|ctypes)\s+import\b)|\bpip\s+install\b|\b(?:os|sys)\.system\s*\(/;

export class PyodideBackend implements ExecutionBackend {
  readonly id: string;
  readonly kind: ExecutionBackendKind = "pyodide";
  private instance: PyodideLike | null;
  private readonly factory: PyodideFactory;
  private bootPromise: Promise<PyodideLike> | null = null;

  constructor(options: { id?: string; instance?: PyodideLike; factory?: PyodideFactory } = {}) {
    this.id = options.id ?? "py-1";
    this.instance = options.instance ?? null;
    this.factory = options.factory ?? defaultPyodideFactory;
  }

  get ready(): boolean {
    return this.instance !== null;
  }

  async boot(): Promise<void> {
    if (this.instance) return;
    if (!this.bootPromise) {
      this.bootPromise = this.factory().then((instance) => {
        if (!instance || typeof instance.runPythonAsync !== "function") {
          throw new Error("Pyodide factory did not return a usable runtime");
        }
        this.instance = instance;
        return instance;
      });
    }
    try {
      await this.bootPromise;
    } finally {
      this.bootPromise = null;
    }
  }

  async dispose(): Promise<void> {
    this.instance = null;
  }

  async run(code: string, opts?: RunOptions): Promise<RunResult> {
    const startedAt = Date.now();
    if (!this.ready) throw new Error("Pyodide backend is not booted; call boot() first");
    if (PY_DENIED.test(code)) {
      return immediateResult(
        "ECAP: Python execution is stdlib + micropip WASM wheels only; native subprocess/socket/pip CLI are unavailable.",
        127,
        opts,
        startedAt,
      );
    }
    const py = this.instance as PyodideLike;
    const buffer: OutputBuffer = { stdout: "", stderr: "" };
    py.setStdout?.({ batched: (line) => { buffer.stdout += `${line}\n`; } });
    py.setStderr?.({ batched: (line) => { buffer.stderr += `${line}\n`; } });

    const outcome = await raceRun(opts, buffer, async () => {
      if (py.loadPackagesFromImports) await py.loadPackagesFromImports(code);
      const value = await py.runPythonAsync(code);
      if (value !== undefined && value !== null) buffer.stdout += `${String(value)}\n`;
      return 0;
    });
    return resultFrom(outcome, opts, startedAt);
  }
}

function defaultPyodideFactory(): Promise<PyodideLike> {
  const globalFactory = (globalThis as { __piPyodideFactory?: PyodideFactory }).__piPyodideFactory;
  if (!globalFactory) {
    return Promise.reject(new Error("Pyodide runtime unavailable: inject a factory or set window.__piPyodideFactory"));
  }
  return globalFactory();
}

// ---------------------------------------------------------------------------
// QuickJS / codemode (restricted JS evaluation)
// ---------------------------------------------------------------------------

export interface QuickJsEvalOptions {
  timeoutMs?: number;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export interface QuickJsRuntimeLike {
  evalCode(code: string, options?: QuickJsEvalOptions): Promise<unknown> | unknown;
}

export type QuickJsFactory = () => Promise<QuickJsRuntimeLike>;

const JS_DENIED = [
  /\bprocess\b/,
  /\brequire\s*\(/,
  /\bglobalThis\b/,
  /\bimport\s*\(/,
  /\beval\s*\(/,
  /\b(?:new\s+)?Function\s*\(/,
  /\bfetch\s*\(/,
  /\bXMLHttpRequest\b/,
  /\bWebAssembly\b/,
  /\bimportScripts\s*\(/,
  /\bDeno\b/,
  /\bwindow\b/,
];

/** Restricted codemode: pure computation only, no host or network capabilities. */
export function isRestrictedJs(code: string): boolean {
  return !JS_DENIED.some((pattern) => pattern.test(code));
}

const JS_CAP_MESSAGE =
  "ECAP: codemode evaluates restricted JavaScript (pure computation). " +
  "process/require/fetch/globalThis/eval/Function are unavailable; use WebContainer for Node and Pyodide for Python.";

export class QuickJsBackend implements ExecutionBackend {
  readonly id: string;
  readonly kind: ExecutionBackendKind = "codemode";
  private instance: QuickJsRuntimeLike | null;
  private readonly factory: QuickJsFactory;
  private bootPromise: Promise<QuickJsRuntimeLike> | null = null;

  constructor(options: { id?: string; instance?: QuickJsRuntimeLike; factory?: QuickJsFactory } = {}) {
    this.id = options.id ?? "codemode-1";
    this.instance = options.instance ?? null;
    this.factory = options.factory ?? defaultQuickJsFactory;
  }

  get ready(): boolean {
    return this.instance !== null;
  }

  async boot(): Promise<void> {
    if (this.instance) return;
    if (!this.bootPromise) {
      this.bootPromise = this.factory().then((instance) => {
        if (!instance || typeof instance.evalCode !== "function") {
          throw new Error("QuickJS factory did not return a usable runtime");
        }
        this.instance = instance;
        return instance;
      });
    }
    try {
      await this.bootPromise;
    } finally {
      this.bootPromise = null;
    }
  }

  async dispose(): Promise<void> {
    this.instance = null;
  }

  async run(code: string, opts?: RunOptions): Promise<RunResult> {
    const startedAt = Date.now();
    if (!this.ready) throw new Error("QuickJS backend is not booted; call boot() first");
    if (!isRestrictedJs(code)) return immediateResult(JS_CAP_MESSAGE, 127, opts, startedAt);

    const runtime = this.instance as QuickJsRuntimeLike;
    const buffer: OutputBuffer = { stdout: "", stderr: "" };
    const outcome = await raceRun(opts, buffer, async () => {
      const value = await runtime.evalCode(code, {
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        stdout: (line) => { buffer.stdout += line; },
        stderr: (line) => { buffer.stderr += line; },
      });
      if (value !== undefined && value !== null) buffer.stdout += `${String(value)}\n`;
      return 0;
    });
    return resultFrom(outcome, opts, startedAt);
  }
}

function defaultQuickJsFactory(): Promise<QuickJsRuntimeLike> {
  const globalFactory = (globalThis as { __piQuickJsFactory?: QuickJsFactory }).__piQuickJsFactory;
  if (!globalFactory) {
    return Promise.reject(new Error("QuickJS runtime unavailable: inject a factory or set window.__piQuickJsFactory"));
  }
  return globalFactory();
}

// ---------------------------------------------------------------------------
// noop (tests / capability probing; never executes anything)
// ---------------------------------------------------------------------------

export class NoopBackend implements ExecutionBackend {
  readonly id: string;
  readonly kind: ExecutionBackendKind = "noop";
  constructor(id = "noop-1") {
    this.id = id;
  }
  get ready(): boolean {
    return true;
  }
  async run(_cmd: string, opts?: RunOptions): Promise<RunResult> {
    return resultFrom(
      { status: "ok", exitCode: 0, stdout: "", stderr: "noop backend: no execution\n" },
      opts,
      Date.now(),
    );
  }
}

export interface BackendFactories {
  webcontainer?: WebContainerFactory;
  pyodide?: PyodideFactory;
  quickjs?: QuickJsFactory;
  /** Already-booted instances take precedence over factories. */
  instances?: Partial<Record<ExecutionBackendKind, WebContainerLike | PyodideLike | QuickJsRuntimeLike>>;
}

export type BackendMap = Record<ExecutionBackendKind, ExecutionBackend>;

/** Build the four kinds; boot() is left to the caller (lazy, browser-side). */
export function createExecutionBackends(options: BackendFactories = {}): BackendMap {
  const instances = options.instances ?? {};
  return {
    webcontainer: new WebContainerBackend({
      instance: instances.webcontainer as WebContainerLike | undefined,
      factory: options.webcontainer,
    }),
    pyodide: new PyodideBackend({
      instance: instances.pyodide as PyodideLike | undefined,
      factory: options.pyodide,
    }),
    codemode: new QuickJsBackend({
      instance: instances.codemode as QuickJsRuntimeLike | undefined,
      factory: options.quickjs,
    }),
    noop: new NoopBackend(),
  };
}
