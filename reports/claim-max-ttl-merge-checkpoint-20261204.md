# Claim MAX_TTL_S merge checkpoint (conv2992)

## Premise

- Explicit remote: `https://github.com/stickland1101/colab-lab.git`.
- `ls-remote` verified baseline `main` = `dfedcd985d6a050c93fc23e12160209b9496398c`, TIP = `bf5cc587b5d66f9179106b57aabc146020ea79ca`.
- `c7c18fb50f19b0ddbadbc46a7388f75091468591` is an ancestor of TIP; the only changed path between pin and TIP is `reports/claim-max-ttl-20261204.md`.
- Credentials staging verified: 397 bytes, mode 0600, explicit store helper. Initial push created the checkpoint branch at the baseline and demonstrated remote write access. This commit records the premise.

## Merge

- Local `main`: `cfe5973e8c8f54742daaceea605bf0ca0cc59390`, an `ort` merge with no conflicts. Parents: baseline `dfedcd9` and TIP `bf5cc58`. This merge is already reachable from the checkpoint branch; remote `main` has not been pushed.

## Targeted

- Python 3.13.18, pytest 8.4.2, Kaggle CLI 2.2.5 resolved from the new venv via PATH.
- `tests/test_claim.py tests/test_kaggle_lease.py tests/test_modelscope_lease.py`: **129 passed** in 16.40 s.
- TTL probe: `MAX_TTL_S == 7200`, 5400 → 5400 and 7201 → 7200. No nonce/token values printed.
