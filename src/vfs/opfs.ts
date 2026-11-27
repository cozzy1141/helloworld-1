/**
 * OPFS root + single-writer plumbing (blueprint Phase 5).
 *
 * Invariants
 *   - ONE dedicated Worker owns every `FileSystemSyncAccessHandle`; the main
 *     thread never opens a sync handle.
 *   - Every mutation goes through one `AsyncQueue` in `OpfsBackend`, so writes,
 *     mkdir and rm cannot interleave even when callers fire them concurrently.
 *   - Each write is flushed (`handle.flush()`) before the promise resolves.
 *     There is no write-behind window; a reload right after `await write()`
 *     sees the bytes.
 *
 * Fallbacks
 *   - No Worker (Node tests, old browsers): main-thread async File System
 *     Access API (`createWritable`), still behind the same queue. Tests inject
 *     fake directory handles through `createMainThreadOps`.
 *
 * OPFS has no symlinks and no portable directory mtimes; `OpfsBackend`
 * reports `supportsSymlinks = false` and keeps directory mtimes in memory.
 */

import type { MkdirOptions, RmOptions, VfsStat, WriteOptions } from "../contracts/vfs.ts";
import { MonotonicClock, VfsError, makeStat, type VfsBackend } from "./vfs.ts";

// ---------------------------------------------------------------------------
// Serial queue
// ---------------------------------------------------------------------------

/** FIFO async mutex. Tracks peak concurrency so tests can assert "one writer". */
export class AsyncQueue {
  private chain: Promise<unknown> = Promise.resolve();
  private active = 0;
  private peak = 0;

