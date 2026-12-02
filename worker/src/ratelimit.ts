/**
 * Worker-side per-IP rate limiting and response size caps (Phase 9).
 *
 * A token bucket **per client IP** (F1 口径: `bucket key = IP`; the app-provided
 * session id is a log label only) lives in isolate memory. It is deliberately
 * simple: the Worker is a proxy, not a ledger, and D1 is only for best-effort
 * logging. The bucket refills continuously, so a burst is capped but a steady
 * `npm install` (many small requests) still proceeds.
 */

export interface RateLimitConfig {
  /** Maximum burst (tokens). */
  capacity: number;
  /** Tokens added per second. */
  refillPerSecond: number;
  /** Hard cap on a single upstream response body, in bytes. */
  maxResponseBytes: number;
}

export const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  capacity: 40,
  refillPerSecond: 10,
  maxResponseBytes: 16 * 1024 * 1024,
};

export interface RateDecision {
  allowed: boolean;
  remaining: number;
  /** Milliseconds until one token is available (0 when allowed). */
  retryAfterMs: number;
}

export class ResponseTooLargeError extends Error {
  readonly code = "RESPONSE_TOO_LARGE";
  readonly status = 413;
  readonly limit: number;
  readonly seen: number;
  constructor(limit: number, seen: number) {
    super(`响应超过上限 ${limit} 字节（已读 ${seen}）`);
    this.name = "ResponseTooLargeError";
    this.limit = limit;
    this.seen = seen;
  }
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export class SessionRateLimiter {
  readonly config: RateLimitConfig;
  private readonly buckets = new Map<string, Bucket>();
  /** Injectable clock for deterministic tests. */
  private readonly clock: () => number;

  constructor(config: Partial<RateLimitConfig> = {}, clock: () => number = () => Date.now()) {
    this.config = { ...DEFAULT_RATE_LIMIT, ...config };
    this.clock = clock;
  }

  /** Take `cost` tokens from a session bucket. */
  take(key: string, cost = 1, now = this.clock()): RateDecision {
    const capacity = this.config.capacity;
    const refill = this.config.refillPerSecond;
    const bucket = this.buckets.get(key) ?? { tokens: capacity, updatedAt: now };
    const elapsed = Math.max(0, now - bucket.updatedAt) / 1000;
    bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refill);
    bucket.updatedAt = now;

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      this.buckets.set(key, bucket);
      return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterMs: 0 };
    }
    this.buckets.set(key, bucket);
    const deficit = cost - bucket.tokens;
    const retryAfterMs = refill > 0 ? Math.ceil((deficit / refill) * 1000) : 60_000;
    return { allowed: false, remaining: Math.floor(bucket.tokens), retryAfterMs };
  }

  /** Reject a declared or actual body larger than the cap. */
  allowBytes(bytes: number): boolean {
    return Number.isFinite(bytes) && bytes >= 0 && bytes <= this.config.maxResponseBytes;
  }

  get maxResponseBytes(): number {
    return this.config.maxResponseBytes;
  }

  reset(): void {
    this.buckets.clear();
  }

  get size(): number {
    return this.buckets.size;
  }
}

/**
 * The platform client IP. It is the **only** enforcement level of the bucket key
 * (audit 1708 §7-S4 / F5) and the input of the `client_hash` attribution digest
 * (audit 1834 F3, see `d1log.clientHashFor()`).
 *
 * F1 口径 (bucket key = IP, session is only a log label): the bucket key is
 * `ip:<client ip>` — see `sessionKey()`. The app-provided `x-oa-session` header is
 * **never** part of the key; it survives only as `sessionLabel()` for logs/audit,
 * so rotating it cannot mint a fresh bucket.
 *
 * `cf-connecting-ip` is written by the Cloudflare edge and cannot be forged
 * there, so it always wins. `x-forwarded-for` only matters in local dev / tests
 * (`wrangler dev` does not set the edge header); its first hop is the client.
 * It is *not* authoritative — an attacker can set it — so it is consulted only
 * when the edge header is missing, and a missing IP collapses every caller into
 * one shared bucket rather than handing out a per-caller one.
 *
 * DEV CAVEAT (audit 1834 F5/F6) — read this before quoting any attribution number:
 * under `miniflare` / `wrangler dev` there is **no edge**, so `cf-connecting-ip` is
 * just a request header the client itself can set, override or omit (our own tests
 * inject it, and the D1 rows then inherit that value verbatim). A forged dev header
 * therefore yields a forged bucket key *and* a forged `client_hash`. Whether the
 * edge is really authoritative in production is CANNOT-TELL from this repo: there
 * are no Cloudflare credentials in this lane and production was never touched. The
 * dev behaviour below is a local test fixture, not evidence about the edge.
 */
export function clientIp(request: Request): string {
  const raw = request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for") ?? "";
  return raw.split(",")[0].trim().slice(0, 64);
}

/**
 * Bucket key for rate limiting. **bucket key = IP, never a client-controlled
 * header** (audit 1708 §7-S4, F1 口径): the app-provided `x-oa-session` used to *be*
 * the key, so rotating it minted a fresh bucket and the limiter was decorative. It
 * is now a second-level label inside the IP bucket — see `sessionLabel()` — which by
 * construction cannot exceed (and can only ever be tightened below) the per-IP
 * cap that §6.1 of the same audit asserts ("different session, same IP ⇒ one
 * bucket"). Attribute it in D1 via `client_hash` (`d1log.clientHashFor()`); no PII
 * beyond the irreversible hash is persisted.
 */
export function sessionKey(request: Request): string {
  const ip = clientIp(request);
  return ip ? `ip:${ip}` : "ip:unknown";
}

/**
 * Second-level label inside the IP bucket: the app-provided session header, for
 * logs/audit only. Never used as a bucket key (that is what made F5 exploitable).
 */
export function sessionLabel(request: Request): string {
  const header = request.headers.get("x-oa-session") ?? request.headers.get("x-session-id");
  return header ? header.slice(0, 128) : "";
}

/**
 * Read a body stream up to `limit` bytes. Throws ResponseTooLargeError as soon
 * as the cap is crossed (so a hostile upstream cannot exhaust memory).
 */
export async function readBodyWithLimit(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > limit) {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancellation failures; we are rejecting anyway.
      }
      throw new ResponseTooLargeError(limit, total);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}