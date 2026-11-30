import test from "node:test";
import assert from "node:assert/strict";

import {
  ENTRY_PREFIX,
  INDEX_STORAGE_KEY,
  VaultError,
  createVault,
  entryStorageKey,
  type VaultStorage,
} from "../src/execution/secret-vault.ts";

/**
 * Backtests use a reduced PBKDF2 iteration count purely for speed. The module
 * default remains 310000; every test uses the real globalThis.crypto.subtle.
 */
const TEST_ITERATIONS = 2_000;
const PASSPHRASE = "correct horse battery staple";

interface MemoryStorage extends VaultStorage {
  data: Map<string, string>;
}

/** Explicitly labelled in-memory stand-in for localStorage (no server, no network). */
function memoryStorage(): MemoryStorage {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

function kdf(passphrase: string = PASSPHRASE) {
  return { passphrase, iterations: TEST_ITERATIONS };
}

function codeOf(error: unknown): string | undefined {
  return error instanceof VaultError ? error.code : undefined;
}

function assertVaultCode(error: unknown, code: string): boolean {
  assert.equal(error instanceof VaultError, true, `expected VaultError, got ${String(error)}`);
  assert.equal(codeOf(error), code);
  return true;
}

function envelopeAt(store: MemoryStorage, name: string): Record<string, unknown> {
  const raw = store.data.get(entryStorageKey(name));
  assert.ok(raw, `missing envelope for ${name}`);
  return JSON.parse(raw) as Record<string, unknown>;
}

function putEnvelope(store: MemoryStorage, name: string, envelope: Record<string, unknown>): void {
  store.data.set(entryStorageKey(name), JSON.stringify(envelope));
}

test("S1 put/get round-trip: non-ASCII and 10KB values", async () => {
  const store = memoryStorage();
  const vault = createVault({ storage: store, kdf: kdf() });
  const unicode = "口令-🔐-日本語-é\n第二行";
  const large = "x".repeat(10 * 1024) + "🔚";

  await vault.put("token", unicode);
  await vault.put("large", large);

  assert.equal(await vault.get("token"), unicode);
  assert.equal(await vault.get("large"), large);
  assert.equal((large.length >= 10 * 1024), true);
  assert.equal(store.data.get(entryStorageKey("token"))?.includes("口令"), false);
  assert.equal(store.data.get(INDEX_STORAGE_KEY)?.includes("口令"), false);
});

test("S2 wrong passphrase: decryption fails and leaks no plaintext", async () => {
  const store = memoryStorage();
  const secret = "TOPSECRET-never-leak-9f31c2";
  await createVault({ storage: store, kdf: kdf() }).put("token", secret);
  const wrong = createVault({ storage: store, kdf: kdf("definitely-not-the-passphrase") });

  await assert.rejects(() => wrong.get("token"), (error: unknown) => {
    assertVaultCode(error, "DECRYPT_FAILED");
    const message = (error as Error).message;
    assert.ok(message.length > 0);
    assert.equal(message.includes(secret), false);
    assert.equal(JSON.stringify(error, Object.getOwnPropertyNames(error)).includes(secret), false);
    return true;
  });

  // A failed read does not damage the stored entry.
  assert.equal(await createVault({ storage: store, kdf: kdf() }).get("token"), secret);
});

test("S3 one-byte ciphertext tamper: AES-GCM tag check fails closed", async () => {
  const store = memoryStorage();
  const secret = "tamper-target-secret";
  await createVault({ storage: store, kdf: kdf() }).put("token", secret);
  const envelope = envelopeAt(store, "token");
  const ciphertext = envelope.ciphertext as string;
  const last = ciphertext.slice(-1);
  envelope.ciphertext = ciphertext.slice(0, -1) + (last === "0" ? "1" : "0");
  putEnvelope(store, "token", envelope);

  await assert.rejects(
    () => createVault({ storage: store, kdf: kdf() }).get("token"),
    (error: unknown) => {
      assertVaultCode(error, "DECRYPT_FAILED");
      assert.equal((error as Error).message.includes(secret), false);
      return true;
    },
  );
});

test("S4 unknown envelope version: rejected, never downgraded or guessed", async () => {
  const store = memoryStorage();
  const secret = "version-downgrade-target";
  await createVault({ storage: store, kdf: kdf() }).put("token", secret);
  const vault = createVault({ storage: store, kdf: kdf() });

  const unknownVersion = envelopeAt(store, "token");
  unknownVersion.v = "oa-secret-vault/2";
  putEnvelope(store, "token", unknownVersion);
  await assert.rejects(() => vault.get("token"), (error: unknown) =>
    assertVaultCode(error, "UNKNOWN_VERSION"),
  );

  const unknownKdf = envelopeAt(store, "token");
  unknownKdf.v = "oa-secret-vault/1";
  unknownKdf.kdf = "not-a-kdf";
  putEnvelope(store, "token", unknownKdf);
  await assert.rejects(() => vault.get("token"), (error: unknown) =>
    assertVaultCode(error, "INVALID_ENVELOPE"),
  );
});

test("S5 listKeys: metadata only, no plaintext and no ciphertext", async () => {
  const store = memoryStorage();
  const vault = createVault({ storage: store, kdf: kdf() });
  const secrets = ["secret-one-aaa", "secret-two-bbb"];
  await vault.put("alpha", secrets[0]);
  await vault.put("beta", secrets[1]);

  const metadata = await vault.listKeys();
  assert.deepEqual(
    metadata.map((entry) => entry.name),
    ["alpha", "beta"],
  );
  assert.deepEqual(Object.keys(metadata[0]).sort(), ["hash", "iterations", "kdf", "name", "v"]);
  const dump = JSON.stringify(metadata);
  for (const secret of secrets) assert.equal(dump.includes(secret), false);
  for (const name of ["alpha", "beta"]) {
    const envelope = envelopeAt(store, name);
    for (const field of ["ciphertext", "salt", "iv", "aad"]) {
      assert.equal(dump.includes(String(envelope[field])), false);
    }
  }
  assert.equal(dump.includes(ENTRY_PREFIX), false);
});

test("S6 rotate: fresh ciphertext, same entries, old ciphertext undecryptable", async () => {
  const store = memoryStorage();
  const vault = createVault({ storage: store, kdf: kdf() });
  const names = ["a", "b", "c"];
  const secrets = ["alpha-secret", "beta-secret", "gamma-secret"];
  for (let i = 0; i < names.length; i += 1) await vault.put(names[i], secrets[i]);
  const oldRaws = new Map(names.map((name) => [name, store.data.get(entryStorageKey(name))!]));

  const rotated = await vault.rotate();
  assert.equal(rotated, 3);
  assert.deepEqual(
    (await vault.listKeys()).map((entry) => entry.name),
    names,
  );
  for (let i = 0; i < names.length; i += 1) {
    assert.equal(await vault.get(names[i]), secrets[i]);
    assert.notEqual(store.data.get(entryStorageKey(names[i])), oldRaws.get(names[i]));
    const envelope = envelopeAt(store, names[i]);
    assert.equal(envelope.epoch, 2);
  }

  // Put a pre-rotation envelope back into the current generation: refused.
  const staleStore = memoryStorage();
  for (const [key, value] of store.data) staleStore.data.set(key, value);
  staleStore.data.set(entryStorageKey("a"), oldRaws.get("a")!);
  const probe = createVault({ storage: staleStore, kdf: kdf() });
  await assert.rejects(() => probe.get("a"), (error: unknown) =>
    assertVaultCode(error, "STALE_ENVELOPE"),
  );
  assert.equal(await vault.get("a"), secrets[0]);
});

test("S7 rotate mid-write failure: every envelope and the index roll back", async () => {
  async function scenario(failAtWrite: number): Promise<void> {
    const store = memoryStorage();
    const vault = createVault({ storage: store, kdf: kdf() });
    const names = ["one", "two", "three"];
    const secrets = ["one-secret", "two-secret", "three-secret"];
    for (let i = 0; i < names.length; i += 1) await vault.put(names[i], secrets[i]);
    const oldRaws = new Map(names.map((name) => [name, store.data.get(entryStorageKey(name))!]));
    const oldIndex = store.data.get(INDEX_STORAGE_KEY);

    const originalSetItem = store.setItem;
    let writes = 0;
    let injectedFailures = 0;
    store.setItem = (key, value) => {
      writes += 1;
      if (writes === failAtWrite) {
        injectedFailures += 1;
        throw new Error("injected storage write failure");
      }
      return originalSetItem(key, value);
    };

    await assert.rejects(() => vault.rotate(), (error: unknown) =>
      assertVaultCode(error, "STORAGE_FAILURE"),
    );
    assert.equal(injectedFailures, 1);
    // The extra writes are the rollback restoring old envelopes and the index.
    assert.ok(writes > failAtWrite);
    for (const name of names) {
      assert.equal(store.data.get(entryStorageKey(name)), oldRaws.get(name));
      assert.equal(await vault.get(name), secrets[names.indexOf(name)]);
    }
    assert.equal(store.data.get(INDEX_STORAGE_KEY), oldIndex);
  }

  // Fail while writing an entry (half-new/half-old state must not survive).
  await scenario(2);
  // Fail while writing the index (last step) — same rollback guarantee.
  await scenario(4);
});

test("S8 no storage adapter: explicit structured NO_STORAGE error", () => {
  const globalWithStorage = globalThis as { localStorage?: unknown };
  const had = Object.prototype.hasOwnProperty.call(globalWithStorage, "localStorage");
  const previous = globalWithStorage.localStorage;
  globalWithStorage.localStorage = undefined;
  try {
    assert.throws(
      () => createVault({ kdf: kdf() }),
      (error: unknown) => assertVaultCode(error, "NO_STORAGE"),
    );
    assert.throws(
      () => createVault({ storage: {} as VaultStorage, kdf: kdf() }),
      (error: unknown) => assertVaultCode(error, "NO_STORAGE"),
    );
  } finally {
    if (had) globalWithStorage.localStorage = previous;
    else delete globalWithStorage.localStorage;
  }
});

test("S9 identical plaintext twice: different ciphertext, identical plaintext", async () => {
  const store = memoryStorage();
  const vault = createVault({ storage: store, kdf: kdf() });
  const plaintext = "same-secret-value";
  await vault.put("a", plaintext);
  const first = envelopeAt(store, "a");
  await vault.put("b", plaintext);
  await vault.put("a", plaintext);
  const second = envelopeAt(store, "a");
  const other = envelopeAt(store, "b");

  assert.notEqual(first.ciphertext, second.ciphertext);
  assert.notEqual(first.iv, second.iv);
  assert.notEqual(first.salt, second.salt);
  assert.notEqual(first.ciphertext, other.ciphertext);
  assert.equal(await vault.get("a"), plaintext);
  assert.equal(await vault.get("b"), plaintext);
});

test("S10 rotate with a new passphrase: old passphrase can no longer read", async () => {
  const store = memoryStorage();
  const secret = "passphrase-change-secret";
  const vault = createVault({ storage: store, kdf: kdf("old-passphrase") });
  await vault.put("token", secret);

  assert.equal(await vault.rotate({ passphrase: "new-passphrase" }), 1);
  assert.equal(await vault.get("token"), secret);
  assert.deepEqual(
    (await vault.listKeys()).map((entry) => entry.name),
    ["token"],
  );
  await assert.rejects(
    () => createVault({ storage: store, kdf: kdf("old-passphrase") }).get("token"),
    (error: unknown) => assertVaultCode(error, "DECRYPT_FAILED"),
  );
});