  run<T>(op: () => Promise<T>): Promise<T> {
    const execute = async (): Promise<T> => {
      this.active++;
      this.peak = Math.max(this.peak, this.active);
      try {
        return await op();
      } finally {
        this.active--;
      }
    };
    const run = this.chain.then(execute, execute);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  idle(): Promise<void> {
    return this.chain.then(
      () => undefined,
      () => undefined,
    );
  }

  get activeCount(): number {
    return this.active;
  }

  get peakActive(): number {
    return this.peak;
  }

  resetPeak(): void {
    this.peak = this.active;
  }
}

// ---------------------------------------------------------------------------
// Structural OPFS types (keeps the module testable with fakes)
// ---------------------------------------------------------------------------

export interface OpfsFileLike {
  size: number;
  lastModified: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface OpfsWritableLike {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export interface SyncAccessHandleLike {
  read(buffer: Uint8Array, options?: { at?: number }): number | Promise<number>;
  write(data: Uint8Array, options?: { at?: number }): number | Promise<number>;
  getSize(): number | Promise<number>;
  truncate(size: number): void | Promise<void>;
  flush(): void | Promise<void>;
  close(): void | Promise<void>;
}

export interface OpfsFileHandleLike {
  readonly kind?: string;
  getFile(): Promise<OpfsFileLike>;
  createWritable?(options?: { keepExistingData?: boolean }): Promise<OpfsWritableLike>;
  createSyncAccessHandle?(): Promise<SyncAccessHandleLike>;
}

export interface OpfsDirHandleLike {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  entries?(): AsyncIterable<[string, OpfsFileHandleLike | OpfsDirHandleLike]>;
  keys?(): AsyncIterable<string>;
}

export interface OpfsOps {
  read(path: string): Promise<Uint8Array>;
  write(path: string, data: Uint8Array, opts?: WriteOptions): Promise<void>;
  mkdir(path: string, opts?: MkdirOptions): Promise<void>;
  rm(path: string, opts?: RmOptions): Promise<void>;
  stat(path: string): Promise<VfsStat>;
  list(path: string): Promise<VfsStat[]>;
  exists(path: string): Promise<boolean>;
  sync(): Promise<void>;
  close?(): Promise<void>;
}

export function opfsSupported(
  nav: { storage?: { getDirectory?: unknown } } | undefined = (globalThis as any).navigator,
): boolean {
  return Boolean(nav && nav.storage && typeof nav.storage.getDirectory === "function");
}

export async function getOpfsRoot(): Promise<OpfsDirHandleLike> {
  const nav = (globalThis as any).navigator;
  if (!nav?.storage?.getDirectory) throw new VfsError("ENOTSUP", "OPFS is not available");
  return (await nav.storage.getDirectory()) as OpfsDirHandleLike;
}

// ---------------------------------------------------------------------------
// Worker-owned sync access handles
// ---------------------------------------------------------------------------

const WORKER_SOURCE = `(${opfsWorkerMain.toString()})()`;

/** Exposed for diagnostics/tests: the source runs only inside a Worker. */
export const OPFS_WORKER_SOURCE = WORKER_SOURCE;

/**
 * Dedicated worker body. Stringified at runtime; keep it self-contained.
 * All paths are OPFS-relative (leading slash stripped), so `/workspace/a` maps
 * to `<opfs-root>/workspace/a`.
 */
function opfsWorkerMain(): void {
  const ctx: any = self;
  const handles = new Map<string, any>();
  const dirMtimes = new Map<string, number>();
  let rootPromise: Promise<any> | null = null;

  const err = (code: string, message: string): Error => {
    const error: any = new Error(message);
    error.code = code;
    return error;
  };
  const root = (): Promise<any> => (rootPromise ??= ctx.navigator.storage.getDirectory());
  const segs = (path: string): string[] => String(path).split("/").filter(Boolean);
  const normalize = (path: string): string => "/" + segs(path).join("/");

  async function getDir(path: string, create: boolean): Promise<any> {
    let dir = await root();
    for (const seg of segs(path)) {
      try {
        dir = await dir.getDirectoryHandle(seg, { create });
      } catch (error: any) {
        if (!create) throw err("ENOENT", "no such directory: " + path);
        throw error;
      }
    }
    return dir;
  }

  function split(path: string): { parent: string; name: string } {
    const parts = segs(path);
    if (!parts.length) throw err("EINVAL", "cannot operate on OPFS root");
    const name = parts.pop() as string;
    return { parent: "/" + parts.join("/"), name };
  }

  async function lookup(path: string): Promise<{ kind: "file" | "directory"; handle: any }> {
    const normalized = normalize(path);
    if (normalized === "/") return { kind: "directory", handle: await root() };
    const { parent, name } = split(normalized);
    const dir = await getDir(parent, false);
    try {
      const dirHandle = await dir.getDirectoryHandle(name);
      return { kind: "directory", handle: dirHandle };
    } catch (error: any) {
      if (error && error.code === "ENOENT") throw error;
    }
    try {
      const fileHandle = await dir.getFileHandle(name);
      return { kind: "file", handle: fileHandle };
    } catch {
      throw err("ENOENT", "no such file or directory: " + normalized);
    }
  }

  async function openHandle(path: string, createParents: boolean, createFile: boolean): Promise<any> {
    const normalized = normalize(path);
    const existing = handles.get(normalized);
    if (existing) return existing;
    const { parent, name } = split(normalized);
    const dir = await getDir(parent, createParents);
    let fileHandle;
    try {
      fileHandle = await dir.getFileHandle(name, { create: createFile });
    } catch (error) {
      throw err("ENOENT", "cannot open file: " + normalized);
    }
    const handle = await fileHandle.createSyncAccessHandle();
    handles.set(normalized, handle);
    return handle;
  }

  async function maybe(value: any): Promise<any> {
    return value && typeof value.then === "function" ? await value : value;
  }

  async function statOf(path: string): Promise<any> {
    const normalized = normalize(path);
    const found = await lookup(normalized);
    if (found.kind === "directory") {
      return {
        path: normalized,
        type: "directory",
        size: 0,
        mtimeMs: dirMtimes.get(normalized) ?? Date.now(),
      };
    }
    const open = handles.get(normalized);
    if (open) {
      return {
        path: normalized,
        type: "file",
        size: await maybe(open.getSize()),
        mtimeMs: Date.now(),
      };
    }
    const file = await found.handle.getFile();
    return { path: normalized, type: "file", size: file.size, mtimeMs: file.lastModified };
  }

  async function readFile(path: string): Promise<ArrayBuffer> {
    const normalized = normalize(path);
    const handle = await openHandle(normalized, false, false);
    const size = await maybe(handle.getSize());
    const buffer = new Uint8Array(size);
    await maybe(handle.read(buffer, { at: 0 }));
    return buffer.buffer;
  }

  async function writeFile(path: string, bytes: Uint8Array, append: boolean, createParents: boolean): Promise<void> {
    const normalized = normalize(path);
    const handle = await openHandle(normalized, createParents, true);
    if (!append) await maybe(handle.truncate(0));
    const offset = append ? await maybe(handle.getSize()) : 0;
    await maybe(handle.write(bytes, { at: offset }));
    await maybe(handle.flush());
    dirMtimes.set(split(normalized).parent, Date.now());
  }

  async function mkdir(path: string, recursive: boolean): Promise<void> {
    const normalized = normalize(path);
    if (normalized === "/") return;
    try {
      await getDir(normalized, true);
    } catch (error: any) {
      if (!recursive) throw error;
    }
    dirMtimes.set(normalized, Date.now());
  }

  async function closeUnder(path: string): Promise<void> {
    const prefix = normalize(path) + "/";
    for (const [key, handle] of [...handles.entries()]) {
      if (key === normalize(path) || key.startsWith(prefix)) {
        try {
          await maybe(handle.close());
        } catch {
          // already gone
        }
        handles.delete(key);
      }
    }
  }

  async function remove(path: string, recursive: boolean, force: boolean): Promise<void> {
    const normalized = normalize(path);
    if (normalized === "/") throw err("EACCES", "cannot remove OPFS root");
    let found;
    try {
      found = await lookup(normalized);
    } catch (error) {
      if (force) return;
      throw error;
    }
    if (found.kind === "directory" && !recursive) {
      try {
        const entries = found.handle.entries ? found.handle.entries() : found.handle.keys();
        for await (const entry of entries) {
          void entry;
          throw err("ENOTEMPTY", "directory not empty: " + normalized);
        }
      } catch (error: any) {
        if (error?.code === "ENOTEMPTY") throw error;
      }
    }
    await closeUnder(normalized);
    const { parent, name } = split(normalized);
    const dir = await getDir(parent, false);
    await dir.removeEntry(name, { recursive: true });
    dirMtimes.set(parent, Date.now());
  }

  async function listDir(path: string): Promise<any[]> {
    const normalized = normalize(path);
    const found = await lookup(normalized);
    if (found.kind !== "directory") throw err("ENOTDIR", "not a directory: " + normalized);
    const out: any[] = [];
    if (found.handle.entries) {
      for await (const [name, child] of found.handle.entries()) {
        const childPath = normalized === "/" ? "/" + name : normalized + "/" + name;
        if (child.kind === "directory") {
          out.push({
            path: childPath,
            type: "directory",
            size: 0,
            mtimeMs: dirMtimes.get(childPath) ?? Date.now(),
          });
        } else {
          const file = await child.getFile();
          out.push({ path: childPath, type: "file", size: file.size, mtimeMs: file.lastModified });
        }
      }
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  ctx.onmessage = async (event: any) => {
    const { id, op, path, data, append, recursive, force, createParents } = event.data;
    try {
      let result: any = null;
      switch (op) {
        case "read": {
          const buffer = await readFile(path);
          ctx.postMessage({ id, ok: true, result: buffer }, [buffer]);
          return;
        }
        case "write":
          await writeFile(path, new Uint8Array(data), Boolean(append), Boolean(createParents));
          break;
        case "mkdir":
          await mkdir(path, Boolean(recursive));
          break;
        case "rm":
          await remove(path, Boolean(recursive), Boolean(force));
          break;
        case "stat":
          result = await statOf(path);
          break;
        case "list":
          result = await listDir(path);
          break;
        case "exists": {
          try {
            await lookup(path);
            result = true;
          } catch {
            result = false;
          }
          break;
        }
        case "sync":
          for (const handle of handles.values()) {
            try {
              await maybe(handle.flush());
            } catch {
              // handle closed
            }
          }
          break;
        case "close":
          for (const handle of handles.values()) {
            try {
              await maybe(handle.close());
            } catch {
              // handle closed
            }
          }
          handles.clear();
          break;
        default:
          throw err("EINVAL", "unknown op: " + op);
      }
      ctx.postMessage({ id, ok: true, result });
    } catch (error: any) {
      ctx.postMessage({
        id,
        ok: false,
        error: {
          code: error?.code || error?.name || "EIO",
          message: error?.message || String(error),
        },
      });
    }
  };
}

interface WorkerRequest {
  id: number;
  op: string;
  path?: string;
  data?: ArrayBuffer;
  append?: boolean;
  recursive?: boolean;
  force?: boolean;
  createParents?: boolean;
}

/** Main-thread proxy to the dedicated writer worker. */
export class OpfsWorkerClient implements OpfsOps {
  private readonly worker: Worker;
  private readonly pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: unknown) => void }
  >();
  private seq = 0;

  constructor() {
    if (typeof Worker === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined") {
      throw new VfsError("ENOTSUP", "Web Workers are not available");
    }
    const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }));
    this.worker = new Worker(url, { type: "module" });
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    this.worker.onmessage = (event: MessageEvent) => {
      const { id, ok, result, error } = event.data as {
        id: number;
        ok: boolean;
        result?: unknown;
        error?: { code: string; message: string };
      };
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (ok) entry.resolve(result);
      else entry.reject(new VfsError(error?.code ?? "EIO", error?.message ?? "worker error"));
    };
    this.worker.onerror = (event: ErrorEvent) => {
      const error = new VfsError("EIO", `OPFS worker error: ${event.message}`);
      for (const entry of this.pending.values()) entry.reject(error);
      this.pending.clear();
    };
  }

