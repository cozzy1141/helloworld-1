/**
 * OA-VERIFY57 — capability-snapshot contract coverage.
 *
 * The current `src/execution/capability-snapshot.ts` had no direct test:
 * the only historical check pinned an old fixture copy. These cases exercise
 * the real module functions (take / diff / validate / save / load), including
 * the fail-closed validation boundary for persisted snapshots.
 */
import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore jsdom has no bundled types in this repo (same as other DOM harnesses).
import { JSDOM } from "jsdom";

import {
  CAPABILITY_SOURCES,
  SNAPSHOT_SCHEMA_VERSION,
  SNAPSHOT_STORAGE_KEY,
  diffSnapshots,
  isCapabilitySnapshot,
  loadSnapshot,
  saveSnapshot,
  takeCapabilitySnapshot,
  type CapabilitySnapshot,
  type SnapshotStorage,
} from "../src/execution/capability-snapshot.ts";
import {
  HOST_BRIDGE_CONTRACT_VERSION,
  HOST_CAPABILITIES,
} from "../src/execution/host-bridge.ts";

const NOW = 1_767_000_000_000;

function memoryStorage(initial: Record<string, string> = {}): SnapshotStorage & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function snapshot(): CapabilitySnapshot {
  return takeCapabilitySnapshot({ clock: () => NOW });
}

/** Deep-clone a valid snapshot, let the case tamper with it, return the raw value. */
function tampered(mutate: (value: any) => void): unknown {
  const value: any = JSON.parse(JSON.stringify(snapshot()));
  mutate(value);
  return value;
}

test("take: absent health is an explicit unsupported snapshot, never a silent success", () => {
  const taken = snapshot();
  assert.equal(taken.schemaVersion, SNAPSHOT_SCHEMA_VERSION);
  assert.equal(taken.hostContractVersion, HOST_BRIDGE_CONTRACT_VERSION);
  assert.equal(taken.hostVersion, null);
  assert.equal(taken.capturedAt, NOW);
  assert.equal(taken.boundary, "browser");
  assert.deepEqual(Object.keys(taken.capabilities).sort(), [...HOST_CAPABILITIES].sort());

  for (const capability of HOST_CAPABILITIES) {
    const entry = taken.capabilities[capability];
    assert.equal(entry.capability, capability);
    assert.equal(entry.status, "unsupported");
    assert.equal(entry.supported, false);
    assert.equal(entry.version, null);
    assert.equal(entry.source, CAPABILITY_SOURCES[capability]);
    assert.equal(
      entry.reasonCode,
      capability === "native.process" ? "SERVER_EXEC_OUT_OF_SCOPE" : "RUNTIME_NOT_AVAILABLE",
    );
  }
});

test("take: health status/reason/version are normalized and native.process stays refused", () => {
  const taken = takeCapabilitySnapshot({
    clock: () => 42,
    health: {
      hostVersion: "host-9",
      capabilities: {
        "webcontainer.node": { status: "available", version: "node-1", reasonCode: "HOST_BUSY" },
        "pyodide.python": { status: "degraded" },
        "codemode.js": { status: "available" },
        "vfs.opfs": { status: "ready" as any },
        "worker.proxy": { status: "unsupported", reasonCode: "HOST_TIMEOUT", version: "ignored" },
        "native.process": { status: "available", version: "should-not-win" },
      },
    },
  });

  assert.equal(taken.capturedAt, 42);
  assert.equal(taken.hostVersion, "host-9");

  const wc = taken.capabilities["webcontainer.node"];
  assert.equal(wc.status, "available");
  assert.equal(wc.supported, true);
  assert.equal(wc.version, "node-1");
  assert.equal(wc.reasonCode, null, "available entries never carry a reason");

  const py = taken.capabilities["pyodide.python"];
  assert.equal(py.status, "degraded");
  assert.equal(py.supported, true);
  assert.equal(py.version, "host-9", "supported entries fall back to host version");
  assert.equal(py.reasonCode, "CAPABILITY_DEGRADED");

  assert.equal(taken.capabilities["codemode.js"].version, "host-9");
  assert.equal(taken.capabilities["vfs.opfs"].status, "unsupported", "unknown status is unsupported");
  assert.equal(taken.capabilities["vfs.opfs"].reasonCode, "RUNTIME_NOT_AVAILABLE");

  const proxy = taken.capabilities["worker.proxy"];
  assert.equal(proxy.status, "unsupported");
  assert.equal(proxy.reasonCode, "HOST_TIMEOUT");
  assert.equal(proxy.version, null, "unsupported entries never expose a version");

  const native = taken.capabilities["native.process"];
  assert.equal(native.status, "unsupported");
  assert.equal(native.supported, false);
  assert.equal(native.reasonCode, "SERVER_EXEC_OUT_OF_SCOPE");
  assert.equal(native.version, null);
});

