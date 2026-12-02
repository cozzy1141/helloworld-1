/**
 * Memory-only vault unlock session (OA 14C2 UI slice, 2026-12-02).
 *
 * This module owns the *lifecycle* of a vault unlock, never the vault format:
 * `secret-vault.ts` keeps the AES-GCM envelopes and `host-credentials.ts` keeps
 * the env/vault source split. What was missing on `main` was the UI-facing
 * handle: nothing could put the resolver into `vault` mode, observe the lock
 * state, or take the unlock away again on idle. This file adds exactly that.
 *
 * Contract (all fail-closed):
 *   - The passphrase is validated (non-empty, minimum length) before the
 *     resolver is touched. Validation never performs a network request and
 *     never writes storage.
 *   - While unlocked the passphrase lives in one module-private `Uint8Array`
 *     and nowhere else. `lock()` / idle timeout / dispose `fill(0)` it and drop
 *     the reference; the resolver drops its vault handle, so the next
 *     credential read must unlock again (no handle reuse).
 *   - Locked / timed-out / vault-unavailable reads reject with a structured,
 *     secret-free error before any storage or network access.
 *   - Defaults are unchanged for the shipped deployment: no resolver, or a
 *     resolver whose source is `env`, reports `unavailable` (`VAULT-UNAVAILABLE`)
 *     and every credential call keeps its existing path. `OA_SECRET_SOURCE`
 *     is never read or written here, and its default stays `env`.
 *
 * Idle policy (documented decision for the report): the deadline is the wall
 * clock — time spent with the tab hidden counts, hiding never extends a
 * session. Timers in hidden tabs are throttled by browsers, so every
 * `visibilitychange` and every credential read re-checks the deadline instead
 * of trusting the timer alone.
 *
 * Honest limitation: JS strings are immutable and cannot be zeroed. The
 * passphrase therefore exists transiently as a string (caller's form state and
 * the KDF call) before the byte buffer becomes the only resident copy. This
 * module zeroes every buffer it owns; it cannot zero engine-internal copies.
 * See `reports/oa-14c2-vault-ui-20261202.md` §limits.
 */

import { CredentialResolutionError, type CredentialResolver } from "./host-credentials.ts";

/** Default idle timeout: 15 minutes. Injectable per deployment/test. */
export const DEFAULT_VAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

/** Minimum accepted passphrase length (weak-passphrase gate, client side only). */
export const MIN_VAULT_PASSPHRASE_LENGTH = 8;

/** Shown when no vault handle is reachable: never a silent env downgrade. */
export const VAULT_UNAVAILABLE_CODE = "VAULT-UNAVAILABLE" as const;

export type VaultSessionStatus = "unavailable" | "locked" | "unlocked" | "timed-out";

export type VaultUnlockFailureCode =
  | typeof VAULT_UNAVAILABLE_CODE
  | "EMPTY_PASSPHRASE"
  | "WEAK_PASSPHRASE"
  | "UNLOCK_FAILED";

export type VaultLockReason = "manual" | "timeout" | "dispose";

/** Structured unlock failure. Messages are code-only: no passphrase, no plaintext. */
export class VaultUnlockError extends Error {
  readonly code: VaultUnlockFailureCode;
  /** Resolver-side code (e.g. `DECRYPT_FAILED`) when the failure came from the vault. */
  readonly resolverCode: string | null;

  constructor(code: VaultUnlockFailureCode, resolverCode?: string | null) {
    super(
      resolverCode === undefined || resolverCode === null
        ? `vault unlock failed: ${code}`
        : `vault unlock failed: ${code} (${resolverCode})`,
    );
    this.name = "VaultUnlockError";
    this.code = code;
    this.resolverCode = resolverCode ?? null;
  }
}

