# SCHEMA-V14-UNIFY: timestamp identity + applied-set schema unification on beta head

- Lane branch: `fix/schema-v14-unify-20261222`
- Marker: `SCHEMA-V14-UNIFY-DONE`
- Repo: `bridge`
- Base: `358e4f7` (`origin/beta`, merge-batch 1948 settlement; schema high-water 18)
- Fail-first fixture commit: `be44126`
- Implementation commit: `79bd780`
- Published head before final report touch: `b7ce40d` (merge commit, fast-forwardable from both old lane tip `ac4df1d` and current beta `358e4f7`; tree identical to tested `a424c29`)
- Settlement report commit: branch HEAD (self-checked with `ls-remote` after push)
- Scope: own branch only; no merge into beta/main; no branch deletion; no changes to 7983 surface (`internal/bridgedb/schema_verify_f1_test.go`, `scripts/verify-schema-v12-rollback-20261221.sh`, `reports/schema-verify-f1-20261222.md`).
- Supersedes the unmerged `ac4df1d` tip of the same branch (based on old `9e89ae6`); rebuilt directly on current `origin/beta` so it merges fast-forward/cleanly and does not delete later beta work.

## Gate0 positive check

- Lease credential available via `BRIDGE_CRED_*` (`lease-cred-prod-20261214`, task/lane suffix `a8ffa7a0`); no credential material written to logs/report.
- `/work` exists and has `>=20G` free (`df -h /work` ~108G total / ~103G available).
- `/work/bridge` is a git repo; `git config --get-regexp insteadOf` rewrites GitHub/clone URLs to broker `https://code.stickland.top/v1/cred/v1/git/git/github/`; `origin` fetch/push uses that broker URL.
- Unique-suffix isolated worktree: `/work/bridge-schema-v14-a8ffa7a0`; session-specific temp dir: `/tmp/lane-schema-v14-a8ffa7a0`; did not write in shared `/work/bridge` checkout.
- No anonymous direct GitHub access; no `--no-filter`/`--unshallow`/`--find-object`; no bulk whole-file report reads.
- Credential broker denied force-push (`HTTP 403` with `--force-with-lease`); published via normal fast-forward push of merge commit `b7ce40d` (parents: old lane tip `ac4df1d` + tested branch `a424c29`), preserving both histories and the exact tested tree.

## Missing references (UNKNOWN, not PASS)

- `executor-executor.md` was not found anywhere on the filesystem or in the repo (`find / -iname '*executor*.md'` returned unrelated reports only); `PLAN.md` is also absent from the repo. Used the task text plus the existing `task-tracking-s0` investigation notes (which record the v14 collision and prioritize `reports/schema-v14-unify-20261222.md`) as collision guidance.
- 7774 audit: not located -> **UNKNOWN**.
- 7866 branch mapping: not located -> **UNKNOWN**.

## Fail-first fixtures (red before fix)

Added `internal/bridgedb/schema_unify_v14_test.go` in commit `be44126` before production edits.

```bash
go test ./internal/bridgedb \
  -run 'TestPartialTimestampLedgerReadOnlyCollision|TestExistingBetaTimestampVersionsHealWithoutCollision|TestCurrentSchemaVersionDerivedFromRegistry' \
  -count=1
```

Raw pre-fix result: `FAILFIRST_RED_RC=1`

- `TestPartialTimestampLedgerReadOnlyCollision/20261221214736_pipeline_tables` -> `bridgedb: applied schema is incomplete: missing schema_migrations row 20261222000000_trunk_queue_gate`
- Same test for trunk/docs/branch/train partial branches -> `bridgedb: applied schema is incomplete: version 14 missing table changes`
- `TestExistingBetaTimestampVersionsHealWithoutCollision` -> `bridgedb: applied schema is incomplete: missing schema_migrations row 20261222000000_trunk_queue_gate`
- `TestCurrentSchemaVersionDerivedFromRegistry` -> `CurrentSchemaVersion=18, want derived registry high-water 19`

