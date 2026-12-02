import test from "node:test";
import assert from "node:assert/strict";

import { bridgeResolverToSnapshotStorage } from "../src/execution/vault-snapshot-bridge.ts";
import {
  OA_SECRET_SOURCE_KEY,
  createCredentialResolver,
  type CredentialResolver,
} from "../src/execution/host-credentials.ts";
import {
  createVaultSnapshotStorage,
  type AsyncSnapshotStorage,
  type VaultSnapshotStorage,
} from "../src/execution/snapshot-storage-async.ts";
import type { VaultStorage } from "../src/execution/secret-vault.ts";

/** Reduced KDF cost for tests only; the production default in the vault is unchanged. */
const ITERATIONS = 2_000;
const PASS = "bridge-test-passphrase";
const KEY = "PROVIDER_API_KEY";
const SECRET = "bridge-test-plaintext-value";

interface MemoryStorage extends VaultStorage {
  data: Map<string, string>;
}

function memoryStorage(): MemoryStorage {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

function vaultResolver(storage: MemoryStorage): CredentialResolver {
  return createCredentialResolver({
    source: "vault",
    storage,
    iterations: ITERATIONS,
  });
}

/** Async view over the same sync map: both legs must share one raw adapter. */
function asyncView(storage: MemoryStorage): AsyncSnapshotStorage {
  return {
    getItem: async (key) => storage.data.get(key) ?? null,
    setItem: async (key, value) => void storage.data.set(key, value),
    removeItem: async (key) => void storage.data.delete(key),
  };
}

function snapshotLeg(storage: MemoryStorage): VaultSnapshotStorage {
  return createVaultSnapshotStorage({ storage: asyncView(storage), iterations: ITERATIONS });
}

test("bridge: one unlock opens both legs over the same storage", async () => {
  const shared = memoryStorage();
  const resolver = vaultResolver(shared);
  const vaultStore = snapshotLeg(shared);
  const bridged = bridgeResolverToSnapshotStorage(resolver, vaultStore);

  assert.equal(bridged.locked, true);
  assert.equal(vaultStore.locked, true);

  bridged.unlock(PASS);
  assert.equal(bridged.locked, false);
  assert.equal(vaultStore.locked, false);

  // Both legs write into the same adapter: one envelope + one shared index.
  await vaultStore.setItem("oa.capability-snapshot.14c.v1", "ciphertext-value");
  const indexKeys = [...shared.data.keys()].filter((k) => k.endsWith(".index"));
  assert.equal(indexKeys.length, 1);
  assert.equal(indexKeys[0], "oa.secret-vault.14c2.v1.index");
  const entryKeys = [...shared.data.keys()].filter((k) => k.includes(".entry."));
  assert.equal(entryKeys.length, 1);
});

test("bridge: lock() closes both legs", () => {
  const shared = memoryStorage();
  const resolver = vaultResolver(shared);
  const vaultStore = snapshotLeg(shared);
  const bridged = bridgeResolverToSnapshotStorage(resolver, vaultStore);

  bridged.unlock(PASS);
  assert.equal(bridged.locked, false);
  assert.equal(vaultStore.locked, false);

  bridged.lock();
  assert.equal(bridged.locked, true);
  assert.equal(vaultStore.locked, true);
});

test("bridge: credential leg failure leaves both legs locked", () => {
  const shared = memoryStorage();
  const resolver = vaultResolver(shared);
  const vaultStore = snapshotLeg(shared);
  const bridged = bridgeResolverToSnapshotStorage(resolver, vaultStore);

  let failed = false;
  try {
    // An empty passphrase is rejected by the credential leg.
    bridged.unlock("");
  } catch {
    failed = true;
  }
  assert.equal(failed, true);
  assert.equal(bridged.locked, true);
  assert.equal(vaultStore.locked, true);
});

test("bridge: snapshot leg failure rethrows and relocks the credential leg", () => {
  const shared = memoryStorage();
  const resolver = vaultResolver(shared);
  const realStore = snapshotLeg(shared);
  let unlockCalls = 0;
  const failingLeg = {
    get locked() {
      return realStore.locked;
    },
    unlock(): void {
      unlockCalls += 1;
      throw new Error("snapshot-leg-refused");
    },
    lock(): void {
      realStore.lock();
    },
  };
  const bridged = bridgeResolverToSnapshotStorage(resolver, failingLeg);

  let message = "";
  try {
    bridged.unlock(PASS);
  } catch (error) {
    message = (error as Error).message;
  }
  assert.equal(unlockCalls, 1);
  assert.equal(message, "snapshot-leg-refused");
  assert.equal(bridged.locked, true);
  assert.equal(realStore.locked, true);
});

test("bridge: env resolver is passed through untouched (unlock still refuses)", () => {
  const source = { [OA_SECRET_SOURCE_KEY]: "env", [KEY]: SECRET };
  const resolver = createCredentialResolver({ env: source });
  const shared = memoryStorage();
  const vaultStore = snapshotLeg(shared);
  const bridged = bridgeResolverToSnapshotStorage(resolver, vaultStore);

  assert.equal(bridged.source, "env");
  let failed = false;
  try {
    bridged.unlock(PASS);
  } catch {
    failed = true;
  }
  assert.equal(failed, true);
  assert.equal(vaultStore.locked, true);
});
