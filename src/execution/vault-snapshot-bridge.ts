/**
 * S3 wiring: bridge the 14C2 credential resolver to the encrypted snapshot
 * storage so ONE unlock opens both legs (credentials + ciphertext envelopes).
 *
 * Why a bridge: `CredentialResolver` (host-credentials.ts) and
 * `VaultSnapshotStorage` (snapshot-storage-async.ts) each own a separate
 * `createVault` handle over the *same* IndexedDB adapter and the same unique
 * index key. Neither can notify the other. Mirroring only `unlock`/`lock`
 * keeps that single index authoritative (R2) without touching either module
 * (both implementations stay exactly as audited).
 *
 * Invariant: if either leg rejects the passphrase, BOTH legs are locked again
 * before the original error is rethrown — a half-open vault is never left
 * behind.
 */

import type { CredentialResolver } from "./host-credentials.ts";
import type { VaultSnapshotStorage } from "./snapshot-storage-async.ts";
import type { RotateOptions, VaultKeyMetadata } from "./secret-vault.ts";

/** The minimal snapshot leg the bridge needs; the full interface also fits. */
export type SnapshotLockLeg = Pick<VaultSnapshotStorage, "unlock" | "lock">;

/**
 * Return a resolver that mirrors `unlock`/`lock` onto `storage`, delegating
 * every other method unchanged. Never creates a vault or an index of its own.
 */
export function bridgeResolverToSnapshotStorage(
  base: CredentialResolver,
  storage: SnapshotLockLeg,
): CredentialResolver {
  return {
    get source() {
      return base.source;
    },
    get locked() {
      return base.locked;
    },
    resolve: (key: string) => base.resolve(key),
    unlock(passphrase: string): void {
      try {
        base.unlock(passphrase);
      } catch (error) {
        // The credential leg refused: make sure the snapshot leg is shut too.
        try {
          base.lock();
        } catch {
          /* lock only clears a handle */
        }
        try {
          storage.lock();
        } catch {
          /* lock only clears a handle */
        }
        throw error;
      }
      try {
        storage.unlock(passphrase);
      } catch (error) {
        // The snapshot leg refused (e.g. KDF/limit): close both legs, rethrow as-is.
        try {
          base.lock();
        } catch {
          /* lock only clears a handle */
        }
        try {
          storage.lock();
        } catch {
          /* lock only clears a handle */
        }
        throw error;
      }
    },
    lock(): void {
      // Close both legs even if one throws; report the first failure afterwards.
      let failure: unknown = null;
      try {
        storage.lock();
      } catch (error) {
        failure = error;
      }
      try {
        base.lock();
      } catch (error) {
        if (failure === null) failure = error;
      }
      if (failure !== null) throw failure;
    },
    rotate: (options?: RotateOptions): Promise<number> => base.rotate(options),
    listKeys: (): Promise<VaultKeyMetadata[]> => base.listKeys(),
    // First-time initialization seams delegate to the credential leg only:
    // writing/probing the shared index must not touch the snapshot leg,
    // whose handle already mirrors unlock/lock above. Absent on the base
    // resolver stays absent here (fail-closed at the session layer).
    ...(typeof base.put === "function" ? { put: (key: string, plaintext: string) => base.put!(key, plaintext) } : {}),
    ...(typeof base.probeIndexState === "function"
      ? { probeIndexState: () => base.probeIndexState!() }
      : {}),
  };
}