Cause reproduced: verification was gated by numeric layer/MAX version and required every registered timestamp row; each branch could allocate compatibility version 14 to a different timestamp identity. `CurrentSchemaVersion` was a hand-written constant chain.

## Minimal unification fix (commit `79bd780`)

1. `internal/bridgedb/schema_registry.go`:
   - Single registry remains the source of truth (`schemaCompatVersions`, `schemaHighWater`, `legacyHighWater`, `SchemaVersionForMigration`, `SchemaManifestSnapshot`).
   - Removed hard-coded timestamp high-water constants; compatibility projections (`pipelineTablesSchemaVersion`, `trainChangesSchemaVersion`, `branchEventsSchemaVersion`, `trunkQueueGateSchemaVersion`, `docsChannelSchemaVersion`) are derived variables refreshed from registry by `refreshSchemaDerivedVersions()`.
2. `internal/bridgedb/store.go`: `CurrentSchemaVersion` is a derived variable (`schemaHighWater(migrations)` refreshed on registration/swap), no longer a per-branch constant; `verifySchema(ctx, q)` no longer takes a numeric disk limit.
3. `internal/bridgedb/migration_id.go`: `registerTimestampMigration` refreshes derived versions whenever a generated timestamp migration registers via `init()`.
4. `internal/bridgedb/schema_verify.go`:
   - Timestamp requirements keyed solely by timestamp migration identity (no timestamp numeric `Version` fields); legacy v12/v13 requirements keep frozen legacy versions.
   - `verifySchema` reads `schema_migrations` and verifies only the applied set: duplicate identity/version, unknown newer rows left for `schema_newer` caller, checksum for every known applied identity, legacy contiguity, and tables/columns/indexes for every applied registered identity.
   - Unknown newer state still degrades read-only; known applied branch partial ledgers open cleanly; write open applies missing identities without reusing compatibility versions.
5. `internal/bridgedb/schema.go`: removed the five hard-coded timestamp migration version constants; legacy checksums/SQL unchanged.
6. `internal/bridgedb/schema_reform_test.go`, `internal/bridgedb/schema_v13_test.go`: tests derive/refresh versions from registry/manifest rather than pinning branch numbers.

Existing beta compatibility: a beta DB that already applied pipeline=14/train=15 keeps those rows; pending trunk/docs/branch identities are added with fresh non-colliding versions. Fresh DBs get chronological derived versions 14..18. This intentionally differs from old beta assignment order for new DBs; old DBs are healed by identity.

## Schema/table registry delivery checklist (`bridge-schema manifest --json`)

`current_version=18 legacy_high_water=13 migrations=18` (fresh DB ledger: 18 rows, max 18).

Legacy frozen migrations (SQL unchanged, checksums pinned by test):

- v1 `legacy:1` `initial_unified_schema` `bc68f4796e230c5b88b655c4ffcb7729f5c2a9e92a09a094911ca71c5fb17eda`
- v2 `legacy:2` `cross_executor_mailbox_v1` `0051da94efe963be5a74a6df7e572be5248a22a11f282b878a5ad64003e1224a`
- v3 `legacy:3` `lane_queue_attempt_epoch` `1a9a9a72e5c7d8e26feecde6391435c09b12476339d77602e1be248368ae2b66`
- v4 `legacy:4` `source_observations` `eaa3cfcb5bbc965f25904b4a40ce8683b61ccb4c04e637a91abc5ede185c38f3`
- v5 `legacy:5` `deploy_canary_results` `18557cfb3000c62c2502d41811aa868e136b6579ea2283485e07c21d2413f2a6`
- v6 `legacy:6` `executor_memory_telemetry` `b931c9685447f9e849e33c4cd6bd241cf35b61bfb55859f9a2e701ba65d5f40b`
- v7 `legacy:7` `lane_ledger_evaluations` `7b32e4c3224022fab106991d5035a9154090bb3605f9826f23d1fd52de91007e`
- v8 `legacy:8` `lane_queue_authority` `6917277f7fbe427a3be61a0b3ff1969e655c1cc8615abb402b21d271dade51a3`
- v9 `legacy:9` `pool_supply_watermark` `a6b73fca3619b7570fd070ea953ea2320fad89ec196ad741273ac28c900af5d3`
- v10 `legacy:10` `sched_telemetry_policy` `cff23479947a714b3a5b372b038fa8063d66d1c68ad54de7e321b8511c1decbd`
- v11 `legacy:11` `executor_heartbeat_state` `2aa81c19a518a942bb1aa6e38050ac703a3c2228a0bf0887ff093da3b91ad49a`
- v12 `legacy:12` `dynconc_shadow_controller` checksum `f15371f9d87b1ed9c027802256b3466c5899a28d5038f3c34f26b57d82dba314`
  - tables: `dynconc_policy`, `dynconc_state`, `dynconc_ticks`, `dynconc_metrics`
  - indexes: `idx_dynconc_ticks_at`, `idx_dynconc_metrics_group`
