# Cred direct merge / deploy prep — settlement (2026-12-22)

- Task/lane: `fix/cred-direct-merge-deploy-20261222` → marker `CRED-DIRECT-MERGE-DEPLOY-DONE`
- Repo / isolated workspace: `bridge` / `/work/bridge-cred-merge-9183d7d4`
- Pre-task beta remote head: `358e4f7937e6c7479b6f30b808e1e6ba461d8ba0`
- Concurrent remote beta head integrated before push: `6fb0e266bb24842e6346fc5b0464508c33043e67` (`MERGE-BRIDGE-BATCH-2303-DONE`, unrelated batch; clean merge, no force push)
- Code merge head (before this report commit): `dea6335eaf908e29f6b872203053ef3e8bdba8f1`
- Final pushed beta head: verified by `ls-remote` after single beta push (see handoff/notification; this report cannot embed its own commit SHA).

## Merge inputs / settlement check

| Branch | Remote head | Unique vs pre-task beta | Settlement / smoke check | Decision |
|---|---|---|---|---|
| `fix/cred-traffic-bytes-s0-20261222` (8001) | `76c48600d7b0f312f72d4a096dee08e6716e2451` | 5 (`8aec55b`, `76c4860` + 3 content-equivalent main merge commits) | `CRED-TRAFFIC-BYTES-S0-DONE` report; real git e2e + CLI smoke section rc=0 | **Merged** (`fee5a2dd02b2fc39c55793ff6a2032b170896821`) |
| `fix/cred-direct-fetch-canary-20261222` (8002) | `554c5905c5c796b51f864bc8f2fd0e9deab312b8` | 4 (`554c590` + 3 content-equivalent main merge commits) | `CRED-DIRECT-FETCH-CANARY-DONE` report; real-broker smoke section `SMOKE_RC=0` | **Merged** (`956163a`; conflict only in `internal/credbroker/audit.go`, resolved by keeping both `BytesIn/BytesOut` and `ExpiresAt/Fingerprint`) |
| `fix/cred-direct-s1-mint-20261222` (7997) | `71101153db901913e1887107fd2c1c945239c15f` | 5 (`ffe6de6` WIP checkpoint + `7110115` tests + 3 main merges) | **Not settled**: no report/marker, no smoke section; head is WIP + test-only commit | **BLOCKED — not merged** |
| `fix/cred-direct-s0-verify-20261222` (7999) | `7588abd46b52711293fdef8c6d8f2628e8983428` | read-only conclusion | `CRED-DIRECT-S0-VERIFY-DONE`; docs-only, no schema/env/registry/deploy changes | **Recorded, not merged** |

Concurrent beta integration: `dea6335` merges `origin/beta` `6fb0e266` cleanly (no conflicts) before the single beta push; unrelated batch changes were preserved.

## 登记面清单

### 8001 traffic bytes (merged)

| Surface | Location | Change |
|---|---|---|
| DB schema | `internal/credevents/schema.go` | `CredSchemaVersion=4`; `cred_events` adds `bytes_in/bytes_out` INTEGER NOT NULL DEFAULT 0; indexes `(event,repo,ts)`, `(event,lane_id,ts)` |
| Event model | `internal/credevents/schema.go`, `internal/credbroker/audit.go` | `bytes_in/bytes_out` JSON fields |
| Audit adapter | `internal/credevents/secret_adapter.go` | broker Event → `cred_events` byte mapping |
| Data plane | `internal/credbroker/gitrelay.go` | single-point relay body byte count; post-transfer `traffic.git` row |
| Stats API | `internal/credevents/stats.go` | `TrafficStatsFor`, `TrafficQuery`, `TrafficStats`, `TrafficBucket`, `EmptyTrafficStats` |
| CLI | `cmd/bridge/db.go` | `bridge db cred-traffic` (`-lane/-repo/-entry/-op/-since-ms/-until-ms/-limit/-json`) |
| Tests | `internal/credevents/{query,store}_test.go`, `internal/credbroker/gitrelay_test.go` | v4 upgrade, byte round-trip/negative rejection, repo/lane aggregation, real git fetch/push e2e |

### 8002 direct fetch (merged)

