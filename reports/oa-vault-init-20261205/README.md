# OA Vault First-Time Initialization Fix

Fix branch for the first-time vault initialization gap identified by audit
3445 (`audit/oa-vault-unlock-20261205` at `0a6b052`): an existing vault can be
unlocked, but a new user with no vault has no product path to set an initial
passphrase and create the first vault entry.

Status: in progress — see OA-VAULT-INIT.md. No product code changed in the
skeleton commit. No passwords, keys, or credential values are included.
