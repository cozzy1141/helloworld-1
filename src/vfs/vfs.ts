/**
 * VFS — one interface over OPFS, WebContainer, wcvm and the in-memory
 * fallback (blueprint Phase 5).
 *
 * Contract: `src/contracts/vfs.ts` (frozen). Paths are normalized under a
 * session root (default `/workspace`), so callers may pass `notes.md`,
 * `/notes.md` or `/workspace/notes.md` and get the same node.
 *
 * Single writer: `Vfs` serializes every mutation through one promise queue.
 * That is the *caller-side* half of the invariant; the other half is the
 * dedicated OPFS worker in `opfs.ts` plus the tab lease in `sync.ts`.
 *
 * `watch` polls `stat().mtimeMs` (browsers have no portable inotify) and
 * fires only when the timestamp changes.
 */

import type {
  MkdirOptions,
  RmOptions,
  Unwatch,
  VFS,
  VfsNodeType,
  VfsStat,
  WatchOptions,
  WriteOptions,
} from "../contracts/vfs.ts";

export interface VfsBackend {
  read(path: string): Promise<Uint8Array>;
  write(path: string, data: Uint8Array, opts?: WriteOptions): Promise<void>;
  mkdir(path: string, opts?: MkdirOptions): Promise<void>;
  rm(path: string, opts?: RmOptions): Promise<void>;
  stat(path: string): Promise<VfsStat>;
  list(path: string): Promise<VfsStat[]>;
  exists(path: string): Promise<boolean>;
  /** Flush any write-behind buffer. Called by `Vfs.sync()`. */
  sync?(): Promise<void>;
  /** True when the backend can represent symlinks. */
  readonly supportsSymlinks?: boolean;
  symlink?(target: string, path: string): Promise<void>;
}

export class VfsError extends Error {
  readonly code: string;
  readonly path?: string;
  constructor(code: string, message: string, path?: string) {
    super(message);
    this.name = "VfsError";
    this.code = code;
    this.path = path;
  }
}

export interface VfsOptions {
  /** Session root; all paths are clamped below it. Default `/workspace`. */
  root?: string;
  /** Default watch polling interval. */
  watchIntervalMs?: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function normalizeVfsPath(input: string, root = "/workspace"): string {
  if (typeof input !== "string") throw new VfsError("EINVAL", "path must be a string");
  if (input.includes("\0")) throw new VfsError("EINVAL", "path contains NUL byte");
  const normalizedRoot = normalizeRoot(root);
  let raw: string;
  if (input === "" || input === "." || input === "/") raw = "/";
  else if (input === normalizedRoot) raw = "/";
  else if (input.startsWith(`${normalizedRoot}/`)) raw = input.slice(normalizedRoot.length);
  else if (input.startsWith("/")) raw = input;
  else raw = `/${input}`;

  const stack: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) {
        throw new VfsError("EACCES", `path escapes session root: ${input}`, input);
      }
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack.length ? `${normalizedRoot}/${stack.join("/")}` : normalizedRoot;
}

function normalizeRoot(root: string): string {
  const parts = String(root)
    .split("/")
    .filter((part) => part && part !== ".");
  if (parts.some((part) => part === "..")) throw new VfsError("EINVAL", `invalid root: ${root}`);
  return `/${parts.join("/")}`;
}

function isMissing(error: unknown): boolean {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code: unknown }).code)
      : "";
  return code === "ENOENT" || code === "NotFoundError" || code === "ERR_ENTRY_NOT_FOUND";
}

export class Vfs implements VFS {
  readonly root: string;
  private readonly backend: VfsBackend;
  private readonly watchIntervalMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;

  constructor(backend: VfsBackend, options: VfsOptions = {}) {
    this.backend = backend;
    this.root = normalizeRoot(options.root ?? "/workspace");
    this.watchIntervalMs = Math.max(20, options.watchIntervalMs ?? 250);
  }

  get supportsSymlinks(): boolean {
    return this.backend.supportsSymlinks === true;
  }

  resolve(path: string): string {
    return normalizeVfsPath(path, this.root);
  }

