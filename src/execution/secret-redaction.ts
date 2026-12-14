/**
 * Shared secret boundary for every persistence sink that can hold user text.
 *
 * The F1 fix (OA session history) originally redacted only the IndexedDB
 * history payload. The localStorage mirror (`SessionStore`) and the
 * localStorage history fallback were separate write paths, and the caller only
 * knew about the provider API key. This module centralises both halves:
 *
 *   - `activeSecretValues()` enumerates **every** value held by the session
 *     `SecretSink` (provider key + all `OA_MCP_AUTH_HEADER.*` values), so a
 *     future secret class is covered without touching each call site;
 *   - `redactSecrets()` / `scrubPersistedText()` replace any occurrence in a
 *     payload before it is encoded and handed to a storage API.
 *
 * Redaction (rather than rejection) keeps the rest of the transcript/task
 * usable while making "the secret is absent from the persisted bytes" a
 * mechanically testable property.
 *
 * Ownership: write-side secret boundary (2026-12-01) / F1 persistence boundary.
 */

import { collectEverSeenValues, collectSecretValues } from "./secret-sink.ts";

export const REDACTED = "[REDACTED]";

/**
 * Minimum contiguous run of a known secret that is treated as a leak.
 *
 * Why 12: F1-V2 showed a 47-char sidebar title cutting a secret mid-value, so a
 * whole-value match can never fire there, and such a cut can leave as few as 12
 * characters (`reports/oa-f1fix3-20261202/fragment-threshold-boundary.txt`:
 * minRun 12 catches that survivor, 13 and 16 miss it).
 *
 * Measured cost on this repo's own corpus (29,159 lines, real credential
 * shapes): 0 lines redacted at 8, 10 and 12. The cost only shows up for values
 * that embed an ordinary word -- `session-<entropy>` collides with prose at 8
 * (73 lines), `authorization-<entropy>` collides with the HTTP header name at
 * 12 (9 lines). 12 is thus the mandated floor and the smallest run that still
 * covers a 12-char truncation survivor.
 */
export const MIN_SECRET_FRAGMENT = 12;

/**
 * Remove every known secret from a payload. Short values (< 6 chars) are
 * ignored because replacing them would corrupt ordinary prose; no real
 * credential is that short.
 *
 * Two passes, deliberately: the whole-value pass (rounds 1-2) and the
 * contiguous-fragment pass (round 3) that catches a secret cut by truncation.
 */
export function redactSecrets(text: string, secrets: readonly string[]): { text: string; redacted: boolean } {
  let output = text;
  let redacted = false;
  for (const secret of secrets) {
    if (!secret || secret.length < 6) continue; // too short to be a credential
    if (!output.includes(secret)) continue;
    output = output.split(secret).join(REDACTED);
    redacted = true;
  }
  const fragments = redactSecretFragments(output, secrets);
  if (fragments.redacted) {
    output = fragments.text;
    redacted = true;
  }
  return { text: output, redacted };
}

function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  if (ranges.length < 2) return ranges;
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [ranges[0]];
  for (let index = 1; index < ranges.length; index += 1) {
    const last = merged[merged.length - 1];
    const current = ranges[index];
    if (current[0] <= last[1]) {
      if (current[1] > last[1]) last[1] = current[1];
    } else {
      merged.push(current);
    }
  }
  return merged;
}

/**
 * Substring fallback: redact any run of >= `minRun` contiguous characters that
 * also occurs inside a known secret.
 *
 * Truncation is lossy, so "the payload contains the secret" is the wrong test;
 * the invariant this enforces is "the payload contains no >= minRun window of
 * the secret".
 *
 * Implementation: one alternation (`w1|w2|...`) of every secret window,
 * compiled once per whitelist and scanned natively by the regex engine, then
 * each hit is grown to its maximal secret run. Measured on a 260 KB payload:
 * 3.9 ms for a 1-secret whitelist and 88 ms for the 128-value cap, versus
 * 104-845 ms for a per-window `indexOf` loop and ~100 ms for a hand-rolled
 * rolling hash (per-char JS is slow on the target VM, native scanning is not).
 * A zero-width lookahead would catch overlapping hits directly but costs 21 ms
 * even for 1 secret, so hits are merged instead — the union of all reported
 * ranges is the full run either way.
 *
 * Secrets shorter than `minRun` are skipped (no window to match); inputs above
 * `MAX_FRAGMENT_SECRET_LENGTH` are skipped too, since they are not
 * credential-shaped and are still covered by whole-value redaction.
 */
