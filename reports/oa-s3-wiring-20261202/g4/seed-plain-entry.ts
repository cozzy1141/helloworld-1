import { createIdbSnapshotStorage, createVaultSnapshotStorage, saveSnapshotAsync } from "/work/one-agent/lane-s3wiring-20261202T161932Z/src/execution/snapshot-storage-async.ts";
import { takeCapabilitySnapshot } from "/work/one-agent/lane-s3wiring-20261202T161932Z/src/execution/capability-snapshot.ts";

const mode = new URLSearchParams(location.search).get("seed") ?? "plain";
const plain = createIdbSnapshotStorage();
const snap = takeCapabilitySnapshot({
  clock: () => 1767225600000,
  health: { hostVersion: "seed-host-1", capabilities: { "pyodide.python": { status: "available", version: "0.26.0" } } },
});
if (mode === "plain") {
  await saveSnapshotAsync(snap, plain);
} else if (mode === "bad") {
  await plain.setItem("oa.capability-snapshot.14c.v1", "{not-json");
}
(globalThis as any).__seedDone = mode;