  /** Number of queued-but-not-committed mutations. */
  pendingWrites(): number {
    return this.pending;
  }

  async read(path: string): Promise<string> {
    const full = this.resolve(path);
    await this.queue;
    const bytes = await this.backend.read(full);
    return textDecoder.decode(bytes);
  }

  async readBinary(path: string): Promise<Uint8Array> {
    const full = this.resolve(path);
    await this.queue;
    return this.backend.read(full);
  }

  write(path: string, data: string | Uint8Array, opts?: WriteOptions): Promise<void> {
    const full = this.resolve(path);
    const bytes = typeof data === "string" ? textEncoder.encode(data) : data;
    return this.enqueue(() => this.backend.write(full, bytes, opts));
  }

  mkdir(path: string, opts?: MkdirOptions): Promise<void> {
    return this.enqueue(() => this.backend.mkdir(this.resolve(path), opts));
  }

  rm(path: string, opts?: RmOptions): Promise<void> {
    return this.enqueue(() => this.backend.rm(this.resolve(path), opts));
  }

  async stat(path: string): Promise<VfsStat> {
    const full = this.resolve(path);
    await this.queue;
    return this.backend.stat(full);
  }

  async list(path: string): Promise<VfsStat[]> {
    const full = this.resolve(path);
    await this.queue;
    return this.backend.list(full);
  }

  async exists(path: string): Promise<boolean> {
    const full = this.resolve(path);
    await this.queue;
    try {
      return await this.backend.exists(full);
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  watch(path: string, onChange: (stat: VfsStat) => void, opts: WatchOptions = {}): Unwatch {
    const full = this.resolve(path);
    const interval = Math.max(10, opts.intervalMs ?? this.watchIntervalMs);
    let lastMtime: number | null = null;
    let stopped = false;
    let inFlight = false;

    const tick = async (): Promise<void> => {
      if (stopped || inFlight) return;
      inFlight = true;
      try {
        const stat = await this.stat(full);
        if (stopped) return;
        if (lastMtime === null || stat.mtimeMs !== lastMtime) {
          lastMtime = stat.mtimeMs;
          onChange(stat);
        }
      } catch {
        // Missing nodes are not a change event; a later tick may find them.
      } finally {
        inFlight = false;
      }
    };

    if (opts.immediate) void tick();
    const handle = setInterval(() => void tick(), interval);
    return () => {
      stopped = true;
      clearInterval(handle);
    };
  }

  /** Flush the mutation queue, then any backend write-behind buffer. */
  async sync(): Promise<void> {
    await this.queue;
    await this.backend.sync?.();
  }

  /** Explicit symlink support; OPFS rejects with ENOTSUP. */
  async symlink(target: string, linkPath: string): Promise<void> {
    const full = this.resolve(linkPath);
    if (!this.backend.symlink || this.backend.supportsSymlinks !== true) {
      throw new VfsError("ENOTSUP", "backend does not support symlinks", full);
    }
    await this.enqueue(() => this.backend.symlink!(target, full));
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    this.pending++;
    const run = this.queue.then(op, op);
    this.queue = run.then(
      () => {
        this.pending--;
      },
      () => {
        this.pending--;
      },
    );
    return run;
  }
}

export function createVfs(backend: VfsBackend, options: VfsOptions = {}): Vfs {
  return new Vfs(backend, options);
}

/** Convenience for stats constructed by adapters. */
export function makeStat(
  path: string,
  type: VfsNodeType,
  size: number,
  mtimeMs: number,
  ctimeMs?: number,
): VfsStat {
  return { path, type, size, mtimeMs, ...(ctimeMs !== undefined ? { ctimeMs } : {}) };
}

/** Monotonic timestamps keep `watch()` robust on coarse browser clocks. */
export class MonotonicClock {
  private last = 0;
  next(realNow: number = Date.now()): number {
    this.last = Math.max(realNow, this.last + 1);
    return this.last;
  }
  observe(realNow: number): number {
    this.last = Math.max(this.last, realNow);
    return this.last;
  }
}