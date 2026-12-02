/**
 * Shared best-effort D1 log writer for the Worker proxies (audit 1834 F2/F3/F4).
 *
 * Every Worker-side row used to be written through a private `logToD1()` copy in
 * `proxy.ts` / `mcp.ts` with three defects that this module closes:
 *
 *   F2  Only the "we reached upstream" and "upstream blew up" branches logged.
 *       The 429 (throttled) and 400/403 (rejected target) branches returned first,
 *       so the traffic an operator actually wants to see left **no** row at all.
 *       `writeD1Log()` is now called from those branches too — same schema, same
 *       best-effort contract (a logging failure can never change the response).
 *
 *   F3  `client_hash` was never bound, so it was NULL on every Worker-written row
 *       and neither IP nor session could be attributed. The row now carries
 *       `client_hash = SHA-256(<platform client ip>)[0..16]` (DESIGN.md §4) and the
 *       app-provided session id as a *label* in `attrs.session`.
 *       No plaintext IP is persisted: the IP only ever lives in `client_hash` and
 *       in the in-memory bucket key (`ratelimit.sessionKey()`).
 *
 *   F4  A missing `logs` table (or a broken binding) was swallowed by an empty
 *       `catch`, so rows disappeared silently and nobody could tell logging was
 *       off. Failures now emit one structured `console.warn` JSON line
 *       (`{ pi_log: 1, ... attrs: { code: "D1_LOG_FAILED", reason } }`) — the same
 *       shape `src/logger.js` uses for its own D1 failures — deduped per reason
 *       per isolate so a broken table cannot flood the log, and counted in
 *       `d1LogFailureCount()` as an in-isolate observable signal.
 *
 * CANNOT-TELL (read before quoting any of this as a production fact):
 *   Attribution correctness **at the production edge** cannot be established from
 *   this cut. There are no Cloudflare credentials here and production D1 was never
 *   touched. In particular `cf-connecting-ip` is authoritative **only** when the
 *   request really passed the Cloudflare edge; under `miniflare` / `wrangler dev`
 *   the value is a plain request header, so a client can set (or omit) it and the
 *   resulting `client_hash` is forgeable in dev. The same is true of the rate-limit
 *   bucket key (see `ratelimit.ts:clientIp()`). Everything verified here is
 *   dev/local behaviour with a mock D1 binding.
 */

import { clientIp } from "./ratelimit.ts";

/** Minimal D1 surface this module needs (kept structural so tests can fake it). */
interface D1PreparedLike {
  bind(...values: unknown[]): D1PreparedLike;
  run(): Promise<unknown>;
}

export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedLike;
}

/** Environment slice a proxy needs to log; `DB` absent ⇒ no D1 logging. */
export interface D1LogEnv {
  /** Existing logging D1 (`logs` table). Optional. */
  DB?: D1DatabaseLike;
}

/** One row for the shared `logs` table (`schema.sql` §logs). */
export interface D1LogRow {
  ts: number;
  traceId: string;
  level: "info" | "warn" | "error";
  /** `code_proxy` | `mcp_proxy` (existing values, dashboards depend on them). */
  kind: string;
  service: string;
  env: string;
  route: string;
  method: string;
  status: number;
  durMs: number;
  msg: string;
  attrs: Record<string, unknown>;
  /** `SHA-256(ip)[0..16]`; omit ⇒ column is left NULL. */
  clientHash?: string | null;
  /** Default `worker` (matches the pre-existing writer). */
  ingestSrc?: string;
}

/** Injection seam for tests; defaults to a `pi_log`-shaped `console.warn`. */
export interface D1LogHooks {
  warn?: (message: string, attrs: Record<string, unknown>) => void;
  /**
   * `ExecutionContext.waitUntil`, i.e. the runtime's slot for post-response work.
   * A D1 write's rejection is only observable if something keeps the isolate alive
   * for it; without this slot the local runtime simply drops a rejected write
   * (measured: `run()` neither resolves nor rejects and no warning is printed).
   * Pass it from the Worker entry and a failed write can never be silent.
   */
  waitUntil?: (task: Promise<unknown>) => void;
}

