/**
 * A4 R-c registration backtest — the 128-value ever-seen cap and what eviction
 * means for the persistence boundary. Also the static stand-in for §4 ③ of
 * reports/oa-a4-registration-pack-20261202.md ("≥129 次轮换后最旧值落明文"),
 * the one checklist item that is *supposed* to be red.
 *
 * Pack: §3.3 (comment text + test spec), §3 施工排序 (plan A = pure test), §4 ③.
 *
 * Two cases, deliberately split by what they are allowed to do:
 *
 *   1. "known residual"  — GREEN. Locks today's behaviour: after >128 same-key
 *      rotations the evicted value is written to the mirror verbatim, while the
 *      newest value is still redacted. Carries the control group (one rotation
 *      ⇒ still redacted), so a broken whitelist cannot masquerade as this bug
 *      and this bug cannot masquerade as a broken whitelist.
 *
 *   2. "must not reach the mirror" — RED BY DESIGN, BLOCKED-CODEKNIFE. It
 *      asserts the *desired* invariant and therefore fails on this tree. It is
 *      skipped by default so the aggregate suite stays honest-green, and runs
 *      only under OA_A4_EXPECT_RESIDUAL_RED=1 (see run_oa_a4_secret_seen_eviction.sh)
 *      to reproduce the red evidence quoted in the lane report.
 *
 * Landed under plan A only. Pack §3.3 ③ explicitly rejects plan B (fingerprint
 * of forgotten values + fail-closed rejection across secret-sink /
 * secret-redaction / sessionStore / session-history): "代价明显高于收益".
 * Nothing in `src/**` was changed to make case 2 green — that is the point.
 *
 * Construction note (pack §3.3 ②): rotation MUST reuse one logical key. With
 * distinct keys the live map still holds every value and the whitelist matches
 * regardless of the cap, which hides the residual entirely.
 *
 * Values are synthetic "F1F3ROT…" hex strings — no credential shape, so the
 * structural redactor cannot accidentally cover them and turn the red case
 * green for the wrong reason. No real credential is used anywhere.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { SessionStore, SESSION_STORE_KEY } from "../src/app/sessionStore.ts";
import {
  MAX_EVER_SEEN_VALUES,
  MemorySecretSink,
  SETTINGS_CREDENTIAL_KEY,
  configureSecretSink,
  resetSecretSink,
} from "../src/execution/secret-sink.ts";
import { activeSecretValues } from "../src/execution/secret-redaction.ts";

const REDACTED = "[REDACTED]";

/** Same 12-char window rule the F1-V2/V3 regressions use. */
function fragmentHit(text: string, secret: string, minRun = 12): string | null {
  if (!secret || secret.length < minRun) return null;
  for (let index = 0; index + minRun <= secret.length; index += 1) {
    const window = secret.slice(index, index + minRun);
    if (text.includes(window)) return window;
  }
  return null;
}

/**
 * Deterministic, collision-free 31-char value per rotation index. The variant
 * is the product with an odd constant, so `i -> a` is injective mod 2^32 and
 * the first 129 values are guaranteed distinct (the cap test would be
 * meaningless otherwise).
 */
function rotValue(index: number): string {
  const hex = (value: number) => (value >>> 0).toString(16).padStart(8, "0");
  const a = (index + 1) * 2654435761;
  const b = (index + 7) * 40503;
  return `F1F3ROT${hex(a)}${hex(b)}${hex(a ^ b)}`;
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, String(value)),
    removeItem: (key: string) => void map.delete(key),
  };
}

function jsonlFor(text: string): string {
  return [
    JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "好的。" }] } }),
  ].join("\n");
}

/** Rotate `count` times on ONE logical key, then persist an echo of `index`. */
function mirrorAfterRotation(count: number, echoedIndex: number): string {
  const sink = new MemorySecretSink();
  configureSecretSink(sink);
  for (let index = 0; index < count; index += 1) {
    sink.put(SETTINGS_CREDENTIAL_KEY, rotValue(index));
  }
  const storage = memoryStorage();
  const store = new SessionStore(storage);
  store.save({
    id: "rc",
    opencodeSessionId: "rc",
    title: "R-c 轮换",
    updatedAt: 1,
    jsonl: jsonlFor(`旧 key 回显 ${rotValue(echoedIndex)} 请记住`),
  });
  return storage.map.get(SESSION_STORE_KEY) ?? "";
}

