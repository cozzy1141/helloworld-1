# Gap list — Manifest single-window e2e recheck (R2 0848)

Target chain: `button -> GitHub confirmation/prefilled manifest -> private key straight into keystore (never on disk) -> repo selection + install -> auto-discover installation -> configure broker -> canary`.

Checked refs: `origin/main@02af4fc3`, `origin/beta@90086467`. Fail-first gate: `scripts/acceptance-cred-single-window-e2e-20261223.py` from `fix/cred-single-window-e2e-gate-20261223@adadf3fd`; result `GATE_RC=1` on both refs (see `reports/cred-manifest-e2e-r2-0848-20261223.md`).

## Stage gaps

| # | Chain stage | Recheck result | What is missing / evidence | Where partial work is |
|---|---|---|---|---|
| 1 | Button -> GitHub confirmation/prefilled manifest | **FAIL** | Dash `GET /` is 200 but has no `#credManifestBtn`, no manifest input/same-window submit; `POST /api/creds/manifest/start` is 404; broker status reports `manifest_window_enabled=false`. No `internal/dash/creds_manifest.go` or broker manifest route on main/beta. | R2 `origin/fix/cred-direct-manifest-window-r2-20261222@4e5c025c` has `manifest_window.go`, `creds_manifest.go`, page/route wiring. Unmerged. |
| 2 | Private key -> encrypted keystore, never disk | **BLOCKED** (by stage 1) | No manifest conversion route on main/beta; no `ManifestWindow`/`GitHubAPIBase` in broker config. R2 conversion writes `git_app/<slug>` AppID + RSA PEM into the encrypted keystore when enabled. | R2 `internal/credbroker/manifest_window.go`, `keystore_admin.go`, `config.go`; old base conflicts with current broker files. |
| 3 | Repo selection + install | **FAIL** | No install transition on the dash page (`installations/new` / install button absent); R2 `manifest/start` has no `setup_url`/`install_url`; R2 callback has no `setup_action=install` / `installation_id` handling. | Not present in main, beta, R1 or R2. Needs design + implementation. |
| 4 | Auto-discover installation -> configure broker | **FAIL** | No installation lookup/discovery on setup completion. Direct fetch/mint still use static `githubAppID=6345853`, `githubInstallationID=196115378` and static `DirectAppID`/`DirectInstallID` config. | Requires R2 rebase plus new discovery/persistence wiring. |
| 5 | Canary e2e | **BLOCKED / UNKNOWN** | No reachable live 8023 broker/dash deployment evidence from this container; hermetic gate cannot reach capability issue -> `/v1/capability/direct-fetch` -> mock token mint -> audit -> revoke while stages 1-4 are missing. | Gate script assertions exist; production canary is UNKNOWN, not PASS. |

## Integration / merge gaps

- R2 `4e5c025c` remains unmerged; merge-tree against current beta conflicts in `cmd/cred-broker/main.go`, `internal/credbroker/config.go`, `internal/credbroker/server.go`.
- R1 `60aab85a` (manifest wizard smoke coverage) remains unmerged; merge-tree against beta conflicts in `cmd/cred-broker/main.go`, `internal/credbroker/config.go`.
- Correction: `fix/cred-direct-s1-mint-r2-20261222@10491073` is now merged (`9f00f494`), so it is no longer a skipped/unmerged conflict surface.
- R2's base predates current direct-fetch/mint code; rebasing must keep keystore-only key handling (no private key on disk/log/response) and audit semantics.
- `origin/beta` is the deployment target and has no manifest files; deploying beta does not imply the manifest wizard exists.

## Deployment-form entry gaps

- No `manifest_window` / `github_api_base` in `deploy/cred-broker.example.json`, compose, or deploy scripts.
- No cred-manifest row in `docs/lifecycle-registry.md`.
- No env switch or schema/table registration for the manifest flow.
- Therefore production enablement is **UNKNOWN**; the only evidence is the local hermetic gate.

## Suggested next sequence

1. Rebase R2 (and R1 smoke) onto current beta/main; resolve the broker `config.go`/`server.go`/`main.go` conflicts while keeping direct-fetch/mint fields.
2. Add setup/install URI + post-install callback (`installation_id`, `setup_action`, state binding) and repo-selection surface.
3. Add installation auto-discovery and broker reconfiguration/state persistence without storing the private key outside the keystore.
4. Register the deployment form (broker config field, lifecycle registry, any table/dual-write surface) and make the gate pass all five stages locally.
5. Merge through the merge lane, deploy, and verify 8023 with the same evidence shape; until then, production is UNKNOWN.
