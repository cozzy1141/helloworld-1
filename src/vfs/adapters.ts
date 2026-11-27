/**
 * Backend adapters (blueprint Phase 5).
 *
 * One `VfsBackend` interface, four implementations:
 *   - `MemoryBackend`          in-memory fallback, optional shared storage
 *   - OPFS                     see `opfs.ts` (worker-owned sync handles)
 *   - `WebContainerFsBackend`  StackBlitz WebContainer `fs`
 *   - `WcvmFsBackend`          wcvm `wc.fs` (spike only; see WCVM_SPIKE.md)
 *
 * Switching backends is one config line:
 *   `createVfsFromConfig({ kind: "memory" })`
 *   `createVfsFromConfig({ kind: "webcontainer", webcontainerFs })`
 *
 * Durable-backend writes are awaited before the VFS reports success. wcvm's
 * own persistence is write-behind; its adapter calls `fs.sync()` from
 * `Vfs.sync()` and is therefore not used for authoritative task storage.
 */

import { MonotonicClock, Vfs, VfsError, makeStat, type VfsBackend, type VfsOptions } from "./vfs.ts";
import type { MkdirOptions, RmOptions, VfsStat, WriteOptions } from "../contracts/vfs.ts";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function codeOf(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) return String((error as { code: unknown }).code);
  if (error && typeof error === "object" && "name" in error) return String((error as { name: unknown }).name);
  return "";
}

function wrap(error: unknown, path: string): VfsError {
  if (error instanceof VfsError) return error;
  const code = codeOf(error) || "EIO";
  const message = error instanceof Error ? error.message : String(error);
  const normalized =
    code === "ENOENT" || code === "NotFoundError" || code === "ERR_ENTRY_NOT_FOUND"
      ? "ENOENT"
      : code === "EEXIST" || code === "InvalidModificationError"
        ? "EEXIST"
        : code === "ENOTDIR" || code === "TypeMismatchError"
          ? "ENOTDIR"
          : code === "EISDIR" || code === "NoModificationAllowedError"
            ? "EISDIR"
            : code;
  return new VfsError(normalized, message, path);
}

function toBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? new TextEncoder().encode(data) : data;
}

function toText(data: string | Uint8Array): string {
  return typeof data === "string" ? data : new TextDecoder().decode(data);
}

function dirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

// ---------------------------------------------------------------------------
// In-memory fallback
// ---------------------------------------------------------------------------

export interface MemoryNode {
  type: "file" | "directory" | "symlink";
  data?: Uint8Array;
  target?: string;
  mtimeMs: number;
  ctimeMs: number;
}

/**
 * Plain storage container. Reuse the same instance across two `Vfs` objects to
 * simulate a page reload; nothing else is required for durability in tests.
 */
export class MemoryStorage {
  readonly nodes = new Map<string, MemoryNode>();
  readonly clock = new MonotonicClock();

  constructor(root = "/workspace") {
    const now = this.clock.next();
    this.nodes.set(root, { type: "directory", mtimeMs: now, ctimeMs: now });
  }

  clone(): MemoryStorage {
    const copy = new MemoryStorage("/__empty__");
    copy.nodes.clear();
    for (const [path, node] of this.nodes) {
      copy.nodes.set(path, {
        ...node,
        data: node.data ? new Uint8Array(node.data) : undefined,
      });
    }
    return copy;
  }
}

export class MemoryBackend implements VfsBackend {
  readonly supportsSymlinks = true;
  private readonly storage: MemoryStorage;
  private readonly root: string;

  constructor(storage: MemoryStorage = new MemoryStorage(), options: { root?: string } = {}) {
    this.storage = storage;
    this.root = options.root ?? "/workspace";
    if (!this.storage.nodes.has(this.root)) {
      const now = this.storage.clock.next();
      this.storage.nodes.set(this.root, { type: "directory", mtimeMs: now, ctimeMs: now });
    }
  }

  async read(path: string): Promise<Uint8Array> {
    const node = this.resolveNode(path);
    if (node.type === "directory") throw new VfsError("EISDIR", `is a directory: ${path}`, path);
    if (!node.data) return new Uint8Array();
    return new Uint8Array(node.data);
  }

