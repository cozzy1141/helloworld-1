# Kaggle bootstrap direct passthrough (r2) — 2026-12-23

Marker: `KAGGLE-PASSTHROUGH-R2-DONE`

Task 8420 successor: the original `fix/kaggle-bootstrap-direct-passthrough-20261223`
is absent on the remote, so this is a fresh branch from beta.

## Baseline

- Repo: `bridge`, target beta = `4517e372f3de78bb7a37cee683d061df4f227148`
  (`ls-remote origin refs/heads/beta` matched before any work).
- Working tree: isolated worktree off `/work/bridge`; Gate0 host
  `62588b9c1c8d` (12-hex lease form, not the blocked host), `/work` present,
  `df /work` = 8.0T with 2.5T available (> 20G).
- Remotes kept the required split: fetch from `github.com` directly,
  push through the broker URL (`pushurl`), `tree:0` partial clone.

## Equivalence check (before writing code)

`rg`/`git grep` on beta found the machinery already present but one link
missing:

- Direct fetch exists: `internal/credtools/directfetch.go` (`EnvDirectFetch =
  "BRIDGE_CRED_DIRECT_FETCH"`), broker `POST /v1/capability/direct-fetch`,
  `internal/credgate/gate.go` (`directFetchForSpawn` reads the sourced lane env
  file), `cmd/acp-remote/main.go` env whitelist, `cred_refresh.go` preserves it.
- The lease bootstrap emits only the seven contract keys
  (`internal/credbroker/leasebootstrap.go`, `LaneEnvironment`); it never
  carried `BRIDGE_CRED_DIRECT_FETCH` into the lane env file. So there is no
  ancestor/equivalent implementation of the passthrough; this is the gap.

## Change

`cmd/cred-lease` / `internal/credtools/lease.go`:

- `leasePassthroughEnv` reads `BRIDGE_CRED_DIRECT_FETCH` from the lease-host
  environment, normalizes on/off to `1`/`0`, and rejects any other value with
  exit 2 before a socket or file is touched (the env file is shell-sourced).
- The normalized line is appended to the 0600 lane env file on bootstrap,
  `-print-env`, and every watcher renewal rewrite. An explicit `0` is kept so
  rollback can override a process-level default.
- No new env var or registry entry: this is the existing direct-fetch key
  delivered through the existing lease env channel.

## Tests

- Fail-first fixture (run before the implementation, on the beta tree):
  `go test ./cmd/cred-lease -run TestRunBootstrapPassesDirectFetchFlagIntoLaneEnv -v`
  failed with `lane env does not carry "BRIDGE_CRED_DIRECT_FETCH=1"` and the
  same for `=0`; the invalid-value case exited 1 instead of 2.
- After the change: same command passes all three subtests (enabled,
  rollback, invalid fails closed).
- Renewal writeback: `TestRunWatchRenewKeepsDirectFetchPassthrough` keeps the
  flag across the watcher's env rewrite (real fake admin socket, 1s renew).
- Whole tree: `go build ./...` rc=0, `go vet ./...` rc=0.
- Module tests: `go test ./cmd/cred-lease ./internal/credbroker ./internal/credgate`
  all ok. `go test ./internal/credtools` has two pre-existing failures in
  `TestRunInstallWithBrokerURLDoctorAllGitConfigStates` /
  `TestRunInstallWithoutBrokerURLInstallsDefaultRewrite`; the same failures
  reproduce on a clean `4517e372` worktree, so they are baseline, not this
  change.

## Module smoke (real processes)

Command:

```
./scripts/acceptance/kaggle-passthrough-r2-20261223/run.sh
```

It builds and starts a real `cred-broker` on a 0600 unix socket and drives the
real `cred-lease` binary. Output, verbatim:

```
smoke bootstrap on: BRIDGE_CRED_DIRECT_FETCH=1
smoke bootstrap off: BRIDGE_CRED_DIRECT_FETCH=0
smoke invalid flag: rc=2, no env file
smoke watch renew: expires moved, BRIDGE_CRED_DIRECT_FETCH=1
SMOKE_RC=0
```

script rc=0. The watch line proves the flag survives a real renewal rewrite,
not just the first write.

## Registration surface

- Existing env registration only: `EnvDirectFetch` in
  `internal/credtools/directfetch.go`, consumed by `internal/credgate`,
  `cmd/acp-remote/main.go` and `cred_refresh.go`. No new name was introduced.
- Dual-write surfaces: both lane-env writers (bootstrap and watcher renewal)
  were updated; the token file is untouched.
- Overlap: the two remote branches in this area,
  `fix/cred-helper-direct-fetch-r7-20261223` and
  `fix/cred-direct-fetch-canary-20261222`, are both ancestors of beta
  (`merge-base --is-ancestor` = yes), so there is no in-flight unmerged
  overlap to reconcile.
- Schema/table registration: 无 — this only forwards an env switch; no DB
  schema, table, registry manifest or deploy config key changes.

## New problems

无. The original task's missing branch is handled by this r2 branch; the only
observed test failures are pre-existing on beta and were reproduced there.
