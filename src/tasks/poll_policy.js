// newapi · GAP-002: polling / failure-classification policy (pure logic)
//
// Mirrors upstream new-api @ 185e1e5:
//   service/task_polling.go::classifyPollHTTP      -> classifyPollHttp
//   service/task_polling.go::recordPollFailure     -> pollFailureOutcome
//                                                    (consecutive-failure cutoff)
//   service/task_polling.go::sweepTimedOutTasks    -> timeoutReason
//   constant/env.go / common/init.go               -> TASK_POLL_MAX_FAILURES=20,
//                                                     TASK_TIMEOUT_MINUTES=4320
//   service/system_task.go runner / asyncTaskPollHandler.Interval() (15s)
//   model/system_task.go                           -> lease row in D1 `options`
//                                                     (KV/Redis in upstream)
//
// Divergence from upstream, on purpose: the Cloudflare Worker runs on a cron
// tick (one minute at the finest Cloudflare offers), so the lease TTL is
// measured in whole seconds and the default timeout is 1h rather than 72h —
// a paid generation job that has not answered in an hour is stuck. Both are
// env-tunable (TASK_TIMEOUT_SEC / TASK_POLL_LEASE_SEC).
//
// No D1 / network here so every boundary is unit tested (tests/test_task_polling.mjs).

export const POLL_CLASS = Object.freeze({
  OK: 'ok',
  NOT_FOUND: 'not_found',
  AUTH: 'auth',
  TRANSIENT: 'transient',
  OTHER_CLIENT: 'other_client',
  UNRECOGNIZED: 'unrecognized',
  TRANSPORT: 'transport_error',
});

// Upstream env.go defaults.
export const DEFAULT_POLL_MAX_FAILURES = 20;   // TASK_POLL_MAX_FAILURES (<=0 disables)
export const DEFAULT_TIMEOUT_MINUTES = 4320;   // TASK_TIMEOUT_MINUTES (<=0 disables)

export const POLL_FAIL_REASON = 'Failed to query the upstream task status';
export const NOT_FOUND_REASON = 'Upstream task not found';
export const TIMEOUT_REASON = 'Task timed out';

// Fixed sentences, as upstream does: the operator-visible copy of *why* a task
// was given up lives in the Worker log, never leaked into the client view.
export function classifyPollHttp(statusCode) {
  const s = Math.trunc(Number(statusCode));
  if (!Number.isFinite(s) || s <= 0) return POLL_CLASS.TRANSIENT;
  if (s >= 200 && s < 300) return POLL_CLASS.OK;
  if (s === 404 || s === 410) return POLL_CLASS.NOT_FOUND;
  if (s === 401 || s === 403) return POLL_CLASS.AUTH;
  if (s === 429 || s >= 500) return POLL_CLASS.TRANSIENT;
  if (s >= 400 && s < 500) return POLL_CLASS.OTHER_CLIENT;
  return POLL_CLASS.TRANSIENT;
}

// Classification of a poll whose HTTP response could not be read at all
// (fetch threw / body unreadable): upstream records it as a transport error,
// i.e. a consecutive failure that counts toward the cutoff.
export function classifyTransport() {
  return POLL_CLASS.TRANSPORT;
}

// Upstream recordPollFailure:
//   - NOT_FOUND is handled by the caller (task fails immediately);
//   - an unrecognised 2xx body fails immediately (a provider that answers
//     but whose task id we cannot find is not going to start answering);
//   - every other failure (transport, 401/403, 429, 5xx, 4xx) increments
//     `poll_failures`, and reaching TASK_POLL_MAX_FAILURES gives up.
// Returns {count, giveUp, retryable, reason}.
export function pollFailureOutcome(pollFailures, maxFailures = DEFAULT_POLL_MAX_FAILURES) {
  const previous = Math.max(0, Math.trunc(Number(pollFailures) || 0));
  const count = previous + 1;
  const max = Math.trunc(Number(maxFailures));
  const giveUp = Number.isFinite(max) && max > 0 && count >= max;
  // TASK_POLL_MAX_FAILURES = 0 keeps the task alive until the timeout sweep
  // (upstream semantics: "the 72h sweep remains the only backstop").
  return { count, giveUp, retryable: !giveUp, reason: giveUp ? POLL_FAIL_REASON : '' };
}

// What the poller should do for one non-OK classification.
//   {kind:'fail'}               terminal failure (refund); caller decides reason
//   {kind:'count'}               consecutive-failure bookkeeping, keep waiting
export function pollDecision({ class: cls, httpStatus = 0 } = {}) {
  switch (cls) {
    case POLL_CLASS.OK: return { kind: 'ok' };
    case POLL_CLASS.NOT_FOUND: return { kind: 'fail', reason: NOT_FOUND_REASON, class: cls };
    case POLL_CLASS.UNRECOGNIZED: return { kind: 'count', class: cls, httpStatus };
    default: return { kind: 'count', class: cls || POLL_CLASS.TRANSIENT, httpStatus };
  }
}

