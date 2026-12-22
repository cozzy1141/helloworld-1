# channel-health probe ticker → DB + keeper shadow consumption

- marker: `CHANNEL-HEALTH-PROBE-TICKER-DONE`
- branch: `fix/channel-health-probe-ticker-20261223`
- base: `main` @ `12e8121` (Merge PR #67)
- checkpoint head: `61d3194` (pushed; final report head is the ls-remote value at close)
- isolation: `/work/bridge-chticker` (unique suffix lane dir; no shared checkout writes)
- status: 已结算待合（未合入 main/beta）

## 1. Gate0

- lease host: hcss-ecs-47d5 control plane; executor host reported by `hostname` is a 12-hex name, not accepted alone as sandbox proof.
- `/work/bridge` is a git repo; `origin` points at the `code.stickland.top` capability broker and `url.*.insteadOf` rewrites GitHub/CNB to the broker. No anonymous github.com access.
- `df /work` free ≥ 20G → continue.
- Only this fix branch is pushed. main/beta are untouched; no branch was deleted.

## 2. Fail-first fixtures

Written before implementation in `internal/channelhealth/ticker_test.go`; the pre-implementation run failed to build with
`undefined: RunProbeTick` / `undefined: TickerOptions` (test package build failure, rc=1).

1. `TestProbeTickFailFirst401And402SingleConfirmation`
   - 401 (API key disabled) and 402 (payment required) each open the breaker after **one** confirmation.
   - asserts persisted state `open/consecutive_failures=1` and the DB result row `auth_disabled/open/1`.
2. `TestProbeTickFailFirst429And503TwoConsecutiveAndReset`
   - 429 and 503 stay closed at count=1 and open at count=2.
   - a 200 between failures clears the counter; DB row at count=2 is asserted.
3. `TestProbeTickHalfOpenSwitchBack`
   - open → cooldown elapsed → exactly one half-open probe → 200 switches back to `closed`, `observed_pass=true`, `quota=1`, failures=0.
4. `TestRunProbeTickerRecordsEachTick`
   - two bounded ticks persist two `channel_probe_ticks` rows.

## 3. Implementation

- `internal/bridgedb/migration_20261222192632_channel_probe_ticker.go` (new)
  - `channel_probe_ticks`: one row per ProbeAll pass (bounded `summary_json`, counts, mode constrained to `shadow`).
  - `channel_probe_results`: one row per channel per tick (classification, state, http status, short code, failures, observed/quota, cooldown, event path, bounded error text).
  - indexes: `idx_channel_probe_ticks_finished`, `idx_channel_probe_ticks_created`, `idx_channel_probe_results_channel`.
- `internal/bridgedb/channel_probe.go` (new)
  - `RecordChannelProbeTick`: single transaction; counts derived from result rows, not caller-supplied.
  - `ReadChannelProbeLatest`: passive `mode=ro&immutable=1`; missing DB/table/rows = `no_data`; old tick = `stale` with no counts; only fresh ticks expose counts/channels.
  - `MarshalChannelProbeSummaryJSON`: bounded warnings/errors only, never credentials or raw upstream bodies.
- `internal/channelhealth/ticker.go` (new)
  - `RunProbeTick`: one `ProbeAll` pass + one DB tick; probe errors are recorded before being returned.
  - `RunProbeTicker`: bounded `Ticks` loop or until context cancel, `Interval` between ticks.
- `cmd/bridge/channelhealth_ticker.go` (new) + `main.go` dispatch
  - `bridge channel-health-ticker [-db PATH] [-interval 1m] [-ticks N] [-tick-id ID] [-config FILE] ...`
- `internal/keepersnap/keepersnap.go`: adds `channel_probe` to the keeper snapshot by calling `bridgedb.ReadChannelProbeLatest`; read failure is an `errors` entry, never a snapshot failure.
- `internal/bridgedb/migration_ledger.go`: when a known timestamp migration is repaired out of order, prefer its registry-projected compatibility version if the slot is free, instead of always `MAX+1`. Prevents a repaired DB from reporting a schema version above the binary high-water.

## 4. Keeper shadow consumption wiring spec

Contract (implemented read side; no dispatcher/router consumption):

- Writer: `channel-health-ticker` writes append-only ticks/results. It never writes queue or model-binding tables.
- Reader: keeper calls `ReadChannelProbeLatest(db, nowMS, DefaultChannelProbeMaxAgeMS=5m)`.
- Status: `ok` only when the newest tick is within 5m; `stale` when older (counts/channels omitted); `no_data` when DB/table/rows are absent; `error` on read failure.
- Keeper only reports the view (`channel_probe` JSON). It must not claim/complete lanes, change concurrency, dispatch, or rewrite `STABLE_MODEL`.
- Rollback: dropping the keeper read returns the prior snapshot shape; the tables are additive and old binaries ignore them.
- Enforce mode is intentionally absent: the DB check only allows `mode='shadow'`.

## 5. Registration surfaces

- registry: `bridgedb` migration registry via generated `init()` + `registerTimestampMigration`; `requiredSchemaTables`/`requiredSchemaIndexes` in `schema_verify.go`.
- env: no new env var. Existing `BRIDGE_DB` / `BRIDGE_STATE_DIR` and channel `api_key_ref` env lookups are reused.
- dual-write: breaker state file remains the authoritative live write; the DB is an append-only shadow record. There is no reverse write from DB to state/queue.
- conflict surface: new files only for the channel-health core (`ticker.go`, `ticker_test.go`); existing `cmd/bridge/channelhealth.go` and existing `internal/channelhealth` implementation files are untouched. Existing-file edits are limited to `schema_verify.go`, `keepersnap.go`, `main.go`, `migration_ledger.go`, `schema_v9_test.go`. The 8073 branch is not present locally, so overlap is minimized by filename and cannot be proven byte-for-byte.
- schema: new timestamp migration `20261222192632_channel_probe_ticker`; additive tables/indexes only; compatibility version derived by the registry (19 on this base).

## 6. Tests / build / vet

Commands and results (no secrets printed):

```
go test ./internal/channelhealth ./internal/keepersnap -count=1
ok  github.com/stickland1101/bridge/internal/channelhealth  5.153s
ok  github.com/stickland1101/bridge/internal/keepersnap      1.539s

go test ./internal/bridgedb -count=1
ok  github.com/stickland1101/bridge/internal/bridgedb  86.146s

go test ./cmd/bridge -run '^$' -count=1
ok  github.com/stickland1101/bridge/cmd/bridge  0.060s [no tests to run]

go vet ./internal/bridgedb ./internal/channelhealth ./internal/keepersnap ./cmd/bridge
rc=0

go build ./...
rc=0
```

`go test ./cmd/bridge -count=1` (full package suite) exceeded the 300s tool limit in this environment and produced no failure output; it is not claimed as passed. The package is compiled by the `-run '^$'` command above.

## 7. Smoke (real CLI, local fake upstream)

Existing v2 end-to-end smoke:

```
bash test/channel_health_smoke.sh ./bin/bridge
...
SMOKE ASSERT OK: no secret or raw body leaked; all v2 smoke checks passed
rc=0
```

New ticker → DB → keeper path (built binary, real fake HTTP upstream, real SQLite DB):

```
./bin/bridge channel-health-ticker -config cfg.json -db bridge.db -interval 1ms -ticks 2 -tick-id smoke-ok -json
curl -sf "http://127.0.0.1:$PORT/__control?key=subq&mode=payment"
./bin/bridge channel-health-ticker -config cfg.json -db bridge.db -ticks 1 -tick-id smoke-402 -json
BRIDGE_DB=bridge.db BRIDGE_STATE_DIR=... ./bin/bridge snapshot -json -transcripts ... -inbox ...
```

Observed (redacted):

```
db_ticks=3 db_result_rows=3 ticks_cli=2
rows= [('smoke-402-1','auth_disabled','open',1), ('smoke-ok-1','ok','closed',0), ('smoke-ok-2','ok','closed',0)]
snapshot channel_probe status=ok tick=smoke-402-1 open=1 channels=[('subq','open')]
TICKER_SMOKE_OK
```

## 8. New issues

- Fixed in this lane: out-of-order migration repair could allocate a ledger version above the binary high-water (`SchemaVersion=20` vs `BinarySchemaVersion=19` on the pipeline repair fixture). Evidence: `TestTrainChangesMigrationRepairsMissingV14Table` failed before the ledger projection fix; passes after it.
- Not a product defect: the full `cmd/bridge` suite does not finish within the 300s environment limit.
- No production probe scheduler or router consumption exists yet; this lane is shadow-only by design.

## 9. Push / merge

- `fix/channel-health-probe-ticker-20261223` pushed to the broker remote; no direct main/beta push.
- Self-check at close: `git ls-remote --heads origin fix/channel-health-probe-ticker-20261223` (value recorded in the lane `done` notification).
- Merge is a separate lane/batch decision; this settlement is 已结算待合, not merged.
