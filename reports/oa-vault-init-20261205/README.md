# OA Vault First-Time Initialization Fix

Fix branch for the first-time vault initialization gap identified by audit
3445 (`audit/oa-vault-unlock-20261205` at `0a6b052`): an existing vault could
be unlocked, but a new user with no vault had no product path to set an
initial passphrase and create the first vault entry.

Status: OA-VAULT-INIT-DONE — see OA-VAULT-INIT.md. The panel now offers
first-time setup only on a provably empty vault (set + confirm locally
validated, verifier entry created through the existing vault write seam,
then the existing unlocked state). Not merged into main; a serial merge
knife is dispatched separately. No passwords, keys, or credential values
are included in this report.
