import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  HOST_BRIDGE_CONTRACT_VERSION,
  HOST_CAPABILITIES,
  HostBridgeError,
  createHostBridge,
  detectHostCapabilities,
  type HostBridgeAdapter,
  type HostBridgeRequest,
  type HostBridgeResponse,
  type HostCapability,
  type HostCapabilityStatus,
  type HostHealth,
} from "../src/execution/host-bridge.ts";
import {
  createHostHealthStore,
  getInstalledHostHealthStore,
  installAppHostBridge,
  selectHostHealth,
} from "../src/app/host-health.ts";

const ORIGIN = "https://app.example";

interface MockOptions {
  version?: string;
  capabilities?: Partial<Record<HostCapability, HostCapabilityStatus>>;
  probeThrows?: boolean;
  invokeThrows?: boolean;
  invokeResult?: (request: HostBridgeRequest) => HostBridgeResponse;
}

/** Explicitly labelled mock adapter: no ACP agent, no real process is started. */
function mockAdapter(options: MockOptions = {}): HostBridgeAdapter {
  return {
    version: options.version ?? HOST_BRIDGE_CONTRACT_VERSION,
    probe: () => {
      if (options.probeThrows) throw new Error("RAW_SECRET_probe_details");
      return {
        capabilities: {
          "webcontainer.node": "available",
          "pyodide.python": "available",
          "codemode.js": "available",
          ...(options.capabilities ?? {}),
        },
      };
    },
    invoke: async (request) => {
      if (options.invokeThrows) throw new Error("RAW_SECRET_invoke_details");
      return options.invokeResult?.(request) ?? {
        ok: true,
        capability: request.capability,
        result: { operation: request.operation },
      };
    },
  };
}

function codeOf(error: unknown): string {
  return error instanceof HostBridgeError ? error.code : `NOT_TYPED:${String(error)}`;
}

function request(capability: HostCapability, origin = ORIGIN): HostBridgeRequest {
  return { capability, origin, operation: "probe-call" };
}

test("H1 ready: detected runtime reports structured healthy state and typed calls succeed", async () => {
  const events: HostHealth[] = [];
  const bridge = createHostBridge({
    adapter: mockAdapter(),
    environment: { origin: ORIGIN, fetch: () => undefined },
    clock: () => 4242,
  });
  bridge.subscribe((health) => events.push(health));

  const pending = bridge.probe();
  assert.equal(bridge.health().status, "busy", "in-flight probe must be visible as busy");
  assert.equal(bridge.health().reasonCode, "PROBE_IN_FLIGHT");
  const health = await pending;

  assert.equal(health.status, "ready");
  assert.equal(health.reasonCode, null);
  assert.equal(health.contractVersion, "oa-host-bridge/1");
  assert.equal(health.hostVersion, "oa-host-bridge/1");
  assert.equal(health.checkedAt, 4242);
  assert.equal(health.boundary, "browser");
  assert.equal(health.capabilities["webcontainer.node"].status, "available");
  assert.equal(health.capabilities["pyodide.python"].status, "available");
  assert.deepEqual(events.map((event) => event.status), ["busy", "ready"]);

  const response = await bridge.invoke(request("pyodide.python"));
  assert.equal(response.ok, true);
  assert.deepEqual(response.result, { operation: "probe-call" });
  assert.equal(bridge.requireCapability("webcontainer.node").status, "available");
  assert.equal(bridge.health().status, "ready", "successful call restores the previous status");

  // Hard boundary + same-origin rule.
  assert.throws(() => bridge.requireCapability("native.process"), (error: unknown) => {
    assert.equal(codeOf(error), "SERVER_EXEC_OUT_OF_SCOPE");
    return true;
  });
  await assert.rejects(
    () => bridge.invoke(request("webcontainer.node", "https://evil.example")),
    (error: unknown) => {
      assert.equal(codeOf(error), "HOST_ORIGIN_BLOCKED");
      return true;
    },
  );
});

test("H2 unsupported: missing browser capability is explicit, never a silent success", async () => {
  const bridge = createHostBridge({
    environment: { origin: ORIGIN }, // no injected factories, no OPFS, no fetch
    clock: () => 99,
  });
  const health = await bridge.probe();

  assert.equal(health.status, "unsupported");
  assert.equal(health.reasonCode, "ALL_CAPABILITIES_UNAVAILABLE");
  assert.deepEqual(
    HOST_CAPABILITIES.map((capability) => health.capabilities[capability].status),
    HOST_CAPABILITIES.map(() => "unsupported"),
  );
  assert.equal(health.capabilities["webcontainer.node"].reasonCode, "RUNTIME_NOT_AVAILABLE");
  assert.equal(health.capabilities["vfs.opfs"].reasonCode, "RUNTIME_NOT_AVAILABLE");
  assert.equal(health.capabilities["worker.proxy"].reasonCode, "RUNTIME_NOT_AVAILABLE");
  assert.equal(health.capabilities["native.process"].reasonCode, "SERVER_EXEC_OUT_OF_SCOPE");

  await assert.rejects(
    () => bridge.invoke(request("webcontainer.node")),
    (error: unknown) => {
      assert.equal(codeOf(error), "RUNTIME_NOT_AVAILABLE");
      return true;
    },
  );
  await assert.rejects(
    () => bridge.invoke(request("native.process")),
    (error: unknown) => {
      assert.equal(codeOf(error), "SERVER_EXEC_OUT_OF_SCOPE");
      return true;
    },
  );

  // Pure detection helper: injected runtime flips only the matching capability.
  const detected = detectHostCapabilities({
    origin: ORIGIN,
    fetch: () => undefined,
    storage: { getDirectory: () => undefined },
    globals: { __piPyodideFactory: () => ({}) },
  });
  assert.equal(detected["pyodide.python"].status, "available");
  assert.equal(detected["webcontainer.node"].status, "unsupported");
  assert.equal(detected["native.process"].reasonCode, "SERVER_EXEC_OUT_OF_SCOPE");
});

