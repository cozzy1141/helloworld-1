# Cred direct merge/deploy R2 — settlement (2026-12-22)

- Task/lane: `fix/cred-direct-merge-deploy-r2-20261222` (8003 redo)
- Marker: `CRED-DIRECT-MERGE-DEPLOY-R2-DONE`
- Repo / isolated clone: `bridge` / `/work/bridge-cred-merge-r2` (session scratch `/tmp/cred-direct-merge-r2-20261222`)
- Supersedes the earlier 8003 settlement in `reports/cred-direct-merge-deploy-20261222.md` (kept for history); this lane redoes the emergency merge prep with `mint-r2` and the current `beta`.
- Previous beta head before this lane's final integration: `970f23d15bb3984fe973e2fcf4a12e643597373c` (original 8003 settlement, already contained 8001 + 8002 direct-fetch); latest concurrent remote beta head integrated before final push: `65f01cae4bc65b455ecce0aa336663b3e07cf82f`.
- Local merge head before this report commit: `d0b589a95e09b8687985152ddf2ee706c353e6e4`.
- Final pushed beta head: verified with `git ls-remote origin refs/heads/beta` after the single beta push; recorded in the lane `done` notification alongside this report (a report cannot embed the SHA of the commit that contains itself).

## Gate0 (positive checks before writes)

| Check | Evidence | Result |
|---|---|---|
| Host / time | hostname `bad4393d9a38`; `2026-12-22T18:51Z` | PASS |
| `/work` + repo | `/work` exists; isolated clone `/work/bridge-cred-merge-r2` is a git worktree (no writes to shared `/work/bridge`) | PASS |
| Remote / `insteadOf` | `file:/tmp/.gitconfig` rewrites `https://github.com/` + `git@github.com:` -> `https://code.stickland.top/v1/cred/v1/git/git/github/`, and CNB -> `.../git/cnb/`; remote has no inline credentials and uses capability broker/`cred-git-helper` | PASS |
| Disk | `df -BG /work`: 108G total, 104G available (`>= 20G`) | PASS |
| Isolation | unique directory `/work/bridge-cred-merge-r2` + session `GOCACHE`/`TMPDIR`/`bin` under `/tmp/cred-direct-merge-r2-20261222`; preserved migration bundles untouched | PASS |

No credential values, private keys, or tokens were read into logs/reports; the broker path uses the capability credential helper. This environment has no `nft` and no production canary/store; production rate-limit measurements are therefore not locally available (see below).

## Merge inputs / remote verification

`git ls-remote` and explicit `git fetch origin refs/heads/<b>:refs/remotes/origin/<b>` were used; counts are `git rev-list --count <base>..<branch-head>`. Branches already merged into beta show 0 unique commits vs beta `65f01ca`.

