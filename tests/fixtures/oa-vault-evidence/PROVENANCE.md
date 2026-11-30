# OA vault browser-evidence fixture provenance

- `source/execution/secret-vault.ts`: byte-exact copy of
  `src/execution/secret-vault.ts` from `oa-secret-vault-14c2-20261130`
  @ `a3940d973c9171d29a757a72756adce5a49b7c09` (sha256 `b2b9ed3d…`).
- `dist/execution/secret-vault.js`: TypeScript type-stripped ESM build of the
  pinned source, produced locally with the repository's existing `tsc` (no new
  dependency, no crypto parameter changes; sha256 `93314d4d…`).
- The Chrome page served by `tests/oa_vault_evidence_20261130.mjs` imports only
  this pinned ESM build, never product `src/**`, matching the 1282
  `tests/oa_browser_evidence_20261130.mjs` fixture pattern. The script verifies
  both hashes before running any case.
