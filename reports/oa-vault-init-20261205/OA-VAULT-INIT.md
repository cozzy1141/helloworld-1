# OA Vault First-Time Initialization

Status: SKELETON (Gate0 passed; implementation pending).

- Baseline: main `274d9e0`; audit: `0a6b052` (OA-VAULT-AUDIT-DONE).
- Plan (per audit minimal fix): when the vault index is absent/empty and
  storage is available, show a first-time setup entry beside unlock; two
  passphrase inputs (set + confirm) and a create-vault action validate
  locally, create the first verifier entry through the existing vault write
  seam, then enter the unlocked state through the existing session chain.
  Empty-vault `NO_VERIFIER` fail-closed unlock behaviour is preserved.
- Targeted cases: initialize, unlock after refresh, wrong passphrase,
  locked-after-refresh. Full-suite reconciliation vs main `274d9e0` and
  typecheck to be recorded in the final version of this report.
- No passwords or secrets are recorded in this report.