| Item / branch | Remote head | Unique commits (vs pre-task `358e4f7` / vs beta `65f01ca`) | Settlement + smoke audit | Decision |
|---|---|---|---|---|
| 8001 `fix/cred-traffic-bytes-s0-20261222` | `76c48600d7b0f312f72d4a096dee08e6716e2451` | 5 / 0 | Report `reports/cred-traffic-bytes-s0-20261222.md` marker `CRED-TRAFFIC-BYTES-S0-DONE`; includes real git relay + CLI smoke (`rc=0`), full-tree build/vet rc=0, package tests rc=0 | Already in beta via `970f23d`; present in this tree |
| 8002 `fix/cred-direct-fetch-canary-20261222` | `554c5905c5c796b51f864bc8f2fd0e9deab312b8` | 4 / 0 | Report `reports/cred-direct-fetch-canary-20261222.md` marker `CRED-DIRECT-FETCH-CANARY-DONE`; real-broker smoke `SMOKE_RC=0` (`mint1 200`, `mint2 cache_hit 200`, `cross_repo 403`, `revoke 200`, `revoked_token 401`, audit no secret values) | Already in beta via `970f23d`; present in this tree |
| 7997 redo `fix/cred-direct-s1-mint-r2-20261222` | `10491073ef6de4ad2d83e14bb10ed8abe7d47b44` | 5 / 2 | Settled via lane notification marker `CRED-DIRECT-S1-MINT-R2-DONE` (lane `b110c2ec`) with smoke section: `smoke_mint_fetch_http_rc=200`, `permissions contents/metadata read`, `smoke_mint_push_denied_http_rc=403 code=op-not-authorized`, `smoke_fake_github_calls=2 path=/app/installations/789012/access_tokens`, `smoke_helper_default_off_output_len=0`, `smoke_audit_has_mint_and_key_use=true`, `smoke_rc=0`, tests/build/vet rc=0. Branch tree has no report file of its own. | **Merged** into lane as `9f00f4946dc949a1e3eeb7ecc3c4d7a2d4dd1826` (parents `c8a1164` + `1049107`); clean minimal coexistence with 8002 DirectFetch |
| 7997 old `fix/cred-direct-s1-mint-20261222` | `72e12df5f87cc3387b9c8bf57f5852bea33ba1bc` | 6 / 3 | Branch evolved from WIP/test-only (`7110115`) to a docs report commit `72e12df` for the old `DirectGit`/`git_app` design; superseded by the explicitly requested `mint-r2` redo (`direct_mint` + `/v1/git/mint` + helper `BRIDGE_CRED_DIRECT`). Does not coexist with 8002 DirectFetch without redesign (overlaps config/server/githelper). | **Not merged** — superseded old design; see new issues |
| 7999 `fix/cred-direct-s0-verify-20261222` | `7588abd46b52711293fdef8c6d8f2628e8983428` | 4 / 1 | Marker `CRED-DIRECT-S0-VERIFY-DONE`; docs-only read-only finding, smoke section is read-only commands, no schema/env/registry change | Present in this tree (docs/investigations report) |
| `fix/cred-traffic-verify-20261222` | `50e064f...` (8002 in early checkpoint wording) | 1 / 1 | Marker `CRED-TRAFFIC-VERIFY-DONE`; verifier + unit tests, docs report; adds lifecycle registry row `cred-traffic-verify-20261222` | Present in this tree; naming conflict noted |

Other remote branches inspected but outside the named 8003 merge scope and left untouched/unmerged: `fix/broker-fetch-http400-20261222` @ `a5b7225` (has `BROKER-FETCH-HTTP400-DONE` report + smoke), `fix/cred-promoter-shadow-20261221` @ `abd55e7` (design doc/smoke, marker `CRED-PROMOTER-SHADOW-DONE`, includes deployment-time unknown), `fix/merge-bridge-batch-20261222-2018` @ `560d760` (already-merged batch content, not in beta), `fix/next-train-trial-merge-20261222` @ `c4eb18f` (trial merge train, not a single settled smoke item). See "范围外候选" below.

## Merge result

- `970f23d` (beta at start) already contained 8001, 8002 direct-fetch, and the original 8003 settlement. `c8a1164` integrated `970f23d1` into this lane; `9f00f494` merged `fix/cred-direct-s1-mint-r2-20261222` (`1049107`) with parents `c8a1164` + `1049107`.
- `d0b589a9` merged the latest concurrent `origin/beta` `65f01cae` (`dash-snapshots-writer-r3` / `thinking-xhigh-mapping` settlements; unrelated) with parents `9f00f494` + `65f01cae`; no conflict markers, no rebase/force, no changes to concurrent work.
- Coexistence conflict-minimal resolution: 8002 `DirectFetch` and `mint-r2` `DirectMint` live side-by-side in `internal/credbroker/{config.go,server.go}` and `internal/credtools/githelper.go` (both routes/config blocks preserved); the duplicate Go type name from the early merged attempt was resolved by naming the mint type `directMintInstallationTokenResponse` in `directmint.go` while `directfetch.go` keeps `githubInstallationTokenResponse`. `git diff --check` and `gofmt -l` were clean; final tree `git status` has only untracked migration bundle `.bridge-preserve/` (never staged/committed).
- Single-beta-push rule: beta was **not** pushed during this lane before the final step; final push is a fast-forward of `refs/heads/beta` after re-checking remote head.

## Tests / build / vet (exact commands, final tree `d0b589a` + this report)

