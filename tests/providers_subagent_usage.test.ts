import assert from "node:assert/strict";
import test from "node:test";

import {
  UsageLedger,
  attemptUsageId,
  describeSubagentMeters,
  mapPiUsage,
  subagentUsageId,
} from "../src/providers/metering.ts";
import {
  attachSubagentUsageRecorder,
  createSubagentUsageSink,
  extractSubagentUsage,
  subagentRunFromResult,
  sumPiUsageMessages,
} from "../src/providers/subagentUsage.ts";
import { createWave3Services } from "../src/app/wave3-app.tsx";

// ── child message fixtures (Pi kernel shape: assistant messages carry `usage`) ──

const childMessages = [
  { role: "user", content: "go" },
  {
    role: "assistant",
    content: "step 1",
    usage: { input: 1000, output: 100, cacheRead: 200, cacheWrite: 0, cost: { total: 0.002 } },
  },
  {
    role: "assistant",
    content: "step 2",
    usage: { input: 1500, output: 200, cacheRead: 0, cacheWrite: 50, cost: { total: 0.003 } },
  },
];

test("sumPiUsageMessages sums every usage block and counts what it metered", () => {
  const sample = sumPiUsageMessages(childMessages);
  assert.ok(sample);
  assert.equal(sample.meteredMessages, 2);
  assert.equal(sample.usage.input, 2500);
  assert.equal(sample.usage.output, 300);
  assert.equal(sample.usage.cacheRead, 200);
  assert.equal(sample.usage.cacheWrite, 50);
  assert.equal(sample.usage.cost, 0.005);
});

test("sumPiUsageMessages reports not-metered instead of zero", () => {
  assert.equal(sumPiUsageMessages([]), undefined);
  assert.equal(sumPiUsageMessages(undefined), undefined);
  assert.equal(sumPiUsageMessages([{ role: "assistant", content: "no usage" }]), undefined);
  // A usage block with no numbers still counts as metered (provider said "0").
  const zero = sumPiUsageMessages([{ usage: {} }]);
  assert.ok(zero);
  assert.equal(zero.meteredMessages, 1);
  assert.equal(zero.usage.input, 0);
});

test("a billed child sample keeps the aggregate billed", () => {
  const sample = sumPiUsageMessages([
    { usage: { input: 10, cost: { total: 0.5, totalFromProvider: true } } },
    { usage: { input: 10, cost: { total: 0.5, totalFromProvider: true } } },
  ]);
  assert.ok(sample);
  const cost = sample.usage.cost;
  assert.equal(typeof cost, "object");
  assert.deepEqual(cost, { total: 1, totalFromProvider: true });
  // The contract maps a billed total to `provider`, never to an estimate.
  assert.equal(mapPiUsage(sample.usage).costSource, "provider");
});

test("extractSubagentUsage prefers child messages over a reported aggregate", () => {
  const run = {
    id: "sub-1",
    usage: { input: 1 },
    messages: [{ usage: { input: 42, output: 7 } }],
  };
  const sample = extractSubagentUsage(run);
  assert.ok(sample);
  assert.equal(sample.usage.input, 42);
  assert.equal(extractSubagentUsage({ id: "sub-2", usage: { input: 5 } })?.usage.input, 5);
  assert.equal(extractSubagentUsage({ id: "sub-3" }), undefined);
});

test("the sink writes one subagent entry and the session total picks it up", () => {
  const ledger = new UsageLedger();
  ledger.record({
    usageId: attemptUsageId("t1", 1),
    kind: "turn",
    turnId: "t1",
    provider: "primary",
    model: "model-a",
    attempt: 1,
    usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
    costSource: "catalog",
    at: 1,
  });

  const sink = createSubagentUsageSink({ ledger, provider: "primary", model: "model-a", now: () => 9 });
  const recorded = sink({ id: "sub-7", turnId: "t1", messages: childMessages, provider: "primary", model: "model-a" });
  assert.ok(recorded);
  assert.equal(recorded.usageId, "subagent:sub-7:1");
  assert.equal(recorded.meteredMessages, 2);
  assert.equal(recorded.usage.input, 2500);
  // Pi's own catalog estimate is retained when no price table applies.
  assert.equal(recorded.costSource, "pi-estimate");
  assert.equal(recorded.usage.cost, 0.005);

  assert.equal(ledger.subagents().length, 1);
  assert.equal(ledger.subagents()[0].subagentId, "sub-7");
  assert.equal(ledger.subagents()[0].turnId, "t1");
  assert.equal(ledger.subagentTotal().input, 2500);
  // Never merged: turn/condenser ledgers stay clean, total() does include it.
  assert.equal(ledger.turnTotal().input, 100);
  assert.equal(ledger.turnTotal().cost, 0.01);
  assert.equal(ledger.condenserTotal().cost, 0);
  assert.equal(ledger.total().input, 2600);
  assert.ok(Math.abs(ledger.total().cost - 0.015) < 1e-9);

  const snap = ledger.snapshot();
  assert.equal(snap.subagentCount, 1);
  assert.equal(snap.turnCount, 1);
  assert.equal(snap.subagents[0].usageId, "subagent:sub-7:1");
});