export interface VaultTimers {
  now(): number;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export interface VaultVisibilitySource {
  readonly visibilityState?: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface VaultSessionSnapshot {
  status: VaultSessionStatus;
  /** `env` means the deployment has not selected the vault; values are unchanged. */
  source: "env" | "vault" | "none";
  idleTimeoutMs: number;
  /** Absolute wall-clock deadline while unlocked; null otherwise. */
  expiresAt: number | null;
  /** True while the zeroizable passphrase buffer is resident (unlocked only). */
  passphraseResident: boolean;
  lastFailure: VaultUnlockFailureCode | null;
  /** Resolver-side code for the last failed unlock (code-only). */
  lastFailureResolverCode: string | null;
}

export interface VaultSessionOptions {
  resolver?: CredentialResolver | null;
  idleTimeoutMs?: number;
  timers?: VaultTimers;
  now?: () => number;
  setTimer?: VaultTimers["setTimer"];
  clearTimer?: VaultTimers["clearTimer"];
  /** Optional visibility source; defaults to `globalThis.document` when present. */
  visibility?: VaultVisibilitySource | null;
  /**
   * Optional key used to *verify* the passphrase right after unlock. Only used
   * when the key is present in the vault index; a failed decrypt then rejects
   * the unlock instead of reporting a false "unlocked".
   */
  verifyKey?: string | null;
  /** Test/observability hook: receives the resident passphrase buffer. */
  onSecretBuffer?: (bytes: Uint8Array) => void;
}

export interface VaultSession {
  subscribe(listener: () => void): () => void;
  snapshot(): VaultSessionSnapshot;
  unlock(passphrase: string): Promise<void>;
  lock(reason?: VaultLockReason): void;
  /** Fail-closed credential read: refuses unless unlocked and inside the deadline. */
  resolveCredential(key: string): Promise<string>;
  /** Remaining idle time in ms, or null when not unlocked. */
  remainingMs(): number | null;
  dispose(): void;
  readonly idleTimeoutMs: number;
}

/** Zero a byte buffer in place (no-op for null). */
export function zeroizeBytes(bytes: Uint8Array | null | undefined): void {
  if (bytes && typeof bytes.fill === "function") bytes.fill(0);
}

function encodePassphrase(passphrase: string): Uint8Array {
  const encoder = (globalThis as { TextEncoder?: typeof TextEncoder }).TextEncoder;
  if (typeof encoder === "function") return new encoder().encode(passphrase);
  const out = new Uint8Array(passphrase.length);
  for (let i = 0; i < passphrase.length; i += 1) out[i] = passphrase.charCodeAt(i) & 0xff;
  return out;
}

function defaultTimers(options: VaultSessionOptions): VaultTimers {
  if (options.timers) return options.timers;
  const globalScope = globalThis as {
    Date?: typeof Date;
    setTimeout?: (callback: () => void, ms: number) => unknown;
    clearTimeout?: (handle: unknown) => void;
  };
  const now = options.now ?? (() => (globalScope.Date ? globalScope.Date.now() : Number.NaN));
  const setTimer =
    options.setTimer ??
    ((callback: () => void, ms: number): unknown =>
      typeof globalScope.setTimeout === "function" ? globalScope.setTimeout(callback, ms) : null);
  const clearTimer =
    options.clearTimer ??
    ((handle: unknown): void => {
      if (handle !== null && handle !== undefined && typeof globalScope.clearTimeout === "function") {
        globalScope.clearTimeout(handle);
      }
    });
  return { now, setTimer, clearTimer };
}

function defaultVisibility(options: VaultSessionOptions): VaultVisibilitySource | null {
  if (options.visibility !== undefined) return options.visibility;
  const candidate = (globalThis as { document?: VaultVisibilitySource }).document;
  if (
    candidate &&
    typeof candidate.addEventListener === "function" &&
    typeof candidate.removeEventListener === "function"
  ) {
    return candidate;
  }
  return null;
}

/** Map a resolver failure to an unlock failure without leaking any secret. */
function resolverCodeOf(error: unknown): string | null {
  if (error instanceof CredentialResolutionError) return error.code;
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return null;
}

export function createVaultSession(options: VaultSessionOptions = {}): VaultSession {
  const resolver = options.resolver ?? null;
  const source: VaultSessionSnapshot["source"] =
    resolver === null ? "none" : resolver.source === "vault" ? "vault" : "env";
  const idleTimeoutMs =
    typeof options.idleTimeoutMs === "number" && Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
      ? Math.floor(options.idleTimeoutMs)
      : DEFAULT_VAULT_IDLE_TIMEOUT_MS;
  const timers = defaultTimers(options);
  const visibility = defaultVisibility(options);
  const listeners = new Set<() => void>();

  let status: VaultSessionStatus =
    source === "vault" ? (resolver !== null && !resolver.locked ? "unlocked" : "locked") : "unavailable";
  let expiresAt: number | null = status === "unlocked" ? timers.now() + idleTimeoutMs : null;
  let secretBytes: Uint8Array | null = null;
  let lastFailure: VaultUnlockFailureCode | null = null;
  let lastFailureResolverCode: string | null = null;
  let timerHandle: unknown = null;

  let cached: VaultSessionSnapshot = Object.freeze({
    status,
    source,
    idleTimeoutMs,
    expiresAt,
    passphraseResident: secretBytes !== null,
    lastFailure,
    lastFailureResolverCode,
  });

  function rebuild(): void {
    cached = Object.freeze({
      status,
      source,
      idleTimeoutMs,
      expiresAt,
      passphraseResident: secretBytes !== null,
      lastFailure,
      lastFailureResolverCode,
    });
  }

  function notify(): void {
    rebuild();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A broken subscriber must never keep the vault unlocked or block a lock.
      }
    }
  }

  function clearTimer(): void {
    if (timerHandle !== null) {
      timers.clearTimer(timerHandle);
      timerHandle = null;
    }
  }

