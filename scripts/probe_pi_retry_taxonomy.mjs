#!/usr/bin/env node
/**
 * Repro probe for audit item P1-1 (retry/overflow taxonomy).
 *
 * Usage:  node scripts/probe_pi_retry_taxonomy.mjs [pi-ai package root] [--json]
 *   default root: node_modules/@earendil-works/pi-ai
 *   e.g. compare a pinned tree against a newer tree:
 *     node scripts/probe_pi_retry_taxonomy.mjs /tmp/piai/package
 *
 * Exit code 0 iff every expected classification matches, 1 otherwise.
 * Prints only classification results; no credentials, no network.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const root = path.resolve(args.find((a) => a !== "--json") ?? "node_modules/@earendil-works/pi-ai");

const retry = await import(pathToFileURL(path.join(root, "dist/utils/retry.js")).href);
const overflow = await import(pathToFileURL(path.join(root, "dist/utils/overflow.js")).href);

const classify = (errorMessage) => {
  const message = { role: "assistant", stopReason: "error", errorMessage, provider: "probe" };
  if (overflow.isContextOverflow(message)) return "overflow";
  if (retry.isRetryableAssistantError(message)) return "retryable";
  return "fatal";
};

/** [id, errorMessage, expected class, upstream source] */
const CASES = [
  ["google_malformed_response", "provider stopped with: malformed_response", "retryable", "1.8-F6"],
  [
    "opencodego_body_over_limit",
    "400: upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes in request",
    "overflow",
    "1.8-F6",
  ],
  ["bedrock_throttle_too_many_tokens", "Throttling error: Too many tokens, please wait before trying again.", "retryable", "1.8-F6"],
  ["upstream_sse_stream_failed", "upstream_error: upstream SSE stream failed", "retryable", "1.8-F6"],
  ["gateway_connection_closed", "Connection closed.", "retryable", "1.8-F6"],
  ["node_econnreset", "read ECONNRESET", "retryable", "1.8-F6"],
  ["node_epipe", "write EPIPE", "retryable", "1.8-F6"],
  ["node_etimedout", "connect ETIMEDOUT 1.2.3.4:443", "retryable", "1.8-F6"],
  ["invariant_520", "HTTP 520 from gateway", "retryable", "1.6.1-F2"],
  ["invariant_524", "upstream returned 524", "retryable", "1.6.1-F2"],
  ["invariant_525", "error 525 SSL handshake failed", "retryable", "1.6.1-F2"],
  ["invariant_temporarily_unavailable", "The provider is temporarily unavailable. Retry shortly.", "retryable", "1.6.1-F2"],
  ["invariant_429", "429 rate limit exceeded", "retryable", "1.6.1-F2"],
  ["invariant_overflow_context_window", "Your input exceeds the context window of this model", "overflow", "1.6.1-F3"],
  ["invariant_overflow_prompt_too_long", "prompt is too long: 213462 tokens > 200000 maximum", "overflow", "1.6.1-F3"],
  ["invariant_insufficient_quota", "insufficient_quota", "fatal", "1.6.1-F2"],
  ["invariant_invalid_api_key", "invalid api key", "fatal", "1.6.1-F2"],
];

const rows = CASES.map(([id, message, expected, source]) => {
  const got = classify(message);
  return { id, source, expected, got, pass: got === expected };
});
const failures = rows.filter((r) => !r.pass);

if (asJson) {
  console.log(JSON.stringify({ root, total: rows.length, pass: rows.length - failures.length, rows }, null, 2));
} else {
  for (const r of rows) console.log(`${r.pass ? "PASS" : "FAIL"}\t${r.id}\twant=${r.expected}\tgot=${r.got}`);
  console.log(`SUMMARY ${root} ${rows.length - failures.length}/${rows.length}`);
}
process.exit(failures.length === 0 ? 0 : 1);