  async write(path: string, data: Uint8Array, opts: WriteOptions = {}): Promise<void> {
    if (this.storage.nodes.get(path)?.type === "directory") {
      throw new VfsError("EISDIR", `is a directory: ${path}`, path);
    }
    this.ensureParent(path, opts.createParents === true);
    const existing = this.storage.nodes.get(path);
    const bytes = opts.append && existing?.data ? concat(existing.data, data) : new Uint8Array(data);
    const now = this.storage.clock.next();
    this.storage.nodes.set(path, {
      type: "file",
      data: bytes,
      mtimeMs: now,
      ctimeMs: existing?.ctimeMs ?? now,
    });
    this.bumpParent(path);
  }

  async mkdir(path: string, opts: MkdirOptions = {}): Promise<void> {
    if (path === this.root) return;
    const existing = this.storage.nodes.get(path);
    if (existing) {
      if (existing.type === "directory" || opts.recursive) return;
      throw new VfsError("EEXIST", `not a directory: ${path}`, path);
    }
    this.ensureParent(path, opts.recursive === true);
    const now = this.storage.clock.next();
    this.storage.nodes.set(path, { type: "directory", mtimeMs: now, ctimeMs: now });
    this.bumpParent(path);
  }

  async rm(path: string, opts: RmOptions = {}): Promise<void> {
    if (path === this.root) throw new VfsError("EACCES", "cannot remove the session root", path);
    const existing = this.storage.nodes.get(path);
    if (!existing) {
      if (opts.force) return;
      throw new VfsError("ENOENT", `no such file or directory: ${path}`, path);
    }
    if (existing.type === "directory" && opts.recursive !== true) {
      const children = this.childrenOf(path);
      if (children.length) throw new VfsError("ENOTEMPTY", `directory not empty: ${path}`, path);
    }
    this.removeTree(path);
    this.bumpParent(path);
  }

  async stat(path: string): Promise<VfsStat> {
    const node = this.storage.nodes.get(path);
    if (!node) throw new VfsError("ENOENT", `no such file or directory: ${path}`, path);
    const size = node.type === "file" ? (node.data?.byteLength ?? 0) : node.type === "symlink" ? (node.target?.length ?? 0) : 0;
    return makeStat(path, node.type, size, node.mtimeMs, node.ctimeMs);
  }

