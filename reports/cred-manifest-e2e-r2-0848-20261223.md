# Manifest single-window e2e recheck (R2 0848)

- Lane: `cred-manifest-e2e-r2-0848-0848`
- Branch: `fix/cred-manifest-e2e-r2-0848-20261223`
- Base: `origin/beta@90086467`
- Checked refs: `origin/main@02af4fc3`, `origin/beta@90086467`
- Marker: `CRED-MANIFEST-E2E-R2-0848-DONE`
- Result: **expected FAIL, no fake PASS** (`GATE_RC=1`); report + gap list only, no chain implementation.

## Scope and method

Successor recheck of the cancelled DS429 `cred-manifest-e2e-check` lane, split small. Read-only review of the current code/report shape, the deployment-form entry points, and the unmerged manifest branches, then a production-form smoke: build and really start `cred-broker`, `cred-key` and `bridge dash`, call the dash page and `POST /api/creds/manifest/start`, and drive the five chain stages of the fail-first gate. The gate script was reused unchanged from `fix/cred-single-window-e2e-gate-20261223@adadf3fd` (`scripts/acceptance-cred-single-window-e2e-20261223.py`, 1075 lines, extracted to the session dir; it is not re-added to this report-only branch).

Isolated clone: `/work/bridge-cred-manifest-e2e-r2-0848-0848` (broker remote, no anonymous GitHub access). Session dir: `/tmp/cred-manifest-e2e-r2-0848-0848`.

## Premise check (current refs)

- `origin/main@02af4fc3` and `origin/beta@90086467` contain **no** `manifest_window` / `creds_manifest` / `credManifest` / `api/creds/manifest` implementation (`git grep` over the trees, excluding reports, returned nothing).
- `origin/fix/cred-direct-manifest-window-r2-20261222@4e5c025c` still is **not** merged into main or beta. `git merge-tree --write-tree --name-only origin/beta <r2>` returns `rc=1` with content conflicts in `cmd/cred-broker/main.go`, `internal/credbroker/config.go`, `internal/credbroker/server.go`.
- `origin/fix/cred-direct-manifest-window-20261222@60aab85a` (R1, includes the manifest wizard smoke) is also unmerged; merge-tree against beta conflicts in `cmd/cred-broker/main.go`, `internal/credbroker/config.go` (`internal/credbroker/server.go` and `internal/dash/dash.go` auto-merge).
- R2 has no `setup_url`, `install_url`, `setup_action` or `installation_id` handling (`git grep` over the R2 tree, excluding tests/reports, returned nothing). Its diff versus its merge base touches only `cmd/cred-broker/main.go`, `internal/credbroker/*`, `internal/dash/*`, one report and one acceptance shell script; **no deploy file**.
- `origin/beta@90086467` deploy shape has no `manifest_window` / `github_api_base` / `creds_manifest` wiring (`git grep` over `deploy cmd internal` returned nothing). `deploy/cred-broker.example.json` lists `direct_mint` and keystore fields but no manifest field. `docs/lifecycle-registry.md` has no cred-manifest row.
- Correction to the earlier gap list: `fix/cred-direct-s1-mint-r2-20261222@10491073` **is now merged** (merge commit `9f00f494`, present in main and beta), so "s1-mint-r2 skipped" is stale. R2 manifest itself remains unmerged.
- No live 8023 broker/dash deployment evidence is reachable from this container: production manifest enablement and canary are **UNKNOWN**, not PASS.

## Smoke (mandatory)

- Modules: `cred-broker`, `cred-key`, `bridge dash`, plus the fail-first gate script against an in-process loopback mock GitHub API.
- Exact command:
  ```
  cd /work/bridge-cred-manifest-e2e-r2-0848-0848 && \
  python3 /tmp/cred-manifest-e2e-r2-0848-0848/gate.py \
    --repo-root "$PWD" \
    --temp-dir /tmp/cred-manifest-e2e-r2-0848-0848/tmp \
    --summary-out /tmp/cred-manifest-e2e-r2-0848-0848/gate-summary.json
  ```
