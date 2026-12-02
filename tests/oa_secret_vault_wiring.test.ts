import test from "node:test";
import assert from "node:assert/strict";

import {
  HOST_BRIDGE_CONTRACT_VERSION,
  createHostBridge,
  type HostBridgeAdapter,
  type HostBridgeRequest,
} from "../src/execution/host-bridge.ts";
import {
  OA_SECRET_SOURCE_KEY,
  createCredentialResolver,
  resolveSecretSource,
  type CredentialResolver,
} from "../src/execution/host-credentials.ts";
import {
  createVault,
  entryStorageKey,
  type VaultStorage,
} from "../src/execution/secret-vault.ts";
// Byte-exact pinned pre-wiring bridge (sha256 3727fd8b…, same pin as 1282).
import { createHostBridge as createBaselineBridge } from "../tests/fixtures/oa-vault-wiring/host-bridge-baseline.ts";

/** Reduced KDF cost for backtests only; production default in the vault is unchanged. */
const ITERATIONS = 2_000;
const ORIGIN = "https://app.example";
const KEY = "PROVIDER_API_KEY";
const PASS = "correct-horse-wiring-test";
const VAULT_SECRET = "vault-only-plaintext-value";
const ENV_SECRET = "env-only-plaintext-value";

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

interface AdapterLog {
  calls: Array<{ capability: string; operation: string; hasCredential: boolean; payload: unknown }>;
  adapter: HostBridgeAdapter;
}

function adapter(options: { fail?: boolean; rawError?: string } = {}): AdapterLog {
  const calls: AdapterLog["calls"] = [];
  return {
    calls,
    adapter: {
      version: HOST_BRIDGE_CONTRACT_VERSION,
      probe: () => ({
        capabilities: {
          "webcontainer.node": "available",
          "pyodide.python": "available",
          "codemode.js": "available",
        },
      }),
      invoke: (request: HostBridgeRequest) => {
        calls.push({
          capability: request.capability,
          operation: request.operation,
          hasCredential: typeof request.credential === "string",
          payload: request.payload ?? null,
        });
        if (options.fail) throw new Error(options.rawError ?? "raw-error-detail");
        return { ok: true, capability: request.capability, result: { operation: request.operation } };
      },
    },
  };
}

type AnyBridge = {
  probe(): Promise<unknown>;
  health(): unknown;
  requireCapability(capability: string): unknown;
  invoke(request: Record<string, unknown>): Promise<unknown>;
  subscribe(listener: (health: unknown) => void): () => void;
};

async function ready(bridge: AnyBridge): Promise<AnyBridge> {
  const health = (await bridge.probe()) as { status: string };
  assert.equal(health.status, "ready");
  return bridge;
}

function request(credentialKey?: string): Record<string, unknown> {
  return {
    capability: "pyodide.python",
    origin: ORIGIN,
    operation: "provider-call",
    ...(credentialKey === undefined ? {} : { credentialKey }),
  };
}

/** Shape-based (not instanceof): baseline and wired modules have distinct class identities. */
function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const name = error instanceof Error ? error.name : "Error";
    return `${name}:${String((error as { code: unknown }).code)}`;
  }
  return `unknown:${typeof error}`;
}

function assertNoSecret(text: string, secret: string): boolean {
  assert.equal(text.includes(secret), false, "plaintext leaked into an observable string");
  return true;
}

async function put(store: MemoryStorage, key: string, plaintext: string, passphrase = PASS): Promise<void> {
  await createVault({ storage: store, kdf: { passphrase, iterations: ITERATIONS } }).put(key, plaintext);
}

async function vaultResolver(
  store: MemoryStorage,
  passphrase?: string,
  env: Record<string, string | undefined> = {},
): Promise<CredentialResolver> {
  return createCredentialResolver({
    source: "vault",
    storage: store,
    ...(passphrase === undefined ? {} : { passphrase }),
    iterations: ITERATIONS,
    env,
  });
}

/* --------------------------------------------------------------- test cases */

