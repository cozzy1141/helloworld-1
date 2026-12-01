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
 * Ownership: OA vault write-side (2026-12-01) / F1 persistence boundary.
 */

import { collectSecretValues } from "./secret-sink.ts";

export const REDACTED = "[REDACTED]";

/**
 * Remove every known secret from a payload. Short values (< 6 chars) are
 * ignored because replacing them would corrupt ordinary prose; no real
 * credential is that short.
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
  return { text: output, redacted };
}

/**
 * The live whitelist: every value currently held by the default secret sink,
 * plus any caller-supplied extras (deduplicated, empty values dropped).
 */
export function activeSecretValues(extra: readonly string[] = []): string[] {
  const values = new Set<string>();
  for (const value of collectSecretValues()) if (value) values.add(value);
  for (const value of extra) if (value) values.add(value);
  return [...values];
}

/** One-shot scrub for sinks that only need the cleaned string. */
export function scrubPersistedText(text: string, extra: readonly string[] = []): string {
  return redactSecrets(text, activeSecretValues(extra)).text;
}
