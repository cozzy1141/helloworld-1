/**
 * Provider call-site credential adoption (OA-P1-14C third slice).
 *
 * This module is the single seam between a provider call site (settings-based
 * browser key) and `createCredentialResolver()` from the host-credentials
 * slice. The source is selected by `OA_SECRET_SOURCE`, whose default is now
 * `vault` (deployment switch), with `env` as the one-version rollback:
 *
 *   - OA_SECRET_SOURCE unset / "vault": the value comes only from the unlocked
 *     vault under `credentialKey`. Env fallback is disabled (fail-closed); lock,
 *     unknown key, corrupt envelope and storage errors surface as
 *     `CredentialResolutionError` with a code-only message.
 *   - OA_SECRET_SOURCE="env": the explicit legacy fallback. The exact plaintext
 *     from provider settings is returned (including the empty string). No
 *     server-side `process.env` key is consulted and no error is raised for a
 *     missing key; the call site keeps its existing "not configured" branch.
 *
 * The plaintext is returned to the caller's memory only. Nothing here logs,
 * serializes or persists it.
 */

import {
  CredentialResolutionError,
  createCredentialResolver,
  resolveSecretSource,
  type CredentialResolver,
  type SecretSource,
} from "../execution/host-credentials.ts";
import type { VaultStorage } from "../execution/secret-vault.ts";

/** Stable default key name; call sites may inject a different key. */
export const PROVIDER_CREDENTIAL_KEY = "OA_PROVIDER_API_KEY" as const;

export interface ProviderCredentialOptions {
  /** Existing settings/localStorage value. Used verbatim in env mode only. */
  legacyApiKey: string;
  /** Vault entry name; ignored for the value in env mode. */
  credentialKey?: string;
  /** Injectable source lookup. Defaults to process.env (Node) / empty (browser). */
  env?: Record<string, string | undefined>;
  /** Vault storage; required when the source is `vault` and no resolver is injected. */
  storage?: VaultStorage | null;
  /** Optional unlock passphrase; passphrase lifecycle stays outside this slice. */
  passphrase?: string;
  /** Pre-built resolver (tests / host-injected vault); no env fallback either way. */
  resolver?: CredentialResolver;
}

/**
 * Resolve the provider key for one call. Returns plaintext; never logs it.
 * Env-mode `UNKNOWN_KEY` is translated back to the legacy empty string so the
 * default call path is byte-for-byte equivalent to the pre-adoption behavior.
 */
export async function resolveProviderCredential(options: ProviderCredentialOptions): Promise<string> {
  const key = options.credentialKey ?? PROVIDER_CREDENTIAL_KEY;
  const legacy = typeof options.legacyApiKey === "string" ? options.legacyApiKey : "";
  const source: SecretSource = options.resolver?.source ?? resolveSecretSource(options.env);

  let resolver = options.resolver;
  if (!resolver) {
    // In env mode the only value exposed under the credential key is the
    // legacy settings value. In vault mode the map is passed but never read.
    const env: Record<string, string | undefined> =
      source === "env" ? { ...(options.env ?? {}), [key]: legacy } : (options.env ?? {});
    resolver = createCredentialResolver({
      source,
      env,
      ...(options.storage === undefined ? {} : { storage: options.storage }),
      ...(options.passphrase === undefined ? {} : { passphrase: options.passphrase }),
    });
  }

  if (source === "env") {
    try {
      return await resolver.resolve(key);
    } catch (error) {
      if (error instanceof CredentialResolutionError && error.code === "UNKNOWN_KEY") return "";
      throw error;
    }
  }
  // Vault mode: propagate the structured failure; never read or return env.
  return await resolver.resolve(key);
}
