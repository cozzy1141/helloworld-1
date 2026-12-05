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
 *   - When no resolver is injected the session reports `unavailable`
 *     (`VAULT-UNAVAILABLE`) and every credential call keeps its existing path.
 *     `OA_SECRET_SOURCE` is never read or written here; its default is now
 *     `vault` (deployment switch), with explicit `env` as the rollback.
 *   - First-time initialization (`initialize`) is the only creation path: it
 *     re-probes the index, refuses unless provably `empty`, writes the
 *     dedicated verifier entry, verifies it, and only then enters the same
 *     unlocked state `unlock` produces. An empty vault still fail-closes
 *     `unlock` with `NO_VERIFIER`; initialization never downgrades to env.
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

/**
 * Maximum accepted passphrase length (UTF-16 code units). Bounded so a huge
 * pasted string is refused *before* the KDF runs (cheap local-DoS guard).
 */
export const MAX_VAULT_PASSPHRASE_LENGTH = 1024;

/** Shown when no vault handle is reachable: never a silent env downgrade. */
export const VAULT_UNAVAILABLE_CODE = "VAULT-UNAVAILABLE" as const;

/**
 * Shown when the vault holds no envelope at all, so no passphrase can be
 * verified: unlock stays fail-closed instead of guessing.
 */
export const NO_VERIFIER_CODE = "NO_VERIFIER" as const;

/**
 * Dedicated first entry written by `initialize`: its (public, non-secret)
 * plaintext can only be read back with the chosen passphrase, so later
 * unlocks verify against it as a canary exactly like any credential entry.
 * It is deliberately not a credential key, so a provider lookup can never
 * mistake the sentinel for a real API key.
 */
export const VAULT_VERIFIER_KEY = "OA_VAULT_VERIFIER" as const;
export const VAULT_VERIFIER_PLAINTEXT = "oa-vault-verifier/v1" as const;

/** Coarse passphrase-free state used to offer first-time initialization. */
export type VaultInitializationState = "empty" | "ready" | "unavailable";

export type VaultSessionStatus = "unavailable" | "locked" | "unlocked" | "timed-out";

export type VaultUnlockFailureCode =
  | typeof VAULT_UNAVAILABLE_CODE
  | typeof NO_VERIFIER_CODE
  | "EMPTY_PASSPHRASE"
  | "WEAK_PASSPHRASE"
  | "PASSPHRASE_TOO_LONG"
  | "UNLOCK_FAILED"
  | "ALREADY_INITIALIZED"
  | "INIT_FAILED";

export type VaultLockReason = "manual" | "timeout" | "dispose" | "read-failed";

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
  /**
   * Why the session last left `unlocked` (null until the first lock). O1: the
   * surface must tell "wrong passphrase entered at unlock" (`manual`) from
   * "a credential read failed after unlock" (`read-failed`) without re-deriving
   * it from `lastFailure`/resolver codes, which are identical in both cases.
   */
  lastLockReason: VaultLockReason | null;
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
   * Preferred key used to *verify* the passphrase right after unlock. When it
   * is missing/not in the vault index, any other existing envelope is used as
   * a canary instead; when the vault has no envelope at all the unlock is
   * refused with `NO_VERIFIER` (never a false "unlocked").
   */
  verifyKey?: string | null;
  /** Test/observability hook: receives the resident passphrase buffer. */
  onSecretBuffer?: (bytes: Uint8Array) => void;
}