Environment: `GOMODCACHE=/tmp/go/pkg/mod`, `GOCACHE=/tmp/cred-direct-merge-r2-20261222/gocache`, `TMPDIR=/tmp/cred-direct-merge-r2-20261222/tmp`.

| Command | Result (sanitized) |
|---|---|
| `go build ./...` | `build_rc=0 elapsed=320s` |
| `go vet ./...` | `vet_rc=0 elapsed=132s` |
| `go test ./internal/credbroker ./internal/credevents -count=1` | `broker_events_rc=0 elapsed=254s`; `ok github.com/stickland1101/bridge/internal/credbroker 174.756s`, `ok github.com/stickland1101/bridge/internal/credevents 1.710s` |
| `go test ./internal/credtools -run 'TestDirectHelper|TestDirectFetch' -count=1 -v` | ``directtools_targeted_rc=0 elapsed=17s`; all DirectHelper/DirectFetch tests PASS (`ok github.com/stickland1101/bridge/internal/credtools 0.220s`)` |
| `python3 -m unittest scripts/test_verify_cred_traffic_20261222.py` | ``verifier_unittest_rc=0 elapsed=20s`; `Ran 10 tests in 19.380s` / `OK`` |
| `go test ./internal/credtools -count=1` (isolated full package) | `credtools_full_rc=0 elapsed=11s`; `ok github.com/stickland1101/bridge/internal/credtools 8.309s` |

Historical note: before the final beta integration, one concurrent full `go test ./internal/credtools -count=1` run failed only `TestCredDoctorBootstrapSubprocess` with `build real bridge for subprocess test: signal: killed` under resource contention; the isolated full-package rerun above now passes (`8.309s`), so that failure was transient/environmental, not reproducible on this tree.

## Smoke section (real processes / real critical path; secrets redacted)

Module: `cmd/cred-broker` direct mint (`mint-r2`) + 8002 direct-fetch coexistence + git relay traffic accounting (8001) + `cmd/bridge db cred-traffic` CLI. Ephemeral fake RSA key and fake local GitHub upstream/token only; no production secret was used, printed, or written to the repo.

Exact command: `bash /tmp/cred-direct-merge-r2-20261222/smoke.sh` → `SMOKE_SCRIPT_RC=0`; raw sanitized output `/tmp/cred-direct-merge-r2-20261222/smoke.out`:

```text
smoke direct_mint_fetch ok path=/app/installations/789012/access_tokens jwt_iss_type=int jwt_iss=123456 permissions=contents:read,metadata:read
smoke direct_mint_default_off ok output_bytes=0 upstream_mints=1
smoke direct_mint_push ok permissions=contents:write,metadata:read jwt_iss_type=int
smoke direct_fetch_exchange ok http_code=200 path=/app/installations/196115378/access_tokens repository_ids=[1463997650] permissions=contents:read,metadata:read
smoke relay_fetch ok http_code=200 upstream_git_get=1 body_bytes=34
smoke cred_traffic_cli ok rc=0 requests=1 bytes_in=0 bytes_out=34 repo=acme/demo.git repo_requests=1 repo_bytes_out=34
smoke audit_no_secret_leak ok rows=13
```

What the smoke actually exercised: built `cred-broker`, `cred-key`, `cred-git-helper`, `bridge` from this tree; started real broker with encrypted keystore + fake GitHub HTTP upstream; issued capabilities over the admin unix socket; ran the real helper with `BRIDGE_CRED_DIRECT=on BRIDGE_CRED_DIRECT_OP=fetch` (asserted returned credential matches fake minted token, `iss` numeric `123456`, narrow `repositories`/permissions, path `/app/installations/789012/access_tokens`), confirmed default-off helper emits zero bytes and makes no mint call, confirmed push requests `contents:write`, called real `POST /v1/capability/direct-fetch` (repo id `1463997650`, read-only permissions), performed a real relay `git-upload-pack` `info/refs` fetch through `/v1/git/git/smoke/...` against the same fake upstream, queried `bridge db cred-traffic -db ... -op fetch -json`, and verified audit log contains no token/private-key markers (`rows=13`).

