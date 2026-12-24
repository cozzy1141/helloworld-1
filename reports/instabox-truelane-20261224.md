# INSTABOX-TRUELANE-DONE

- Branch: `fix/instabox-truelane-20261224`
- Base: `origin/beta` `65417de660846b0140f8c14180e07609286c7d49`
- Head: `d65ae5d8a80450b0f4425650a73d271fb4f1278f`
- Marker: `INSTABOX-TRUELANE-DONE`

## Ancestor check
- `6310107...` / `43044d9...`: not in beta/main (NO). Ported minimal provider surface into new module rather than hard-merging side branches.

## Implementation
- Module: `harness/instabox_provider.py`
- API base: `https://api.instabox.sh`
- Client: `InstaBoxClient` (transport-injectable) with create/get/suspend/resume/delete/exec/usage.
- Idempotency-Key on mutating requests.
- Error mapping: 402→`InstaBoxPaymentRequired`, 429→`InstaBoxRateLimited`, 409→`InstaBoxConflict`, 503/no_capacity→`InstaBoxNoCapacity`.
- Cred: only `cred://cloud/instabox`; missing→`instabox_cred_missing` (`InstaBoxCredMissing`), no machine, no fake health, no plaintext fallback.
- Provider: `InstaBoxProvider` retains leased/Kaggle entrypoints + machine lifecycle, bootstrap backend `instabox`.

## Fail-first
- Checkpoint test: `tests/test_instabox_truelane_checkpoint_20261224.py`
- Red: collection error before implementation (`ModuleNotFoundError`).
- Green: `python3 -m pytest -q tests/test_instabox_truelane_checkpoint_20261224.py` → `2 passed`.

## Smoke
- `python3 -m pytest -q tests/test_provider_lifecycle.py tests/test_provider_status_tracking.py tests/test_instabox_truelane_checkpoint_20261224.py` → `28 passed`.
- `python3 harness/instabox_provider.py` → rc=2, `instabox start refused: missing cred (fail-closed)` (expected without cred).
- Manual API smoke: create/suspend/resume/delete/exec/usage all pass against fake transport; Idempotency-Key present; secret not in exec command.

## New problems
- None noted beyond successor checklist (real 8075/key and true lane canary remain main-session scope).