test("take: output always satisfies the persisted-snapshot validator", () => {
  const variants = [
    snapshot(),
    takeCapabilitySnapshot({
      clock: () => 1,
      health: {
        hostVersion: "h",
        capabilities: {
          "webcontainer.node": { status: "available" },
          "pyodide.python": { status: "degraded", reasonCode: "HOST_BUSY" },
          "codemode.js": { status: "unsupported", reasonCode: "HOST_CALL_FAILED" },
          "vfs.opfs": { status: "available", version: "v" },
          "worker.proxy": { status: "degraded", version: "w" },
          "native.process": { status: "available" },
        },
      },
    }),
  ];
  for (const value of variants) assert.equal(isCapabilitySnapshot(value), true);
});

test("diff: added / removed / version_changed are emitted in capability order", () => {
  const before = takeCapabilitySnapshot({
    clock: () => 1,
    health: {
      capabilities: {
        "webcontainer.node": { status: "available", version: "1" },
        "pyodide.python": { status: "available", version: "1" },
      },
    },
  });
  const after = takeCapabilitySnapshot({
    clock: () => 2,
    health: {
      capabilities: {
        "pyodide.python": { status: "available", version: "2" },
        "codemode.js": { status: "available", version: "1" },
      },
    },
  });

  assert.deepEqual(diffSnapshots(before, after), [
    { kind: "removed", capability: "webcontainer.node", before: "1", after: null },
    { kind: "version_changed", capability: "pyodide.python", before: "1", after: "2" },
    { kind: "added", capability: "codemode.js", before: null, after: "1" },
  ]);
  assert.deepEqual(diffSnapshots(after, before), [
    { kind: "added", capability: "webcontainer.node", before: null, after: "1" },
    { kind: "version_changed", capability: "pyodide.python", before: "2", after: "1" },
    { kind: "removed", capability: "codemode.js", before: "1", after: null },
  ]);
});

test("save/load: roundtrip, absent, malformed JSON and wrong schema all fail closed", () => {
  const storage = memoryStorage();
  const taken = snapshot();
  saveSnapshot(taken, storage);
  assert.equal(storage.data.has(SNAPSHOT_STORAGE_KEY), true);
  assert.deepEqual(loadSnapshot(storage), taken);

  assert.equal(loadSnapshot(memoryStorage()), null);
  assert.equal(loadSnapshot(memoryStorage({ [SNAPSHOT_STORAGE_KEY]: "{" })), null);
  assert.equal(loadSnapshot(memoryStorage({ [SNAPSHOT_STORAGE_KEY]: "null" })), null);
  assert.equal(
    loadSnapshot(
      memoryStorage({
        [SNAPSHOT_STORAGE_KEY]: JSON.stringify({ ...taken, schemaVersion: "oa-capability-snapshot/2" }),
      }),
    ),
    null,
  );
});

test("save: refuses a snapshot that does not validate", () => {
  const storage = memoryStorage();
  assert.throws(
    () => saveSnapshot(tampered((value) => (value.capabilities["vfs.opfs"].source = "host")) as CapabilitySnapshot, storage),
    /refusing to persist an invalid snapshot/,
  );
  assert.equal(storage.data.size, 0);
});

test("validation: capability ownership, status/reason/version consistency are enforced", () => {
  const cases: Array<[string, (value: any) => void]> = [
    ["source contradicts capability ownership", (v) => (v.capabilities["vfs.opfs"].source = "host")],
    ["available entry carries a reason", (v) => {
      v.capabilities["webcontainer.node"].status = "available";
      v.capabilities["webcontainer.node"].supported = true;
      v.capabilities["webcontainer.node"].reasonCode = "CAPABILITY_DEGRADED";
    }],
    ["degraded entry has no reason", (v) => {
      v.capabilities["pyodide.python"].status = "degraded";
      v.capabilities["pyodide.python"].supported = true;
      v.capabilities["pyodide.python"].reasonCode = null;
    }],
    ["unsupported entry exposes a version", (v) => (v.capabilities["worker.proxy"].version = "1.2.3")],
    ["unsupported entry has no reason", (v) => (v.capabilities["worker.proxy"].reasonCode = null)],
    ["missing capability", (v) => delete v.capabilities["worker.proxy"]],
    ["extra capability", (v) => {
      v.capabilities["extra.capability"] = { ...v.capabilities["worker.proxy"], capability: "extra.capability" };
    }],
    ["native.process claims support", (v) => {
      v.capabilities["native.process"].status = "degraded";
      v.capabilities["native.process"].supported = true;
      v.capabilities["native.process"].reasonCode = "CAPABILITY_DEGRADED";
    }],
  ];

  for (const [label, mutate] of cases) {
    const value = tampered(mutate);
    assert.equal(isCapabilitySnapshot(value), false, label);
    assert.equal(
      loadSnapshot(memoryStorage({ [SNAPSHOT_STORAGE_KEY]: JSON.stringify(value) })),
      null,
      `${label}: load must fail closed`,
    );
  }
});

test("default storage: the real localStorage path persists and reloads", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://127.0.0.1/" });
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: dom.window.localStorage,
  });
  try {
    const taken = snapshot();
    saveSnapshot(taken);
    assert.notEqual(dom.window.localStorage.getItem(SNAPSHOT_STORAGE_KEY), null);
    assert.deepEqual(loadSnapshot(), taken);
  } finally {
    if (saved) Object.defineProperty(globalThis, "localStorage", saved);
    else delete (globalThis as any).localStorage;
    dom.window.close();
  }
});
