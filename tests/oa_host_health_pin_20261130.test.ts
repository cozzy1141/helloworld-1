/**
 * App-level pin for OA-P0-57A's `src/app/host-health.ts` (conv 1290 §6 leftover).
 *
 * The implementation lives on the unmerged 57A branch, so this lane imports a
 * byte-exact fixture pinned from commit 53f7721 (see PROVENANCE.md). No product
 * file is imported from `src/**` and no implementation is changed here.
 * Runner: tests/run_oa_host_health_pin.sh (tsc -> {"type":"module"} -> node --test).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  createHostHealthStore,
  getInstalledHostHealthStore,
  installAppHostBridge,
  selectHostHealth,
  type HostHealthStore,
} from "./fixtures/oa-browser-evidence/source/app/host-health.ts";
import {
  HOST_BRIDGE_CONTRACT_VERSION,
  HOST_CAPABILITIES,
  HostBridgeError,
  type HostBridgeAdapter,
  type HostBridgeProbeResult,
  type HostBridgeRequest,
  type HostBridgeResponse,
  type HostCapability,
  type HostCapabilityStatus,
  type HostHealth,
} from "./fixtures/oa-browser-evidence/source/execution/host-bridge.ts";

const ORIGIN = "https://app.example";
const PINNED_SHA256 = {
  "tests/fixtures/oa-browser-evidence/source/app/host-health.ts":
    "5b9a86fa0db3b5b78eb472b912261d7304dcd529b0bc74d43fb36eaa073d3d7a",
  "tests/fixtures/oa-browser-evidence/source/execution/host-bridge.ts":
    "3727fd8bc8270c3f2413afff046e8a01699d64471e3ec11147af6d52b4e0a62a",
};

interface MockOptions {
  version?: string;
  capabilities?: Partial<Record<HostCapability, HostCapabilityStatus>>;
  probeDelayMs?: number;
  probeError?: Error;
  probeCalls?: { count: number };
}

const ALL_AVAILABLE = Object.fromEntries(
  HOST_CAPABILITIES.map((capability) => [capability, "available"]),
) as Record<HostCapability, HostCapabilityStatus>;

/** Explicitly labelled mock adapter: no ACP agent, no native process is started. */
function mockAdapter(options: MockOptions = {}): HostBridgeAdapter {
  return {
    version: options.version ?? HOST_BRIDGE_CONTRACT_VERSION,
    probe: async (): Promise<HostBridgeProbeResult> => {
      if (options.probeCalls) options.probeCalls.count++;
      if (options.probeDelayMs !== undefined) {
        await new Promise<void>((resolve) => setTimeout(resolve, options.probeDelayMs));
      }
      if (options.probeError) throw options.probeError;
      return { capabilities: { ...ALL_AVAILABLE, ...(options.capabilities ?? {}) } };
    },
    invoke: async (request: HostBridgeRequest): Promise<HostBridgeResponse> => ({
      ok: true,
      capability: request.capability,
      result: { operation: request.operation },
    }),
  };
}

function codeOf(error: unknown): string {
  return error instanceof HostBridgeError ? error.code : `NOT_TYPED:${String(error)}`;
}

function request(capability: HostCapability): HostBridgeRequest {
  return { capability, origin: ORIGIN, operation: "pin-probe" };
}

function environment() {
  return { origin: ORIGIN, fetch: () => undefined };
}

test("HH-01 app store cold start: busy -> ready transition order is asserted, not just the terminal state", async () => {
  const events: HostHealth[] = [];
  let tick = 1_000;
  const probeCalls = { count: 0 };
  const store = createHostHealthStore({
    adapter: mockAdapter({ probeDelayMs: 4, probeCalls }),
    environment: environment(),
    clock: () => ++tick,
  });

  const before = store.snapshot();
  assert.equal(before.status, "busy", "cold store must start busy, never silently ready");
  assert.equal(before.reasonCode, "PROBE_IN_FLIGHT");

  const unsubscribe = store.subscribe((health) => events.push(health));
  const health = await store.bridge.probe();
  unsubscribe();

  assert.deepEqual(
    events.map((event) => event.status),
    ["busy", "ready"],
    "state transition sequence must be busy then ready",
  );
  assert.deepEqual(
    events.map((event) => event.reasonCode),
    ["PROBE_IN_FLIGHT", null],
  );
  assert.ok(events[1].checkedAt > events[0].checkedAt, "checkedAt must be monotonic across transitions");
  assert.equal(health.status, "ready");
  assert.equal(health.boundary, "browser");
  assert.equal(probeCalls.count, 1);
});