  private request(op: string, payload: Omit<WorkerRequest, "id" | "op"> = {}, transfer: Transferable[] = []): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, op, ...payload }, transfer);
    });
  }

  async read(path: string): Promise<Uint8Array> {
    const buffer = (await this.request("read", { path })) as ArrayBuffer;
    return new Uint8Array(buffer);
  }

  async write(path: string, data: Uint8Array, opts: WriteOptions = {}): Promise<void> {
    const copy = data.slice();
    await this.request(
      "write",
      { path, data: copy.buffer, append: opts.append, createParents: opts.createParents },
      [copy.buffer],
    );
  }

  async mkdir(path: string, opts: MkdirOptions = {}): Promise<void> {
    await this.request("mkdir", { path, recursive: opts.recursive });
  }

  async rm(path: string, opts: RmOptions = {}): Promise<void> {
    await this.request("rm", { path, recursive: opts.recursive, force: opts.force });
  }

  async stat(path: string): Promise<VfsStat> {
    return (await this.request("stat", { path })) as VfsStat;
  }

  async list(path: string): Promise<VfsStat[]> {
    return (await this.request("list", { path })) as VfsStat[];
  }

  async exists(path: string): Promise<boolean> {
    return Boolean(await this.request("exists", { path }));
  }

  async sync(): Promise<void> {
    await this.request("sync");
  }

  async close(): Promise<void> {
    await this.request("close");
    this.worker.terminate();
  }
}