Additional test evidence: `9f00f49` direct coexistence was also covered by credential package tests in the previous run (`go test ./internal/credbroker ./internal/credtools -count=1`: credbroker PASS; credtools only the resource-killed bootstrap subprocess failed); the freshly run full credbroker + direct-targeted tests above re-confirm after the final beta integration.

## Registry / surface checklist (登记面清单)

| Surface | Location / change | Verification / status |
|---|---|---|
| Broker config (direct mint, mint-r2) | `internal/credbroker/config.go`: `direct_mint` (default `false`), `direct_app_id`, `direct_install_id`, `direct_entry` (default `git/github`), `direct_api_base` (default `https://api.github.com`); requires `keystore` + numeric IDs + GitHub git entry | Unit config tests + smoke default-off/missing-key fail-closed; `deploy/cred-broker.example.json` adds `"direct_mint": false` |
| Broker route (direct mint) | `internal/credbroker/directmint.go`, `server.go`, `cmd/cred-broker/main.go`; `POST /v1/git/mint`, default absent (404); key ref `git/bridge-cred-direct`; audit fail-closed; numeric `iss` JWT fix included | Smoke `jwt_iss_type=int jwt_iss=123456`; commit `1049107` + `31297bd` |
| Broker config/route (direct fetch, 8002) | `direct_fetch` (default off), `direct_fetch_api_base`; `POST /v1/capability/direct-fetch`; repo mapping bridge `1463997650`, installation `196115378`, app `6345853`; 30s cache + revoke `DELETE /installation/token` | Merged 8002 report/smoke; re-smoked above |
| Helper env / lane gate | `BRIDGE_CRED_DIRECT`, `BRIDGE_CRED_DIRECT_OP` (direct mint helper); `BRIDGE_CRED_DIRECT_FETCH` (8002 lane gate, default off) + `InstallDirectFetchRewrite`; helper never persists tokens; default off keeps legacy path | Smoke default-off + push/fetch paths; 8002 tests; no secret in helper output/audit |
| DB schema / events (8001) | `internal/credevents`: `CredSchemaVersion=4`, `bytes_in`/`bytes_out` on `cred_events`; `traffic.git` rows from `gitrelay.go` single point; stats API `TrafficStatsFor`; CLI `cmd/bridge/db.go` `db cred-traffic` | Merged 8001 report + smoke `cred_traffic_cli` above |
| Verifier / lifecycle registry | `scripts/verify-cred-traffic-20261222.py` + tests + `docs/investigations/20261222/cred-traffic-verify.md`; registry row `cred-traffic-verify-20261222` expires `2026-12-28` in `docs/lifecycle-registry.md` | Unit tests pass; live production check UNKNOWN without nft/canary (see below) |
| Docs / reports | This report; preserved `reports/cred-direct-merge-deploy-20261222.md`; `reports/cred-direct-fetch-canary-20261222.md`; `reports/cred-traffic-bytes-s0-20261222.md`; `docs/cred-direct-fetch-canary-20261222.md`; `docs/investigations/20261222/cred-traffic-verify.md`; `docs/investigations/20261222/2026-12-22-cred-direct-s0-verify.md`; `scripts/smoke-cred-direct-fetch.sh` | In tree; no new lifecycle row added beyond existing verifier row |
| Env/perm/security | No real key/token committed; audit rows carry fingerprints/coordinates only; helper in-memory only; direct mint private key resolved only via keystore `ResolveEntrySecret`/`ks.Get` fail-fast presence check | Smoke audit no-secret assertion; no credential echoed in this report |

## Deployment checklist (CNB / flag order / rollback / rate-limit withdrawal verification)

