/**
 * G4 seed (plain mode): writes a capability snapshot through the REAL
 * `saveSnapshotAsync` + the default IDB adapter, so the panel sees a record
 * produced by production code rather than a hand-written payload.
 *
 * Bundle with:  npx esbuild <this> --bundle --format=esm --target=es2022 --outfile=<out>.js
 * Serve at /assets/ and open with ?seed=plain (or ?seed=bad for a corrupt record).
 */
import { createIdbSnapshotStorage, saveSnapshotAsync } from "../../../src/execution/snapshot-storage-async.ts";
import { takeCapabilitySnapshot } from "../../../src/execution/capability-snapshot.ts";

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
(globalThis as unknown as { __seedDone?: string }).__seedDone = mode;