// ---------------------------------------------------------------------------
// Main-thread fallback (tests / browsers without dedicated workers)
// ---------------------------------------------------------------------------

export class MainThreadOps implements OpfsOps {
  private readonly rootHandle: OpfsDirHandleLike;
  private readonly handles = new Map<string, OpfsFileHandleLike>();
  private readonly dirMtimes = new Map<string, number>();

  constructor(rootHandle: OpfsDirHandleLike) {
    this.rootHandle = rootHandle;
  }

  async read(path: string): Promise<Uint8Array> {
    const handle = await this.fileHandle(path, false);
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  }

  async write(path: string, data: Uint8Array, opts: WriteOptions = {}): Promise<void> {
    const handle = await this.fileHandle(path, true, opts.createParents === true);
    if (!handle.createWritable) throw new VfsError("ENOTSUP", "createWritable is not available");
    const writable = await handle.createWritable();
    const bytes =
      opts.append && (await this.exists(path)) ? concatBytes(await this.read(path), data) : data;
    await writable.write(bytes);
    await writable.close();
    this.touchParent(path);
  }

  async mkdir(path: string, opts: MkdirOptions = {}): Promise<void> {
    if (path === "/") return;
    if (opts.recursive === false) {
      const { parent, name } = splitPath(path);
      const dir = await this.dirHandle(parent, false);
      try {
        await dir.getDirectoryHandle(name, { create: true });
      } catch (error) {
        throw toVfsError(error, path);
      }
    } else {
      await this.dirHandle(path, true, true);
    }
    this.dirMtimes.set(path, Date.now());
    this.touchParent(path);
  }

