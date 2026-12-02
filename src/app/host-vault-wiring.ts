/**
 * S3 wiring: the host-side construction of the vault stack (B6).
 *
 * Kept out of `main.tsx` so the gate tests can drive the *real* construction
 * path instead of rebuilding it: one IDB adapter, a credential resolver, the
 * encrypted snapshot storage, the bridge that mirrors unlock/lock onto it, and
 * the shared session. Nothing here touches the DOM.
 */

import { createCredentialResolver } from "../execution/host-credentials.ts";
import type { CredentialResolver, SecretSource } from "../execution/host-credentials.ts";
import { createIdbSnapshotStorage, createVaultSnapshotStorage } from "../execution/snapshot-storage-async.ts";
import type { VaultStorage } from "../execution/secret-vault.ts";
import { bridgeResolverToSnapshotStorage } from "../execution/vault-snapshot-bridge.ts";
import { createVaultSession } from "../execution/vault-session.ts";
import { PROVIDER_CREDENTIAL_KEY } from "../providers/credential.ts";
import type { AsyncSnapshotStorage } from "../execution/snapshot-storage-async.ts";
import type { VaultSession } from "../execution/vault-session.ts";

/**
 * The shell options this host builds. Declared structurally (not via
 * `Wave3AppOptions`) so this module stays free of the .tsx shell; `env` mode
 * returns an empty object, i.e. none of these are injected (R5).
 */
export interface VaultWiringOptions {
  credentialResolver?: CredentialResolver;
  credentialKey?: string;
  snapshotStorage?: AsyncSnapshotStorage;
  snapshotBackend?: "vault+async";
  vaultSession?: VaultSession;
}

/**
 * Build the vault stack for `source`. `env` returns `{}`: the shell options are
 * then byte-for-byte the pre-wiring shape (no resolver, no storage, no session).
 */
export function buildVaultWiring(source: SecretSource): VaultWiringOptions {
  if (source !== "vault") return {};
  // One raw adapter for both legs: the vault owns a single index key (R2/O1).
  return assemble({ storage: createIdbSnapshotStorage() });
}

/**
 * Test seam for the gate suite (G5-leg2): identical construction, with the
 * single raw adapter supplied by the caller. Production never calls this with
 * anything but the IDB adapter above.
 */
export function buildVaultWiringWith(options: {
  source: SecretSource;
  storage: VaultStorage;
  iterations?: number;
}): VaultWiringOptions {
  if (options.source !== "vault") return {};
  return assemble({
    storage: options.storage as unknown as ReturnType<typeof createIdbSnapshotStorage>,
    ...(options.iterations === undefined ? {} : { iterations: options.iterations }),
  });
}

function assemble(options: { storage: ReturnType<typeof createIdbSnapshotStorage>; iterations?: number }): VaultWiringOptions {
  const idbStorage = options.storage;
  const kdf = options.iterations === undefined ? {} : { iterations: options.iterations };
  const resolver = createCredentialResolver({ source: "vault", storage: idbStorage, ...kdf });
  const snapshotStorage = createVaultSnapshotStorage({ storage: idbStorage, ...kdf });
  const bridged = bridgeResolverToSnapshotStorage(resolver, snapshotStorage);
  const vaultSession = createVaultSession({ resolver: bridged, verifyKey: PROVIDER_CREDENTIAL_KEY });
  return {
    credentialResolver: bridged,
    credentialKey: PROVIDER_CREDENTIAL_KEY,
    snapshotStorage,
    snapshotBackend: "vault+async",
    vaultSession,
  };
}