| Surface | Location | Change |
|---|---|---|
| Broker config | `internal/credbroker/config.go`, `cmd/cred-broker/main.go` | `direct_fetch` (default off), `direct_fetch_api_base`; validation requires keystore; route mounted only when enabled |
| Broker route | `internal/credbroker/directfetch.go` | capability-gated `POST /v1/capability/direct-fetch`; RS256 GitHub App JWT (`iss=6345853`), installation `196115378`, narrowed `repository_ids` + `contents:read,metadata:read`; 30 s cache; revocation `DELETE /installation/token` |
| Audit / store / server | `internal/credbroker/{audit,server,store}.go` | audit row coordinates/expiry/keystore fingerprint (never token/key); revoke hooks; default-off route absence |
| Lane gate/helper/install | `internal/credgate/gate.go`, `internal/credtools/{directfetch,githelper,install}.go` | `BRIDGE_CRED_DIRECT_FETCH` default off; `--direct` helper path; `InstallDirectFetchRewrite` removes GitHub fetch `insteadOf`, sets broker `pushInsteadOf`, preserves CNB rewrite, keeps legacy path when off |
| Tests / smoke / docs | `internal/credbroker/directfetch_test.go`, `internal/credtools/directfetch_test.go`, `internal/credgate/directfetch_remote_test.go`, `scripts/smoke-cred-direct-fetch.sh`, `docs/cred-direct-fetch-canary-20261222.md`, `reports/cred-direct-fetch-canary-20261222.md` | fail-first coverage, real-broker smoke script, canary spec/settlement |

### Remote beta concurrent batch (merged unchanged)

`origin/beta` `6fb0e266` changes (`bridgedb` schema v14 registry/verify, `lanelledger`/`lanequeue` interrupt work, reports/scripts) are from merge-bridge batch 2303, not this lane; merged intact.

### 7999 read-only conclusion (recorded, not merged)

`7588abd` (`docs/investigations/20261222/2026-12-22-cred-direct-s0-verify.md`, marker `CRED-DIRECT-S0-VERIFY-DONE`): Gate0 PASS; GitHub account plan/rulesets, five-repo protection and R2 status UNKNOWN (no credentials); one-agent HEAD bundle 38.37 MiB > broker bundle plane default 32 MiB; GitHub App permissions checklist (`metadata:read` + `contents:write`) delivered but unexecuted. No schema/env/registry/deploy changes.

## Deployment list (CNB image / flag enable order / rollback)

1. **CNB image / binaries**: `.cnb.yml` is unchanged; main-push image path (`deploy/docker/Dockerfile` build targets; CNB targets control/relay only, `a2a-server` not built by CNB) must contain the merged `bridge`, `cred-broker`, lane helper/install (`credtools`/`credgate`) code. Deploy image with flags default OFF first. Config/DB schema upgrade (`credevents` v4 bytes columns) is additive; run migration/rollback plan per existing lifecycle; `cred-broker` direct-fetch route stays absent while off.
2. **Flag enable order (keep stop-loss rate limit in place throughout)**:
   - Ensure broker keystore is enabled and entry `git/bridge-cred-direct` exists (App ID `6345853`, installation `196115378`, repo mapping; never print key/token).
   - Broker: set `direct_fetch: true` + `direct_fetch_api_base` and restart; verify `POST /v1/capability/direct-fetch` exists only then.
   - Lane canary only: enable `BRIDGE_CRED_DIRECT_FETCH=on` and run the refresh/install path (`InstallDirectFetchRewrite`), verify GitHub fetch rewrite removed, broker `pushInsteadOf` kept, CNB rewrite kept; run functional fetch/clone.
   - Measure control-plane git downlink/eth0 60 s samples against **pre-limit baseline 483 MiB/min**; target ≥90% drop (**≤48.3 MiB/min**). Keep the nft/relay rate limit active until this target + functional checks pass; only then withdraw the limit and re-verify no rebound (record withdrawal time and following 60 s samples). Do **not** use the 9.6 MiB/min-vs-96 target from the 8002 report (see 新问题).
   - `direct_git`/`git_app` (7997 S1 mint) is **not** deployed: branch is not settled.
3. **Rollback**: lane `BRIDGE_CRED_DIRECT_FETCH=off` + refresh/restore legacy rewrite → broker `direct_fetch: false` restart → confirm direct route 404 and legacy broker rewrite restored → revoke capabilities so cached tokens settle via `DELETE /installation/token` (never log tokens/keys) → keep rate limit active until rollback is verified. No branch deletion.

## Smoke section (real start / real critical path; secrets redacted)

All commands run in `/work/bridge-cred-merge-9183d7d4` with session `GOCACHE`/`TMPDIR` under `/tmp/cred-merge-9183d7d4`; rc values are exact.

