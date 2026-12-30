// newapi · SSRF R2/R3 ops hardening · make the two escape hatches loud.
//
// R3 finding (reverify 1872): the two opt-outs are silent global bypasses —
//   SSRF_DNS_POST_RESOLVE=false  closes the DNS half (no post-resolve vetting)
//   SSRF_ALLOW_PRIVATE_IP=1      closes the IP half (loopback / RFC1918 allowed)
// Opening either one leaves no trace in the Worker log stream, so an operator
// (or an auditor) cannot tell a hardened deployment from a bypassed one. This
// module emits one WARN per open hatch, carrying the gate name and the security
// consequence, and one INFO confirmation when the posture is the hardened one.
//
// Contract:
//   - existing log channel only (console.warn / console.log -> Workers Logs
//     level=warn / level=info). No new logging framework, no bindings.
//   - no secret, no env value, no channel URL is ever echoed. The message names
//     the flag and states the consequence; the posture is described as
//     open/closed, never as the raw configured string.
//   - at most one report per isolate (module-level memo), fired from the
//     request wrapper the worker already installs (src/security/index.js
//     withSecurity.fetch) — i.e. the first request that lands on the isolate,
//     the closest thing to "startup" a Workers isolate has.
//   - observation only: nothing here decides, allows or denies a request. The
//     validation logic itself (validateUrl / post-resolve / per-hop redirect
//     re-check) is untouched.
//
// WARN vs INFO for the DNS half: `dnsPostResolve` is false in two distinct
// situations — (a) SSRF_DNS_POST_RESOLVE was configured, to a falsy value, i.e.
// someone opened the hatch (WARN), and (b) nobody configured it and the runtime
// leaves it off, which is only the Node unit-test runner where the gate is off
// on purpose so no suite dials real DoH (src/security/index.js
// `dnsPostResolveEnabled`). (b) is not an operator decision and must not cry
// wolf on every unit-test process, so it is one INFO note instead of a WARN —
// still never silent. `dnsConfigured` carries that distinction in from the
// caller, so this module never re-implements the env parsing or runtime probe.

const GATES = {
  dns: 'SSRF_DNS_POST_RESOLVE',
  privateIp: 'SSRF_ALLOW_PRIVATE_IP',
};

// One sentence per hatch: gate name + what stops being checked.
const DNS_LINE = `[ssrf] WARN escape hatch open: ${GATES.dns} — post-resolve DNS validation is bypassed for channel outbound requests; hostnames are no longer vetted after resolution, so a domain that resolves inside the network reaches the relay path.`;
const PRIVATE_LINE = `[ssrf] WARN escape hatch open: ${GATES.privateIp} — private / reserved IP targets are allowed for channel outbound requests; loopback, RFC1918 and link-local (cloud metadata) endpoints become dialable.`;
const DNS_RUNTIME_OFF_LINE = `[ssrf] note: ${GATES.dns} is inactive on this runtime (non-Workers default); deployed Workers keep post-resolve DNS validation on unless it is explicitly disabled.`;
const CLOSED_LINE = `[ssrf] post-resolve validation active (both escape hatches closed: ${GATES.dns} on, ${GATES.privateIp} off)`;

// Isolate-scoped memo: `${dnsPostResolve}:${allowPrivateIp}` of the last report.
let reported = null;

// Test hook: forget the memo so a suite can observe the startup report again.
export function resetSsrfHatchReport() { reported = null; }

export function ssrfHatchLines({ dnsPostResolve = true, allowPrivateIp = false, dnsConfigured = true } = {}) {
  const lines = [];
  if (dnsPostResolve === false) {
    if (dnsConfigured) lines.push({ gate: GATES.dns, level: 'warn', text: DNS_LINE });
    else lines.push({ gate: GATES.dns, level: 'info', text: DNS_RUNTIME_OFF_LINE });
  }
  if (allowPrivateIp === true) lines.push({ gate: GATES.privateIp, level: 'warn', text: PRIVATE_LINE });
  return lines;
}

// Emit the posture report once per isolate. `gates` carries the already
// computed booleans (the caller owns the env parsing so this module never
// re-implements defaults):
//   dnsPostResolve  — post-resolve DoH vetting active for the outbound path
//   dnsConfigured   — SSRF_DNS_POST_RESOLVE is set to a non-empty value
//   allowPrivateIp  — private / reserved destinations permitted
// Returns a small summary (also used by the test suite); an already-reported
// posture returns { skipped: true } unless opts.force is set.
export function reportSsrfHatchPosture(gates = {}, opts = {}) {
  const dnsPostResolve = gates.dnsPostResolve !== false;
  const dnsConfigured = gates.dnsConfigured === true;
  const allowPrivateIp = gates.allowPrivateIp === true;
  const key = `${dnsPostResolve}:${dnsConfigured}:${allowPrivateIp}`;
  const lines = ssrfHatchLines({ dnsPostResolve, allowPrivateIp, dnsConfigured });
  const summary = {
    dnsPostResolve,
    dnsConfigured,
    allowPrivateIp,
    openGates: lines.filter((l) => l.level === 'warn').map((l) => l.gate),
  };
  if (!opts.force && reported === key) return { ...summary, skipped: true };
  reported = key;

  const log = opts.log || (typeof console !== 'undefined' ? console : null);
  if (log) {
    for (const line of lines) {
      // info -> console.info when available (Workers maps it to level=info),
      // else console.log; both are the existing log channel.
      const sink = line.level === 'warn' ? log.warn : (log.info || log.log);
      try { sink.call(log, line.text); } catch { /* logging must never break a request */ }
    }
    if (summary.openGates.length === 0 && dnsPostResolve) {
      try { log.log(CLOSED_LINE); } catch { /* ditto */ }
    }
  }
  return { ...summary, emitted: lines.length, skipped: false };
}

export const SSRF_HATCH_GATES = GATES;
export const SSRF_HATCH_CLOSED_LINE = CLOSED_LINE;