- v13 `legacy:13` `lane_events` checksum `944b7af5206beec0957fcdb1c0a9536eac2bbddd2ee1cefbe0a1ec9a2abc3814`
  - tables: `lane_events`
  - indexes: `idx_lane_events_lane`, `idx_lane_events_created`, `idx_lane_events_kind`
- Note: v1-v11 manifest does not carry incremental verifier requirement lists; their full SQL remains in the frozen legacy registry and checksums are pinned by `TestLegacyMigrationChecksumsFrozen`.

Timestamp migrations (derived versions from identity order):

- v14 [timestamp] `20261221214736_pipeline_tables` name `pipeline_tables` checksum `bb5dae68add68520c8661d041431455e023b4aeb91cf2d9a6721f3f85e7bde08`
  - tables: `changes`, `trains`, `pipeline_events`
  - indexes: `idx_changes_lane`, `idx_changes_state_updated`, `idx_changes_repo_branch`, `idx_trains_change`, `idx_trains_state_updated`, `idx_trains_lane`, `idx_pipeline_events_change`, `idx_pipeline_events_train`, `idx_pipeline_events_lane`, `idx_pipeline_events_kind_created`
- v15 [timestamp] `20261222000000_trunk_queue_gate` name `trunk_queue_gate` checksum `fbd945e7204ee984d4b464c082285ff4351d85eb3e9582d11a7148b6c1eecb64`
  - tables: `gate_runs`, `branch_refs`
  - indexes: `idx_gate_runs_tree`, `idx_gate_runs_train`, `idx_gate_runs_verdict`, `idx_branch_refs_lock`, `idx_branch_refs_repo_updated`
- v16 [timestamp] `20261222065500_docs_channel` name `docs_channel` checksum `ef95a47a249c6a1fbeb9ad57b73c4e6aee5c6629cb69589f0a2edccc8eb42e5f`
  - tables: `docs_numbers`, `docs_index_state`
  - indexes: `idx_docs_numbers_path`, `idx_docs_index_state_generated`
- v17 [timestamp] `20261222071242_branch_events_sla` name `branch_events_sla` checksum `dcff7c52071904af3ce3008e81f84b45eb805544ccdba845379c5c42fd3973b3`
  - tables: `branch_events`, `branch_sla_metrics`
  - indexes: `idx_branch_events_repo_branch_at`, `idx_branch_events_kind_at`, `idx_branch_events_at`, `idx_branch_sla_metrics_repo_branch`, `idx_branch_sla_metrics_state`, `idx_branch_sla_metrics_computed`
- v18 [timestamp] `20261222072121_train_changes` name `train_changes` checksum `b212aeb7db022315f37c8b836de1c13b434482b23da63ce19e61d5db30918b85`
  - tables: `train_changes`
  - indexes: `idx_train_changes_change`, `idx_train_changes_lane`, `idx_train_changes_updated`

## Acceptance evidence (raw rc)

### Build / vet (full tree)

```bash
GOPROXY=off go build ./...; echo BUILD_ALL_RC=$?
GOPROXY=off go vet ./...; echo VET_ALL_RC=$?
```