  async rm(path: string, opts: RmOptions = {}): Promise<void> {
    if (path === "/") throw new VfsError("EACCES", "cannot remove OPFS root");
    const { parent, name } = splitPath(path);
    const dir = await this.dirHandle(parent, false);
    try {
      await dir.removeEntry(name, { recursive: true });
      this.forget(path);
      this.touchParent(path);
    } catch (error) {
      if (opts.force) return;
      throw toVfsError(error, path);
    }
  }

  async stat(path: string): Promise<VfsStat> {
    const parentDir = await this.tryDir(path);
    if (parentDir) {
      return makeStat(path, "directory", 0, this.dirMtimes.get(path) ?? Date.now());
    }
    try {
      const handle = await this.fileHandle(path, false);
      const file = await handle.getFile();
      return makeStat(path, "file", file.size, file.lastModified);
    } catch {
      throw new VfsError("ENOENT", `no such file or directory: ${path}`, path);
    }
  }

  async list(path: string): Promise<VfsStat[]> {
    const dir = await this.tryDir(path);
    if (!dir) throw new VfsError("ENOTDIR", `not a directory: ${path}`, path);
    const out: VfsStat[] = [];
    if (dir.entries) {
      for await (const [name, child] of dir.entries()) {
        out.push(await this.stat(`${path === "/" ? "" : path}/${name}`));
        void child;
      }
    } else if (dir.keys) {
      for await (const name of dir.keys()) out.push(await this.stat(`${path === "/" ? "" : path}/${name}`));
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async exists(path: string): Promise<boolean> {
    try {
      await this.stat(path);
      return true;
    } catch {
      return false;
    }
  }

  async sync(): Promise<void> {
    // Every write closes its writable stream, which flushes it.
  }

  private async tryDir(path: string): Promise<OpfsDirHandleLike | null> {
    if (path === "/") return this.rootHandle;
    try {
      return await this.dirHandle(path, false);
    } catch {
      return null;
    }
  }

  private async dirHandle(path: string, create: boolean, recursive = true): Promise<OpfsDirHandleLike> {
    let dir = this.rootHandle;
    const parts = segments(path);
    for (const part of parts) {
      try {
        dir = await dir.getDirectoryHandle(part, { create });
      } catch (error) {
        if (!create || !recursive) throw toVfsError(error, path);
        throw toVfsError(error, path);
      }
    }
    return dir;
  }

  private async fileHandle(
    path: string,
    create: boolean,
    createParents = true,
  ): Promise<OpfsFileHandleLike> {
    const cached = this.handles.get(path);
    if (cached) return cached;
    const { parent, name } = splitPath(path);
    const dir = create && createParents
      ? await this.dirHandle(parent, true, true)
      : await this.dirHandle(parent, false);
    const handle = await dir.getFileHandle(name, { create });
    this.handles.set(path, handle);
    return handle;
  }

  private touchParent(path: string): void {
    const { parent } = splitPath(path);
    this.dirMtimes.set(parent, Date.now());
  }

  private forget(path: string): void {
    const prefix = `${path}/`;
    for (const key of [...this.handles.keys()]) if (key === path || key.startsWith(prefix)) this.handles.delete(key);
    for (const key of [...this.dirMtimes.keys()]) if (key === path || key.startsWith(prefix)) this.dirMtimes.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

export class OpfsBackend implements VfsBackend {
  readonly supportsSymlinks = false;
  private readonly ops: OpfsOps;
  private readonly queue = new AsyncQueue();
  private readonly clock = new MonotonicClock();
  private readonly mtimes = new Map<string, number>();

  constructor(ops: OpfsOps) {
    this.ops = ops;
  }

  /** Read-only view for tests/diagnostics. */
  get writerQueue(): AsyncQueue {
    return this.queue;
  }

  async read(path: string): Promise<Uint8Array> {
    await this.queue.idle();
    return this.ops.read(path);
  }

  write(path: string, data: Uint8Array, opts?: WriteOptions): Promise<void> {
    return this.queue.run(async () => {
      await this.ops.write(path, data, opts);
      this.stamp(path);
    });
  }

  mkdir(path: string, opts?: MkdirOptions): Promise<void> {
    return this.queue.run(async () => {
      await this.ops.mkdir(path, opts);
      this.stamp(path);
    });
  }

  rm(path: string, opts?: RmOptions): Promise<void> {
    return this.queue.run(async () => {
      await this.ops.rm(path, opts);
      this.mtimes.delete(path);
    });
  }

  async stat(path: string): Promise<VfsStat> {
    await this.queue.idle();
    const stat = await this.ops.stat(path);
    return this.monotonic(stat);
  }

  async list(path: string): Promise<VfsStat[]> {
    await this.queue.idle();
    return (await this.ops.list(path)).map((stat) => this.monotonic(stat));
  }

  async exists(path: string): Promise<boolean> {
    await this.queue.idle();
    return this.ops.exists(path);
  }

  async sync(): Promise<void> {
    await this.queue.idle();
    await this.ops.sync();
  }

  async close(): Promise<void> {
    await this.queue.idle();
    await this.ops.close?.();
  }

  private stamp(path: string): void {
    this.mtimes.set(path, this.clock.next());
  }

  private monotonic(stat: VfsStat): VfsStat {
    const previous = this.mtimes.get(stat.path) ?? 0;
    const real = this.clock.observe(stat.mtimeMs);
    const mtimeMs = stat.type === "directory" ? Math.max(real, previous) : Math.max(real, previous + (previous ? 1 : 0));
    this.mtimes.set(stat.path, mtimeMs);
    return { ...stat, mtimeMs };
  }
}

export interface CreateOpfsOptions {
  rootHandle?: OpfsDirHandleLike;
  /** Tests and non-worker environments. */
  forceMainThreadFallback?: boolean;
  /** Inject a fake writer (bypasses navigator.storage). */
  ops?: OpfsOps;
}

export async function createOpfsBackend(options: CreateOpfsOptions = {}): Promise<OpfsBackend> {
  if (options.ops) return new OpfsBackend(options.ops);
  const rootHandle = options.rootHandle ?? (await getOpfsRoot());
  let ops: OpfsOps;
  if (!options.forceMainThreadFallback) {
    try {
      ops = new OpfsWorkerClient();
    } catch {
      ops = new MainThreadOps(rootHandle);
    }
  } else {
    ops = new MainThreadOps(rootHandle);
  }
  return new OpfsBackend(ops);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function segments(path: string): string[] {
  return String(path).split("/").filter(Boolean);
}

function splitPath(path: string): { parent: string; name: string } {
  const parts = segments(path);
  if (!parts.length) throw new VfsError("EINVAL", "cannot operate on OPFS root");
  const name = parts.pop() as string;
  return { parent: parts.length ? `/${parts.join("/")}` : "/", name };
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function toVfsError(error: unknown, path: string): VfsError {
  if (error instanceof VfsError) return error;
  const name = error && typeof error === "object" && "name" in error ? String((error as { name: unknown }).name) : "";
  const code =
    name === "NotFoundError"
      ? "ENOENT"
      : name === "TypeMismatchError"
        ? "ENOTDIR"
        : name === "InvalidModificationError"
          ? "EEXIST"
          : "EIO";
  const message = error instanceof Error ? error.message : String(error);
  return new VfsError(code, message, path);
}