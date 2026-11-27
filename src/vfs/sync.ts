/**
 * Explicit flush + single-writer tab lease (blueprint Phase 5).
 *
 * - `acquireWriterLease`: first tab wins via `navigator.locks`
 *   (`ifAvailable: true`). Without Web Locks it falls back to a lock file in
 *   the VFS with a stale-lease heartbeat. The losing tab gets
 *   `readOnly: true` and renders the banner in `TaskPanel`.
 * - `SyncController.sync()` waits for the VFS mutation queue, then calls the
 *   backend flush. wcvm-style write-behind is only safe if callers can ask
 *   "are you done"; this is that call.
 * - `installBeforeUnloadGuard` warns when writes are still pending.
 * - `requestPersistentStorage` asks for `navigator.storage.persist()`.
 */

import { VfsError } from "./vfs.ts";

export type WriterLeaseKind = "locks" | "lock-file" | "none";

export interface WriterLease {
  readonly acquired: boolean;
  readonly readOnly: boolean;
  readonly kind: WriterLeaseKind;
  /** Diagnostic: why the lease was denied. */
  readonly reason?: string;
  release(): Promise<void>;
  /** Refresh a lock-file lease; no-op for Web Locks. */
  heartbeat(): Promise<void>;
}

export interface WebLockManagerLike {
  request(
    name: string,
    options: { ifAvailable: boolean },
    callback: (lock: unknown) => Promise<unknown> | unknown,
  ): Promise<unknown>;
}

export interface LeaseVfsLike {
  read(path: string): Promise<string>;
  write(path: string, data: string, opts?: { createParents?: boolean }): Promise<void>;
  mkdir?(path: string, opts?: { recursive?: boolean }): Promise<void>;
  rm(path: string, opts?: { force?: boolean }): Promise<void>;
  exists?(path: string): Promise<boolean>;
}

export interface AcquireLeaseOptions {
  /** Defaults to `navigator.locks` when present. */
  locks?: WebLockManagerLike | null;
  /** Enables the lock-file fallback when Web Locks are unavailable. */
  vfs?: LeaseVfsLike | null;
  lockPath?: string;
  /** A lock file older than this is treated as stale. */
  leaseMs?: number;
  now?: () => number;
  tabId?: string;
}

interface LockFileBody {
  tabId: string;
  at: number;
  pid?: number;
}

/**
 * Acquire the writer lease for one tab. Never throws for "busy"; check
 * `lease.acquired` (and `lease.readOnly`) instead.
 */
export async function acquireWriterLease(
  name: string,
  options: AcquireLeaseOptions = {},
): Promise<WriterLease> {
  const locks =
    options.locks !== undefined
      ? options.locks
      : ((globalThis as { navigator?: { locks?: WebLockManagerLike } }).navigator?.locks ?? null);

  if (locks) return acquireWithWebLocks(name, locks);

  if (options.vfs && options.lockPath) {
    return acquireWithLockFile(options.vfs, options.lockPath, options);
  }

  return {
    acquired: true,
    readOnly: false,
    kind: "none",
    async release() {},
    async heartbeat() {},
  };
}

async function acquireWithWebLocks(name: string, locks: WebLockManagerLike): Promise<WriterLease> {
  let releaseHeld!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  let resolveAcquired!: (value: boolean) => void;
  const acquiredPromise = new Promise<boolean>((resolve) => {
    resolveAcquired = resolve;
  });

  let requestError: unknown = null;
  const requestPromise = locks.request(name, { ifAvailable: true }, (lock) => {
    const got = Boolean(lock);
    resolveAcquired(got);
    return got ? held : undefined;
  });
  requestPromise.catch((error) => {
    requestError = error;
    resolveAcquired(false);
  });

  const acquired = await acquiredPromise;
  if (!acquired) {
    return {
      acquired: false,
      readOnly: true,
      kind: "locks",
      reason: requestError ? String((requestError as Error)?.message ?? requestError) : "lock is held by another tab",
      async release() {},
      async heartbeat() {},
    };
  }

  let released = false;
  return {
    acquired: true,
    readOnly: false,
    kind: "locks",
    async release() {
      if (released) return;
      released = true;
      releaseHeld();
      await requestPromise.then(
        () => undefined,
        () => undefined,
      );
    },
    async heartbeat() {},
  };
}