test("H3 degraded: probe exception, degraded capability and failed call all carry reason codes", async () => {
  const probeFailure = createHostBridge({ adapter: mockAdapter({ probeThrows: true }), environment: { origin: ORIGIN } });
  const failedHealth = await probeFailure.probe();
  assert.equal(failedHealth.status, "degraded");
  assert.equal(failedHealth.reasonCode, "HOST_PROBE_FAILED");
  assert.equal(JSON.stringify(failedHealth).includes("RAW_SECRET"), false, "health must not carry raw error text");

  const degradedCapability = createHostBridge({
    adapter: mockAdapter({ capabilities: { "codemode.js": "degraded" } }),
    environment: { origin: ORIGIN },
  });
  const degradedHealth = await degradedCapability.probe();
  assert.equal(degradedHealth.status, "degraded");
  assert.equal(degradedHealth.reasonCode, "CAPABILITY_DEGRADED");
  assert.equal(degradedHealth.capabilities["codemode.js"].reasonCode, "CAPABILITY_DEGRADED");
  assert.throws(() => degradedCapability.requireCapability("codemode.js"), (error: unknown) => {
    assert.equal(codeOf(error), "CAPABILITY_DEGRADED");
    return true;
  });

  const callFailure = createHostBridge({ adapter: mockAdapter({ invokeThrows: true }), environment: { origin: ORIGIN } });
  await callFailure.probe();
  await assert.rejects(
    () => callFailure.invoke(request("webcontainer.node")),
    (error: unknown) => {
      assert.equal(codeOf(error), "HOST_CALL_FAILED");
      return true;
    },
  );
  const afterCall = callFailure.health();
  assert.equal(afterCall.status, "degraded");
  assert.equal(afterCall.reasonCode, "HOST_CALL_FAILED");
  assert.equal(afterCall.capabilities["webcontainer.node"].status, "degraded");
  assert.equal(JSON.stringify(afterCall).includes("RAW_SECRET"), false);
});

test("H4 version mismatch: negotiation fails closed and refuses every call", async () => {
  const bridge = createHostBridge({
    adapter: mockAdapter({ version: "oa-host-bridge/2" }),
    environment: { origin: ORIGIN },
  });
  const health = await bridge.probe();
  assert.equal(health.status, "unsupported");
  assert.equal(health.reasonCode, "HOST_VERSION_MISMATCH");
  assert.equal(health.hostVersion, "oa-host-bridge/2");
  assert.equal(health.capabilities["webcontainer.node"].status, "unsupported");
  assert.equal(health.capabilities["webcontainer.node"].reasonCode, "HOST_VERSION_MISMATCH");
  assert.equal(health.capabilities["native.process"].reasonCode, "SERVER_EXEC_OUT_OF_SCOPE");

  await assert.rejects(
    () => bridge.invoke(request("pyodide.python")),
    (error: unknown) => {
      assert.equal(codeOf(error), "HOST_VERSION_MISMATCH");
      return true;
    },
  );
  assert.throws(() => bridge.requireCapability("pyodide.python"), (error: unknown) => {
    assert.equal(codeOf(error), "HOST_VERSION_MISMATCH");
    return true;
  });
});

test("H5 app wiring: main.tsx installs a readable host-health selector", async () => {
  const previous = getInstalledHostHealthStore();
  try {
    const store = createHostHealthStore({
      adapter: mockAdapter(),
      environment: { origin: ORIGIN, fetch: () => undefined },
    });
    assert.equal(installAppHostBridge(store), store);
    assert.equal(getInstalledHostHealthStore(), store);
    for (let attempt = 0; attempt < 20 && selectHostHealth()?.status === "busy"; attempt++) {
      await new Promise((done) => setTimeout(done, 1));
    }
    assert.equal(selectHostHealth()?.status, "ready");
    assert.equal(selectHostHealth()?.capabilities["webcontainer.node"].status, "available");

    const repo = process.env.OA_REPO_ROOT ?? process.cwd();
    const mainSource = readFileSync(join(repo, "src/app/main.tsx"), "utf8");
    assert.match(mainSource, /from "\.\/host-health\.ts"/);
    assert.match(mainSource, /installAppHostBridge\(\)/);
  } finally {
    (globalThis as typeof globalThis & { __oaHostHealth?: unknown }).__oaHostHealth = previous ?? undefined;
  }
});