test("HH-02 installAppHostBridge/selectHostHealth global path keeps the same busy -> ready order", async () => {
  const globals = globalThis as typeof globalThis & { __oaHostHealth?: HostHealthStore };
  const previous = globals.__oaHostHealth;
  globals.__oaHostHealth = undefined;
  try {
    assert.equal(selectHostHealth(), null, "selector is null before installation");
    const store = createHostHealthStore({
      adapter: mockAdapter({ probeDelayMs: 4 }),
      environment: environment(),
      clock: (() => {
        let tick = 0;
        return () => ++tick;
      })(),
    });
    const events: HostHealth[] = [];
    const unsubscribe = store.subscribe((health) => events.push(health));

    assert.equal(installAppHostBridge(store), store);
    assert.equal(getInstalledHostHealthStore(), store);
    assert.equal(selectHostHealth()?.status, "busy");
    assert.equal(selectHostHealth()?.reasonCode, "PROBE_IN_FLIGHT");

    const health = await store.bridge.probe();
    assert.equal(health.status, "ready");
    assert.equal(selectHostHealth()?.status, "ready");
    assert.deepEqual(
      events.map((event) => event.status),
      ["busy", "ready"],
    );
    unsubscribe();
    assert.equal(installAppHostBridge(store), store, "installing the same store is identity-stable");
  } finally {
    globals.__oaHostHealth = previous;
  }
});

test("HH-03 version negotiation: higher host version fails closed", async () => {
  const store = createHostHealthStore({
    adapter: mockAdapter({ version: "oa-host-bridge/2" }),
    environment: environment(),
  });
  const health = await store.bridge.probe();
  assert.equal(health.status, "unsupported");
  assert.equal(health.reasonCode, "HOST_VERSION_MISMATCH");
  assert.equal(health.hostVersion, "oa-host-bridge/2");
  assert.equal(health.capabilities["webcontainer.node"].reasonCode, "HOST_VERSION_MISMATCH");
  assert.throws(() => store.bridge.requireCapability("pyodide.python"), (error: unknown) => {
    assert.equal(codeOf(error), "HOST_VERSION_MISMATCH");
    return true;
  });
  await assert.rejects(() => store.bridge.invoke(request("pyodide.python")), (error: unknown) => {
    assert.equal(codeOf(error), "HOST_VERSION_MISMATCH");
    return true;
  });
});

test("HH-04 version negotiation: lower host version fails closed", async () => {
  const store = createHostHealthStore({
    adapter: mockAdapter({ version: "oa-host-bridge/0" }),
    environment: environment(),
  });
  const health = await store.bridge.probe();
  assert.equal(health.status, "unsupported");
  assert.equal(health.reasonCode, "HOST_VERSION_MISMATCH");
  assert.equal(health.hostVersion, "oa-host-bridge/0");
  assert.equal(health.capabilities["codemode.js"].status, "unsupported");
  assert.throws(() => store.bridge.requireCapability("codemode.js"), (error: unknown) => {
    assert.equal(codeOf(error), "HOST_VERSION_MISMATCH");
    return true;
  });
});

test("HH-05 version negotiation: equal expected version is ready and callable", async () => {
  const store = createHostHealthStore({
    adapter: mockAdapter({ version: HOST_BRIDGE_CONTRACT_VERSION }),
    environment: environment(),
  });
  const health = await store.bridge.probe();
  assert.equal(health.status, "ready");
  assert.equal(health.reasonCode, null);
  assert.equal(health.hostVersion, HOST_BRIDGE_CONTRACT_VERSION);
  assert.equal(store.bridge.requireCapability("webcontainer.node").status, "available");
  const response = await store.bridge.invoke(request("webcontainer.node"));
  assert.equal(response.ok, true);
  assert.equal(store.snapshot().status, "ready");
});

test("HH-06 capability gate: missing capability fails closed, never silently degrades to success", async () => {
  const bare = createHostHealthStore({ environment: { origin: ORIGIN } });
  const bareHealth = await bare.bridge.probe();
  assert.equal(bareHealth.status, "unsupported");
  assert.equal(bareHealth.reasonCode, "ALL_CAPABILITIES_UNAVAILABLE");
  assert.throws(() => bare.bridge.requireCapability("webcontainer.node"), (error: unknown) => {
    assert.equal(codeOf(error), "RUNTIME_NOT_AVAILABLE");
    return true;
  });
  await assert.rejects(() => bare.bridge.invoke(request("webcontainer.node")), (error: unknown) => {
    assert.equal(codeOf(error), "RUNTIME_NOT_AVAILABLE");
    return true;
  });

  // Even an adapter claiming every capability is available cannot open the hard boundary.
  const permissive = createHostHealthStore({
    adapter: mockAdapter({ capabilities: { "native.process": "available" } }),
    environment: environment(),
  });
  const permissiveHealth = await permissive.bridge.probe();
  assert.equal(permissiveHealth.capabilities["native.process"].status, "unsupported");
  assert.equal(permissiveHealth.capabilities["native.process"].reasonCode, "SERVER_EXEC_OUT_OF_SCOPE");
  assert.throws(() => permissive.bridge.requireCapability("native.process"), (error: unknown) => {
    assert.equal(codeOf(error), "SERVER_EXEC_OUT_OF_SCOPE");
    return true;
  });
  await assert.rejects(() => permissive.bridge.invoke(request("native.process")), (error: unknown) => {
    assert.equal(codeOf(error), "SERVER_EXEC_OUT_OF_SCOPE");
    return true;
  });
});