async function acquireWithLockFile(
  vfs: LeaseVfsLike,
  lockPath: string,
  options: AcquireLeaseOptions,
): Promise<WriterLease> {
  const now = options.now ?? (() => Date.now());
  const leaseMs = Math.max(1_000, options.leaseMs ?? 30_000);
  const tabId = options.tabId ?? `tab-${Math.random().toString(36).slice(2, 10)}`;

  let existing: LockFileBody | null = null;
  try {
    const raw = await vfs.read(lockPath);
    const parsed = JSON.parse(raw) as Partial<LockFileBody>;
    if (typeof parsed.at === "number" && typeof parsed.tabId === "string") {
      existing = { tabId: parsed.tabId, at: parsed.at };
    }
  } catch {
    existing = null;
  }

  if (existing && existing.tabId !== tabId && now() - existing.at < leaseMs) {
    return {
      acquired: false,
      readOnly: true,
      kind: "lock-file",
      reason: `lock file held by ${existing.tabId}`,
      async release() {},
      async heartbeat() {},
    };
  }

  const writeLease = async (): Promise<void> => {
    const body: LockFileBody = { tabId, at: now() };
    const slash = lockPath.lastIndexOf("/");
    if (slash > 0 && vfs.mkdir) await vfs.mkdir(lockPath.slice(0, slash), { recursive: true });
    await vfs.write(lockPath, JSON.stringify(body), { createParents: true });
  };
  await writeLease();

  return {
    acquired: true,
    readOnly: false,
    kind: "lock-file",
    async release() {
      try {
        if (vfs.rm) await vfs.rm(lockPath, { force: true });
      } catch {
        // best effort
      }
    },
    async heartbeat() {
      await writeLease();
    },
  };
}

/** Read-only banner text shared by the UI. */
export const READ_ONLY_BANNER = "只读模式：另一个标签页持有写锁。关闭其他标签页后刷新即可写入。";

// ---------------------------------------------------------------------------
// Sync controller
// ---------------------------------------------------------------------------

export interface SyncableVfs {
  sync(): Promise<void>;
  pendingWrites(): number;
}

export interface UnloadTargetLike {
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

export interface SyncControllerOptions {
  target?: UnloadTargetLike | null;
  onPending?: (pending: number) => void;
}

export class SyncController {
  private readonly vfs: SyncableVfs;
  private readonly target: UnloadTargetLike | null;
  private readonly onPending?: (pending: number) => void;
  private readonly handler = (event: any): string | void => {
    const pending = this.vfs.pendingWrites();
    if (pending <= 0) return;
    this.onPending?.(pending);
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    if (event) event.returnValue = "Writes are still queued; reload will wait for sync().";
    return "Writes are still queued; reload will wait for sync().";
  };

  constructor(vfs: SyncableVfs, options: SyncControllerOptions = {}) {
    this.vfs = vfs;
    this.target = options.target ?? defaultUnloadTarget();
    this.onPending = options.onPending;
  }

  pending(): number {
    return this.vfs.pendingWrites();
  }

  /** Flush the queue and the backend; safe to call before unload/unmount. */
  async sync(): Promise<void> {
    await this.vfs.sync();
  }

  installUnloadGuard(): () => void {
    if (!this.target) return () => {};
    this.target.addEventListener("beforeunload", this.handler);
    return () => this.target!.removeEventListener("beforeunload", this.handler);
  }
}

function defaultUnloadTarget(): UnloadTargetLike | null {
  const candidate = globalThis as unknown as Partial<UnloadTargetLike>;
  if (typeof candidate.addEventListener === "function" && typeof candidate.removeEventListener === "function") {
    return candidate as UnloadTargetLike;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

export interface StorageEstimateLike {
  persisted: boolean;
  usage?: number;
  quota?: number;
  error?: string;
}

export interface StorageManagerLike {
  persist?(): Promise<boolean>;
  persisted?(): Promise<boolean>;
  estimate?(): Promise<{ usage?: number; quota?: number }>;
}

/** Ask the browser to keep OPFS data out of best-effort eviction. */
export async function requestPersistentStorage(
  storage: StorageManagerLike | null | undefined = (globalThis as { navigator?: { storage?: StorageManagerLike } })
    .navigator?.storage,
): Promise<StorageEstimateLike> {
  if (!storage) return { persisted: false, error: "navigator.storage is unavailable" };
  try {
    let persisted = storage.persisted ? await storage.persisted() : false;
    if (!persisted && storage.persist) persisted = await storage.persist();
    const estimate = storage.estimate ? await storage.estimate() : {};
    return { persisted, usage: estimate.usage, quota: estimate.quota };
  } catch (error) {
    return { persisted: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** One-shot helper: lease + persist + unload guard. */
export async function setupSingleWriter(options: {
  name?: string;
  vfs?: LeaseVfsLike | null;
  lockPath?: string;
  storage?: StorageManagerLike | null;
  syncable?: SyncableVfs | null;
  target?: UnloadTargetLike | null;
}): Promise<{
  lease: WriterLease;
  readOnly: boolean;
  storage: StorageEstimateLike;
  uninstallGuard: () => void;
  controller: SyncController | null;
}> {
  const lease = await acquireWriterLease(options.name ?? "oa.workspace.writer", {
    vfs: options.vfs,
    lockPath: options.lockPath,
  });
  const storage = await requestPersistentStorage(options.storage);
  const controller = options.syncable ? new SyncController(options.syncable, { target: options.target }) : null;
  const uninstallGuard = controller ? controller.installUnloadGuard() : () => {};
  return { lease, readOnly: lease.readOnly, storage, uninstallGuard, controller };
}

export function assertWritable(lease: WriterLease): void {
  if (lease.readOnly) {
    throw new VfsError("EROFS", READ_ONLY_BANNER);
  }
}