test("W1 vault source: unlocked resolver supplies the plaintext to the bridge adapter", async () => {
  const store = memoryStorage();
  await put(store, KEY, VAULT_SECRET);
  const log = adapter();
  const resolver = await vaultResolver(store, PASS);
  const bridge = await ready(
    createHostBridge({
      adapter: log.adapter,
      environment: { origin: ORIGIN, fetch: () => undefined },
      credentialResolver: resolver,
    }) as unknown as AnyBridge,
  );

  assert.equal(resolver.source, "vault");
  assert.equal(resolver.locked, false);
  assert.equal(await resolver.resolve(KEY), VAULT_SECRET);
  const response = (await bridge.invoke(request(KEY))) as { ok: boolean };
  assert.equal(response.ok, true);
  assert.equal(log.calls.length, 1);
  assert.equal(log.calls[0].hasCredential, true);
  assert.equal(JSON.stringify(log.calls).includes(VAULT_SECRET), false, "adapter log holds only a boolean");
});

test("W2 locked vault: bridge refuses the call, adapter is never invoked", async () => {
  const store = memoryStorage();
  await put(store, KEY, VAULT_SECRET);
  const log = adapter();
  const resolver = await vaultResolver(store); // no passphrase -> locked
  assert.equal(resolver.locked, true);

  await assert.rejects(() => resolver.resolve(KEY), (error: unknown) =>
    errorCode(error) === "CredentialResolutionError:VAULT_LOCKED",
  );
  const bridge = await ready(
    createHostBridge({
      adapter: log.adapter,
      environment: { origin: ORIGIN, fetch: () => undefined },
      credentialResolver: resolver,
    }) as unknown as AnyBridge,
  );
  await assert.rejects(() => bridge.invoke(request(KEY)), (error: unknown) =>
    errorCode(error) === "HostBridgeError:HOST_CALL_FAILED",
  );
  assert.equal(log.calls.length, 0);
  const health = bridge.health() as { status: string; reasonCode: string };
  assert.equal(health.status, "degraded");
  assert.equal(health.reasonCode, "HOST_CALL_FAILED");
  assertNoSecret(JSON.stringify(health), VAULT_SECRET);
});

test("W3 wrong passphrase: decrypt failure rejects before the adapter call", async () => {
  const store = memoryStorage();
  await put(store, KEY, VAULT_SECRET);
  const log = adapter();
  const resolver = await vaultResolver(store, "deliberately-wrong-passphrase");
  await assert.rejects(() => resolver.resolve(KEY), (error: unknown) =>
    errorCode(error) === "CredentialResolutionError:DECRYPT_FAILED",
  );

  const bridge = await ready(
    createHostBridge({
      adapter: log.adapter,
      environment: { origin: ORIGIN, fetch: () => undefined },
      credentialResolver: resolver,
    }) as unknown as AnyBridge,
  );
  await assert.rejects(() => bridge.invoke(request(KEY)), (error: unknown) => {
    assert.equal(errorCode(error), "HostBridgeError:HOST_CALL_FAILED");
    assertNoSecret(JSON.stringify(error, Object.getOwnPropertyNames(error as object)), VAULT_SECRET);
    return true;
  });
  assert.equal(log.calls.length, 0);
  const health = JSON.stringify(bridge.health());
  assertNoSecret(health, VAULT_SECRET);
  assert.match(health, /HOST_CALL_FAILED/);
});

test("W4 tampered AES-GCM tag: credential resolution fails closed", async () => {
  const store = memoryStorage();
  await put(store, KEY, VAULT_SECRET);
  const envelope = JSON.parse(store.data.get(entryStorageKey(KEY))!) as { ciphertext: string };
  const last = envelope.ciphertext.slice(-1);
  envelope.ciphertext = envelope.ciphertext.slice(0, -1) + (last === "0" ? "1" : "0");
  store.data.set(entryStorageKey(KEY), JSON.stringify(envelope));

  const log = adapter();
  const resolver = await vaultResolver(store, PASS);
  await assert.rejects(() => resolver.resolve(KEY), (error: unknown) =>
    errorCode(error) === "CredentialResolutionError:DECRYPT_FAILED",
  );
  const bridge = await ready(
    createHostBridge({
      adapter: log.adapter,
      environment: { origin: ORIGIN, fetch: () => undefined },
      credentialResolver: resolver,
    }) as unknown as AnyBridge,
  );
  await assert.rejects(() => bridge.invoke(request(KEY)), (error: unknown) =>
    errorCode(error) === "HostBridgeError:HOST_CALL_FAILED",
  );
  assert.equal(log.calls.length, 0);
  assertNoSecret(JSON.stringify(bridge.health()), VAULT_SECRET);
});

