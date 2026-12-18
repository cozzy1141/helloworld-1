/**
 * Write-side secret boundary (2026-12-01, simplified 2026-12-14).
 *
 * Settings the user types (gateway URL, model, provider API key) live in the
 * browser's own site storage — that is the whole point of the settings panel:
 * fill once, reload, keep sending. What this module still guards is *output*:
 * every non-empty secret a session has seen is kept in a plain in-memory `Map`
 * so transcripts, session records, task/cron text and error copy can redact it
 * before it is persisted, rendered or echoed.
 *
 * Scope of "memory": the sink is not serialized, not logged and not exposed on
 * `globalThis` under a guessable name. Appending a value is append-only for the
 * lifetime of the page: even `remove()`/`clear()` keep it in
 * `seenValues()` so a stale redaction set never leaks a previously-seen key.
 *
 * Ownership: write-side secret boundary (2026-12-01) / passphrase-storage
 * removal follow-up (2026-12-14).
 */

/** Stable credential key for the provider API key (shared with 14C3 naming). */
export const SETTINGS_CREDENTIAL_KEY = "OA_PROVIDER_API_KEY" as const;

/** Prefix for per-server MCP auth-header values; the secret never appears in it. */
export const MCP_AUTH_HEADER_KEY_PREFIX = "OA_MCP_AUTH_HEADER" as const;

/**
 * Logical secret key for one MCP server's auth-header value. The server id is
 * already sanitized (`mcpServerId`), so the key carries no secret material.
 */
export function mcpAuthHeaderSecretKey(serverId: string, headerName: string): string {
  return `${MCP_AUTH_HEADER_KEY_PREFIX}.${serverId}.${headerName.toLowerCase()}`;
}

/**
 * The whole write-side surface. Intentionally synchronous and in-memory only:
 * it exists for redaction, not for persistence (site storage is written by the
 * settings module directly).
 */
export interface SecretSink {
  /** Store `plaintext` under `key`; an empty value deletes the entry. */
  put(key: string, plaintext: string): void;
  /** Plaintext for `key`, or `undefined` when this session has none. */
  get(key: string): string | undefined;
  remove(key: string): void;
  has(key: string): boolean;
  /** Logical keys currently held (never their values). */
  keys(): string[];
  /**
   * Append-only memory of every non-empty value this session ever held —
   * including values that `remove()` / `clear()` already dropped. Persistence
   * boundaries redact against `everSeen ∪ live`, so rotating a secret cannot
   * rewrite the rotated-out value verbatim (F1-V3).
   *
   * Optional so an out-of-tree host sink that predates this method still
   * satisfies the interface; a sink without it degrades to live-only redaction.
   */
  everSeenValues?(): readonly string[];
  /** Drop every held value (tests / explicit lock). The ever-seen memory stays. */
  clear(): void;
}

/**
 * Bound on the ever-seen memory (values, not bytes). A session that really
 * rotates a credential 128 times is pathological; keeping a hard cap means the
 * write-side boundary cannot grow without limit in a long-lived tab.
 *
 * Residual (A4 R-c, half-registered): once a value falls out of `seen` (FIFO,
 * >128 distinct values) it is no longer in `activeSecretValues()`, so the next
 * persistence write emits it verbatim — the eviction itself is memory-only, but
 * its consequence is plaintext in the `SessionStore` mirror and the history
 * backend. A secret stamped into an old transcript therefore becomes writable
 * again simply because the operator rotated the credential enough times.
 * Registered, not fixed: raising the cap only moves the boundary.
 * Locked by `tests/oa_a4_secret_seen_eviction.test.ts` (known-residual
 * lock-in + control group). The consequences-visible branch of that file is
 * BLOCKED-CODEKNIFE by design — see the run_RED call there.
 */
export const MAX_EVER_SEEN_VALUES = 128;

function assertKey(key: string): void {
  if (typeof key !== "string" || !key.trim()) {
    throw new Error("secret sink: key must be a non-empty string");
  }
}

/** Session-scoped, in-memory only. Nothing here can reach a storage API. */
export class MemorySecretSink implements SecretSink {
  private readonly values = new Map<string, string>();
  /** Insertion-ordered, append-only; never cleared by remove()/clear(). */
  private readonly seen = new Set<string>();

  put(key: string, plaintext: string): void {
    assertKey(key);
    if (typeof plaintext !== "string") {
      throw new Error("secret sink: plaintext must be a string");
    }
    if (!plaintext) {
      this.values.delete(key);
      return;
    }
    this.values.set(key, plaintext);
    this.remember(plaintext);
  }

  /** FIFO-capped append: the oldest values fall out once the cap is reached. */
  private remember(plaintext: string): void {
    if (this.seen.has(plaintext)) return;
    this.seen.add(plaintext);
    while (this.seen.size > MAX_EVER_SEEN_VALUES) {
      const oldest = this.seen.values().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  everSeenValues(): readonly string[] {
    return Array.from(this.seen);
  }

  get(key: string): string | undefined {
    assertKey(key);
    return this.values.get(key);
  }

  remove(key: string): void {
    assertKey(key);
    this.values.delete(key);
  }

  has(key: string): boolean {
    assertKey(key);
    return this.values.has(key);
  }

  keys(): string[] {
    return Array.from(this.values.keys());
  }

  clear(): void {
    // Deliberately keeps `seen`: a locked session must not start rewriting the
    // values it already learned about into the next save.
    this.values.clear();
  }

  /** Non-enumerable so a stray `JSON.stringify(sink)` cannot emit secrets. */
  toJSON(): Record<string, never> {
    return {};
  }
}

let currentSink: SecretSink = new MemorySecretSink();

/** The sink every write point uses by default. */
export function defaultSecretSink(): SecretSink {
  return currentSink;
}

/**
 * Every plaintext currently held by `sink` (never the logical keys). Persistence
 * boundaries use this as their redaction whitelist, so a new secret class added
 * with `put()` is covered without editing each sink.
 */
export function collectSecretValues(sink: SecretSink = currentSink): string[] {
  const out: string[] = [];
  for (const key of sink.keys()) {
    const value = sink.get(key);
    if (value) out.push(value);
  }
  return out;
}

/**
 * Every value the sink ever held this session (rotated-out values included).
 * Sinks that predate the optional method contribute nothing, so callers always
 * union this with `collectSecretValues()`, never substitute it.
 */
export function collectEverSeenValues(sink: SecretSink = currentSink): string[] {
  if (typeof sink.everSeenValues !== "function") return [];
  try {
    return [...sink.everSeenValues()].filter((value) => typeof value === "string" && value.length > 0);
  } catch {
    return [];
  }
}

/**
 * Swap the active sink (host/tests). Returns a restore callback so callers can
 * scope the swap instead of leaving global state dirty.
 */
export function configureSecretSink(sink: SecretSink): () => void {
  const previous = currentSink;
  currentSink = sink;
  return () => {
    currentSink = sink === currentSink ? previous : currentSink;
  };
}

/** Drop every held secret and start a fresh in-memory sink (tests / lock). */
export function resetSecretSink(): void {
  currentSink = new MemorySecretSink();
}

/**
 * Build a storage payload that provably cannot carry the secret it was derived
 * from: if `secret` is non-empty and still appears in `payload`, the write is
 * refused (`false`) instead of storing it. Defense in depth for the two write
 * points — the payloads are already built from explicit public projections.
 */
export function payloadCarriesSecret(payload: string, secret: string): boolean {
  return Boolean(secret) && payload.includes(secret);
}
