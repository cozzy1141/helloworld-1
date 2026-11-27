/**
 * Worker-side per-session rate limiting and response size caps (Phase 9).
 *
 * A token bucket per session key lives in isolate memory. It is deliberately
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
 * Stable-enough session key. Prefer the app-provided session header; fall back
 * to the platform IP hint. No PII is stored — this is only a bucket key.
 */
export function sessionKey(request: Request): string {
  const header = request.headers.get("x-oa-session") ?? request.headers.get("x-session-id");
  if (header) return `s:${header.slice(0, 128)}`;
  const ip = request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for") ?? "anon";
  return `ip:${ip.split(",")[0].trim().slice(0, 64)}`;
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