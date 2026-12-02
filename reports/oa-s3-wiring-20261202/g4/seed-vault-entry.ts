/**
 * G4 seed (vault mode): unlocks an encrypted snapshot storage over the real IDB
 * adapter and saves one snapshot through `saveSnapshotAsync`, so the vault-mode
 * shell starts with a genuine ciphertext envelope (single index key).
 *
 * Bundle with:  npx esbuild <this> --bundle --format=esm --target=es2022 --outfile=<out>.js
 * Serve at /assets/ and open seed-vault.html; the passphrase below is a
 * throwaway fixture, never a real credential.
 */
import { createIdbSnapshotStorage, createVaultSnapshotStorage, saveSnapshotAsync } from "../../../src/execution/snapshot-storage-async.ts";
import { takeCapabilitySnapshot } from "../../../src/execution/capability-snapshot.ts";

const PASS = "g4-once-only-fake-passphrase";
const plain = createIdbSnapshotStorage();
const vaultStore = createVaultSnapshotStorage({ storage: plain });
vaultStore.unlock(PASS);
const snap = takeCapabilitySnapshot({
  clock: () => 1767225600000,
  health: { hostVersion: "g4-seed-host", capabilities: {} },
});
await saveSnapshotAsync(snap, vaultStore);
(globalThis as unknown as { __seedDone?: string }).__seedDone = "vault";