Raw: `BUILD_ALL_RC=0`, `VET_ALL_RC=0` (no error output).

### Relevant tests

```bash
GOPROXY=off go test ./internal/bridgedb -count=1
GOPROXY=off go test ./cmd/bridge-schema -count=1
```

Raw: `ok github.com/stickland1101/bridge/internal/bridgedb 103.743s`; `? github.com/stickland1101/bridge/cmd/bridge-schema [no test files]`. (`cmd/bridge` package was not changed; full-tree build compiled it and real CLI smoke exercised it. A combined run including `./cmd/bridge` exceeded the 300s shell timeout after bridgedb passed, so no `cmd/bridge` full-test PASS is claimed.)

Targeted green after fix: `TARGETED_GREEN_RC=0` for the new fail-first tests plus `TestSchemaV13FreshAndV12Upgrade`, `TestSchemaManifestRegistersV14Layer`, `TestSchemaVerifyScriptDerivesLayerAssertionsF1PullForward`, `TestSchemaV13NewerSchemaDegradesReadOnly`.

### Real modified-module smoke (built binaries, real start/invocation)

Built `$TMP/smoke/bridge` and `$TMP/smoke/bridge-schema`; ran on fresh DB plus dropped-table negative DB:

```text
MANIFEST_RC=0
MIGRATE_RC=0
HEALTH_RC=0
REPLAY_RC=0
BROKEN_HEALTH_RC=1
BROKEN_MIGRATE_RC=1
SMOKE_ASSERT_RC=0
```

Raw output excerpts:

```json
{"health":{"status":"ok","schema_version":18,"binary_schema_version":18,"role":"db-cli"},"ok":true}
{"applied":18,"binary_schema_version":18,"ok":true,"run":1,"schema_version":18,"status":"ok"}
{"applied":18,"binary_schema_version":18,"ok":true,"run":2,"schema_version":18,"status":"ok"}
{"error":"bridgedb: applied schema is incomplete: version 14 (20261221214736_pipeline_tables) missing table changes","ok":false,"path":".../broken.db"}
```

Manifest summary raw: `current_version=18 legacy_high_water=13 migrations=18`; fresh ledger `rows=18 max=18`, last 5 rows `[(14,'20261221214736_pipeline_tables'),(15,'20261222000000_trunk_queue_gate'),(16,'20261222065500_docs_channel'),(17,'20261222071242_branch_events_sla'),(18,'20261222072121_train_changes')]`.

### Existing schema rollback/upgrade script (unchanged 7983 surface)

```bash
GOPROXY=off SCHEMA_V12_WORK=$TMP/verify-full bash scripts/verify-schema-v12-rollback-20261221.sh
```

Raw: `VERIFY_SCRIPT_RC=0`, `SUMMARY pass=15 fail=0 unknown=0`.
Includes `PASS derive_current_schema: CURRENT_SCHEMA=18 ... migrated DB max=18`, `PASS coldstart_empty_db`, v11/v12 upgrades, snapshot restore, downgrade/reapply, old-binary schema_newer, bad-corrupt/half/checksum cases, real consumer smoke.

Fresh manifest identity/version projection also matches the fresh executor ledger row-for-row (legacy rows by name, timestamp rows by full identity), so pending 7983 identity cross-check assertions remain compatible.

## New issues / handoff

- `executor-executor.md`, `PLAN.md`, 7774 audit, and 7866 mapping remain missing/UNKNOWN; do not treat as PASS. Resolve mapping in the next merge batch.
- `cmd/bridge` full package tests were not completed within the 300s shell timeout in this lane; rerun with a longer window in merge batch if required. All modified-module tests, full build/vet, script matrix, and real CLI smoke passed.
- Fresh DB compatibility versions changed for trunk/docs/branch/train to registry chronological order (trunk 15, docs 16, branch 17, train 18); old beta DBs retain 14/15 rows and are healed by applied identity. Merge batch should keep this derived order as the single source.
