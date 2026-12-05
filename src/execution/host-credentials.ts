/**
 * Provider credential resolution for the host bridge (OA-P1-14C wiring slice).
 *
 * The host bridge never reads credentials itself: a call may declare a
 * *credential key name* (`HostBridgeRequest.credentialKey`) and the bridge asks
 * the injected resolver for the plaintext immediately before invoking the
 * adapter. This module is the only place where plaintext is produced.
 *
 * Two explicit sources, selected by `OA_SECRET_SOURCE`:
 *   - `vault`: DEFAULT. `secret-vault.ts` AES-GCM envelopes; env lookups are
 *              disabled entirely in this mode, including for keys absent from
 *              the vault. With no storage configured this fails closed.
 *   - `env`  : explicit legacy plaintext environment injection. This is the
 *              one-version rollback path: set `OA_SECRET_SOURCE=env` (and
 *              rebuild) to restore the exact pre-switch behaviour.
 *
 * Fail-closed: missing/unknown key, locked vault, corrupt envelope or wrong
 * passphrase all throw a structured, secret-free error and no adapter call is
 * made. No plaintext is logged, returned in errors, or persisted by this file.
 */

import {
  createVault,
  probeVaultIndexState,
  VaultError,
  type RotateOptions,
  type Vault,
  type VaultIndexState,
  type VaultKeyMetadata,
  type VaultStorage,
} from "./secret-vault.ts";

export type SecretSource = "env" | "vault";
export const OA_SECRET_SOURCE_KEY = "OA_SECRET_SOURCE" as const;

export type CredentialErrorCode =
  | "INVALID_SECRET_SOURCE"
  | "VAULT_LOCKED"
  | "UNKNOWN_KEY"
  | "DECRYPT_FAILED"
  | "STALE_ENVELOPE"
  | "INVALID_ENVELOPE"
  | "STORAGE_FAILURE"
  | "INVALID_CONFIG";

/** All messages are code-only: no key name, passphrase or plaintext is included. */
export class CredentialResolutionError extends Error {
  readonly code: CredentialErrorCode;

  constructor(code: CredentialErrorCode) {
    super(`credential resolution failed: ${code}`);
    this.name = "CredentialResolutionError";
    this.code = code;
  }
}

export interface CredentialResolver {
  readonly source: SecretSource;
  readonly locked: boolean;
  /** Returns plaintext to the caller's memory only; never logs or stores it. */
  resolve(key: string): Promise<string>;
  unlock(passphrase: string): void;
  lock(): void;
  rotate(options?: RotateOptions): Promise<number>;
  listKeys(): Promise<VaultKeyMetadata[]>;
  /**
   * Write one entry through the unlocked vault handle. Optional seam for
   * first-time initialization: resolvers built without it simply cannot
   * create vaults, and callers must fail closed rather than downgrade.
   */
  put?(key: string, plaintext: string): Promise<void>;
  /**
   * Passphrase-free index probe for first-time initialization: `empty` only
   * when no entry exists to verify against. Optional, like `put`.
   */
  probeIndexState?(): Promise<VaultIndexState>;
}

export interface CredentialResolverOptions {
  /** Defaults to `env.OA_SECRET_SOURCE`, which itself defaults to `vault`
   *  (explicit `env` is the one-version rollback to the legacy plaintext path). */
  source?: SecretSource | string;
  /** Injectable env map (Node `process.env` by default). Never used in vault mode. */
  env?: Record<string, string | undefined>;
  /** Vault storage adapter; required for `vault` mode only. */
  storage?: VaultStorage | null;
  /** Optional initial unlock passphrase; omitted means locked. */
  passphrase?: string;
  iterations?: number;
}

function envOf(options: CredentialResolverOptions): Record<string, string | undefined> {
  if (options.env) return options.env;
  const candidate = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return candidate?.env ?? {};
}

/** Strict source parsing: unknown values fail closed, never fall back to env.
 *  Unset defaults to `vault` (deployment switch); explicit `env` opts back into
 *  the legacy plaintext path (rollback). */
export function resolveSecretSource(
  env: Record<string, string | undefined> = envOf({}),
): SecretSource {
  const raw = env[OA_SECRET_SOURCE_KEY] ?? "vault";
  if (raw !== "env" && raw !== "vault") {
    throw new CredentialResolutionError("INVALID_SECRET_SOURCE");
  }
  return raw;
}