test("the sink records nothing when a run carries no usage", () => {
  const ledger = new UsageLedger();
  const sink = createSubagentUsageSink({ ledger, provider: "p", model: "m" });
  assert.equal(sink({ id: "sub-1" }), undefined);
  assert.equal(sink({ id: "sub-2", messages: [{ role: "assistant", content: "x" }] }), undefined);
  assert.equal(ledger.subagents().length, 0);
  assert.equal(ledger.snapshot().subagentCount, 0);
  assert.equal(ledger.total().cost, 0);
});

test("re-recording the same subagent id and seq replaces instead of double counting", () => {
  const ledger = new UsageLedger();
  const sink = createSubagentUsageSink({ ledger, provider: "p", model: "m" });
  sink({ id: "sub-1", usage: { input: 10, output: 1 } });
  sink({ id: "sub-1", usage: { input: 20, output: 2 } });
  assert.equal(ledger.subagents().length, 1);
  assert.equal(ledger.subagentTotal().input, 20);
  // A different seq is a different run.
  sink({ id: "sub-1", seq: 2, usage: { input: 5 } });
  assert.equal(ledger.subagents().length, 2);
  assert.equal(ledger.subagentTotal().input, 25);
});

test("catalog pricing and billed provider cost both land on subagent entries", () => {
  const priced = new UsageLedger();
  const withCatalog = createSubagentUsageSink({
    ledger: priced,
    provider: "p",
    model: "m",
    priceCost: (usage) => usage.input * 0.001,
  });
  const catalogEntry = withCatalog({ id: "sub-c", usage: { input: 1000, output: 0 } });
  assert.ok(catalogEntry);
  assert.equal(catalogEntry.costSource, "catalog");
  assert.equal(catalogEntry.usage.cost, 1);

  const billed = new UsageLedger();
  const withBilled = createSubagentUsageSink({
    ledger: billed,
    provider: "p",
    model: "m",
    priceCost: (usage) => usage.input * 0.001,
  });
  const billedEntry = withBilled({
    id: "sub-b",
    usage: { input: 1000, output: 0, cost: { total: 0.25, totalFromProvider: true } },
  });
  assert.ok(billedEntry);
  // Provider truth wins over the catalog estimate.
  assert.equal(billedEntry.costSource, "provider");
  assert.equal(billedEntry.usage.cost, 0.25);
});

test("attachSubagentUsageRecorder wraps run/runMany without changing results", async () => {
  const ledger = new UsageLedger();
  const sink = createSubagentUsageSink({ ledger, provider: "p", model: "m" });

  const runtime = {
    run: async (args: { id: string }) => ({
      ok: true,
      id: args.id,
      status: "completed",
      result: { content: [{ type: "text", text: "done" }], details: { subagent: { id: args.id } } },
      elapsedMs: 5,
    }),
    runMany: async (args: { id: string }[]) =>
      args.map((one) => ({ ok: true, id: one.id, result: { details: { subagent: { id: one.id } } } })),
  };
  const attached = attachSubagentUsageRecorder(runtime, sink);

  // No usage in the current bundle shape → nothing recorded (never fabricated).
  const single = await attached.run({ id: "sub-1" });
  assert.deepEqual(single, await runtime.run({ id: "sub-1" }));
  assert.equal(ledger.subagents().length, 0);

  // Once the runtime reports child messages, the sink accounts the run.
  const reporting = attachSubagentUsageRecorder(
    {
      run: async () => ({
        ok: true,
        id: "sub-9",
        result: { details: { subagent: { id: "sub-9", messages: childMessages } } },
      }),
    },
    sink,
  );
  const report = (await reporting.run()) as { id: string };
  assert.equal(report.id, "sub-9");
  assert.equal(ledger.subagents().length, 1);
  assert.equal(ledger.subagents()[0].usageId, "subagent:sub-9:1");
  assert.equal(ledger.subagentTotal().output, 300);

  // runMany records each element.
  await attached.runMany([{ id: "sub-1" }, { id: "sub-2" }]);
  assert.equal(ledger.subagents().length, 1, "no usage reported → still nothing recorded");
});

test("attaching twice is idempotent and a failing sink never breaks delegation", async () => {
  let calls = 0;
  const runtime = {
    run: async () => ({ ok: true, id: "sub-1", usage: { input: 7 } }),
  };
  const sink = () => {
    calls += 1;
    throw new Error("metering down");
  };
  const once = attachSubagentUsageRecorder(runtime, sink);
  const twice = attachSubagentUsageRecorder(once, sink);
  assert.equal(twice, once);
  const result = (await twice.run()) as { ok: boolean; id: string };
  assert.equal(result.id, "sub-1");
  assert.equal(calls, 1, "one wrapper, one call");
});

test("subagent usage ids are namespaced apart from turns and condensers", () => {
  assert.equal(subagentUsageId("sub-1"), "subagent:sub-1:1");
  assert.equal(subagentUsageId("sub-1", 4), "subagent:sub-1:4");
  assert.notEqual(subagentUsageId("t1"), attemptUsageId("t1", 1));
});