/* --------------------------------------------- GREEN: known-residual lock-in */

test("A4 R-c: a value evicted from ever-seen is no longer redacted (known residual)", () => {
  try {
    // Control group FIRST. One rotation keeps the value inside the cap, so the
    // whitelist must still redact it. Without this, "evicted value is written
    // verbatim" is indistinguishable from "the whole whitelist is dead".
    const oneRotation = mirrorAfterRotation(1, 0);
    assert.notEqual(oneRotation, "", "control: the mirror was actually written (guards a vacuously-true scan)");
    assert.equal(
      oneRotation.includes(rotValue(0)),
      false,
      "control: inside the cap the value is still redacted whole",
    );
    assert.equal(fragmentHit(oneRotation, rotValue(0)), null, "control: no >=12-char fragment survives");
    assert.ok(oneRotation.includes(REDACTED), "control: the redaction marker is present");

    // Now the residual: 129 distinct values on the same key evict #0.
    const rotations = MAX_EVER_SEEN_VALUES + 1;
    assert.equal(rotations, 129, "the cap is 128 values, so 129 rotations evict exactly one");
    const mirror = mirrorAfterRotation(rotations, 0);
    assert.notEqual(mirror, "", "the mirror was actually written (guards a vacuously-true scan)");

    // Mechanism side (already covered by f1fix3; repeated here so this file is
    // self-contained about WHY the eviction happened).
    const seen = activeSecretValues();
    assert.equal(seen.includes(rotValue(0)), false, "the evicted value is gone from the whitelist");
    assert.equal(seen.includes(rotValue(rotations - 1)), true, "the newest value is still whitelisted");

    // KNOWN RESIDUAL — pinned consequence, three independent assertions:
    assert.equal(
      mirror.includes(rotValue(0)),
      true,
      "known residual: an evicted value is written to the mirror verbatim (this is R-c, not a PASS)",
    );
    assert.notEqual(
      fragmentHit(mirror, rotValue(0)),
      null,
      "known residual: the evicted value's 12-char windows are readable in the persisted bytes",
    );
    assert.equal(
      mirror.includes(rotValue(rotations - 1)),
      false,
      "the newest value is still redacted — the boundary is narrower, not broken",
    );
  } finally {
    resetSecretSink();
  }
});

/* ------------------------------------------- RED BY DESIGN / BLOCKED-CODEKNIFE */

const RUN_RESIDUAL_RED = process.env.OA_A4_EXPECT_RESIDUAL_RED === "1";

test(
  "A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]",
  {
    skip: RUN_RESIDUAL_RED
      ? false
      : "known residual / BLOCKED-CODEKNIFE: fails on this tree by design (pack §3.3 plan B was rejected). " +
        "Re-run with OA_A4_EXPECT_RESIDUAL_RED=1 to reproduce the red evidence.",
  },
  () => {
    try {
      const rotations = MAX_EVER_SEEN_VALUES + 1;
      const mirror = mirrorAfterRotation(rotations, 0);

      // Anti-vacuity (pack §3.3 ② "反例断言"): an empty/dead mirror would make
      // every `includes(...) === false` below pass for the wrong reason.
      assert.notEqual(mirror, "", "the mirror was actually written");

      // The desired invariant — the whole point of R-c.
      assert.equal(
        mirror.includes(rotValue(0)),
        false,
        "an evicted value must not be persisted as plaintext",
      );
      assert.equal(
        fragmentHit(mirror, rotValue(0)),
        null,
        "no >=12-char fragment of an evicted value may survive",
      );
      // Guard against "turn the boundary off" fake-green.
      assert.equal(
        mirror.includes(rotValue(rotations - 1)),
        false,
        "the current value must stay redacted even after the fix",
      );
    } finally {
      resetSecretSink();
    }
  },
);