test("W5 rotate: old ciphertext becomes unreadable, new ciphertext resolves", async () => {
  const store = memoryStorage();
  await put(store, KEY, VAULT_SECRET);
  const resolver = await vaultResolver(store, PASS);
  assert.equal(await resolver.resolve(KEY), VAULT_SECRET);
  const oldRaw = store.data.get(entryStorageKey(KEY))!;

  assert.equal(await resolver.rotate(), 1);
  const newRaw = store.data.get(entryStorageKey(KEY))!;
  assert.notEqual(newRaw, oldRaw);
  assert.equal(await resolver.resolve(KEY), VAULT_SECRET);

  // Replaying the pre-rotation envelope must fail even with the same passphrase.
  store.data.set(entryStorageKey(KEY), oldRaw);
  await assert.rejects(() => resolver.resolve(KEY), (error: unknown) =>
    errorCode(error) === "CredentialResolutionError:STALE_ENVELOPE",
  );
  store.data.set(entryStorageKey(KEY), newRaw);
  assert.equal(await resolver.resolve(KEY), VAULT_SECRET);
});

/** Deterministic pre/post comparison across the pinned baseline and wired bridge. */
async function envScenario(factory: (options: Record<string, unknown>) => AnyBridge): Promise<string> {
  const log = adapter();
  const events: unknown[] = [];
  const bridge = await ready(
    factory({
      adapter: log.adapter,
      environment: { origin: ORIGIN, fetch: () => undefined },
      clock: () => 4242,
    }),
  );
  const unsubscribe = bridge.subscribe((health) => events.push(health));
  const outcomes: unknown[] = [];
  for (const call of [request(), request(), request()]) {
    try {
      outcomes.push(await bridge.invoke(call));
    } catch (error) {
      outcomes.push(errorCode(error));
    }
  }
  try {
    outcomes.push(await bridge.invoke({ ...request(), origin: "https://evil.example" }));
  } catch (error) {
    outcomes.push(errorCode(error));
  }
  try {
    bridge.requireCapability("native.process");
  } catch (error) {
    outcomes.push(errorCode(error));
  }
  unsubscribe();
  const failing = adapter({ fail: true, rawError: "RAW_SECRET_detail" });
  const failingBridge = await ready(
    factory({
      adapter: failing.adapter,
      environment: { origin: ORIGIN, fetch: () => undefined },
      clock: () => 4242,
    }),
  );
  try {
    outcomes.push(await failingBridge.invoke(request()));
  } catch (error) {
    outcomes.push(errorCode(error));
  }
  outcomes.push(failingBridge.health());
  return JSON.stringify({ health: bridge.health(), events, outcomes, calls: log.calls });
}

test("W6 OA_SECRET_SOURCE=env: wired bridge is byte-identical to the pinned pre-wiring bridge", async () => {
  const baseline = await envScenario((options) =>
    createBaselineBridge(options as never) as unknown as AnyBridge,
  );
  const wired = await envScenario((options) => createHostBridge(options as never) as unknown as AnyBridge);
  assert.equal(wired, baseline, "env-mode serialized behavior changed");
  assert.match(wired, /HOST_CALL_FAILED/);
  assert.equal(wired.includes("RAW_SECRET"), false);
});

