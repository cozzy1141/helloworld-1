import test from "node:test";
import assert from "node:assert/strict";

import {
  UsageLedger,
  attemptUsageId,
  condenserUsageId,
  describeTurnMeter,
  mapPiUsage,
  turnUsageId,
} from "../src/providers/metering.ts";
import { EMPTY_USAGE, totalFromProvider, type Usage } from "../src/contracts/usage.ts";

const usd = (n: number): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: n });

test("billed provider cost overrides the catalog estimate via totalFromProvider", () => {
  const mapped = mapPiUsage(
    {
      input: 1000,
      output: 200,
      cacheRead: 50,
      cacheWrite: 0,
      cost: { total: 0.42, totalFromProvider: true },
    },
    { priceCost: () => 99 },
  );
  assert.equal(mapped.usage.cost, 0.42);
  assert.equal(mapped.costSource, "provider");
  assert.equal(mapped.usage.input, 1000);
  assert.equal(mapped.usage.output, 200);
});

test("without a billed cost, catalog pricing wins; Pi estimate is last resort", () => {
  const catalog = mapPiUsage(
    { input: 1_000_000, output: 0, cost: { total: 7, totalFromProvider: false } },
    { priceCost: (u) => u.input * 3e-6 },
  );
  assert.equal(catalog.costSource, "catalog");
  assert.equal(catalog.usage.cost, 3);

  const piEstimate = mapPiUsage({ input: 10, output: 10, cost: { total: 1.5 } });
  assert.equal(piEstimate.costSource, "pi-estimate");
  assert.equal(piEstimate.usage.cost, 1.5);
});

test("contract totalFromProvider override semantics are respected", () => {
  const usage = totalFromProvider(
    { input: 10, cost: 0 },
    { base: usd(5), priceCost: () => 42 },
  );
  // Provider-reported cost (even 0) beats base and estimate.
  assert.equal(usage.cost, 0);
  assert.equal(usage.input, 10);
});

test("turn ledger aggregates attempts; condenser spend stays separate", () => {
  const ledger = new UsageLedger();
  const turnId = "t1";

  ledger.record({
    usageId: attemptUsageId(turnId, 1),
    kind: "turn",
    turnId,
    provider: "primary",
    model: "model-a",
    attempt: 1,
    usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
    costSource: "catalog",
    at: 1,
  });
  ledger.record({
    usageId: attemptUsageId(turnId, 2),
    kind: "turn",
    turnId,
    provider: "backup",
    model: "model-b",
    attempt: 2,
    usage: { input: 2000, output: 300, cacheRead: 0, cacheWrite: 0, cost: 0.02 },
    costSource: "provider",
    at: 2,
  });
  ledger.record({
    usageId: condenserUsageId("c1"),
    kind: "condenser",
    turnId,
    provider: "backup",
    model: "model-b",
    attempt: 1,
    usage: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.07 },
    costSource: "catalog",
    at: 3,
  });

  const turn = ledger.turn(turnId);
  assert.ok(turn);
  assert.equal(turn.attempts.length, 2);
  assert.equal(turn.attempts[0].attempt, 1);
  assert.equal(turn.attempts[1].attempt, 2);
  assert.equal(turn.total.input, 3000);
  assert.equal(turn.total.output, 400);
  assert.ok(Math.abs(turn.cost - 0.03) < 1e-9);

  assert.equal(ledger.turnTotal().cost, 0.03);
  assert.equal(ledger.condenserTotal().cost, 0.07);
  assert.equal(ledger.condensers().length, 1);
  assert.equal(ledger.condensers()[0].usageId, "condenser:c1:1");

  const snap = ledger.snapshot();
  assert.equal(snap.turnCount, 1);
  assert.equal(snap.condenserCount, 1);
  assert.ok(Math.abs(snap.total.cost - 0.1) < 1e-9);

  const rows = describeTurnMeter(turn);
  assert.equal(rows.length, 3);
  assert.ok(rows[0].includes("#1"));
  assert.ok(rows[1].includes("#2"));
  assert.ok(rows[2].startsWith("合计"));
});

test("recording the same usage id twice replaces instead of double counting", () => {
  const ledger = new UsageLedger();
  const entry = {
    usageId: attemptUsageId("t2", 1),
    kind: "turn" as const,
    turnId: "t2",
    provider: "p",
    model: "m",
    attempt: 1,
    usage: { ...EMPTY_USAGE, cost: 1 },
    costSource: "catalog" as const,
  };
  ledger.record(entry);
  ledger.record({ ...entry, usage: { ...EMPTY_USAGE, cost: 2 } });
  assert.equal(ledger.turn("t2")?.attempts.length, 1);
  assert.equal(ledger.turn("t2")?.cost, 2);
});

test("usage id helpers are stable and namespaced", () => {
  assert.equal(turnUsageId("t"), "turn:t");
  assert.equal(attemptUsageId("t", 3), "turn:t:attempt:3");
  assert.equal(condenserUsageId("c", 2), "condenser:c:2");
});