test("describeSubagentMeters renders one row per run plus a subtotal", () => {
  const ledger = new UsageLedger();
  const sink = createSubagentUsageSink({ ledger, provider: "p", model: "m", now: () => 1 });
  sink({ id: "sub-1", usage: { input: 10, output: 1, cost: 0.002 } });
  sink({ id: "sub-2", usage: { input: 20, output: 2, cost: 0.003 } });
  const rows = describeSubagentMeters(ledger.subagents());
  assert.equal(rows.length, 3);
  assert.ok(rows[0].startsWith("sub-1 "));
  assert.ok(rows[1].startsWith("sub-2 "));
  assert.ok(rows[2].startsWith("子代理合计"));
  assert.ok(rows[2].includes("in 30"));
});

test("unknown attribution falls back without inventing a provider", () => {
  const ledger = new UsageLedger();
  const sink = createSubagentUsageSink({ ledger });
  const entry = sink({ id: "sub-x", usage: { input: 1 } });
  assert.ok(entry);
  const meter = ledger.subagents()[0];
  assert.equal(meter.provider, "subagent");
  assert.equal(meter.model, "unknown");
});

// ── P1 postmerge residual D2: legacy __piSubRun direct-result shape ─────────
// The legacy runtime returns the tool result directly
// ({content, details:{subagent:rec}}) and `rec` carries no id. With the
// rec.usage collection patch the result carries usage; the recorder must
// land it under a synthesised ledger key instead of dropping the spend.

test("legacy direct result with rec.usage is recorded under a synthesised id", async () => {
  const ledger = new UsageLedger();
  const sink = createSubagentUsageSink({ ledger, provider: "p", model: "m" });
  const runtime = {
    run: async () => ({
      content: [{ type: "text", text: "<subagent_result>" }],
      details: {
        subagent: {
          turns: 3,
          toolCalls: 5,
          usage: { input: 2500, output: 300, cacheRead: 200, cacheWrite: 50, cost: 0.005 },
        },
      },
    }),
  };
  const attached = attachSubagentUsageRecorder(runtime, sink);
  await attached.run();
  await attached.run();
  assert.equal(ledger.subagents().length, 2);
  assert.equal(ledger.subagents()[0].usageId, "subagent:legacy-sub-1:1");
  assert.equal(ledger.subagents()[1].usageId, "subagent:legacy-sub-2:1");
  assert.equal(ledger.subagentTotal().input, 5000);
  assert.equal(ledger.subagentTotal().output, 600);
});

test("legacy direct result without usage still records nothing", async () => {
  const ledger = new UsageLedger();
  const sink = createSubagentUsageSink({ ledger, provider: "p", model: "m" });
  const attached = attachSubagentUsageRecorder(
    {
      run: async () => ({
        content: [{ type: "text", text: "done" }],
        details: { subagent: { turns: 1, toolCalls: 0 } },
      }),
    },
    sink,
  );
  await attached.run();
  assert.equal(ledger.subagents().length, 0);
  assert.equal(ledger.total().cost, 0);
});

test("subagentRunFromResult reads v26 registry and legacy direct shapes", () => {
  const registryRun = subagentRunFromResult(
    { ok: true, id: "sub-4", status: "done", result: { details: { subagent: { usage: { input: 9 } } } } },
    "legacy-sub-1",
  );
  assert.equal(registryRun?.id, "sub-4");
  assert.equal(registryRun?.usage?.input, 9);

  const legacyRun = subagentRunFromResult(
    { content: [], details: { subagent: { messages: childMessages } } },
    "legacy-sub-7",
  );
  assert.equal(legacyRun?.id, "legacy-sub-7");
  assert.equal(legacyRun?.messages?.length, 3);

  assert.equal(subagentRunFromResult({ content: [] }, "legacy-sub-1"), undefined);
  assert.equal(subagentRunFromResult(null, "legacy-sub-1"), undefined);
});

test("wave3 services wire the subagent sink and wrap a host runtime", async () => {
  const hostRuntime = {
    run: async () => ({
      ok: true,
      id: "sub-host",
      result: { details: { subagent: { usage: { input: 33, output: 4, cost: 0.001 } } } },
    }),
  };
  const services = await createWave3Services({ subagentRuntime: hostRuntime });
  assert.equal(services.subagentRuntimeAttached, true);
  assert.equal(typeof services.recordSubagentUsage, "function");
  await hostRuntime.run();
  const meters = services.usage.subagents();
  assert.equal(meters.length, 1);
  assert.equal(meters[0].usageId, "subagent:sub-host:1");
  assert.equal(meters[0].usage.input, 33);
});

test("wave3 services without a host runtime still expose the sink", async () => {
  const services = await createWave3Services();
  assert.equal(services.subagentRuntimeAttached, false);
  assert.ok(services.recordSubagentUsage);
  const recorded = services.recordSubagentUsage?.({ id: "sub-direct", usage: { input: 5, output: 1 } });
  assert.equal(recorded?.usageId, "subagent:sub-direct:1");
  assert.equal(services.usage.subagentTotal().input, 5);
});
