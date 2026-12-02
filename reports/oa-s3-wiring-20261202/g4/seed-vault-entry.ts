import { createIdbSnapshotStorage, createVaultSnapshotStorage, saveSnapshotAsync } from "/work/one-agent/lane-s3wiring-20261202T161932Z/src/execution/snapshot-storage-async.ts";
import { takeCapabilitySnapshot } from "/work/one-agent/lane-s3wiring-20261202T161932Z/src/execution/capability-snapshot.ts";
const PASS = "g4-once-only-fake-passphrase";
const plain = createIdbSnapshotStorage();
const vaultStore = createVaultSnapshotStorage({ storage: plain });
vaultStore.unlock(PASS);
const snap = takeCapabilitySnapshot({ clock: () => 1767225600000, health: { hostVersion: "g4-seed-host", capabilities: {} } });
await saveSnapshotAsync(snap, vaultStore);
(globalThis as any).__seedDone = "vault";
