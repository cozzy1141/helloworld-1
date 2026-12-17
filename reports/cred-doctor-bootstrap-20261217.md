# cred doctor bootstrap grading — checkpoint 1 (reproduction, pre-fix)

- Lane: `fix/cred-doctor-bootstrap-20261217`
- Baseline: `main=869c5f06ed17c8695f1e1b47645689a251399851` (ls-remote verified)
- `fix/cred-install-nourl-20261217`: not present on origin at baseline check.
- Lease build: fresh `GOCACHE` under session `/tmp/lane-doctorboot-*`, `go build ./cmd/bridge`.
- Repro: clean HOME (`env -i`), only `BRIDGE_CRED_URL=https://code.stickland.top/v1/cred`,
  binary + installed shims on `PATH`; `bridge cred install -dir <bin>` then
  `bridge cred doctor -capability-only -no-broker`.

## Baseline result (reproduced)

`cred install` rc=0; gitconfig has `credential.helper=!cred-git-helper` and
broker `insteadOf` rewrites. `cred doctor` rc=1:

```
[FAIL] env        1/7 keys missing=BRIDGE_CRED_TOKEN,BRIDGE_CRED_EXPIRES,BRIDGE_CRED_MAX_EXPIRES,BRIDGE_CRED_ID,BRIDGE_CRED_LANE,BRIDGE_CRED_LEASE (required)
[ok  ] helpers    helper+lease present (required)
[ok  ] gitconfig  credential.helper = capability helper (required)
[ok  ] broker-remote url.<broker>/v1/git/git/github/insteadOf -> https://github.com/ present (required)
```

Root cause: doctor always treats the seven-key env contract as required under
`-capability-only`; bootstrap/refresh before capability issuance has URL only.
