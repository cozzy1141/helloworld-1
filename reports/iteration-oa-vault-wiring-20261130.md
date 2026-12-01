# OA-P1-14C2 wiring / browser evidence iteration (2026-11-30)

## 1. Scope and pinned inputs

- Base branch: `main` @ `1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`; work branch:
  `oa-secret-vault-wiring-20261130` (no merge, no force-push, no main merge).
- Vault module: `src/execution/secret-vault.ts` checked out from
  `oa-secret-vault-14c2-20261130` @ `a3940d973c9171d29a757a72756adce5a49b7c09`.
  Its crypto parameters are **unchanged** (PBKDF2-HMAC-SHA256 310000 iterations,
  SHA-256 salt mixing, AES-GCM-256, 16-byte salt, 12-byte IV, strict AAD).
- Fact correction: the brief said host-bridge is on `main`; it is not. `main`'s
  `src/execution/` contains only `backends.ts`, `budget.ts`, `fetch.ts`. The
  bridge was pinned as a single file from `oa-host-bridge-57a-20261130` @
  `53f772173b32019539388a73fad2302189d1a107` (`src/execution/host-bridge.ts`,
  sha256 `3727fd8b…`, matching the 1282 fixture pin), not branch-merged.
- Evidence pattern: 1282 script `tests/oa_browser_evidence_20261130.mjs` and its
  pinned fixture convention were reused verbatim; the new script is
  `tests/oa_vault_evidence_20261130.mjs`.
- No changes to `public/**`, `src/ui/**`, `package.json`, bundle output, ACP or
  subagent logic. No new npm dependency; `package.json` untouched. A local
  `node_modules` symlink to the pre-existing workspace install was used only to
  run the repository's existing `tsc` / `node --test`.

## 2. Change surface (vault → credential resolution → bridge call)

| File | Change |
| --- | --- |
| `src/execution/host-credentials.ts` (new) | `OA_SECRET_SOURCE=env\|vault` parsing, `CredentialResolutionError`, `createCredentialResolver()` with lock/unlock/rotate/listKeys. |
| `src/execution/host-bridge.ts` | +47/-1 vs the 57A pin: `HostBridgeRequest.credentialKey` (key name) and memory-only `credential`, `HostCredentialResolver` option, one credential gate before `adapter.invoke`. |
| `src/execution/secret-vault.ts` | pinned, byte-identical; zero crypto edits. |
| `tests/oa_secret_vault_wiring.test.ts` (new) | 10 wiring/regression cases. |
| `tests/fixtures/oa-vault-wiring/host-bridge-baseline.ts` (new) | byte-exact pinned pre-wiring bridge for the env regression diff. |
| `tests/run_oa_secret_vault_wiring.sh` (new) | existing `tsc` + `node --test` pattern, no framework. |
| `tests/oa_vault_evidence_20261130.mjs`, `tests/fixtures/oa-vault-evidence/**`, `reports/oa-vault-evidence/vault-evidence.json` (new) | browser WebCrypto evidence. |

Minimal call graph: caller sets `credentialKey` → `HostBridge.invoke` checks
origin/capability/probe → `credentialResolver.resolve(key)` → plaintext is
passed only in the in-memory `request.credential` to the adapter. The resolver
is the sole plaintext producer; health snapshots, errors and logs stay
code-only.

## 3. Data flow before and after

Before: `settings.apiKey` (UI) → provider call; `fetch.ts` scrubs secret headers
and env keys before code backends; host-bridge had no credential path at all.
After (default `OA_SECRET_SOURCE=env`): calls without `credentialKey` follow the
exact original code path; calls with `credentialKey` resolve from the injected
env map, which is the existing plaintext injection behavior made explicit.
After (`OA_SECRET_SOURCE=vault`): env lookups are disabled even for keys that
are absent from the vault; `createCredentialResolver` requires a storage
adapter and an optional initial passphrase, and reads only AES-GCM envelopes
through `vault.get(key)`.