  function armTimer(): void {
    clearTimer();
    if (status !== "unlocked" || expiresAt === null) return;
    const remaining = Math.max(0, expiresAt - timers.now());
    // setTimeout saturates above 2^31-1 ms; clamp so long timeouts still re-arm.
    timerHandle = timers.setTimer(() => {
      timerHandle = null;
      if (status !== "unlocked") return;
      applyLock("timeout");
      notify();
    }, Math.min(remaining, 2_147_483_647));
  }

  function dropSecret(): void {
    zeroizeBytes(secretBytes);
    secretBytes = null;
  }

  function applyLock(reason: VaultLockReason): void {
    clearTimer();
    dropSecret();
    expiresAt = null;
    if (source === "vault") {
      try {
        resolver?.lock();
      } catch {
        // lock() only clears the handle; a throw here must not leave the bytes resident.
      }
      status = reason === "timeout" ? "timed-out" : "locked";
      return;
    }
    status = "unavailable";
  }

  function lockNow(reason: VaultLockReason): void {
    applyLock(reason);
    notify();
  }

  /** Enforce the wall-clock deadline lazily (timer throttling in hidden tabs). */
  function enforceDeadline(): void {
    if (status !== "unlocked" || expiresAt === null) return;
    if (timers.now() < expiresAt) return;
    applyLock("timeout");
    notify();
  }

  const onVisibilityChange = (): void => {
    // Hidden time counts (no extension), and a background-throttled timer is
    // caught up here the moment visibility flips back.
    enforceDeadline();
  };

  if (visibility) {
    try {
      visibility.addEventListener("visibilitychange", onVisibilityChange);
    } catch {
      // A hostile/partial document object must not break lock semantics.
    }
  }

  async function unlock(passphrase: string): Promise<void> {
    lastFailure = null;
    lastFailureResolverCode = null;
    if (source !== "vault" || !resolver) {
      lastFailure = VAULT_UNAVAILABLE_CODE;
      notify();
      throw new VaultUnlockError(VAULT_UNAVAILABLE_CODE);
    }
    const candidate = typeof passphrase === "string" ? passphrase : "";
    if (candidate.trim().length === 0) {
      lastFailure = "EMPTY_PASSPHRASE";
      notify();
      throw new VaultUnlockError("EMPTY_PASSPHRASE");
    }
    if (candidate.length < MIN_VAULT_PASSPHRASE_LENGTH) {
      lastFailure = "WEAK_PASSPHRASE";
      notify();
      throw new VaultUnlockError("WEAK_PASSPHRASE");
    }

    // Lock first: a previous handle is never reused for a new passphrase.
    applyLock("manual");
    try {
      resolver.unlock(candidate);
      const verifyKey = options.verifyKey;
      if (verifyKey) {
        // Only verify keys the index actually holds; otherwise a correct
        // passphrase on an empty vault would be rejected as UNKNOWN_KEY.
        const keys = await resolver.listKeys();
        if (keys.some((entry) => entry.name === verifyKey)) {
          const probe = await resolver.resolve(verifyKey);
          // The probe value is discarded immediately; it is never returned.
          void probe;
        }
      }
    } catch (error) {
      applyLock("manual");
      const resolverCode = resolverCodeOf(error);
      lastFailure = "UNLOCK_FAILED";
      lastFailureResolverCode = resolverCode;
      notify();
      throw new VaultUnlockError("UNLOCK_FAILED", resolverCode);
    }

    secretBytes = encodePassphrase(candidate);
    try {
      options.onSecretBuffer?.(secretBytes);
    } catch {
      // Observability must not block a successful unlock.
    }
    status = "unlocked";
    expiresAt = timers.now() + idleTimeoutMs;
    armTimer();
    notify();
  }

  function touch(): void {
    expiresAt = timers.now() + idleTimeoutMs;
    armTimer();
    notify();
  }

  async function resolveCredential(key: string): Promise<string> {
    if (source !== "vault" || !resolver) {
      throw new VaultUnlockError(VAULT_UNAVAILABLE_CODE);
    }
    enforceDeadline();
    if (status !== "unlocked") {
      // Fail-closed before any storage read: the resolver is already locked.
      throw new CredentialResolutionError("VAULT_LOCKED");
    }
    const value = await resolver.resolve(key);
    touch();
    return value;
  }

  return {
    idleTimeoutMs,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot(): VaultSessionSnapshot {
      return cached;
    },
    unlock,
    lock(reason: VaultLockReason = "manual"): void {
      lockNow(reason);
    },
    resolveCredential,
    remainingMs(): number | null {
      if (status !== "unlocked" || expiresAt === null) return null;
      return Math.max(0, expiresAt - timers.now());
    },
    dispose(): void {
      clearTimer();
      dropSecret();
      expiresAt = null;
      if (source === "vault") {
        try {
          resolver?.lock();
        } catch {
          // ignore
        }
      }
      if (visibility) {
        try {
          visibility.removeEventListener("visibilitychange", onVisibilityChange);
        } catch {
          // ignore
        }
      }
      listeners.clear();
      status = source === "vault" ? "locked" : "unavailable";
      rebuild();
    },
  };
}
