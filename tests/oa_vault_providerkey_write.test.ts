/**
 * OA vault provider-key write path (OA-VAULT-KEYFIX, 2026-12-06).
 *
 * Regression suite for the 3558 OBS-1 generation-prep gap: in vault mode the
 * synchronous `saveSettings()` wrote the provider key only into the session
 * sink, while the provider call site reads only the vault entry
 * `OA_PROVIDER_API_KEY` — so after initialization the key resolved as
 * UNKNOWN_KEY forever. These cases pin the fix:
 *
 *   K1 3558 repro turns green: sink-only save still UNKNOWN_KEY; after
 *      `persistSettingsKeyToVault` the vault index carries the provider key,
 *      and a lock -> unlock cycle (same resolver and a fresh resolver) reads
 *      the sentinel back through the provider seam.
 *   K2 locked vault: persist fails visible (VAULT_KEY_WRITE_FAILED), writes
 *      nothing, and never downgrades to env.
 *   K3 env rollback untouched: env/no resolver is a no-op success and the
 *      legacy plaintext path resolves exactly as before (G0口径).
 *   K4 cleared key: persisting "" overwrites the entry; resolve is
 *      UNKNOWN_KEY instead of resurrecting the old key.
 *   K5 no-put resolver seam fails visible.
 *   K6 public settings storage never carries the sentinel (sync save only
 *      persists the public projection).
 *   K7-K9 fail-closed抽查 (seg3): wrong passphrase, empty vault and corrupt
 *      vault/index still refuse (NO_VERIFIER face, 3469 re-verification).
 *
 * Sentinel strings only. No real credential material anywhere in this file.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  CredentialResolutionError,
  createCredentialResolver,
  type CredentialResolver,
} from "../src/execution/host-credentials.ts";
import { MemorySecretSink } from "../src/execution/secret-sink.ts";
import {
  entryStorageKey,
  INDEX_STORAGE_KEY,
  type VaultStorage,
} from "../src/execution/secret-vault.ts";
import {
  createVaultSession,
  NO_VERIFIER_CODE,
  VaultUnlockError,
  VAULT_VERIFIER_KEY,
} from "../src/execution/vault-session.ts";
import {
  PROVIDER_CREDENTIAL_KEY,
  resolveProviderCredential,
} from "../src/providers/credential.ts";
import {
  defaultSettings,
  persistSettingsKeyToVault,
  saveSettings,
  VAULT_KEY_WRITE_FAILED_MESSAGE,
  type SettingsStorage,
} from "../src/providers/settings.ts";

/** Reduced KDF for tests only; production parameters are untouched. */
const ITERATIONS = 2_000;
const PASS = "vault-keyfix-passphrase-sentinel";
const SENTINEL = "sentinel-provider-key-vault-keyfix-001";

function memoryVaultStorage(): VaultStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

function memorySettingsStorage(): SettingsStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

function settingsWithKey(apiKey: string) {
  return { ...defaultSettings(), apiKey };
}

function vaultResolver(storage: VaultStorage, passphrase?: string): CredentialResolver {
  return createCredentialResolver({
    source: "vault",
    storage,
    iterations: ITERATIONS,
    ...(passphrase === undefined ? {} : { passphrase }),
  });
}

async function assertUnknownKey(promise: Promise<string>): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CredentialResolutionError);
    assert.equal((error as CredentialResolutionError).code, "UNKNOWN_KEY");
    assert.equal((error as Error).message, "credential resolution failed: UNKNOWN_KEY");
    return true;
  });
}

test("K1: sink-only save is UNKNOWN_KEY; vault persist survives lock/unlock and reload", async () => {
  const storage = memoryVaultStorage();
  const resolver = vaultResolver(storage);
  const session = createVaultSession({ resolver, verifyKey: PROVIDER_CREDENTIAL_KEY });

  // Initialization (product face): verifier entry only, session unlocked.
  await session.initialize(PASS);
  assert.deepEqual((await resolver.listKeys()).map((k) => k.name), [VAULT_VERIFIER_KEY]);

  // Pre-fix behaviour, verbatim: sync save lands in the sink only...
  const sink = new MemorySecretSink();
  const settings = settingsWithKey(SENTINEL);
  assert.equal(saveSettings(settings, memorySettingsStorage(), sink).ok, true);
  assert.equal(sink.get(PROVIDER_CREDENTIAL_KEY), SENTINEL);
  // ...and the vault-mode call site still cannot resolve it.
  await assertUnknownKey(
    resolveProviderCredential({ legacyApiKey: SENTINEL, resolver }),
  );

  // The fix: the same in-memory value lands through resolver.put.
  const persisted = await persistSettingsKeyToVault(settings, resolver);
  assert.deepEqual(persisted, { ok: true });
  const names = (await resolver.listKeys()).map((k) => k.name).sort();
  assert.deepEqual(names, [PROVIDER_CREDENTIAL_KEY, VAULT_VERIFIER_KEY].sort());

  // Lock -> unlock on the same session: read back through the session face.
  session.lock();
  await assert.rejects(session.resolveCredential(PROVIDER_CREDENTIAL_KEY));
  await session.unlock(PASS);
  assert.equal(await session.resolveCredential(PROVIDER_CREDENTIAL_KEY), SENTINEL);
  assert.equal(
    await resolveProviderCredential({ legacyApiKey: "", resolver }),
    SENTINEL,
  );

  // Fresh page: brand-new resolver/session over the same storage.
  const fresh = vaultResolver(storage);
  const freshSession = createVaultSession({ resolver: fresh, verifyKey: PROVIDER_CREDENTIAL_KEY });
  await freshSession.unlock(PASS);
  assert.equal(await freshSession.resolveCredential(PROVIDER_CREDENTIAL_KEY), SENTINEL);
  session.dispose();
  freshSession.dispose();
});