1. **CNB / image** — `.cnb.yml` unchanged; main-push pipeline builds `control` + `relay` Dockerfile targets from `deploy/docker/Dockerfile` (`a2a-server` intentionally not a CNB target). The image must contain merged `bin/bridge` and `bin/cred-broker` (plus helper/install path) from this beta head. Deploy with all direct flags default OFF first; `credevents` v4 schema change is additive (`bytes_in/bytes_out`), run normal migration/backup; no destructive schema step.
2. **Keep the stop-loss rate limit active throughout steps 3–6** — do not withdraw nft/canary rate limit until functional direct fetch passes and Git downlink is measured at ≥90% drop vs the pre-limit baseline.
3. **Broker preflight (default off)** — ensure broker config has `keystore: true`, `direct_fetch: false`, `direct_mint: false`; restart; verify health, admin socket, legacy broker flow still working, and `/v1/git/mint` + `/v1/capability/direct-fetch` are absent (404). Confirm keystore entry `git/bridge-cred-direct` exists with GitHub App private key material via `cred-key` (never print the key); fail-loud `ValidateLaneRefSync` must pass.
4. **Enable direct mint (mint-r2, S1)** — set `direct_mint: true`, `direct_app_id: "6345853"`, `direct_install_id: "196115378"`, `direct_entry: "git/github"` (optionally `direct_api_base`), restart broker; confirm log `direct git mint enabled (... key_ref=git/bridge-cred-direct)` and route `/v1/git/mint` present. Canary lane: `BRIDGE_CRED_DIRECT=on BRIDGE_CRED_DIRECT_OP=fetch` (push with granted push op) through real helper; verify default-off helper emits nothing and no mint upstream call; check audit has mint/key-use and no token/key values. Push via helper retains broker push rewrite (`BRIDGE_CRED_DIRECT_OP=push` requests `contents:write`).
5. **Enable direct fetch (8002) on one canary lane** — broker `direct_fetch: true` (+ `direct_fetch_api_base` if not default), restart; confirm log `direct-fetch exchange enabled (POST /v1/capability/direct-fetch, entry=git/bridge-cred-direct)`. On exactly one lane set `BRIDGE_CRED_DIRECT_FETCH=1` and run `InstallDirectFetchRewrite`; verify GitHub fetch `insteadOf` removed, broker `pushInsteadOf` kept, CNB rewrite kept. Run real clone/fetch and confirm `traffic.git` rows and audit no secrets. Both direct mint and direct fetch can coexist; they are independent opt-ins.
6. **Measure Git downlink + withdrawal gate** — compare post-deploy Git downlink rate against pre-limit baseline **483 MiB/min**; acceptance requires **≥90% drop (≤48.3 MiB/min)** and functional checks green (the 8002 report's `<=9.6 MiB/min` used the rate-limited 96 MiB/min baseline — do not use that target; see new issue). Use the redacted verifier:
   - `python3 scripts/verify-cred-traffic-20261222.py snapshot --stage pre_deploy --out <pre.json>` (if no pre snapshot, use recorded baseline inputs)
   - `python3 scripts/verify-cred-traffic-20261222.py snapshot --stage post_deploy --out <post.json> --repo-root /work/bridge --disk-path /work --cred-db <cred-events.db> --canary-cmd '<real fetch canary>'`
   - `python3 scripts/verify-cred-traffic-20261222.py verify --post-deploy <post.json> --post-remove <remove.json>` (rc 0 PASS / 1 FAIL / 2 UNKNOWN / 3 BLOCKED Gate0; UNKNOWN is never PASS).
   Only after PASS, withdraw the rate limit (nft table/canary control), record withdrawal time, immediately snapshot `post_limit_removed`, and run `verify` again to prove no rebound; if rebound, restore the limit.
   **Local status: UNKNOWN/blocked (rc=2) — this environment has no `nft` and no production canary/eth0/broker DB; no rate-limit withdrawal or production ≥90% measurement was performed. Do not claim the urgent target as locally verified; it remains a deploy-time gate.**
7. **Rollback** — lane: unset `BRIDGE_CRED_DIRECT_FETCH` (and/or `BRIDGE_CRED_DIRECT*`) and restore legacy rewrite via the installer/refresh path; verify fetch falls back to broker/legacy rewrite. Broker: set `direct_fetch: false` and `direct_mint: false`, restart; verify both routes return 404 and legacy broker capability flow works; keep keystore/key intact (never delete keys from a rollback), revoke outstanding capabilities so cached installation tokens settle via `DELETE /installation/token` (never print tokens). Keep the stop-loss rate limit active until rollback is verified; do not delete any branches; no force push. DB v4 columns stay (additive; no destructive down migration).
8. **Post-deploy observability** — watch broker error logs/audit for `direct_mint`/`direct_fetch` denials and `op-not-authorized`, verify `bridge db cred-traffic -db ... -op fetch -json` and `-op push -json` counts/bytes, and re-run helper smoke on a non-canary lane only after canary acceptance.

## BLOCKED / unresolved / scope notes

1. **Rate-limit withdrawal verification is BLOCKED locally (not production-verified)**: container lacks `nft`, no production credentials/canary/broker DB/eth0 access; verifier must return UNKNOWN/SKIP (not PASS) and no production metric ≥90% is measured here. The deployment checklist keeps the stop-loss limit in place and defines the exact PASS gate/snapshot commands for the deploy operator.
2. **Old 7997 branch** `fix/cred-direct-s1-mint-20261222` @ `72e12df` now contains a report for the old `git_app`/`DirectGit`/`/v1/direct/git/mint` design and smoke; it conflicts with merged 8002 `DirectFetch` and is superseded by the requested `mint-r2` redo. Left unmerged intentionally; do not deploy both designs.
3. **mint-r2 branch has no committed report file** (settled via lane notification marker + smoke section); this report records its evidence in-repo and merged head `1049107`. CI/report discoverability for that lane should be fixed by precedent/CI check if required.
4. **Candidate branch numbering conflict**: early checkpoint/v0 reports called `fix/cred-traffic-verify-20261222` "8002", while original 8003 calls `fix/cred-direct-fetch-canary-20261222` "8002". Both branches are present/merged; identity is by branch name/hash above.
5. **8002 acceptance metric mismatch (pre-existing)**: `reports/cred-direct-fetch-canary-20261222.md` targets `<=9.6 MiB/min` vs rate-limited 96 MiB/min, while the urgent objective/pre-limit baseline is 483 MiB/min → target `<=48.3 MiB/min` (≤90% drop). Deployment checklist uses 483-derived target; source report/spec should be corrected.
6. **Test resource kill (environment, historical)**: one concurrent run saw `TestCredDoctorBootstrapSubprocess` fail with `build real bridge for subprocess test: signal: killed` (120s) on 2 vCPU under load; isolated full `go test ./internal/credtools -count=1` passes (`ok ... 8.309s`) on the final tree, so it is not a code failure. CI should avoid over-parallelizing this build test.
7. **Migration recovery**: session migration lost the earlier isolated checkout/local commits; recovered from the preserved bundle `.bridge-preserve/b71f6aac` (`work.patch` 8 files) using `git apply --index`, re-cloning remote lane head and reconstructing equivalent merge commits; all merged content and checks above are from the recovered tree. Preserved directories were not modified.
8. **Transient broker 502**: `ls-remote`/fetch occasionally returned 502 from the broker gateway; all broker reads/writes used up to 3 retries with sleep and succeeded; push pre-checks will re-check beta head immediately before the single beta push.
9. **Out-of-scope settled candidate**: `fix/broker-fetch-http400-20261222` @ `a5b7225` has a `BROKER-FETCH-HTTP400-DONE` report + smoke and is not in the 8003 named merge list; left unmerged for a subsequent merge lane (no force/hidden merge). `fix/cred-promoter-shadow-20261221` has a design/smoke doc with deployment-time unknown; also left unmerged.

## Self-check / settlement

- Marker placed in report; branch push and single beta push are fast-forward only; no `--no-filter`, `--unshallow`, or `--find-object` used; no branch deleted; no shared checkout writes; credentials/keys/tokens not logged or committed.
- `git diff --check` / `gofmt -l` clean on final tree; build/vet/smoke recorded above; checkpoint report `reports/cred-direct-merge-deploy-r2-checkpoint-20261222.md` remains in tree.
- Final beta head and lane head will be self-checked with `git ls-remote origin refs/heads/beta refs/heads/fix/cred-direct-merge-deploy-r2-20261222` after pushing, then `lane_notify done` (lane id `cred-direct-merge-deploy-r2-20261222`) carries the exact head/report path.

`CRED-DIRECT-MERGE-DEPLOY-R2-DONE`
