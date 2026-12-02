import test from "node:test";
import assert from "node:assert/strict";

import {
  HOST_BRIDGE_CONTRACT_VERSION,
  createHostBridge,
  type HostBridgeAdapter,
  type HostBridgeRequest,
} from "../src/execution/host-bridge.ts";
import {
  CredentialResolutionError,
  OA_SECRET_SOURCE_KEY,
  createCredentialResolver,
  resolveSecretSource,
  type CredentialResolver,
} from "../src/execution/host-credentials.ts";
import { createVault, type VaultStorage } from "../src/execution/secret-vault.ts";
import {
  PROVIDER_CREDENTIAL_KEY,
  resolveProviderCredential,
} from "../src/providers/credential.ts";
import {
  baselineApiKey,
  baselineBaseUrl,
  baselineCanSend,
  baselineSafeError,
  type BaselineProviderSettings,
} from "../tests/fixtures/oa-resolver-adopt/provider-baseline.ts";

/** Reduced KDF for backtests only; the production vault parameters are untouched. */
const ITERATIONS = 2_000;
const ORIGIN = "https://app.example";
const KEY = "PROVIDER_API_KEY";
const PASS = "correct-horse-adopt-test";
const LEGACY_SECRET = "legacy-settings-plaintext-14c3";
const ENV_SECRET = "env-only-plaintext-14c3";
const VAULT_SECRET = "vault-only-plaintext-14c3";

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

function settings(apiKey: string): BaselineProviderSettings {
  return { provider: "deepseek", modelId: "deepseek-flash", baseUrl: "https://gateway.example/v1/", apiKey };
}

async function seed(store: MemoryStorage, key: string, plaintext: string): Promise<void> {
  await createVault({ storage: store, kdf: { passphrase: PASS, iterations: ITERATIONS } }).put(key, plaintext);
}

async function vaultResolver(store: MemoryStorage, passphrase?: string): Promise<CredentialResolver> {
  return createCredentialResolver({
    source: "vault",
    storage: store,
    ...(passphrase === undefined ? {} : { passphrase }),
    iterations: ITERATIONS,
  });
}

function errorCode(error: unknown): string {
  return error instanceof CredentialResolutionError ? error.code : "NOT_CREDENTIAL_ERROR";
}

/* --------------------------------------------------------------- test cases */

test("A0 default source is vault: unset fails closed without storage, explicit env is the rollback", async () => {
  // Deployment switch: unset OA_SECRET_SOURCE now resolves to vault, and the
  // explicit env selector is the one-version rollback.
  assert.equal(resolveSecretSource({}), "vault");
  assert.equal(resolveSecretSource({ [OA_SECRET_SOURCE_KEY]: "env" }), "env");
  // Default (vault) with no storage fails closed instead of silently reading env.
  await assert.rejects(
    () => resolveProviderCredential({ legacyApiKey: LEGACY_SECRET }),
    (error: unknown) => errorCode(error) === "STORAGE_FAILURE",
  );
});

test("A1 explicit env fallback: present settings key is returned byte-identically to the baseline", async () => {
  const env = { [OA_SECRET_SOURCE_KEY]: "env" };
  for (const apiKey of [LEGACY_SECRET, "  padded-key  ", ""]) {
    const old = settings(apiKey);
    const actual = await resolveProviderCredential({ legacyApiKey: old.apiKey, env });
    assert.equal(actual, baselineApiKey(old));
    assert.equal(baselineCanSend(old), apiKey.trim().length > 0);
    assert.equal(baselineBaseUrl(old), "https://gateway.example/v1");
  }
  // The injected env value for the same key must NOT override the legacy value.
  const withEnv = await resolveProviderCredential({
    legacyApiKey: LEGACY_SECRET,
    env: { [OA_SECRET_SOURCE_KEY]: "env", [PROVIDER_CREDENTIAL_KEY]: ENV_SECRET },
  });
  assert.equal(withEnv, LEGACY_SECRET);
});

test("A2 explicit env fallback: missing/empty key stays a silent empty string, not a throw", async () => {
  for (const env of [{ [OA_SECRET_SOURCE_KEY]: "env" }]) {
    const actual = await resolveProviderCredential({ legacyApiKey: "", env });
    assert.equal(actual, baselineApiKey(settings("")));
    assert.equal(baselineCanSend(settings(actual)), false);
  }
  // The underlying resolver still has its own strict error semantics.
  const strict = createCredentialResolver({ source: "env", env: {} });
  await assert.rejects(() => strict.resolve(PROVIDER_CREDENTIAL_KEY), (error: unknown) =>
    error instanceof CredentialResolutionError && error.code === "UNKNOWN_KEY");
});

test("A3 explicit OA_SECRET_SOURCE=env keeps the same value and error semantics", async () => {
  const env = { [OA_SECRET_SOURCE_KEY]: "env", [PROVIDER_CREDENTIAL_KEY]: ENV_SECRET };
  assert.equal(
    await resolveProviderCredential({ legacyApiKey: LEGACY_SECRET, env }),
    baselineApiKey(settings(LEGACY_SECRET)),
  );
  assert.equal(await resolveProviderCredential({ legacyApiKey: "", env }), "");
});

