// Self-gate for black-box suites that require a reachable live Worker.
//
// Contract (hard):
//   * ONLY a network-unreachable BASE may short-circuit the suite, and then it
//     prints exactly one `SKIP: ...` line and exits 0.
//   * If BASE answers with ANY HTTP status the probe returns and the suite runs
//     every assertion unchanged. Assertion failures must always surface as
//     rc != 0 — this helper never swallows them and never downgrades them.
//
// Probe a cheap route; we only care that a TCP/HTTP response arrives, so any
// status code (200/401/404/…) counts as reachable. A single fetch throw can be
// a transient connection blip, so retry briefly before declaring it
// unreachable — a reachable Worker must run the full suite.
export async function gateOrExit(base, suite, { attempts = 3, timeoutMs = 3000, backoffMs = 250 } = {}) {
  const url = String(base || '').replace(/\/+$/, '');
  let reachable = false;
  let lastErr = null;
  for (let i = 0; i < attempts && !reachable; i++) {
    try {
      await fetch(url + '/api/status', { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
      reachable = true; // any HTTP response (even 4xx/5xx) means it is listening
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, backoffMs));
    }
  }
  if (!reachable) {
    const why = lastErr?.cause?.code || lastErr?.code || lastErr?.name || 'unreachable';
    console.log(`SKIP: ${suite} — BASE ${url || '(unset)'} unreachable (${why}); live assertions not run`);
    process.exit(0);
  }
}