export interface VaultSession {
  subscribe(listener: () => void): () => void;
  snapshot(): VaultSessionSnapshot;
  unlock(passphrase: string): Promise<void>;
  /**
   * First-time creation: validate like `unlock`, re-probe, write+verify the
   * verifier entry, then enter the unlocked state. Refuses when the vault is
   * not provably empty (`ALREADY_INITIALIZED` / `INIT_FAILED`).
   */
  initialize(passphrase: string): Promise<void>;
  /** Passphrase-free probe: `empty` only when no entry can verify a passphrase. */
  probeInitialization(): Promise<VaultInitializationState>;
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

/**
 * Codes that mean "the ciphertext did not decrypt with this passphrase".
 * `INVALID_ENVELOPE` covers AAD/version/parse failures that are equivalent to
 * a failed decrypt; both must relock the session (R2).
 */
const DECRYPT_FAILURE_CODES: ReadonlySet<string> = new Set(["DECRYPT_FAILED", "INVALID_ENVELOPE"]);

function isDecryptFailure(code: string | null): boolean {
  return code !== null && DECRYPT_FAILURE_CODES.has(code);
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
  let lastLockReason: VaultLockReason | null = null;
  let timerHandle: unknown = null;

  let cached: VaultSessionSnapshot = Object.freeze({
    status,
    source,
    idleTimeoutMs,
    expiresAt,
    passphraseResident: secretBytes !== null,
    lastFailure,
    lastFailureResolverCode,
    lastLockReason,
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
      lastLockReason,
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
    lastLockReason = reason;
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

  /**
   * R1: prove the passphrase against real ciphertext *before* any `unlocked`
   * state exists. The preferred `verifyKey` is tried first; when it is absent
   * from the index (the 2005 §4.4 case) any other envelope acts as a canary.
   * One readable envelope proves the passphrase; zero readable envelopes means
   * zero evidence — the unlock is rejected (fail-closed), never assumed.
   *
   * Cost: a wrong passphrase decrypts up to one envelope per vault key (each a
   * local KDF). No network, no storage write; the passphrase cap (R4) bounds
   * the input side of that cost. `verifyKey` restores the single KDF fast path.
   */
  async function verifyPassphrase(verifyKey: string | null): Promise<void> {
    if (!resolver) throw new VaultUnlockError(VAULT_UNAVAILABLE_CODE);
    let keys: { name: string }[];
    try {
      keys = await resolver.listKeys();
    } catch {
      // No readable index → there is no verifier material at all. Fail closed
      // as NO_VERIFIER (a corrupt/missing index is not evidence of a correct
      // passphrase, and internal storage details stay out of the copy).
      throw new VaultUnlockError(NO_VERIFIER_CODE);
    }
    if (keys.length === 0) throw new VaultUnlockError(NO_VERIFIER_CODE);
    const ordered =
      verifyKey === null
        ? keys
        : [
            ...keys.filter((entry) => entry.name === verifyKey),
            ...keys.filter((entry) => entry.name !== verifyKey),
          ];
    let lastResolverCode: string | null = null;
    for (const entry of ordered) {
      try {
        // The plaintext is discarded immediately; it is never returned here.
        await resolver.resolve(entry.name);
        return;
      } catch (error) {
        lastResolverCode = resolverCodeOf(error) ?? lastResolverCode;
      }
    }
    throw new VaultUnlockError("UNLOCK_FAILED", lastResolverCode ?? "DECRYPT_FAILED");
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

  /** Shared local passphrase gate for unlock and first-time initialization. */
  function passphraseProblem(candidate: string): VaultUnlockFailureCode | null {
    if (candidate.trim().length === 0) return "EMPTY_PASSPHRASE";
    if (candidate.length < MIN_VAULT_PASSPHRASE_LENGTH) return "WEAK_PASSPHRASE";
    if (candidate.length > MAX_VAULT_PASSPHRASE_LENGTH) return "PASSPHRASE_TOO_LONG";
    return null;
  }

  /** The single unlocked-state entry shared by unlock and initialize. */
  function enterUnlocked(candidate: string): void {
    secretBytes = encodePassphrase(candidate);
    try {
      options.onSecretBuffer?.(secretBytes);
    } catch {
      // Observability must not block a successful unlock.
    }
    lastLockReason = null;
    status = "unlocked";
    expiresAt = timers.now() + idleTimeoutMs;
    armTimer();
    notify();
  }

  async function probeInitialization(): Promise<VaultInitializationState> {
    if (source !== "vault" || !resolver || typeof resolver.probeIndexState !== "function") {
      return "unavailable";
    }
    if (status === "unlocked") return "ready";
    try {
      return await resolver.probeIndexState();
    } catch {
      return "unavailable";
    }
  }

  async function initialize(passphrase: string): Promise<void> {
    lastFailure = null;
    lastFailureResolverCode = null;
    if (
      source !== "vault" ||
      !resolver ||
      typeof resolver.put !== "function" ||
      typeof resolver.probeIndexState !== "function"
    ) {
      lastFailure = VAULT_UNAVAILABLE_CODE;
      notify();
      throw new VaultUnlockError(VAULT_UNAVAILABLE_CODE);
    }
    const candidate = typeof passphrase === "string" ? passphrase : "";
    const problem = passphraseProblem(candidate);
    if (problem !== null) {
      lastFailure = problem;
      notify();
      throw new VaultUnlockError(problem);
    }
    // Re-probe immediately before writing: initialization is offered only for
    // a provably empty index, and must never overwrite an existing vault.
    const probe = await probeInitialization();
    if (probe === "ready") {
      lastFailure = "ALREADY_INITIALIZED";
      notify();
      throw new VaultUnlockError("ALREADY_INITIALIZED");
    }
    if (probe !== "empty") {
      lastFailure = "INIT_FAILED";
      notify();
      throw new VaultUnlockError("INIT_FAILED");
    }
    // Lock first: a previous handle is never reused for the new passphrase.
    applyLock("manual");
    try {
      resolver.unlock(candidate);
      await resolver.put(VAULT_VERIFIER_KEY, VAULT_VERIFIER_PLAINTEXT);
      await verifyPassphrase(options.verifyKey ?? null);
    } catch (error) {
      applyLock("manual");
      if (error instanceof VaultUnlockError) {
        lastFailure = error.code;
        lastFailureResolverCode = error.resolverCode;
        notify();
        throw error;
      }
      const resolverCode = resolverCodeOf(error);
      lastFailure = "INIT_FAILED";
      lastFailureResolverCode = resolverCode;
      notify();
      throw new VaultUnlockError("INIT_FAILED", resolverCode);
    }
    enterUnlocked(candidate);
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
    const problem = passphraseProblem(candidate);
    if (problem !== null) {
      lastFailure = problem;
      notify();
      throw new VaultUnlockError(problem);
    }

    // Lock first: a previous handle is never reused for a new passphrase.
    applyLock("manual");
    try {
      resolver.unlock(candidate);
      await verifyPassphrase(options.verifyKey ?? null);
    } catch (error) {
      applyLock("manual");
      if (error instanceof VaultUnlockError) {
        lastFailure = error.code;
        lastFailureResolverCode = error.resolverCode;
        notify();
        throw error;
      }
      const resolverCode = resolverCodeOf(error);
      lastFailure = "UNLOCK_FAILED";
      lastFailureResolverCode = resolverCode;
      notify();
      throw new VaultUnlockError("UNLOCK_FAILED", resolverCode);
    }

    enterUnlocked(candidate);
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
    let value: string;
    try {
      value = await resolver.resolve(key);
    } catch (error) {
      const resolverCode = resolverCodeOf(error);
      if (isDecryptFailure(resolverCode)) {
        // R2: a decrypt failure means the resident passphrase no longer opens
        // the vault (corrupt/rotated envelope). Fail closed *and* relock: wipe
        // the passphrase, drop the resolver handle and disarm the idle timer.
        applyLock("read-failed");
        lastFailure = "UNLOCK_FAILED";
        lastFailureResolverCode = resolverCode;
        notify();
      }
      throw error;
    }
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
    initialize,
    probeInitialization,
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
