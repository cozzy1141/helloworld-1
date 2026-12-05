/**
 * Pyodide-in-a-Worker execution backend (OA 工具面 python 接线，2026-12-03).
 *
 * Why a Worker: `RunOptions.timeoutMs` / `signal` must be *honoured* for Python.
 * `PyodideBackend` (backends.ts) runs `runPythonAsync` on the main thread, so a
 * CPU-bound Python program (`while True: pass`) blocks the event loop and the
 * cooperative `setTimeout` in `raceRun` can never fire — the call hangs for as
 * long as the program runs and the tab is frozen. A dedicated Worker gives the
 * only hard guarantee a browser can offer: terminate the thread, keep the
 * already-streamed output, respawn lazily. No server sandbox is involved.
 *
 * Semantics surfaced to the model (all machine-prefixed, all `isError` through
 * `toolLoop` because exitCode !== 0):
 *   - Python exception → full traceback verbatim on stderr, exitCode 1
 *   - package load failure (micropip / wasm wheel) → `EPKG: ...`, exitCode 1
 *   - hard timeout → timedOut=true, exitCode null, `ETIMEOUT: ...` on stderr
 *   - cancellation → cancelled=true, `ECANCEL: ...`
 *   - worker crash / boot failure → `EWORKER: ...`, exitCode 1
 *
 * Pure frontend: the worker loads `pyodide.mjs` from the *same-origin* proxy
 * (`/proxy/pyodide/<version>/full/`) that `/sandbox` already uses. Nothing is
 * bundled and no asset is added; the Cloudflare Worker keeps its proxy-only
 * role (no execution on the edge).
 */

import type {
  ExecutionBackend,
  ExecutionBackendKind,
  RunOptions,
  RunResult,
} from "../contracts/execution-backend.ts";
import { keepTailUtf8 } from "./backends.ts";

const encoder = new TextEncoder();

/** Same supply chain as the live shell / `/sandbox` (no version bump). */
export const DEFAULT_PYODIDE_INDEX = "/proxy/pyodide/v314.0.7/full/";

/** Tool-surface default: a Python cell that runs longer than this is killed. */
export const DEFAULT_PYODIDE_TIMEOUT_MS = 30_000;
export const DEFAULT_PYODIDE_BOOT_TIMEOUT_MS = 120_000;

/** Per-stream safety cap while streaming (truncation is applied on the tail). */
const STREAM_CAP_BYTES = 256 * 1024;

/**
 * Worker bootstrap. Kept as a *function* (not a template string) so the exact
 * same code can be unit-tested under Node with a fake `self` — the emitted JS
 * is what runs in the browser. It must stay dependency-free (worker global
 * scope: no imports available).
 */