- What really ran: `go build` of `./cmd/cred-broker`, `./cmd/cred-key`, `./cmd/bridge`; `cred-key init-key` (master key mode `0o600`); real `cred-broker` with a temp config/admin Unix socket/keystore; real `bridge dash` on loopback with trust-proxy-auth and temp DB; HTTP `GET /` and `POST /api/creds/manifest/start`; then teardown. The mock private key stays in process memory and is never printed.
- Result on `origin/beta@90086467` (`RUN_RC=1`, raw gate lines):
  ```
  GATE_CHECK {"evidence": {"df_at_least_20g": true, "free_gib": 104.88, "github_rewrite_present": true, "hostname": "6e4bc90348a5", "insteadof_entries": 4, "is_git_repo": true, "lease_env_present": true, "origin_host": "code.stickland.top", "origin_is_broker": true, "repo_root": "/work/bridge-cred-manifest-e2e-r2-0848-0848"}, "result": "PASS", "stage": "gate0_env"}
  GATE_CHECK {"evidence": {"build_rc": {"bridge": 0, "cred-broker": 0, "cred-key": 0}, "init_key_rc": 0, "master_key_mode": "0o600", "mock_health_http": 200, "mock_upstream": "loopback", "root": "/work/bridge-cred-manifest-e2e-r2-0848-0848"}, "result": "PASS", "stage": "build_bins"}
  GATE_CHECK {"evidence": {"broker_list_http": 200, "broker_started": true, "dash_health_http": 200, "direct_fetch_enabled": false, "manifest_window_enabled": false}, "result": "PASS", "stage": "broker_dash_start"}
  GATE_CHECK {"evidence": {"action_is_github_new_app": false, "action_state_matches": false, "has_manifest_button": false, "manifest_has_install_url": false, "manifest_has_setup_url": false, "manifest_name_present": false, "manifest_permissions_prefilled": false, "manifest_public_false": false, "manifest_redirect_is_callback": false, "manifest_url_present": false, "missing": ["has_manifest_button", "page_has_start_endpoint", "page_has_manifest_input", "page_submits_same_window", "start_http", "start_ok", "state_len>0", "action_is_github_new_app", "action_state_matches", "manifest_name_present", "manifest_url_present", "manifest_redirect_is_callback", "manifest_public_false", "manifest_permissions_prefilled"], "page_has_manifest_input": false, "page_has_start_endpoint": false, "page_http": 200, "page_submits_same_window": false, "secret_marker_in_page_or_start": false, "start_has_install_url": false, "start_http": 404, "start_ok": false, "state_len": 0}, "result": "FAIL", "stage": "step1_button_github_confirm"}
  GATE_CHECK {"evidence": {"error": "blocked: no manifest state from step1"}, "result": "FAIL", "stage": "step2_privkey_keystore_memory"}
  GATE_CHECK {"evidence": {"has_install_url": false, "has_setup_url": false, "install_url_path": "", "manifest_keys": [], "missing": "no setup_url/install_url and no repo-install transition surface", "page_install_signals": {"cred_manifest_install": false, "installations_new": false, "manifest_setup_path": false}, "setup_url_path": ""}, "result": "FAIL", "stage": "step3_repo_select_install"}
  GATE_CHECK {"evidence": {"error": "no local setup/discovery callback target; manifest has no setup_url/install workflow", "install_url_present": false, "mock_installation_lookups": [], "setup_url_present": false, "used_fallback_callback": false, "used_setup_url": false}, "result": "FAIL", "stage": "step4_discover_config_broker"}
  GATE_CHECK {"evidence": {"error": "blocked: step4 installation discovery/config did not PASS"}, "result": "FAIL", "stage": "step5_canary"}
  GATE_FAILED step1_button_github_confirm,step2_privkey_keystore_memory,step3_repo_select_install,step4_discover_config_broker,step5_canary
  GATE_RESULT FAIL
  GATE_RC=1
  ```
- Result on `origin/main@02af4fc3` (`RUN_RC=1`): `gate0_env` PASS, `build_bins` PASS, `broker_dash_start` PASS; `GATE_FAILED step1_button_github_confirm,step2_privkey_keystore_memory,step3_repo_select_install,step4_discover_config_broker,step5_canary`; `GATE_RESULT FAIL`; `GATE_RC=1`.
- Interpretation: environment, build and real process startup pass on both refs; all five chain stages fail/block at the first missing surface. Nothing was marked PASS without evidence. Step 5 canary remains blocked, so live capability/token/audit/revoke is **UNKNOWN** in this shape.

## Registration-surface checklist

