/**
 * Unit tests for the sync `client_hash` helper (audit 1834 F3).
 *
 * The Worker must fill `client_hash` (DESIGN.md §4: `SHA-256(cf-connecting-ip)`
 * first 16 hex, irreversible) **without** making the best-effort D1 write
 * asynchronous: `logToD1` is fire-and-forget and callers/tests already assume the
 * `INSERT INTO logs` was prepared synchronously. So the digest is computed with a
 * small synchronous SHA-256 that must agree byte-for-byte with `node:crypto`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { clientHashFor, sha256Hex16 } from "../worker/src/d1log.ts";

function reference(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

test("sha256Hex16 matches node:crypto across block boundaries", () => {
  const inputs = [
    "",
    "a",
    "anon",
    "203.0.113.9",
    "x".repeat(55),
    "x".repeat(56),
    "x".repeat(63),
    "x".repeat(64),
    "x".repeat(65),
    "x".repeat(200),
    "会话标签-session-✓",
  ];
  for (const input of inputs) {
    assert.equal(sha256Hex16(input), reference(input), `mismatch for length ${input.length}`);
  }
});

test("sha256Hex16 output shape is the DESIGN.md contract (16 lowercase hex)", () => {
  const digest = sha256Hex16("203.0.113.9");
  assert.equal(digest.length, 16);
  assert.match(digest, /^[0-9a-f]{16}$/);
  // Irreversible: the plaintext never appears in the digest.
  assert.equal(digest.includes("203"), false);
});

test("clientHashFor hashes the platform IP, falling back to x-forwarded-for then 'anon'", () => {
  const edge = new Request("https://w.example/x", { headers: { "cf-connecting-ip": "203.0.113.9" } });
  assert.equal(clientHashFor(edge), reference("203.0.113.9"));

  // dev fallback: only the first hop counts (the rest is attacker-controlled)
  const forwarded = new Request("https://w.example/x", { headers: { "x-forwarded-for": "198.51.100.7, 10.0.0.1" } });
  assert.equal(clientHashFor(forwarded), reference("198.51.100.7"));

  const none = new Request("https://w.example/x");
  assert.equal(clientHashFor(none), reference("anon"));
});

test("clientHashFor never returns the plaintext IP", () => {
  const request = new Request("https://w.example/x", { headers: { "cf-connecting-ip": "203.0.113.9" } });
  const digest = clientHashFor(request);
  assert.equal(digest.includes("203.0.113.9"), false);
  assert.match(digest, /^[0-9a-f]{16}$/);
});