test("W7 vault mode disables env plaintext entirely, including for absent vault keys", async () => {
  const store = memoryStorage();
  await put(store, KEY, VAULT_SECRET);
  let envReads = 0;
  const env = new Proxy(
    { [OA_SECRET_SOURCE_KEY]: "vault", [KEY]: ENV_SECRET },
    {
      get(target, property, receiver) {
        if (property === KEY) envReads += 1;
        return Reflect.get(target, property, receiver);
      },
    },
  );
  const resolver = createCredentialResolver({
    storage: store,
    iterations: ITERATIONS,
    passphrase: PASS,
    env,
  });
  assert.equal(resolver.source, "vault");
  assert.equal(await resolver.resolve(KEY), VAULT_SECRET);
  assert.equal(envReads, 0, "vault mode must never read a plaintext env key");

  const log = adapter();
  const bridge = await ready(
    createHostBridge({
      adapter: log.adapter,
      environment: { origin: ORIGIN, fetch: () => undefined },
      credentialResolver: resolver,
    }) as unknown as AnyBridge,
  );
  const response = (await bridge.invoke(request(KEY))) as { ok: boolean };
  assert.equal(response.ok, true);
  assert.equal(log.calls.length, 1);

  store.data.delete(entryStorageKey(KEY));
  await assert.rejects(() => resolver.resolve(KEY), (error: unknown) =>
    errorCode(error) === "CredentialResolutionError:UNKNOWN_KEY",
  );
  await assert.rejects(() => bridge.invoke(request(KEY)), (error: unknown) =>
    errorCode(error) === "HostBridgeError:HOST_CALL_FAILED",
  );
  assert.equal(log.calls.length, 1, "env decoy must not rescue a missing vault key");
  assert.equal(envReads, 0);
});

test("W8 captured console output contains no plaintext on success or failure", async () => {
  const store = memoryStorage();
  await put(store, KEY, VAULT_SECRET);
  const log = adapter();
  const resolver = await vaultResolver(store, PASS);
  const bridge = await ready(
    createHostBridge({
      adapter: log.adapter,
      environment: { origin: ORIGIN, fetch: () => undefined },
      credentialResolver: resolver,
    }) as unknown as AnyBridge,
  );
  const captured: string[] = [];
  const originals = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
  };
  console.log = (...args: unknown[]) => void captured.push(args.map(String).join(" "));
  console.info = console.log;
  console.warn = console.log;
  console.error = console.log;
  try {
    await bridge.invoke(request(KEY));
    await assert.rejects(() => bridge.invoke(request("MISSING_KEY")));
    resolver.lock();
    await assert.rejects(() => bridge.invoke(request(KEY)));
  } finally {
    Object.assign(console, originals);
  }
  const dump = captured.join("\n");
  assertNoSecret(dump, VAULT_SECRET);
  assertNoSecret(dump, PASS);
});

test("W9 unknown key rejects in both sources and no adapter call is made", async () => {
  const envResolver = createCredentialResolver({ source: "env", env: { [KEY]: ENV_SECRET } });
  await assert.rejects(() => envResolver.resolve("NO_SUCH_KEY"), (error: unknown) =>
    errorCode(error) === "CredentialResolutionError:UNKNOWN_KEY",
  );
  const store = memoryStorage();
  await put(store, KEY, VAULT_SECRET);
  const vaultResolverInstance = await vaultResolver(store, PASS);
  await assert.rejects(() => vaultResolverInstance.resolve("NO_SUCH_KEY"), (error: unknown) =>
    errorCode(error) === "CredentialResolutionError:UNKNOWN_KEY",
  );

  const log = adapter();
  const bridge = await ready(
    createHostBridge({
      adapter: log.adapter,
      environment: { origin: ORIGIN, fetch: () => undefined },
      credentialResolver: vaultResolverInstance,
    }) as unknown as AnyBridge,
  );
  await assert.rejects(() => bridge.invoke(request("NO_SUCH_KEY")), (error: unknown) =>
    errorCode(error) === "HostBridgeError:HOST_CALL_FAILED",
  );
  assert.equal(log.calls.length, 0);
});

test("W10 invalid secret source fails closed; default is vault, explicit env is the rollback", () => {
  assert.throws(() => resolveSecretSource({ [OA_SECRET_SOURCE_KEY]: "plaintext" }), (error: unknown) =>
    errorCode(error) === "CredentialResolutionError:INVALID_SECRET_SOURCE",
  );
  assert.throws(
    () => createCredentialResolver({ source: "plaintext", storage: memoryStorage(), passphrase: PASS }),
    (error: unknown) => errorCode(error) === "CredentialResolutionError:INVALID_SECRET_SOURCE",
  );
  // Deployment switch: unset now defaults to vault; explicit env is the rollback.
  assert.equal(resolveSecretSource({}), "vault");
  assert.equal(resolveSecretSource({ [OA_SECRET_SOURCE_KEY]: "env" }), "env");
});