export function redactSecretFragments(
  text: string,
  secrets: readonly string[],
  minRun: number = MIN_SECRET_FRAGMENT,
): { text: string; redacted: boolean } {
  if (!text || minRun < 4 || text.length < minRun) return { text, redacted: false };
  const candidates = [
    ...new Set(
      secrets.filter(
        (value) => typeof value === "string" && value.length >= minRun && value.length <= MAX_FRAGMENT_SECRET_LENGTH,
      ),
    ),
  ];
  if (candidates.length === 0) return { text, redacted: false };

  // window -> every (secret, offset) pair it came from, so a hit can be grown
  // to the maximal run without a second scan.
  const owners = new Map<string, Array<[string, number]>>();
  for (const secret of candidates) {
    for (let offset = 0; offset + minRun <= secret.length; offset += 1) {
      const window = secret.slice(offset, offset + minRun);
      const existing = owners.get(window);
      if (existing) existing.push([secret, offset]);
      else owners.set(window, [[secret, offset]]);
    }
  }
  const matcher = fragmentMatcher(owners);
  if (!matcher) return { text, redacted: false };

  const ranges: Array<[number, number]> = [];
  matcher.lastIndex = 0;
  for (;;) {
    const match = matcher.exec(text);
    if (!match) break;
    for (const [secret, offset] of owners.get(match[0]) ?? []) {
      let start = match.index;
      let begin = offset;
      let end = match.index + minRun;
      let finish = offset + minRun;
      while (begin > 0 && start > 0 && text.charCodeAt(start - 1) === secret.charCodeAt(begin - 1)) {
        start -= 1;
        begin -= 1;
      }
      while (finish < secret.length && end < text.length && text.charCodeAt(end) === secret.charCodeAt(finish)) {
        end += 1;
        finish += 1;
      }
      ranges.push([start, end]);
    }
  }
  if (ranges.length === 0) return { text, redacted: false };

  let output = "";
  let cursor = 0;
  for (const [start, end] of mergeRanges(ranges)) {
    if (end <= cursor) continue;
    const from = Math.max(start, cursor);
    output += text.slice(cursor, from) + REDACTED;
    cursor = end;
  }
  return { text: output + text.slice(cursor), redacted: true };
}

/**
 * Above this a "secret" is not credential-shaped, and a 12-char fragment of it
 * would not be identifiable anyway; skipping it keeps the compiled window
 * alternation bounded (~224 KB of source in the absolute worst case of 128
 * values x 128 chars). Whole-value redaction still applies to such inputs.
 */
const MAX_FRAGMENT_SECRET_LENGTH = 128;

/** Compiled alternation, cached so per-record saves do not recompile it. */
let fragmentMatcherKey: string | null = null;
let fragmentMatcherRegex: RegExp | null = null;

function fragmentMatcher(owners: ReadonlyMap<string, unknown>): RegExp | null {
  const patterns = [...owners.keys()];
  const key = patterns.join("\u0001");
  if (key === fragmentMatcherKey && fragmentMatcherRegex) return fragmentMatcherRegex;
  try {
    const regex = new RegExp(patterns.map(escapeRegExp).join("|"), "g");
    fragmentMatcherKey = key;
    fragmentMatcherRegex = regex;
    return regex;
  } catch {
    return null;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Defense in depth for credentials the caller did not (or could not) put in the
 * sink: common key/token shapes are scrubbed structurally. This is what lets a
 * standalone `SessionStore.save(record)` stay clean even when an old caller
 * does not pass a whitelist. It is intentionally narrow (prefixed token shapes
 * and Bearer values), so ordinary prose is untouched.
 */
const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
];

export function redactCredentialShapes(text: string): { text: string; redacted: boolean } {
  let output = text;
  let redacted = false;
  for (const pattern of CREDENTIAL_SHAPES) {
    const next = output.replace(pattern, REDACTED);
    if (next !== output) redacted = true;
    output = next;
  }
  return { text: output, redacted };
}

/** Whitelist redaction + structural credential shapes, in one call. */
export function scrubText(text: string, secrets: readonly string[]): { text: string; redacted: boolean } {
  const shaped = redactCredentialShapes(text);
  const listed = redactSecrets(shaped.text, secrets);
  return { text: listed.text, redacted: shaped.redacted || listed.redacted };
}

/**
 * The whitelist every persistence boundary redacts against: live sink values
 * (this session) ∪ ever-seen values (rotated out earlier this session) ∪
 * caller-supplied extras, deduplicated, empties dropped.
 *
 * Residual (A4 R-c): this whitelist is blind to values that fell out of the
 * sink's ever-seen FIFO (>128). A payload carrying such a value is written
 * unchanged — see `tests/oa_a4_secret_seen_eviction.test.ts`.
 */
export function activeSecretValues(extra: readonly string[] = []): string[] {
  const values = new Set<string>();
  for (const value of collectSecretValues()) if (value) values.add(value);
  for (const value of collectEverSeenValues()) if (value) values.add(value);
  for (const value of extra) if (value) values.add(value);
  return [...values];
}

/** One-shot scrub for sinks that only need the cleaned string. */
export function scrubPersistedText(text: string, extra: readonly string[] = []): string {
  return scrubText(text, activeSecretValues(extra)).text;
}