test("HH-07 probe timeout path: rejected handshake leaves health unavailable with no unhandled rejection", async () => {
  let unhandled = 0;
  const onUnhandled = () => {
    unhandled++;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const store = createHostHealthStore({
      adapter: mockAdapter({
        probeDelayMs: 12,
        probeError: new Error("RAW_SECRET_timeout_detail"),
      }),
      environment: environment(),
    });
    const health = await store.bridge.probe();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    assert.notEqual(health.status, "ready", "a timed-out probe must not become ready");
    assert.notEqual(health.status, "busy");
    assert.equal(health.status, "degraded");
    assert.equal(health.reasonCode, "HOST_PROBE_FAILED");
    assert.equal(JSON.stringify(health).includes("RAW_SECRET"), false, "raw error text must not leak");
    assert.throws(() => store.bridge.requireCapability("webcontainer.node"), (error: unknown) => {
      assert.equal(codeOf(error), "HOST_PROBE_FAILED");
      return true;
    });
    assert.equal(unhandled, 0, "no uncaught promise rejection may escape the app store");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("HH-08 repeated probes are idempotent: no probe duplication, listener growth or timer growth", async () => {
  const probeCalls = { count: 0 };
  let release!: (result: HostBridgeProbeResult) => void;
  const pending = new Promise<HostBridgeProbeResult>((resolve) => {
    release = resolve;
  });
  const adapter: HostBridgeAdapter = {
    version: HOST_BRIDGE_CONTRACT_VERSION,
    probe: () => {
      probeCalls.count++;
      return pending;
    },
    invoke: async (request) => ({ ok: true, capability: request.capability }),
  };
  const store = createHostHealthStore({ adapter, environment: environment() });
  const events: HostHealth[] = [];
  const unsubscribe = store.subscribe((health) => events.push(health));

  const p1 = store.bridge.probe();
  const p2 = store.bridge.probe();
  const p3 = store.bridge.probe();
  assert.equal(p1, p2, "concurrent probes share one in-flight promise");
  assert.equal(p2, p3);
  assert.equal(probeCalls.count, 1);

  release({ capabilities: { "webcontainer.node": "available" } });
  const [h1, h2, h3] = await Promise.all([p1, p2, p3]);
  assert.deepEqual(h1, h2);
  assert.deepEqual(h2, h3);
  assert.deepEqual(
    events.map((event) => event.status),
    ["busy", "ready"],
    "one in-flight probe publishes exactly one transition pair",
  );

  for (let attempt = 0; attempt < 3; attempt++) await store.bridge.probe();
  assert.equal(probeCalls.count, 4, "three settled re-probes cause exactly three new adapter calls");
  assert.equal(events.length, 8, "no listener accumulation: 4 probes x 2 published states");
  unsubscribe();
  await store.bridge.probe();
  assert.equal(events.length, 8, "unsubscribed listener receives no further events");

  let deliveries = 0;
  const baselineUnsubscribe = store.subscribe(() => deliveries++);
  const unsubscribers = Array.from({ length: 5 }, () => store.subscribe(() => deliveries++));
  for (const off of unsubscribers) off();
  const before = deliveries;
  await store.bridge.probe();
  assert.equal(
    deliveries - before,
    2,
    "subscribe/unsubscribe churn leaves exactly one listener: busy + ready delivered once each",
  );
  baselineUnsubscribe();

  const timeoutCount = () =>
    process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
  const timersBefore = timeoutCount();
  for (let attempt = 0; attempt < 3; attempt++) await store.bridge.probe();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.ok(timeoutCount() <= timersBefore + 1, "repeated probes do not accumulate timers");
});

test("HH-09 pin integrity: fixture sources are byte-exact copies of 57A commit 53f7721", () => {
  const configured = process.env.OA_REPO_ROOT ?? process.cwd();
  // The full-suite harness points OA_REPO_ROOT at its compiled output (which
  // contains only .js), so fall back to the live checkout when .ts is absent.
  const firstPinnedPath = Object.keys(PINNED_SHA256)[0];
  const root = existsSync(join(configured, firstPinnedPath)) ? configured : process.cwd();
  for (const [relative, expected] of Object.entries(PINNED_SHA256)) {
    const actual = createHash("sha256").update(readFileSync(join(root, relative))).digest("hex");
    assert.equal(actual, expected, `${relative} sha256 drift`);
  }
});