function mapVaultError(error: unknown): CredentialErrorCode {
  if (error instanceof VaultError) {
    switch (error.code) {
      case "ENVELOPE_NOT_FOUND":
        return "UNKNOWN_KEY";
      case "DECRYPT_FAILED":
        return "DECRYPT_FAILED";
      case "STALE_ENVELOPE":
        return "STALE_ENVELOPE";
      case "AAD_MISMATCH":
      case "INVALID_ENVELOPE":
      case "UNKNOWN_VERSION":
      case "INDEX_CORRUPT":
        return "INVALID_ENVELOPE";
      case "STORAGE_FAILURE":
      case "NO_STORAGE":
      case "ROLLBACK_FAILED":
        return "STORAGE_FAILURE";
      default:
        return "INVALID_CONFIG";
    }
  }
  return "INVALID_ENVELOPE";
}

/**
 * Build a resolver. In `vault` mode the env map is captured but deliberately
 * never read; a locked resolver cannot be coerced into env fallback.
 */
export function createCredentialResolver(options: CredentialResolverOptions = {}): CredentialResolver {
  const env = envOf(options);
  const source = resolveSecretSource(
    options.source === undefined ? env : { [OA_SECRET_SOURCE_KEY]: options.source },
  );

  let vault: Vault | null = null;
  let vaultStorage: VaultStorage | null = null;

  function requireUnlocked(): Vault {
    if (!vault) throw new CredentialResolutionError("VAULT_LOCKED");
    return vault;
  }

  function unlock(passphrase: string): void {
    if (source !== "vault") throw new CredentialResolutionError("INVALID_CONFIG");
    if (typeof passphrase !== "string" || passphrase.length === 0) {
      throw new CredentialResolutionError("INVALID_CONFIG");
    }
    try {
      vault = createVault({
        storage: vaultStorage,
        kdf: { passphrase, ...(options.iterations === undefined ? {} : { iterations: options.iterations }) },
      });
    } catch (error) {
      throw new CredentialResolutionError(mapVaultError(error));
    }
  }

  if (source === "vault") {
    vaultStorage = options.storage ?? null;
    if (!vaultStorage) throw new CredentialResolutionError("STORAGE_FAILURE");
    if (options.passphrase !== undefined) unlock(options.passphrase);
  }

  return {
    source,
    get locked() {
      return source === "vault" && vault === null;
    },
    async resolve(key: string): Promise<string> {
      if (typeof key !== "string" || key.length === 0) {
        throw new CredentialResolutionError("UNKNOWN_KEY");
      }
      if (source === "env") {
        const value = env[key];
        if (typeof value !== "string" || value.length === 0) {
          throw new CredentialResolutionError("UNKNOWN_KEY");
        }
        return value;
      }
      // Vault mode: check lock state before touching storage; env is never read.
      const active = requireUnlocked();
      try {
        const value = await active.get(key);
        if (typeof value !== "string" || value.length === 0) {
          throw new CredentialResolutionError("UNKNOWN_KEY");
        }
        return value;
      } catch (error) {
        if (error instanceof CredentialResolutionError) throw error;
        throw new CredentialResolutionError(mapVaultError(error));
      }
    },
    unlock,
    lock(): void {
      vault = null;
    },
    async rotate(rotateOptions: RotateOptions = {}): Promise<number> {
      const active = requireUnlocked();
      try {
        const count = await active.rotate(rotateOptions);
        if (rotateOptions.passphrase !== undefined) unlock(rotateOptions.passphrase);
        return count;
      } catch (error) {
        if (error instanceof CredentialResolutionError) throw error;
        throw new CredentialResolutionError(mapVaultError(error));
      }
    },
    async listKeys(): Promise<VaultKeyMetadata[]> {
      const active = requireUnlocked();
      try {
        return await active.listKeys();
      } catch (error) {
        throw new CredentialResolutionError(mapVaultError(error));
      }
    },
    async put(key: string, plaintext: string): Promise<void> {
      if (source !== "vault") throw new CredentialResolutionError("INVALID_CONFIG");
      const active = requireUnlocked();
      try {
        await active.put(key, plaintext);
      } catch (error) {
        if (error instanceof CredentialResolutionError) throw error;
        throw new CredentialResolutionError(mapVaultError(error));
      }
    },
    async probeIndexState(): Promise<VaultIndexState> {
      if (source !== "vault" || !vaultStorage) return "unavailable";
      return probeVaultIndexState(vaultStorage);
    },
  };
}