const LOGS_INSERT =
  `INSERT INTO logs (ts_ms, ts, trace_id, level, kind, service, env, route, method, status, dur_ms, msg, attrs, client_hash, ingest_src)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/* ------------------------------------------------------------------ SHA-256 */

/**
 * Round constants for SHA-256 (FIPS 180-4 §4.2.2).
 * Kept local so the Worker bundle gains no dependency.
 */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/**
 * Synchronous `SHA-256(input)` as lowercase hex, truncated to 16 chars.
 *
 * Synchronous on purpose: the D1 write is fire-and-forget and its `prepare()`
 * must stay synchronous, so the digest cannot come from `crypto.subtle` (Promise).
 * Verified byte-for-byte against `node:crypto` in
 * `tests/oa_d1_log_hash_20261202.test.ts`.
 */
export function sha256Hex16(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const paddedLength = (((bytes.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const bitLength = bytes.length * 8;
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("")
    .slice(0, 16);
}

/**
 * Attribution digest for a request: `SHA-256(<client ip>)[0..16]`.
 *
 * Input derivation is the same one the limiter uses for the bucket key
 * (`ratelimit.clientIp()`), so a row's `client_hash` identifies exactly the bucket
 * that was enforced — the IP, never the client-controlled session header. Falls
 * back to the literal `anon` when no IP header exists, matching `src/logger.js`.
 */
export function clientHashFor(request: Request): string {
  // Same derivation, one implementation: `clientIp()` is also the bucket key.
  return sha256Hex16(clientIp(request) || "anon");
}

/* ------------------------------------------------------------ failure signal */

const MAX_WARN_REASONS = 32;
const warnedReasons = new Set<string>();
let failureCount = 0;
let skippedCount = 0;

/** In-isolate observable signal: how many D1 writes failed (F4). */
export function d1LogFailureCount(): number {
  return failureCount;
}

/** In-isolate observable signal: how many rows were skipped because `DB` is absent. */
export function d1LogSkippedCount(): number {
  return skippedCount;
}

/** Test/harness hook: forget dedupe + counters (never called by production code). */
export function resetD1LogDiagnostics(): void {
  warnedReasons.clear();
  failureCount = 0;
  skippedCount = 0;
}

function defaultWarn(message: string, attrs: Record<string, unknown>): void {
  try {
    console.warn(JSON.stringify({ pi_log: 1, level: "warn", kind: "system", msg: message, attrs }));
  } catch {
    // A logger that throws must not break the request path.
  }
}

function warnOnce(
  code: string,
  source: string,
  reason: string,
  hooks: D1LogHooks | undefined,
  extra: Record<string, unknown> = {},
): void {
  const key = `${code}:${source}:${reason}`;
  if (warnedReasons.has(key)) return;
  if (warnedReasons.size >= MAX_WARN_REASONS) warnedReasons.clear();
  warnedReasons.add(key);
  (hooks?.warn ?? defaultWarn)("d1 log write failed", { code, source, reason, ...extra });
}

/* ------------------------------------------------------------------- writer */

/**
 * Best-effort insert into `logs`. Never throws and never affects the response: a
 * missing binding is announced once, a failing statement is announced once per
 * distinct reason (F4), and both are counted.
 *
 * Returns a task that always resolves, and hands it to `hooks.waitUntil` when the
 * runtime gave us one. When there is no deferred slot the caller must `await` the
 * task (see the handlers) — otherwise a rejected D1 write is dropped by the
 * runtime and F4 would be "fixed" only on paper.
 */
export function writeD1Log(env: D1LogEnv, row: D1LogRow, hooks?: D1LogHooks): Promise<void> {
  const db = env?.DB;
  if (!db || typeof db.prepare !== "function") {
    skippedCount += 1;
    warnOnce("D1_LOG_NO_DB", row.kind, "DB binding missing (DB env var / logs table not configured)", hooks, {
      status: row.status,
    });
    return Promise.resolve();
  }
  try {
    const statement = db
      .prepare(LOGS_INSERT)
      .bind(
        row.ts,
        new Date(row.ts).toISOString(),
        row.traceId,
        row.level,
        row.kind,
        row.service,
        row.env,
        row.route,
        row.method,
        row.status,
        row.durMs,
        row.msg,
        JSON.stringify(row.attrs),
        row.clientHash ?? null,
        row.ingestSrc ?? "worker",
      );
    const task = Promise.resolve(statement.run()).then(
      () => undefined,
      (error: unknown) => {
        failureCount += 1;
        warnOnce("D1_LOG_FAILED", row.kind, errorMessage(error), hooks, { status: row.status });
      },
    );
    hooks?.waitUntil?.(task);
    return task;
  } catch (error) {
    // D1 `prepare()` can fail synchronously (e.g. a missing table on some drivers).
    failureCount += 1;
    warnOnce("D1_LOG_FAILED", row.kind, errorMessage(error), hooks, { status: row.status });
    return Promise.resolve();
  }
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Keep the reason short and free of anything that could carry a secret.
  return message.replace(/\s+/g, " ").slice(0, 200);
}