Fail-closed rules: locked resolver → `VAULT_LOCKED`; wrong passphrase or bad
GCM tag → `DECRYPT_FAILED`; unknown/missing key → `UNKNOWN_KEY`; replayed
pre-rotation envelope → `STALE_ENVELOPE`; invalid source → `INVALID_SECRET_SOURCE`.
The bridge converts every resolver failure to `HOST_CALL_FAILED`, degrades
health, and never calls the adapter. Error messages contain only codes.

## 4. Node-side tests and output

`bash tests/run_oa_secret_vault_wiring.sh` → `# tests 10 / pass 10 / fail 0`.
KDF iterations reduced to 2000 in backtests only; module default untouched.

- W1 vault source: unlocked resolver supplies plaintext to the adapter.
- W2 locked vault: `VAULT_LOCKED`, bridge rejects, adapter calls = 0, health degraded.
- W3 wrong passphrase: `DECRYPT_FAILED`, no plaintext in error or health.
- W4 one-nibble ciphertext tamper: GCM tag failure rejects before adapter call.
- W5 rotate: new ciphertext resolves; replayed old envelope → `STALE_ENVELOPE`;
  restored new envelope resolves again.
- W6 `OA_SECRET_SOURCE=env`: serialized health/events/responses/calls compared
  byte-for-byte against the pinned pre-wiring bridge across success, origin
  block, `native.process` refusal and raw adapter-error cases — equal.
- W7 vault mode with an env decoy: env key reads = 0; missing vault key rejects
  with `UNKNOWN_KEY` instead of falling back to the decoy.
- W8 console.log/info/warn/error captured: no plaintext or passphrase appears.
- W9 unknown key rejects in both sources, adapter never invoked.
- W10 invalid `OA_SECRET_SOURCE` rejects; unset source defaults to `env`.

Regression: `bash tests/run_oa_secret_vault_14c2.sh` → 10 pass / 0 fail
(vault module unchanged). `tsc -p tsconfig.app.json --noEmit` exit 0.

## 5. Real browser WebCrypto evidence

`reports/oa-vault-evidence/vault-evidence.json`:
`browser = "chromium 159.0.8154.6 (headless)"`, UA recorded in the file,
4 cases / 4 pass / 0 fail, marker `OA-VAULT-EVIDENCE-DONE`. A local HTTP server
serves the SHA-256-pinned type-stripped vault fixture; each case runs in a fresh
Chromium context with real `crypto.subtle` and real `localStorage`.

- VA-01 PBKDF2+AES-GCM round-trip: put 182.38 ms, get 124.58 ms, total 307.42 ms;
  735-byte envelope contains no plaintext.
- VA-02 wrong passphrase: rejected in 118.14 ms with `DECRYPT_FAILED`, no leak.
- VA-03 tampered ciphertext: rejected in 71.605 ms with `DECRYPT_FAILED`.
- VA-04 rotate: 153.965 ms; new read 48 ms OK; old envelope replay rejected in
  0.735 ms with `STALE_ENVELOPE`.
Browser test iterations = 20000 for runtime only; production KDF unchanged.

## 6. Not done / risks

- UI third slice remains **hold**: no UI files, no UI copy, no bundle touched.
- Provider call sites outside `execution/` were not rewired: the resolver is
  injectable and ready, but adopting it in `wave3-app.tsx` is a later slice.
- The 57A app `host-health.ts` was not pinned; only the execution bridge was.
  The 57A app-level test H5 was therefore not run in this slice.
- Passphrases remain in memory for the lifetime of an unlocked resolver (WebCrypto
  keys are non-extractable; no passphrase is persisted). Browser unlock UX and
  passphrase lifecycle are out of scope and need product decision.
- Env mode deliberately keeps plaintext injection; switching to `vault` must be
  an explicit deployment decision, and lost passphrase means unrecoverable keys.

OA-P1-14C2-WIRING-DONE
