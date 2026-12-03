/**
 * G0 fix — the deployment secret-source read at the app entry point.
 *
 * Before this module, `main.tsx` pinned `SECRET_SOURCE = "env"`, which short
 * circuited `resolveSecretSource()`'s `vault` default: the bundle always took
 * the legacy plaintext path even though the resolver and the deploy-switch
 * slice already defaulted to `vault`.
 *
 * Resolution order (first defined, non-empty value wins):
 *   1. `window.__OA_SECRET_SOURCE__` — runtime injection, no rebuild needed.
 *   2. `__OA_BUILD_SECRET_SOURCE__` — the build-time `OA_SECRET_SOURCE` baked
 *      in by `vite.config.ts` (`OA_SECRET_SOURCE=env npm run build:wave3` is
 *      therefore the one-version rollback), with `process.env` as the Node
 *      fallback when the define is absent (tests / tsc-only runs).
 *   3. unset → `vault` — `resolveSecretSource` owns this default.
 *
 * Fail-closed: an unknown value (e.g. `"plaintext"`) throws
 * `CredentialResolutionError:INVALID_SECRET_SOURCE`. It never falls back to
 * `env`, so a typo cannot silently re-enable plaintext credentials. Explicit
 * `env` stays the rollback path.
 *
 * No DOM writes, no credential reads: this only picks which of the two
 * already-shipped wiring paths the shell mounts.
 */

import {
  OA_SECRET_SOURCE_KEY,
  resolveSecretSource,
  type SecretSource,
} from "../execution/host-credentials.ts";

/** Runtime injection slot read at entry time (set by the deploy shell/HTML). */
export const ENTRY_SECRET_SOURCE_WINDOW_KEY = "__OA_SECRET_SOURCE__" as const;

/** Build-time switch, substituted by `vite.config.ts` `define`. */
declare const __OA_BUILD_SECRET_SOURCE__: string | undefined;

type EnvMap = Record<string, string | undefined>;

/** The runtime scope this module reads; `globalThis` is the browser window. */
export interface EntryScope {
  __OA_SECRET_SOURCE__?: unknown;
  process?: { env?: EnvMap };
}

/**
 * A non-empty string is an explicit request; anything else (undefined, null,
 * number, empty string, object) counts as "not injected", so a stray global or
 * an unset build flag cannot pin the source by accident.
 */
function explicitSource(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Build-time value from the Vite define; `""` when the flag was unset. */
function buildTimeSource(): string | undefined {
  if (typeof __OA_BUILD_SECRET_SOURCE__ === "string") {
    return explicitSource(__OA_BUILD_SECRET_SOURCE__);
  }
  return undefined;
}

/** Node fallback (tests / unbundled runs): `process.env.OA_SECRET_SOURCE`. */
function processEnvSource(scope: EntryScope | undefined): string | undefined {
  const proc = scope?.process;
  if (!proc || typeof proc.env !== "object" || proc.env === null) return undefined;
  return explicitSource(proc.env[OA_SECRET_SOURCE_KEY]);
}

/**
 * Pick the entry-time secret source.
 *
 * @param injected runtime scope; defaults to `globalThis` (the browser window).
 * @param env env map for tests; when omitted the build-time define, then
 *            `process.env`, then the `vault` default apply.
 */
export function resolveEntrySecretSource(
  injected: EntryScope | undefined = globalThis as unknown as EntryScope,
  env?: EnvMap,
): SecretSource {
  const fromWindow = explicitSource(injected?.[ENTRY_SECRET_SOURCE_WINDOW_KEY]);
  if (fromWindow !== undefined) {
    return resolveSecretSource({ [OA_SECRET_SOURCE_KEY]: fromWindow });
  }
  if (env !== undefined) {
    return resolveSecretSource(env);
  }
  const build = buildTimeSource() ?? processEnvSource(injected);
  // `resolveSecretSource` applies the `vault` default when unset and fails
  // closed on unknown values.
  return resolveSecretSource(
    build === undefined ? {} : { [OA_SECRET_SOURCE_KEY]: build },
  );
}