- Whole-tree: `go build ./...` → `build_rc=0`; `go vet ./...` → `vet_rc=0`.
- Broker relay traffic + direct-fetch modules: `go test ./internal/credbroker -count=1` → `ok github.com/stickland1101/bridge/internal/credbroker 228.544s` rc=0. Targeted real-path run: `go test ./internal/credbroker -run 'TestE2EGitTrafficBytesAudited|TestDirectFetch' -count=1 -v` → `--- PASS: TestDirectFetchMintNarrowingJWTClaimsCacheAndRevoke (0.42s)`, `--- PASS: TestDirectFetchBatchRevokeSettlesTokens (0.15s)`, `--- PASS: TestDirectFetchDefaultOffAndMethodAuth (0.14s)`, `--- PASS: TestE2EGitTrafficBytesAudited (0.37s)`, `PASS`, rc=0.
- CLI real binary on SQLite schema v4 fixture: `go build -o /tmp/cred-merge-9183d7d4/bridge2 ./cmd/bridge`; `/tmp/cred-merge-9183d7d4/bridge2 db cred-traffic -db /tmp/cred-merge-9183d7d4/traffic-smoke.db -json` → `requests=3 bytes_in=450 bytes_out=1530` (summary), rc=0; `... -op push -json` → rc=0; missing DB → `db: ... (missing: empty state, nothing created) requests=0 bytes_in=0 bytes_out=0`, rc=0. Fixture excluded `use.git` rows; traffic totals are from `traffic.git` rows only.
- Real cred-broker process direct-fetch smoke (repo script with only `ROOT` and session `mktemp` path pinned; ephemeral fake RSA key, never production key): `bash /tmp/cred-merge-9183d7d4/smoke-script.sh` → `smoke mint1 http_code=200`, `smoke mint2 cache_hit http_code=200`, `smoke cross_repo http_code=403`, `smoke revoke http_code=200`, `smoke revoked_token http_code=401`, `smoke fake_upstream mints=1 deletes=1 narrowed_body={"permissions": {"contents": "read", "metadata": "read"}, "repository_ids": [1463997650]}`, `smoke audit_rows=9 direct_fetch_mint=4 no_secret_values=true`, `SMOKE_RC=0`, rc=0.
- Other modified modules: `go test ./internal/credevents ./cmd/bridge -count=1` → `ok .../internal/credevents 4.802s`, `ok .../cmd/bridge 99.577s` rc=0; `go test ./internal/dash -count=1` → `ok .../internal/dash 55.638s` rc=0; `go test ./internal/credgate -count=1` → `ok .../internal/credgate 3.504s` (part of concurrent run; see transient note); `go test ./internal/credtools -count=1` → `ok .../internal/credtools 4.203s` rc=0; targeted `go test ./internal/credtools -run '^TestCredDoctorBootstrapSubprocess$' -count=1 -v` → `--- PASS: TestCredDoctorBootstrapSubprocess (3.82s)` rc=0.
- No production canary/deployment was performed here (no production broker config, lane env, nft or eth0 changes).

## 新问题 / new issues

1. **7997 S1 mint is BLOCKED**: `fix/cred-direct-s1-mint-20261222` remains at WIP/test-only head `7110115` with no settlement report/marker/smoke. It implements a parallel direct-git design (`DirectGit`/`git_app`/`/v1/direct/git/mint`) that overlaps `config.go`, `main.go`, `server.go`, `githelper.go` with merged 8002's `DirectFetch`; when it settles it will need design reconciliation and conflict resolution before merge.
2. **8002 acceptance metric mismatch**: `reports/cred-direct-fetch-canary-20261222.md` says target `<=9.6 MiB/min` (≥90% vs rate-limited 96 MiB/min), while task objective and pre-limit baseline is 483 MiB/min (≥90% drop = `<=48.3 MiB/min`). Deployment checklist above uses the pre-limit baseline; source report/spec should be corrected. `fix/cred-traffic-verify-20261222` (`50e064f`) is not in the three named merge targets and remains unmerged; it notes dependency on 8001 byte columns.
3. **Concurrent beta push**: remote `beta` advanced from `358e4f79` to `6fb0e266` (batch 2303) during this task; integrated cleanly in `dea6335`. Other lanes should avoid direct beta pushes while merge lane is active; no force push used.
4. **Test resource contention**: in the first post-integration parallel run, `TestCredDoctorBootstrapSubprocess` subprocess build was killed (`signal: killed`) after 120 s while four test packages/builds ran concurrently; isolated rerun PASS (3.82s) and full `internal/credtools` rerun rc=0. Not reproducible alone; note CI concurrency/memory.
5. **Known 7999 unresolved items before production**: GitHub account plan/rulesets, five-repo protection, R2 status UNKNOWN (no credentials); one-agent HEAD bundle 38.37 MiB > 32 MiB default; App permissions checklist not executed. Production direct-fetch canary remains pending those checks.

`CRED-DIRECT-MERGE-DEPLOY-DONE`