test("B1 vault mode: unlocked resolver supplies the vault value, never the legacy/env value", async () => {
  const store = memoryStorage();
  await seed(store, KEY, VAULT_SECRET);
  const resolver = await vaultResolver(store, PASS);
  const actual = await resolveProviderCredential({
    legacyApiKey: LEGACY_SECRET,
    credentialKey: KEY,
    resolver,
  });
  assert.equal(actual, VAULT_SECRET);
  assert.notEqual(actual, LEGACY_SECRET);
  assert.equal(resolver.source, "vault");
});

test("C1 vault unknown key: fail-closed UNKNOWN_KEY with no env read and no plaintext leak", async () => {
  const store = memoryStorage();
  await seed(store, KEY, VAULT_SECRET);
  const resolver = await vaultResolver(store, PASS);
  const reads: string[] = [];
  const env = new Proxy(
    { [OA_SECRET_SOURCE_KEY]: "vault", [PROVIDER_CREDENTIAL_KEY]: ENV_SECRET },
    { get(target, property: string) { reads.push(property); return target[property as keyof typeof target]; } },
  );
  await assert.rejects(
    () => resolveProviderCredential({ legacyApiKey: LEGACY_SECRET, credentialKey: "MISSING", env, resolver }),
    (error: unknown) => error instanceof CredentialResolutionError && error.code === "UNKNOWN_KEY",
  );
  assert.equal(reads.includes(PROVIDER_CREDENTIAL_KEY), false);
  assert.equal(reads.includes(OA_SECRET_SOURCE_KEY), false);
});

test("C2 vault mode with no injected storage fails closed even when env has a key", async () => {
  const env = { [OA_SECRET_SOURCE_KEY]: "vault", [PROVIDER_CREDENTIAL_KEY]: ENV_SECRET };
  await assert.rejects(
    () => resolveProviderCredential({ legacyApiKey: LEGACY_SECRET, env }),
    (error: unknown) => error instanceof CredentialResolutionError && error.code === "STORAGE_FAILURE",
  );
});

test("D1 locked vault: explicit VAULT_LOCKED error, no adapter value", async () => {
  const store = memoryStorage();
  await seed(store, KEY, VAULT_SECRET);
  const resolver = await vaultResolver(store); // no passphrase -> locked
  await assert.rejects(
    () => resolveProviderCredential({ legacyApiKey: LEGACY_SECRET, credentialKey: KEY, resolver }),
    (error: unknown) => error instanceof CredentialResolutionError && error.code === "VAULT_LOCKED",
  );
});

test("E1 legacy bridge call without credentialKey still uses the unchanged env path", async () => {
  const calls: Array<{ hasCredential: boolean; payload: unknown }> = [];
  const adapter: HostBridgeAdapter = {
    version: HOST_BRIDGE_CONTRACT_VERSION,
    probe: () => ({ capabilities: { "worker.proxy": "available" } }),
    invoke: (request: HostBridgeRequest) => {
      calls.push({ hasCredential: typeof request.credential === "string", payload: request.payload ?? null });
      return { ok: true, capability: request.capability, result: { operation: request.operation } };
    },
  };
  const resolver = createCredentialResolver({ source: "env", env: { [KEY]: ENV_SECRET } });
  const bridge = createHostBridge({ environment: { origin: ORIGIN }, adapter, credentialResolver: resolver });
  const health = await bridge.probe();
  assert.equal(health.status, "ready");
  await bridge.invoke({ capability: "worker.proxy", origin: ORIGIN, operation: "plain" });
  await bridge.invoke({ capability: "worker.proxy", origin: ORIGIN, operation: "wired", credentialKey: KEY });
  assert.deepEqual(calls, [
    { hasCredential: false, payload: null },
    { hasCredential: true, payload: null },
  ]);
});

test("F1 invalid source fails closed; no error message contains a plaintext fragment", async () => {
  const badEnv = { [OA_SECRET_SOURCE_KEY]: "plaintext", [PROVIDER_CREDENTIAL_KEY]: ENV_SECRET };
  const messages: string[] = [];
  await assert.rejects(
    () => resolveProviderCredential({ legacyApiKey: LEGACY_SECRET, env: badEnv }),
    (error: unknown) => {
      assert.equal(errorCode(error), "INVALID_SECRET_SOURCE");
      messages.push(error instanceof Error ? error.message : String(error));
      return true;
    },
  );
  const store = memoryStorage();
  await seed(store, KEY, VAULT_SECRET);
  const locked = await vaultResolver(store);
  await assert.rejects(
    () => resolveProviderCredential({ legacyApiKey: LEGACY_SECRET, credentialKey: KEY, resolver: locked }),
    (error: unknown) => {
      messages.push(error instanceof Error ? error.message : String(error));
      return true;
    },
  );
  const unlocked = await vaultResolver(store, PASS);
  await assert.rejects(
    () => resolveProviderCredential({
      legacyApiKey: LEGACY_SECRET,
      credentialKey: "MISSING",
      resolver: unlocked,
    }),
    (error: unknown) => {
      messages.push(error instanceof Error ? error.message : String(error));
      return true;
    },
  );
  for (const message of messages) {
    assert.equal(message.includes(LEGACY_SECRET), false);
    assert.equal(message.includes(ENV_SECRET), false);
    assert.equal(message.includes(VAULT_SECRET), false);
    assert.match(message, /^credential resolution failed: [A-Z_]+$/);
  }
  assert.equal(baselineSafeError(new Error(`boom ${VAULT_SECRET}`), VAULT_SECRET).includes(VAULT_SECRET), false);
});
