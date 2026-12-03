/**
 * G0 gate — entry-time secret-source resolution (`src/app/entry-secret-source.ts`).
 *
 * The defect: `src/app/main.tsx` pinned `SECRET_SOURCE = "env"`, so the bundle
 * ignored `resolveSecretSource()`'s `vault` default and always took the legacy
 * plaintext path. These cases pin the fixed contract:
 *
 *   E1 unset               → vault   (the switch actually defaults to vault)
 *   E2 window injection    → honoured, incl. explicit env (runtime rollback)
 *   E3 build/env flag      → honoured (build-time rollback), window wins
 *   E4 unknown value       → INVALID_SECRET_SOURCE, never falls back to env
 *   E5 junk injection      → ignored (not a source pin), still vault
 *   E6 entry wiring        → main.tsx no longer hardcodes "env" and drives
 *                            buildVaultWiring with the resolved source
 *
 * E6 is a source-level assertion: it fails if the constant is re-pinned, which
 * is exactly how the G0 defect would come back.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import {
  ENTRY_SECRET_SOURCE_WINDOW_KEY,
  resolveEntrySecretSource,
} from "../src/app/entry-secret-source.ts";
import {
  CredentialResolutionError,
  OA_SECRET_SOURCE_KEY,
} from "../src/execution/host-credentials.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error: unknown) {
    return error instanceof CredentialResolutionError
      ? `CredentialResolutionError:${error.code}`
      : `other:${String(error)}`;
  }
}

test("E1 unset: entry source defaults to vault (no env fallback)", () => {
  assert.equal(resolveEntrySecretSource({}, {}), "vault");
  // A window with no injection slot and no process env is the production bundle.
  assert.equal(resolveEntrySecretSource({ process: { env: {} } }), "vault");
  assert.equal(resolveEntrySecretSource({ process: undefined }), "vault");
});

test("E2 window injection is honoured and outranks the build/env flag", () => {
  assert.equal(
    resolveEntrySecretSource({ [ENTRY_SECRET_SOURCE_WINDOW_KEY]: "vault" }, { [OA_SECRET_SOURCE_KEY]: "env" }),
    "vault",
  );
  // Runtime rollback: window says env, build flag says nothing → env path.
  assert.equal(resolveEntrySecretSource({ [ENTRY_SECRET_SOURCE_WINDOW_KEY]: "env" }, {}), "env");
  assert.equal(
    resolveEntrySecretSource({ [ENTRY_SECRET_SOURCE_WINDOW_KEY]: "env", process: { env: { [OA_SECRET_SOURCE_KEY]: "vault" } } }),
    "env",
  );
});

test("E3 env map (build-time flag / process.env) is honoured", () => {
  assert.equal(resolveEntrySecretSource({}, { [OA_SECRET_SOURCE_KEY]: "env" }), "env");
  assert.equal(resolveEntrySecretSource({}, { [OA_SECRET_SOURCE_KEY]: "vault" }), "vault");
  assert.equal(
    resolveEntrySecretSource({ process: { env: { [OA_SECRET_SOURCE_KEY]: "env" } } }),
    "env",
    "process.env fallback dropped the explicit env rollback",
  );
  // Unset key in an otherwise populated env map still defaults to vault.
  assert.equal(resolveEntrySecretSource({ process: { env: { PATH: "/bin" } } }), "vault");
});

test("E4 unknown value fails closed with INVALID_SECRET_SOURCE", () => {
  for (const bad of ["plaintext", "ENV", "env ", "vault ", "1"]) {
    assert.equal(
      errorCode(() => resolveEntrySecretSource({ [ENTRY_SECRET_SOURCE_WINDOW_KEY]: bad }, {})),
      "CredentialResolutionError:INVALID_SECRET_SOURCE",
      `window injection ${JSON.stringify(bad)} did not fail closed`,
    );
    assert.equal(
      errorCode(() => resolveEntrySecretSource({}, { [OA_SECRET_SOURCE_KEY]: bad })),
      "CredentialResolutionError:INVALID_SECRET_SOURCE",
      `env value ${JSON.stringify(bad)} did not fail closed`,
    );
  }
});

test("E5 junk injection is not treated as a source pin", () => {
  for (const junk of [undefined, null, "", 0, 1, true, {}, []]) {
    assert.equal(
      resolveEntrySecretSource({ [ENTRY_SECRET_SOURCE_WINDOW_KEY]: junk as unknown }, {}),
      "vault",
      `junk ${JSON.stringify(junk)} pinned the source`,
    );
  }
  // An explicitly empty window slot must not shadow an explicit env rollback.
  assert.equal(
    resolveEntrySecretSource({ [ENTRY_SECRET_SOURCE_WINDOW_KEY]: "" }, { [OA_SECRET_SOURCE_KEY]: "env" }),
    "env",
  );
});

test("E6 main.tsx: no hardcoded entry constant, wiring follows the resolver", () => {
  const main = readFileSync(resolve(REPO, "src/app/main.tsx"), "utf8");
  assert.ok(
    !/const\s+SECRET_SOURCE\s*:\s*SecretSource\s*=\s*"env"/.test(main),
    "entry constant is pinned to env again (G0 regression)",
  );
  assert.match(main, /const SECRET_SOURCE: SecretSource = resolveEntrySecretSource\(\);/, "entry no longer uses the resolver");
  assert.match(main, /buildVaultWiring\(SECRET_SOURCE\)/, "vault wiring no longer keyed on the resolved source");
  // The pre-wiring env branch must remain the explicit-env (rollback) branch.
  assert.match(main, /if \(SECRET_SOURCE !== "vault"\)/, "env branch lost");
  // The global switch name must not be renamed silently.
  assert.equal(ENTRY_SECRET_SOURCE_WINDOW_KEY, "__OA_SECRET_SOURCE__");
  const resolver = readFileSync(resolve(REPO, "src/app/entry-secret-source.ts"), "utf8");
  assert.ok(
    !resolver.includes('"env" as SecretSource'),
    "resolver module still contains a hardcoded env cast",
  );
});