// Upstream sweepTimedOutTasks: unfinished tasks older than the cutoff fail.
// `ageSeconds` is measured from submit (fallback: creation).
export function isTimedOut({ timeoutSec, now, anchor }) {
  const limit = Math.trunc(Number(timeoutSec));
  const start = Math.trunc(Number(anchor));
  if (!(limit > 0) || !(start > 0)) return false;
  return Number(now) - start >= limit;
}

// ------------------------------------------------------------------ lease --

export const LEASE_OPTION_KEY = 'TaskPollingLease';
export const DEFAULT_LEASE_SEC = 50;   // < one minute tick, > one run
export const LEASE_MARGIN_SEC = 10;    // runs are capped at TTL - margin

// Upstream uses system_task rows + a lock TTL (systemTaskLockTTL/3 heartbeat).
// D1 has no Redis SET NX, so the lease is a row in `options` taken over with
// one conditional UPSERT (same pattern as db.acquireLogExportLock): it only
// succeeds while the current holder's lease has expired.
export function leaseAcquireSql() {
  return `INSERT INTO options (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
    WHERE CAST(COALESCE(json_extract(options.value, '$.until'), 0) AS INTEGER) <= ?
    RETURNING value`;
}

// Acquire-or-takeover. `existing` is the current lease value (string | null).
// Returns {acquired, token, until} — acquired=false means another run is live.
export function planLease(existing, { now, ttlSec = DEFAULT_LEASE_SEC, token }) {
  const nowS = Math.trunc(Number(now));
  const ttl = Math.min(600, Math.max(10, Math.trunc(Number(ttlSec)) || DEFAULT_LEASE_SEC));
  let current = null;
  try { current = existing ? JSON.parse(existing) : null; } catch { current = null; }
  const until = Math.trunc(Number(current?.until) || 0);
  if (until > nowS) return { acquired: false, holder: String(current?.token || ''), until, ttl };
  return {
    acquired: true,
    token: String(token || ''),
    until: nowS + ttl,
    ttl,
    // A run may not outlive the lease minus a margin, or a slow tick would
    // overlap with the next one and double-poll the same tasks.
    budgetSec: Math.max(1, ttl - LEASE_MARGIN_SEC),
  };
}

export function leaseValue({ token, until }) {
  return JSON.stringify({ token, until });
}

// Renew only while we still hold it (another tick may have taken over).
export function leaseRenewSql() {
  return 'UPDATE options SET value = ? WHERE key = ? AND value = ?';
}

export function leaseReleaseSql() {
  return 'DELETE FROM options WHERE key = ? AND value = ?';
}

// ------------------------------------------------------------- scheduling --

function envInt(value, fallback, min, max) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// GAP-002 knobs (all optional env; no wrangler.toml edit needed to tune):
//   TASK_POLL_MAX_FAILURES  consecutive poll failures before a task fails and
//                           is refunded (default 20; <=0 = disabled, like
//                           upstream, leaving the timeout sweep as backstop)
//   TASK_TIMEOUT_SEC        read by protocol.js::taskConfig (not duplicated)
//   TASK_POLL_LEASE_SEC     lease TTL (default 50, 10..600)
//   TASK_POLL_CRON          the cron expression scheduledTaskPoll answers
//                           (default every minute)
export const DEFAULT_POLL_CRON = '* * * * *';

export function pollingConfig(env = {}) {
  let maxFailures = DEFAULT_POLL_MAX_FAILURES;
  const rawMax = env.TASK_POLL_MAX_FAILURES;
  if (rawMax !== undefined && rawMax !== null && String(rawMax).trim() !== '') {
    const n = Math.trunc(Number(rawMax));
    if (Number.isFinite(n)) maxFailures = Math.min(1000, n); // <=0 = disabled
  }
  return {
    maxFailures,
    leaseSec: envInt(env.TASK_POLL_LEASE_SEC, DEFAULT_LEASE_SEC, 10, 600),
    cron: String(env.TASK_POLL_CRON || DEFAULT_POLL_CRON).trim() || DEFAULT_POLL_CRON,
  };
}

// Which cron schedule a `scheduled` invocation belongs to. Cloudflare passes
// event.cron = the schedule that fired; manual/dev triggers may pass ''.
// Run the task poller when:
//   - the expression matches TASK_POLL_CRON, or
//   - the event has no expression (dev, `wrangler dev --test-scheduled`, paw),
//   - never when the event is explicitly some other schedule.
export function shouldRunOnSchedule(eventCron, cfg = pollingConfig()) {
  const fired = String(eventCron ?? '').trim();
  if (!fired) return true;
  return fired === cfg.cron;
}

// The full cron list a deployment needs once this module is wired in. Returned
// rather than patched into wrangler.toml (not editable from this session).
export function recommendedCrons(existing = []) {
  const list = Array.isArray(existing) ? existing.map(String) : [];
  if (!list.includes(DEFAULT_POLL_CRON)) list.push(DEFAULT_POLL_CRON);
  return list;
}