export function pyodideWorkerMain(): void {
  type WorkerMessage =
    | { type: "boot"; indexURL?: string; moduleURL?: string }
    | { type: "exec"; id: string; code: string; packages?: string[] }
    | { type: "flush" };

  // Mounted to IDBFS so writes survive a page reload. Kept inline (not a
  // module constant) because this function is serialized with `toString()`
  // into a Blob Worker, where module scope does not exist.
  const PERSISTED_MOUNTS = ["/tmp", "/home/pyodide"];

  const scope = self as unknown as {
    onmessage: ((event: { data?: unknown }) => void) | null;
    postMessage: (message: unknown) => void;
  };

  let runtime: {
    runPythonAsync(code: string): Promise<unknown>;
    loadPackagesFromImports?(code: string): Promise<void>;
    setStdout?(stream: { batched?(line: string): void }): void;
    setStderr?(stream: { batched?(line: string): void }): void;
    FS?: {
      mkdir(path: string): void;
      mount(filesystem: unknown, options: Record<string, never>, path: string): void;
      syncfs(populate: boolean, callback: (error?: unknown) => void): void;
      filesystems?: { IDBFS?: unknown };
    };
  } | null = null;

  const syncFilesystem = (populate: boolean): Promise<void> =>
    new Promise((resolve, reject) => {
      const fs = runtime?.FS;
      if (!fs) {
        reject(new Error("Pyodide filesystem is unavailable"));
        return;
      }
      fs.syncfs(populate, (error) => (error ? reject(error) : resolve()));
    });

  const post = (message: unknown): void => {
    try {
      scope.postMessage(message);
    } catch {
      // the host may have terminated us mid-post; nothing sensible to do
    }
  };

  const describe = (error: unknown): string =>
    String((error as { message?: unknown })?.message ?? error);

  scope.onmessage = (event: { data?: unknown }): void => {
    const data = (event?.data ?? {}) as WorkerMessage;
    if (data.type === "boot") {
      // A Blob Worker's base URL is `blob:...`, so a root-relative specifier
      // ("/proxy/pyodide/...") cannot be resolved by `import()`. Resolve against
      // the worker's origin; leave absolute URLs (http:, data:) untouched.
      const origin = String((self as unknown as { location?: { origin?: string } }).location?.origin ?? "");
      const absolute = (value: string): string =>
        value && origin && !/^[a-z][a-z0-9+.-]*:/i.test(value) ? `${origin}${value}` : value;
      const indexURL = absolute(String(data.indexURL ?? ""));
      const moduleURL = data.moduleURL ? String(data.moduleURL) : absolute(`${String(data.indexURL ?? "")}pyodide.mjs`);
      void (async () => {
        try {
          const mod = (await import(/* @vite-ignore */ moduleURL)) as {
            loadPyodide?: (options: { indexURL: string }) => Promise<unknown>;
          };
          if (typeof mod.loadPyodide !== "function") {
            throw new Error("pyodide.mjs did not export loadPyodide");
          }
          runtime = (await mod.loadPyodide({ indexURL })) as typeof runtime;
          const fs = runtime?.FS;
          const idbfs = fs?.filesystems?.IDBFS;
          if (!fs || !idbfs) throw new Error("Pyodide IDBFS is unavailable");
          // Persist every directory a user naturally writes into. `/tmp` was the
          // only mount before, but Python's HOME and default CWD is
          // `/home/pyodide` — so `open('f','w')`, `~/f` and `/home/pyodide/f`
          // landed on MEMFS and vanished on reload (3257 FAIL). Each mount is a
          // separate IDBFS rooted at its mountpoint, so both survive refresh.
          for (const path of PERSISTED_MOUNTS) {
            try {
              fs.mkdir(path);
            } catch {
              // Pyodide commonly creates /tmp and /home/pyodide during startup.
            }
            fs.mount(idbfs, {}, path);
          }
          await syncFilesystem(true);
          post({ type: "ready" });
        } catch (error) {
          post({ type: "crash", message: `pyodide worker boot failed: ${describe(error)}` });
        }
      })();
      return;
    }
    if (data.type === "flush") {
      void syncFilesystem(false).catch(() => undefined);
      return;
    }
    if (data.type === "exec") {
      const id = String(data.id ?? "");
      void (async () => {
        if (!runtime) {
          post({ type: "crash", id, message: "pyodide worker is not booted" });
          return;
        }
        const active = runtime;
        const out = (line: string): void => post({ type: "stdout", id, text: `${String(line)}\n` });
        const err = (line: string): void => post({ type: "stderr", id, text: `${String(line)}\n` });
        try {
          active.setStdout?.({ batched: out });
          active.setStderr?.({ batched: err });
        } catch {
          // stream hooks are optional on older runtimes
        }
        let result: Record<string, unknown>;
        try {
          if (typeof active.loadPackagesFromImports === "function") {
            try {
              await active.loadPackagesFromImports(data.code);
            } catch (pkgError) {
              result = {
                type: "pkgerror",
                id,
                packages: Array.isArray(data.packages) ? data.packages : [],
                message: describe(pkgError),
              };
              try {
                await syncFilesystem(false);
              } catch (error) {
                err(`IDBFS sync failed: ${describe(error)}`);
              }
              post(result);
              return;
            }
          }
          const value = await active.runPythonAsync(data.code);
          if (value !== undefined && value !== null) out(String(value));
          result = { type: "done", id };
        } catch (error) {
          const name = String((error as { name?: unknown }).name ?? "PythonError");
          const message = describe(error);
          result = { type: "pyerror", id, name, message, traceback: message };
        }
        try {
          await syncFilesystem(false);
        } catch (error) {
          err(`IDBFS sync failed: ${describe(error)}`);
        }
        post(result);
      })();
    }
  };
}

/**
 * Serialized bootstrap, ready for `new Blob([...])`.
 *
 * `__rewriteRelativeImportExtension` is prepended because the repo compiles with
 * `--rewriteRelativeImportExtensions`: tsc rewrites *dynamic* imports to
 * `import(__rewriteRelativeImportExtension(url))` and emits that helper at module
 * scope. This string is evaluated in a Worker global scope where that module
 * scope does not exist, so a pass-through shim is required. Bundlers (vite /
 * esbuild) do not emit the helper at all, which makes the shim a no-op there.
 */