- Registry (`docs/lifecycle-registry.md`): **无** — no cred-manifest service/shadow/cap entry exists; this lane adds only reports. Reason: no manifest runtime is deployed or merged.
- Env: **无** — no manifest-specific env var in code or deploy (`manifest_window`/`github_api_base` are JSON config fields only on the unmerged R2 branch). Existing `BRIDGE_CRED_SECRETS_SOURCE`/`BRIDGE_CRED_SECRETS_DUALWRITE` keystore switches are untouched. The gate itself consumes only existing `BRIDGE_CRED_LEASE` (presence checked, value never printed) and a session temp dir.
- Dual-write: **无 manifest-specific dual-write** — no manifest writer exists on beta/main. The existing cred-secrets keystore dual-write (DB primary + `keys.json` observation) is unchanged; R2's `git_app/<slug>` keystore entry would ride that existing path if merged, which is not registered because R2 is unmerged.
- Conflict with in-flight / settled-unmerged branches: **有** — R2 conflicts with beta in `cmd/cred-broker/main.go`, `internal/credbroker/config.go`, `internal/credbroker/server.go`; R1 conflicts in the first two. `s1-mint-r2` is no longer in this set (merged at `9f00f494`). This branch is isolated at `/work/bridge-cred-manifest-e2e-r2-0848-0848` and touches only `reports/`.
- Schema/table: **无** — no DB schema or table change in this lane, and R2's diff adds no migration/table; manifest identity would live in the encrypted keystore/config, not a new table.

## READINESS light table

| Resource | Current state | Behavior when absent/empty/old | Debt / evidence |
|---|---|---|---|
| Go toolchain / openssl | present | gate `build_bins` returns `toolchain: missing go or openssl` and FAILs, never passes silently | re-run after cold-cache timeout: first `cred-broker` build hit the gate's 300s per-binary timeout (`rc=124`), second run PASSed; minor gate timeout tightness |
| Broker git remote + insteadOf | present (broker host, 4 rewrite entries) | gate `gate0_env` FAILs with `origin_is_broker=false` / `github_rewrite_present=false` | clone must use the broker URL; an insteadOf-only clone is reported as FAIL even though transport would work |
| `BRIDGE_CRED_LEASE` | present | gate `gate0_env` FAILs (presence only, value never printed) | none |
| Disk | 104.88 GiB free | gate `gate0_env` FAILs below 20 GiB | none |
| Manifest implementation on main/beta | absent | dash page 200 but no button/input; start route 404; steps 2-5 blocked | gap list stages 1-5 |
| R2 manifest branch | present, old base, unmerged | not deployable as-is; merge conflicts | needs rebase onto current beta/main |
| Repo selection / install leg | absent in main, beta and R2 | step 3 FAIL (`no setup_url/install_url and no repo-install transition surface`) | design + implementation missing |
| Installation auto-discovery | absent; static `githubAppID=6345853` / `githubInstallationID=196115378` plus static `DirectAppID`/`DirectInstallID` config | step 4 FAIL (no setup/discovery callback target) | dynamic discovery + broker reconfiguration missing |
| Deploy-form entry | absent (no manifest field in `deploy/cred-broker.example.json`, compose or deploy scripts) | production enablement cannot be asserted | **UNKNOWN** until wired and deployed |
| Live 8023 broker/dash | not reachable/verified from this container | no live probe => step 5 blocked | **UNKNOWN**, not PASS |

## Engineering-rule check

Single source of truth: the gate script is reused unchanged, no parallel checker is added. No finite default cap is introduced. Completion requires merge + deploy + wiring + a real row, which is not claimed here (report-only settlement). Acceptance comes first: the gate is fail-first and exits non-zero unless every stage passes. Whole-tree gate: all three binaries are built and really started, not unit-only. Immutable history: no force push/rewrite. Shadow exit: no shadow service is added. Error classification: each stage reports explicit PASS/FAIL/blocked evidence.

## New issues

- Session migration (gateway error) lost the isolated clone and session logs mid-lane; the clone was recreated from the broker remote and the smoke was re-run fresh. No repository content was affected and nothing had been pushed.
- The earlier gap list is stale on `s1-mint-r2` (now merged); corrected above and in the R2 gap list.
- On a cold Go cache the gate's 300s per-binary build timeout can produce a false environmental FAIL (`cred-broker` `rc=124`); a warm-cache rerun passed. Worth widening or documenting the timeout, but it does not change the chain verdict.
- No new product issue beyond the documented gaps (missing manifest wizard, install/setup leg, discovery/config, deploy wiring, live canary evidence).

## Settlement

已结算待合（branch pushed + marker recorded; not complete until merged to beta through the merge lane). Target is beta; main is not pushed directly.