test("K2: locked vault fails visible, writes nothing, no env downgrade", async () => {
  const storage = memoryVaultStorage();
  const unlocked = vaultResolver(storage, PASS);
  assert.equal(typeof unlocked.put, "function");
  await unlocked.put!(VAULT_VERIFIER_KEY, "oa-vault-verifier/v1");
  unlocked.lock();

  const settings = settingsWithKey(SENTINEL);
  const result = await persistSettingsKeyToVault(settings, unlocked);
  assert.equal(result.ok, false);
  assert.equal(result.code, "VAULT_KEY_WRITE_FAILED");
  assert.equal(result.message, VAULT_KEY_WRITE_FAILED_MESSAGE);
  assert.ok(!String(result.message).includes(SENTINEL));

  // Index still holds the verifier only — the provider key never landed.
  const probe = vaultResolver(storage, PASS);
  assert.deepEqual((await probe.listKeys()).map((k) => k.name), [VAULT_VERIFIER_KEY]);
  await assertUnknownKey(resolveProviderCredential({ legacyApiKey: SENTINEL, resolver: probe }));
});

test("K3: env rollback untouched (no-op persist, legacy resolve verbatim)", async () => {
  const settings = settingsWithKey(SENTINEL);
  assert.deepEqual(await persistSettingsKeyToVault(settings, null), { ok: true });
  assert.deepEqual(await persistSettingsKeyToVault(settings, undefined), { ok: true });

  const envResolver = createCredentialResolver({
    source: "env",
    env: { OA_SECRET_SOURCE: "env", [PROVIDER_CREDENTIAL_KEY]: SENTINEL },
  });
  // The env resolver's put seam rejects INVALID_CONFIG if ever called; the
  // helper must not call it in env mode.
  assert.deepEqual(await persistSettingsKeyToVault(settings, envResolver), { ok: true });
  // Legacy call path: the settings plaintext is returned verbatim (incl. empty).
  assert.equal(
    await resolveProviderCredential({ legacyApiKey: SENTINEL, resolver: envResolver }),
    SENTINEL,
  );
  // Non-injected env path: empty legacy resolves to "" (pre-adoption behaviour).
  assert.equal(
    await resolveProviderCredential({
      legacyApiKey: "",
      env: { OA_SECRET_SOURCE: "env" },
    }),
    "",
  );
});

test("K4: clearing the key overwrites the vault entry (no resurrection)", async () => {
  const storage = memoryVaultStorage();
  const resolver = vaultResolver(storage, PASS);
  assert.equal(typeof resolver.put, "function");
  await resolver.put!(VAULT_VERIFIER_KEY, "oa-vault-verifier/v1");
  assert.equal((await persistSettingsKeyToVault(settingsWithKey(SENTINEL), resolver)).ok, true);
  assert.equal(await resolver.resolve(PROVIDER_CREDENTIAL_KEY), SENTINEL);

  const cleared = await persistSettingsKeyToVault(settingsWithKey(""), resolver);
  assert.equal(cleared.ok, true);
  await assertUnknownKey(resolver.resolve(PROVIDER_CREDENTIAL_KEY));
});

test("K5: resolver without a put seam fails visible in vault mode", async () => {
  const noPut = { source: "vault", locked: false };
  const result = await persistSettingsKeyToVault(settingsWithKey(SENTINEL), noPut);
  assert.equal(result.ok, false);
  assert.equal(result.code, "VAULT_KEY_WRITE_FAILED");
});

test("K6: public settings storage never carries the sentinel", async () => {
  const storage = memorySettingsStorage();
  const sink = new MemorySecretSink();
  const saved = saveSettings(settingsWithKey(SENTINEL), storage, sink);
  assert.equal(saved.ok, true);
  for (const value of storage.data.values()) {
    assert.ok(!value.includes(SENTINEL), "persisted settings payload must not contain key material");
  }
  const stored = JSON.parse(storage.data.get("oa-wave3-settings-v1") ?? "{}") as Record<string, unknown>;
  assert.deepEqual(Object.keys(stored).sort(), ["baseUrl", "modelId", "provider", "thinkingLevel"]);
});