  async list(path: string): Promise<VfsStat[]> {
    const node = this.storage.nodes.get(path);
    if (!node) throw new VfsError("ENOENT", `no such file or directory: ${path}`, path);
    if (node.type !== "directory") throw new VfsError("ENOTDIR", `not a directory: ${path}`, path);
    const out: VfsStat[] = [];
    for (const child of this.childrenOf(path)) out.push(await this.stat(child));
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async exists(path: string): Promise<boolean> {
    return this.storage.nodes.has(path);
  }

  async sync(): Promise<void> {
    // Every write is committed synchronously into the shared storage object.
  }

  async symlink(target: string, path: string, options: { createParents?: boolean } = {}): Promise<void> {
    if (this.storage.nodes.has(path)) throw new VfsError("EEXIST", `already exists: ${path}`, path);
    this.ensureParent(path, options.createParents === true);
    const now = this.storage.clock.next();
    this.storage.nodes.set(path, { type: "symlink", target, mtimeMs: now, ctimeMs: now });
    this.bumpParent(path);
  }

  private resolveNode(path: string, depth = 0): MemoryNode {
    const node = this.storage.nodes.get(path);
    if (!node) throw new VfsError("ENOENT", `no such file or directory: ${path}`, path);
    if (node.type !== "symlink") return node;
    if (depth > 8) throw new VfsError("ELOOP", `too many symlinks: ${path}`, path);
    const target = node.target ?? "";
    const resolved = target.startsWith("/") ? target : `${dirname(path)}/${target}`;
    return this.resolveNode(collapsePath(resolved), depth + 1);
  }

  private childrenOf(path: string): string[] {
    const prefix = path.endsWith("/") ? path : `${path}/`;
    const out: string[] = [];
    for (const key of this.storage.nodes.keys()) {
      if (!key.startsWith(prefix)) continue;
      if (key.slice(prefix.length).includes("/")) continue;
      out.push(key);
    }
    return out;
  }

  private ensureParent(path: string, recursive: boolean): void {
    const parent = dirname(path);
    if (parent === path) return;
    const node = this.storage.nodes.get(parent);
    if (node) {
      if (node.type !== "directory") throw new VfsError("ENOTDIR", `not a directory: ${parent}`, parent);
      return;
    }
    if (!recursive) throw new VfsError("ENOENT", `parent missing: ${parent}`, parent);
    this.ensureParent(parent, true);
    const now = this.storage.clock.next();
    this.storage.nodes.set(parent, { type: "directory", mtimeMs: now, ctimeMs: now });
  }

  private bumpParent(path: string): void {
    const parent = dirname(path);
    const node = this.storage.nodes.get(parent);
    if (node?.type === "directory") node.mtimeMs = this.storage.clock.next();
  }

  private removeTree(path: string): void {
    this.storage.nodes.delete(path);
    const prefix = `${path}/`;
    for (const key of [...this.storage.nodes.keys()]) {
      if (key.startsWith(prefix)) this.storage.nodes.delete(key);
    }
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function collapsePath(path: string): string {
  const stack: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  return `/${stack.join("/")}`;
}

// ---------------------------------------------------------------------------
// WebContainer fs adapter
// ---------------------------------------------------------------------------

export interface WebContainerDirentLike {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}

export interface WebContainerFsLike {
  readFile(path: string, encoding?: "utf-8" | "utf8"): Promise<string | Uint8Array>;
  writeFile(path: string, data: string | Uint8Array, encoding?: "utf-8" | "utf8"): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  readdir(
    path: string,
    options?: { withFileTypes?: boolean },
  ): Promise<Array<string | WebContainerDirentLike>>;
  rename?(oldPath: string, newPath: string): Promise<void>;
}

interface MetaEntry {
  type: "file" | "directory";
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

/**
 * WebContainer's `fs` has no `stat`; the adapter keeps a metadata table and
 * falls back to `readFile`/`readdir` for nodes it has not seen yet. Writes are
 * awaited by the caller (`writeFile` resolves before we return).
 */
export class WebContainerFsBackend implements VfsBackend {
  readonly supportsSymlinks = false;
  private readonly fs: WebContainerFsLike;
  private readonly clock = new MonotonicClock();
  private readonly meta = new Map<string, MetaEntry>();
  private readonly root: string;

  constructor(fs: WebContainerFsLike, options: { root?: string } = {}) {
    this.fs = fs;
    this.root = options.root ?? "/workspace";
    const now = this.clock.next();
    this.meta.set("/", { type: "directory", size: 0, mtimeMs: now, ctimeMs: now });
    this.meta.set(this.root, { type: "directory", size: 0, mtimeMs: now, ctimeMs: now });
  }

  async read(path: string): Promise<Uint8Array> {
    try {
      const data = await this.fs.readFile(path, "utf-8");
      const bytes = toBytes(data);
      this.record(path, "file", bytes.byteLength);
      return bytes;
    } catch (error) {
      throw wrap(error, path);
    }
  }

  async write(path: string, data: Uint8Array, opts: WriteOptions = {}): Promise<void> {
    const existing = await this.readIfExists(path);
    const bytes = opts.append && existing ? concat(existing, data) : data;
    if (opts.createParents) await this.mkdir(dirname(path), { recursive: true });
    try {
      await this.fs.writeFile(path, bytes);
      this.record(path, "file", bytes.byteLength);
    } catch (error) {
      throw wrap(error, path);
    }
  }

  async mkdir(path: string, opts: MkdirOptions = {}): Promise<void> {
    if (path === this.root || path === "/") return;
    const known = this.meta.get(path);
    if (known) return;
    try {
      await this.fs.mkdir(path, { recursive: opts.recursive !== false });
      this.record(path, "directory", 0, { parentExists: true });
    } catch (error) {
      const code = codeOf(error);
      if (code === "EEXIST" || opts.recursive) {
        this.record(path, "directory", 0);
        return;
      }
      throw wrap(error, path);
    }
  }

  async rm(path: string, opts: RmOptions = {}): Promise<void> {
    try {
      await this.fs.rm(path, { recursive: opts.recursive !== false, force: opts.force === true });
      this.forget(path);
    } catch (error) {
      if (opts.force && (codeOf(error) === "ENOENT" || codeOf(error) === "NotFoundError")) return;
      throw wrap(error, path);
    }
  }

  async stat(path: string): Promise<VfsStat> {
    if (path === "/" || path === this.root) {
      const entry = this.meta.get(path) ?? this.record(path, "directory", 0);
      return makeStat(path, "directory", 0, entry.mtimeMs, entry.ctimeMs);
    }
    const known = this.meta.get(path);
    if (known) return makeStat(path, known.type, known.size, known.mtimeMs, known.ctimeMs);

    const bytes = await this.readIfExists(path);
    if (bytes !== null) {
      const entry = this.record(path, "file", bytes.byteLength);
      return makeStat(path, "file", bytes.byteLength, entry.mtimeMs, entry.ctimeMs);
    }
    try {
      await this.fs.readdir(path);
      const entry = this.record(path, "directory", 0);
      return makeStat(path, "directory", 0, entry.mtimeMs, entry.ctimeMs);
    } catch {
      throw new VfsError("ENOENT", `no such file or directory: ${path}`, path);
    }
  }

  async list(path: string): Promise<VfsStat[]> {
    const stat = await this.stat(path);
    if (stat.type !== "directory") throw new VfsError("ENOTDIR", `not a directory: ${path}`, path);
    let entries: Array<string | WebContainerDirentLike>;
    try {
      entries = await this.fs.readdir(path, { withFileTypes: true });
    } catch (error) {
      throw wrap(error, path);
    }
    const out: VfsStat[] = [];
    for (const entry of entries) {
      const name = typeof entry === "string" ? entry : entry.name;
      const child = `${path === "/" ? "" : path}/${name}`;
      if (typeof entry !== "string") {
        const type = entry.isDirectory() ? "directory" : "file";
        const known = this.meta.get(child);
        const meta = known ?? this.record(child, type, 0);
        out.push(makeStat(child, type, meta.size, meta.mtimeMs, meta.ctimeMs));
      } else {
        out.push(await this.stat(child));
      }
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async exists(path: string): Promise<boolean> {
    try {
      await this.stat(path);
      return true;
    } catch (error) {
      if (wrap(error, path).code === "ENOENT") return false;
      return false;
    }
  }

  private async readIfExists(path: string): Promise<Uint8Array | null> {
    try {
      return toBytes(await this.fs.readFile(path));
    } catch {
      return null;
    }
  }

  private record(
    path: string,
    type: "file" | "directory",
    size: number,
    options: { parentExists?: boolean } = {},
  ): MetaEntry {
    const now = this.clock.next();
    const previous = this.meta.get(path);
    const entry: MetaEntry = {
      type,
      size,
      mtimeMs: now,
      ctimeMs: previous?.ctimeMs ?? now,
    };
    this.meta.set(path, entry);
    if (!options.parentExists) {
      const parent = dirname(path);
      const parentEntry = this.meta.get(parent);
      if (parentEntry) parentEntry.mtimeMs = this.clock.next();
    }
    return entry;
  }

  private forget(path: string): void {
    const prefix = `${path}/`;
    for (const key of [...this.meta.keys()]) {
      if (key === path || key.startsWith(prefix)) this.meta.delete(key);
    }
    const parent = this.meta.get(dirname(path));
    if (parent) parent.mtimeMs = this.clock.next();
  }
}

// ---------------------------------------------------------------------------
// wcvm fs adapter (spike)
// ---------------------------------------------------------------------------

export interface WcvmStatsLike {
  size: number;
  mtimeMs?: number;
  mtime?: Date;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink?(): boolean;
}

export interface WcvmFsLike {
  readFile(path: string, options?: { encoding?: "utf-8" | null }): Promise<string | Uint8Array>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  readdir(path: string): Promise<Array<string | { name: string; isDirectory?(): boolean; isFile?(): boolean }>>;
  stat(path: string): Promise<WcvmStatsLike>;
  exists?(path: string): Promise<boolean>;
  sync?(): Promise<void>;
}

/**
 * wcvm mirror is ordered but write-behind (`wc.fs.sync()` is the completion
 * signal). We await `writeFile` for ordering and flush in `sync()`, but treat
 * the backend as non-authoritative for tasks until the spike is green.
 */
export class WcvmFsBackend implements VfsBackend {
  readonly supportsSymlinks = false;
  private readonly fs: WcvmFsLike;

  constructor(fs: WcvmFsLike) {
    this.fs = fs;
  }

  async read(path: string): Promise<Uint8Array> {
    try {
      return toBytes(await this.fs.readFile(path, { encoding: null }));
    } catch (error) {
      throw wrap(error, path);
    }
  }

  async write(path: string, data: Uint8Array, opts: WriteOptions = {}): Promise<void> {
    try {
      if (opts.createParents) await this.fs.mkdir(dirname(path), { recursive: true });
      if (opts.append) {
        const existing = await this.readIfExists(path);
        await this.fs.writeFile(path, existing ? concat(existing, data) : data);
        return;
      }
      await this.fs.writeFile(path, data);
    } catch (error) {
      throw wrap(error, path);
    }
  }

  async mkdir(path: string, opts: MkdirOptions = {}): Promise<void> {
    try {
      await this.fs.mkdir(path, { recursive: opts.recursive !== false });
    } catch (error) {
      throw wrap(error, path);
    }
  }

  async rm(path: string, opts: RmOptions = {}): Promise<void> {
    try {
      await this.fs.rm(path, { recursive: opts.recursive !== false, force: opts.force === true });
    } catch (error) {
      throw wrap(error, path);
    }
  }

  async stat(path: string): Promise<VfsStat> {
    try {
      const stat = await this.fs.stat(path);
      const type = stat.isSymbolicLink?.() ? "symlink" : stat.isDirectory() ? "directory" : "file";
      const mtimeMs = stat.mtimeMs ?? stat.mtime?.getTime() ?? Date.now();
      return makeStat(path, type, stat.size, mtimeMs);
    } catch (error) {
      throw wrap(error, path);
    }
  }

  async list(path: string): Promise<VfsStat[]> {
    try {
      const entries = await this.fs.readdir(path);
      const out: VfsStat[] = [];
      for (const entry of entries) {
        const name = typeof entry === "string" ? entry : entry.name;
        out.push(await this.stat(`${path === "/" ? "" : path}/${name}`));
      }
      return out.sort((a, b) => a.path.localeCompare(b.path));
    } catch (error) {
      throw wrap(error, path);
    }
  }

  async exists(path: string): Promise<boolean> {
    try {
      if (this.fs.exists) return await this.fs.exists(path);
      await this.fs.stat(path);
      return true;
    } catch {
      return false;
    }
  }

  async sync(): Promise<void> {
    await this.fs.sync?.();
  }

  private async readIfExists(path: string): Promise<Uint8Array | null> {
    try {
      return toBytes(await this.fs.readFile(path, { encoding: null }));
    } catch {
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
// Config switch (one line)
// ---------------------------------------------------------------------------

export type VfsBackendKind = "opfs" | "memory" | "webcontainer" | "wcvm";

export interface VfsConfig {
  kind: VfsBackendKind;
  root?: string;
  watchIntervalMs?: number;
  /** Reuse across reloads in tests; ignored for other kinds. */
  memoryStorage?: MemoryStorage;
  webcontainerFs?: WebContainerFsLike;
  wcvmFs?: WcvmFsLike;
  opfs?: { forceMainThreadFallback?: boolean };
}

export async function createVfsFromConfig(config: VfsConfig): Promise<Vfs> {
  const vfsOptions: VfsOptions = { root: config.root, watchIntervalMs: config.watchIntervalMs };
  switch (config.kind) {
    case "memory":
      return new Vfs(new MemoryBackend(config.memoryStorage, { root: config.root }), vfsOptions);
    case "webcontainer":
      if (!config.webcontainerFs) throw new VfsError("EINVAL", "webcontainerFs is required");
      return new Vfs(new WebContainerFsBackend(config.webcontainerFs, { root: config.root }), vfsOptions);
    case "wcvm":
      if (!config.wcvmFs) throw new VfsError("EINVAL", "wcvmFs is required");
      return new Vfs(new WcvmFsBackend(config.wcvmFs), vfsOptions);
    case "opfs": {
      const { createOpfsBackend } = await import("./opfs.ts");
      const backend = await createOpfsBackend(config.opfs);
      return new Vfs(backend, vfsOptions);
    }
    default:
      throw new VfsError("EINVAL", `unknown VFS backend: ${String(config.kind)}`);
  }
}