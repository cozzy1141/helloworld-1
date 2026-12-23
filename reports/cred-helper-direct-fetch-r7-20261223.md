# cred helper direct fetch R7 (CRED-HELPER-DIRECT-FETCH-R7-20261223-DONE)

Branch: `fix/cred-helper-direct-fetch-r7-20261223` (base `main@02af4fc3`).
Workdir: `/work/bridge`. Lane/trace `9a9051a1`, lease
`lease-cred-prod-20261214`.

## 1. Gate0

| Check | Result |
|---|---|
| pwd | `/work/bridge` |
| identity | git author `collin@temp-mirror` (`temp-mirror` lane identity; kernel hostname is the lane host) |
| capability binding | `GET /v1/capability/self` -> `kind=git`, `repo=stickland1101/bridge.git`, `status=active`, id `a366f396e77c` |
| bound to okx? | **no** (bridge repo) |

Gate0 binding passed, so work continued. The capability grants `git/github`
`fetch,push` with `ref_allow` covering `refs/heads/fix/*`, so this branch is
pushable through the broker.

## 2. Fail-first (before the fix)

- `/home/collin/.gitconfig` had `url.<broker>.insteadOf` for
  `https://github.com/` and `git@github.com:`: a plain
  `git ls-remote --get-url https://github.com/...` resolved to the broker
  (fetch rewritten).
- `printf 'protocol=https\nhost=github.com\n\n' | cred-git-helper get`
  returned rc 0 with **empty output** (helper returns nothing for github.com;
  it only emits the capability for the broker host).
- `BRIDGE_CRED_DIRECT_FETCH` was **unset** in the lane env, not in the
  acp-remote default `-env` whitelist, not forwarded to `refresh-lane`, and
  `credgate.PrepareSpawn` read only the serving process value.
- New tests reproduced all three before the production edits:
  `TestDirectFetchHelperBindingValidationFailClosed`,
  `TestDirectFetchHelperNeverFallsBackToPAT`,
  `TestSpawnEnvFileDirectFlagDrivesRewriteAndRollback`,
  `TestDirectFetchFlagReachesLaneRefreshEnv`,
  `TestLaneAndEstDeclarationProductionInjection`.

## 3. Fix

- `internal/credtools/directfetch.go`
  - helper reads `GET /v1/capability/self` for the presented capability and
    requires `kind=git` plus the exact single-repo binding (`owner/name`,
    optional `.git`, no wildcard/extra segment). Mismatch, non-git, non-active,
    non-200, redirect, malformed JSON all exit 1 with no output, before any
    exchange. The requested URL never supplies the binding.
  - only `cbt_` capabilities are accepted; the minted token is rejected if it
    is itself a broker capability. No PAT/SSH fallback, no disk write.
  - direct mode removes only the **HTTPS** GitHub `insteadOf`; the SSH rewrite
    stays as the escape hatch. Unrelated `insteadOf` values are untouched.
- `internal/credtools/githelper.go`
  - github.com subdomains stay in the direct branch (fail closed) instead of
    falling through to the static-PAT path; in direct mode no static token is
    emitted for a non-GitHub, non-broker host. Broker push still works.
- `internal/credgate/gate.go`
  - `PrepareSpawn` resolves the flag from the sourced lane env file (explicit
    `0/off` wins for rollback), passes it to `refreshLeaseLocked`, and the
    lease refresh key includes it so a flag flip is not delayed by
    `MinInterval`.
- `cmd/acp-remote/main.go`, `cmd/acp-remote/cred_refresh.go`
  - `BRIDGE_CRED_DIRECT_FETCH` added to the default `-env` whitelist and
    forwarded to the pre-dispatch `refresh-lane` (boolean, not a secret).
- `docs/cred-direct-fetch-canary-20261222.md` updated for the self-binding,
  SSH escape and flag delivery.

## 4. Smoke (each modified module started/invoked)

| Module | Command | Result |
|---|---|---|
| broker + helper | `bash scripts/smoke-cred-direct-fetch.sh` | PASS `SMOKE_RC=0`, mint 200, cache 200, cross-repo 403, revoke 200, revoked 401, audit 9 rows / 4 mint, no secret values |
| helper process vs real broker + fake GitHub | extended smoke: `bridge cred git-helper --direct get` | `helper_direct rc=0 token_ok=true cap_not_leaked=true`; `helper_mismatch rc=1 out_empty=true`; `helper_pat rc=1 out_empty=true`; `helper_disk_entries=0`; `SMOKE_RC=0` |
| helper process vs production broker | `/tmp/bridge-r7 cred git-helper --direct get` with the lane capability | bridge request `rc=1 out_bytes=0`; okx request `rc=1 out_bytes=0`; temp HOME entries 0 |
| installer | `bridge cred install` in a temp HOME | flag on: `insteadOf=[]`, `pushInsteadOf=2`, helper `!cred-git-helper --direct`, `useHttpPath=true`, fetch URL `https://github.com/...`; flag off: `insteadOf=2`, `pushInsteadOf=0`, direct helper/useHttpPath removed, fetch URL broker |
| credgate | `TestSpawnEnvFileDirectFlagDrivesRewriteAndRollback` | PASS (direct install from sourced env, then explicit 0 rolls back with `MinInterval=1h`) |

Real `git fetch` direct to github.com: **BLOCKED / UNKNOWN**, not claimed as
PASS. `POST /v1/capability/direct-fetch` returns 404 on the production broker
and this capability has no `git/bridge-cred-direct` grant (only
`git/github`), so no GitHub installation token can be minted here; the repo is
private so anonymous fetch is impossible. The legacy broker path still fetches
(`git ls-remote origin` rc 0), which is the flag-off escape.

## 5. Tests

- `go test ./internal/credtools ./internal/credgate ./cmd/bridge` PASS
  (`TMPDIR=/tmp`).
- `TMPDIR=/tmp go test ./cmd/acp-remote` PASS (100s).
- `TMPDIR=/tmp go test ./internal/credbroker -run TestCapabilitySelf` PASS.
- `go build ./...` PASS.
- With the default `TMPDIR=/home/collin/.pi/agent/sessions/tmp` two
  pre-existing environment-only tests fail (rename EXDEV in
  `TestSmokeSessionGitSnapshotAndRestore`; sync root denial in
  `TestCmdSyncPushPull`); both pass with `TMPDIR=/tmp` and are unrelated to
  this change.

## 6. Registration surfaces

| Surface | Changed | Note |
|---|---|---|
| registry | no | no new route, entry, capability type or switch |
| env | yes | `BRIDGE_CRED_DIRECT_FETCH` whitelisted/forwarded; boolean only |
| dual-write | no | gitconfig is still single-write; direct mode removes HTTPS fetch rewrite and writes pushInsteadOf/host helper/useHttpPath |
| conflict | yes | lane env file explicit value wins over the serving process default; `0/off` is the rollback escape |
| schema | no | no DB/schema change |

## 7. Push

Checkpoint `346da088` pushed to the broker on this branch. Final commit pushed
after the report; `git ls-remote` head check recorded in the settlement.