export function pyodideWorkerSource(): string {
  return [
    "var __rewriteRelativeImportExtension = (path) => path;",
    `(${pyodideWorkerMain.toString()})();`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Worker transport
// ---------------------------------------------------------------------------

export interface PyodideWorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  addEventListener(type: "message" | "error", listener: (event: unknown) => void): void;
  removeEventListener(type: "message" | "error", listener: (event: unknown) => void): void;
}

export type PyodideWorkerFactory = () => PyodideWorkerLike | Promise<PyodideWorkerLike>;

/**
 * Browser default: a module Worker built from a Blob URL. The blob URL is
 * created once and never revoked (the backend may respawn after a hard kill,
 * and revoking would break the respawn). Requires `worker-src blob:` in the
 * live-shell CSP — see `ASSET_CSP` in src/index.js.
 */
export function createPyodideWorkerFactory(): PyodideWorkerFactory {
  let url: string | null = null;
  return () => {
    const WorkerCtor = (globalThis as { Worker?: typeof Worker }).Worker;
    const BlobCtor = (globalThis as { Blob?: typeof Blob }).Blob;
    const URLCtor = (globalThis as { URL?: typeof URL }).URL;
    if (typeof WorkerCtor !== "function" || typeof BlobCtor !== "function" || !URLCtor) {
      throw new Error("Pyodide worker unavailable: this host has no Worker/Blob/URL");
    }
    if (!url) url = URLCtor.createObjectURL(new BlobCtor([pyodideWorkerSource()], { type: "text/javascript" }));
    return new WorkerCtor(url, { type: "module" });
  };
}

/** Pull the top-level module names out of a snippet (best effort, for `EPKG`). */
export function importedModules(code: string): string[] {
  const found = new Set<string>();
  const pattern = /^[ \t]*(?:from[ \t]+|import[ \t]+)([A-Za-z_][\w.]*)/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(code)) !== null) found.add(match[1].split(".")[0]);
  return [...found];
}

interface ExecOutcome {
  status: "ok" | "pyerror" | "pkgerror" | "timeout" | "cancel" | "crash";
  exitCode: number | null;
  errorName?: string;
  message?: string;
  traceback?: string;
  packages?: string[];
}

interface StreamBuffer {
  text: string;
  dropped: number;
}

class TailBuffer {
  private readonly cap: number;
  readonly buffer: StreamBuffer = { text: "", dropped: 0 };

  constructor(cap: number) {
    this.cap = Math.max(1, Math.floor(cap));
  }

  push(chunk: string): void {
    if (!chunk) return;
    this.buffer.text += chunk;
    if (encoder.encode(this.buffer.text).byteLength <= this.cap) return;
    const tail = keepTailUtf8(this.buffer.text, this.cap);
    this.buffer.dropped += tail.droppedBytes;
    this.buffer.text = tail.text;
  }
}

export interface PyodideWorkerBackendOptions {
  id?: string;
  factory?: PyodideWorkerFactory;
  /** Base URL that ends with `/full/`; the worker imports `<indexURL>pyodide.mjs`. */
  indexURL?: string;
  /** Override the module URL entirely (tests use a data: URL). */
  moduleURL?: string;
  defaultTimeoutMs?: number;
  bootTimeoutMs?: number;
}

/**
 * `ExecutionBackend` whose Python runs inside a Worker. One instance per
 * session; after a hard kill the worker is re-created lazily on the next call.
 */
export class PyodideWorkerBackend implements ExecutionBackend {
  readonly id: string;
  readonly kind: ExecutionBackendKind = "pyodide";
  private readonly factory: PyodideWorkerFactory;
  private readonly indexURL: string;
  private readonly moduleURL: string | undefined;
  private readonly defaultTimeoutMs: number;
  private readonly bootTimeoutMs: number;
  private worker: PyodideWorkerLike | null = null;
  private booting: Promise<void> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private execSeq = 0;

  constructor(options: PyodideWorkerBackendOptions = {}) {
    this.id = options.id ?? "py-worker-1";
    this.factory = options.factory ?? defaultPyodideWorkerFactory;
    this.indexURL = options.indexURL ?? globalPyodideIndex();
    this.moduleURL = options.moduleURL;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_PYODIDE_TIMEOUT_MS;
    this.bootTimeoutMs = options.bootTimeoutMs ?? DEFAULT_PYODIDE_BOOT_TIMEOUT_MS;
  }

  get ready(): boolean {
    return this.worker !== null;
  }