const WRONG_PASS = "wrong-passphrase-sentinel";

async function seededVault(): Promise<{ storage: ReturnType<typeof memoryVaultStorage>; resolver: CredentialResolver }> {
  const storage = memoryVaultStorage();
  const resolver = vaultResolver(storage, PASS);
  assert.equal(typeof resolver.put, "function");
  await resolver.put!(VAULT_VERIFIER_KEY, "oa-vault-verifier/v1");
  await persistSettingsKeyToVault(settingsWithKey(SENTINEL), resolver);
  return { storage, resolver };
}

test("K7: wrong passphrase still refuses after the write path exists", async () => {
  const { storage } = await seededVault();
  const resolver = vaultResolver(storage);
  const session = createVaultSession({ resolver, verifyKey: PROVIDER_CREDENTIAL_KEY });
  await assert.rejects(session.unlock(WRONG_PASS), (error: unknown) => {
    assert.ok(error instanceof VaultUnlockError);
    assert.equal((error as VaultUnlockError).code, "UNLOCK_FAILED");
    return true;
  });
  assert.equal(session.snapshot().status, "locked");
  assert.notEqual(session.snapshot().status, "unlocked");
  await assert.rejects(session.resolveCredential(PROVIDER_CREDENTIAL_KEY));
  // Index untouched by the failed unlock.
  const probe = vaultResolver(storage, PASS);
  assert.deepEqual(
    (await probe.listKeys()).map((k) => k.name).sort(),
    [PROVIDER_CREDENTIAL_KEY, VAULT_VERIFIER_KEY].sort(),
  );
  session.dispose();
});

test("K8: empty vault still NO_VERIFIER (no false unlocked)", async () => {
  const storage = memoryVaultStorage();
  const resolver = vaultResolver(storage);
  const session = createVaultSession({ resolver, verifyKey: PROVIDER_CREDENTIAL_KEY });
  assert.equal(await session.probeInitialization(), "empty");
  await assert.rejects(session.unlock(PASS), (error: unknown) => {
    assert.ok(error instanceof VaultUnlockError);
    assert.equal((error as VaultUnlockError).code, NO_VERIFIER_CODE);
    return true;
  });
  assert.equal(session.snapshot().status, "locked");
  assert.equal(session.snapshot().lastFailure, NO_VERIFIER_CODE);
  session.dispose();
});

test("K9: corrupt index / fully tampered envelopes still refuse unlock", async () => {
  // Corrupt index bytes.
  const corruptIndex = memoryVaultStorage();
  corruptIndex.data.set(INDEX_STORAGE_KEY, "{not-json-sentinel");
  const s1 = createVaultSession({ resolver: vaultResolver(corruptIndex) });
  try {
    await assert.rejects(s1.unlock(PASS), (error: unknown) => {
      assert.ok(error instanceof VaultUnlockError);
      assert.equal((error as VaultUnlockError).code, NO_VERIFIER_CODE);
      return true;
    });
    assert.equal(s1.snapshot().status, "locked");
  } finally {
    s1.dispose();
  }

  // Every envelope tampered: the any-canary unlock (vault-session R1) must
  // still refuse because no entry decrypts under the passphrase.
  // Tamper by flipping the last hex char (0<->1), as in S3/W4: it always
  // changes the ciphertext. The previous `00${slice(2)}` prefix rewrite was
  // a no-op whenever the random ciphertext already started with "00"
  // (1/256 per envelope), leaving a readable canary that let unlock succeed
  // and this case fail with "Missing expected rejection." (CI run
  // 47582079906 on 94be2cf; 2/300 pairs reproduced locally).
  const { storage } = await seededVault();
  for (const name of [VAULT_VERIFIER_KEY, PROVIDER_CREDENTIAL_KEY]) {
    const entryKey = entryStorageKey(name);
    const raw = storage.data.get(entryKey);
    assert.ok(typeof raw === "string" && raw.length > 0);
    const envelope = JSON.parse(raw as string) as { ciphertext: string };
    const tampered =
      envelope.ciphertext.slice(0, -1) +
      (envelope.ciphertext.slice(-1) === "0" ? "1" : "0");
    assert.notEqual(tampered, envelope.ciphertext);
    envelope.ciphertext = tampered;
    storage.data.set(entryKey, JSON.stringify(envelope));
  }
  const s2 = createVaultSession({ resolver: vaultResolver(storage) });
  try {
    await assert.rejects(s2.unlock(PASS));
    assert.equal(s2.snapshot().status, "locked");
  } finally {
    s2.dispose();
  }
});