  async boot(): Promise<void> {
    if (this.worker) return;
    if (!this.booting) {
      this.booting = (async () => {
        const worker = await this.factory();
        if (!worker || typeof worker.postMessage !== "function") {
          throw new Error("Pyodide worker factory did not return a usable Worker");
        }
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const cleanup = (): void => {
            if (timer !== undefined) clearTimeout(timer);
            worker.removeEventListener("message", onMessage);
            worker.removeEventListener("error", onError);
          };
          const finish = (error?: Error): void => {
            if (settled) return;
            settled = true;
            cleanup();
            if (error) reject(error);
            else resolve();
          };
          const onMessage = (event: unknown): void => {
            const data = ((event as { data?: { type?: string; message?: string } })?.data ?? {});
            if (data.type === "ready") finish();
            else if (data.type === "crash") finish(new Error(String(data.message ?? "pyodide worker crashed during boot")));
          };
          const onError = (event: unknown): void => {
            finish(new Error(`pyodide worker error: ${String((event as { message?: string })?.message ?? "unknown")}`));
          };
          const timer = setTimeout(() => {
            try {
              worker.terminate();
            } catch {
              // already gone
            }
            finish(new Error(`Pyodide worker did not become ready within ${this.bootTimeoutMs}ms`));
          }, this.bootTimeoutMs);
          worker.addEventListener("message", onMessage);
          worker.addEventListener("error", onError);
          worker.postMessage({
            type: "boot",
            indexURL: this.indexURL,
            ...(this.moduleURL ? { moduleURL: this.moduleURL } : {}),
          });
        });
        this.worker = worker;
      })();
    }
    try {
      await this.booting;
    } finally {
      this.booting = null;
    }
  }

  async dispose(): Promise<void> {
    this.kill();
  }

  private kill(): void {
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    try {
      worker.terminate();
    } catch {
      // terminating an already-dead worker is not an error
    }
  }

  async run(code: string, opts?: RunOptions): Promise<RunResult> {
    const startedAt = Date.now();
    if (!this.ready) throw new Error("Pyodide worker backend is not booted; call boot() first");
    const limit = opts?.timeoutMs === undefined ? this.defaultTimeoutMs : opts.timeoutMs;
    const stdout = new TailBuffer(STREAM_CAP_BYTES);
    const stderr = new TailBuffer(STREAM_CAP_BYTES);
    const id = `py-${++this.execSeq}`;

    // One exec at a time: the worker is a single Python runtime.
    const runOnce = (): Promise<ExecOutcome> => this.execOnce(id, code, opts, stdout, stderr, limit);
    const queued = this.chain.then(runOnce, runOnce);
    this.chain = queued.catch(() => undefined);
    const outcome = await queued;
    return this.toResult(outcome, opts, stdout, stderr, startedAt);
  }

  private execOnce(
    id: string,
    code: string,
    opts: RunOptions | undefined,
    stdout: TailBuffer,
    stderr: TailBuffer,
    limit: number | undefined,
  ): Promise<ExecOutcome> {
    const worker = this.worker;
    if (!worker) {
      return Promise.resolve({ status: "crash", exitCode: 1, message: "pyodide worker is not booted" });
    }
    return new Promise<ExecOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      const hardKill = (): void => {
        // Ask the worker to flush any queued filesystem changes before killing
        // it. A CPU-bound Python frame may not service this message in time.
        try {
          worker.postMessage({ type: "flush" });
        } catch {
          // Worker may already be gone.
        }
        // A CPU-bound Python frame cannot be interrupted cooperatively; the
        // only honest browser-side guarantee is to kill the thread.
        this.kill();
      };

      const finish = (outcome: ExecOutcome): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
        if (onAbort && opts?.signal) opts.signal.removeEventListener("abort", onAbort);
        if (outcome.status !== "ok" && outcome.status !== "pyerror" && outcome.status !== "pkgerror") hardKill();
        resolve(outcome);
      };

      const onMessage = (event: unknown): void => {
        const data = ((event as { data?: Record<string, unknown> })?.data ?? {}) as {
          type?: string;
          id?: string;
          text?: string;
          name?: string;
          message?: string;
          traceback?: string;
          packages?: string[];
        };
        if (data.id !== undefined && data.id !== id) return;
        switch (data.type) {
          case "stdout":
            stdout.push(String(data.text ?? ""));
            return;
          case "stderr":
            stderr.push(String(data.text ?? ""));
            return;
          case "done":
            finish({ status: "ok", exitCode: 0 });
            return;
          case "pyerror":
            finish({
              status: "pyerror",
              exitCode: 1,
              errorName: String(data.name ?? "PythonError"),
              message: String(data.message ?? ""),
              traceback: String(data.traceback ?? data.message ?? ""),
            });
            return;
          case "pkgerror":
            finish({
              status: "pkgerror",
              exitCode: 1,
              message: String(data.message ?? ""),
              packages: Array.isArray(data.packages) ? data.packages : [],
            });
            return;
          case "crash":
            finish({ status: "crash", exitCode: 1, message: String(data.message ?? "pyodide worker crashed") });
            return;
          default:
            return;
        }
      };

      const onError = (event: unknown): void => {
        finish({
          status: "crash",
          exitCode: 1,
          message: `pyodide worker error: ${String((event as { message?: string })?.message ?? "unknown")}`,
        });
      };

      if (limit !== undefined && Number.isFinite(limit) && limit >= 0) {
        timer = setTimeout(() => {
          stderr.push(
            `\nETIMEOUT: python execution exceeded ${limit}ms and the Pyodide worker was terminated ` +
              `(browser-side hard kill; partial output above is kept). The runtime is re-created on the next call.\n`,
          );
          finish({ status: "timeout", exitCode: null });
        }, limit);
      }

      const signal = opts?.signal;
      if (signal) {
        onAbort = () => {
          stderr.push("\nECANCEL: python execution cancelled; the Pyodide worker was terminated.\n");
          finish({ status: "cancel", exitCode: null });
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      worker.addEventListener("message", onMessage);
      worker.addEventListener("error", onError);
      worker.postMessage({ type: "exec", id, code, packages: importedModules(code) });
    });
  }

  private toResult(
    outcome: ExecOutcome,
    opts: RunOptions | undefined,
    stdout: TailBuffer,
    stderr: TailBuffer,
    startedAt: number,
  ): RunResult {
    let exitCode = outcome.exitCode;
    let timedOut = false;
    let cancelled = false;
    let terminationReason: RunResult["terminationReason"];
    switch (outcome.status) {
      case "timeout":
        timedOut = true;
        terminationReason = "timeout";
        exitCode = 124;
        break;
      case "cancel":
        cancelled = true;
        terminationReason = "cancelled";
        exitCode = 130;
        break;
      case "pyerror":
        stderr.push(`${outcome.traceback || `${outcome.errorName ?? "PythonError"}: ${outcome.message ?? ""}`}`);
        if (!String(outcome.traceback ?? "").endsWith("\n")) stderr.push("\n");
        break;
      case "pkgerror": {
        const names = outcome.packages?.length ? ` [${outcome.packages.join(", ")}]` : "";
        stderr.push(`EPKG: python package load failed${names}: ${outcome.message ?? "unknown error"}\n`);
        break;
      }
      case "crash":
        stderr.push(`EWORKER: ${outcome.message ?? "pyodide worker crashed"}\n`);
        break;
      default:
        break;
    }
    const outTail = keepTailUtf8(stdout.buffer.text, opts?.maxOutputBytes);
    const errTail = keepTailUtf8(stderr.buffer.text, opts?.maxOutputBytes);
    const outDropped = stdout.buffer.dropped + outTail.droppedBytes;
    const errDropped = stderr.buffer.dropped + errTail.droppedBytes;
    return {
      exitCode,
      stdout: outTail.text,
      stderr: errTail.text,
      truncated: {
        stdout: outDropped > 0,
        stderr: errDropped > 0,
        stdoutDroppedBytes: outDropped,
        stderrDroppedBytes: errDropped,
        ...((stdout.buffer.dropped > 0 || stderr.buffer.dropped > 0)
          ? { reason: "backend" as const }
          : (outDropped > 0 || errDropped > 0) ? { reason: "cap" as const } : {}),
      },
      timedOut,
      cancelled,
      ...(terminationReason ? { terminationReason } : {}),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
}

function globalPyodideIndex(): string {
  const value = (globalThis as { __piPyodideIndexURL?: unknown }).__piPyodideIndexURL;
  return typeof value === "string" && value ? value : DEFAULT_PYODIDE_INDEX;
}

function defaultPyodideWorkerFactory(): PyodideWorkerLike {
  const injected = (globalThis as { __piPyodideWorkerFactory?: PyodideWorkerFactory }).__piPyodideWorkerFactory;
  if (!injected) {
    throw new Error(
      "Pyodide worker unavailable: inject a factory or set window.__piPyodideWorkerFactory before boot()",
    );
  }
  const worker = injected();
  return worker as PyodideWorkerLike;
}

export function createPyodideWorkerBackend(
  options: PyodideWorkerBackendOptions = {},
): PyodideWorkerBackend {
  return new PyodideWorkerBackend(options);
}
