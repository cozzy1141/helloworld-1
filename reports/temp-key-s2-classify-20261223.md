# temp-key S2 classification transfer shadow

Marker: `TEMPKEY-S2-CLASSIFY-DONE`

- Branch: `feat/temp-key-s2-classify-20261223`
- Code head: `70892e84db628b5ed21855cfdb99c95d75f03835`
- Base: `origin/beta` at lane start `8fb8562f` (beta has advanced since)
- Docs: `docs/channel-health-s2-classify-20261223.md`

## Deliverables

- `internal/channelhealth/classify.go`: `ClassifyHTTP` policy table (400/401/402/
  429/503/504), classification views for stored state and the non-penalizing
  `UsableBelowThreshold` helper.
- `internal/channelhealth/probe.go`: carries the policy on `ProbeOutcome`,
  bounded 504 retry (`doProbeRequestBounded`, 3 attempts total), 400 recorded
  without breaker increment, classification-authoritative counting.
- `internal/channelhealth/status.go`: a 400-class channel stays usable.
- `internal/channelhealth/shadow.go`: fixed TEMP_MODEL -> subq -> STABLE_MODEL
  view, pure builder, 24h-anchored cutover exit, flocked 0600 JSONL append,
  partial trailing row isolation, anchor reader.
- `cmd/bridge/channelhealth.go`: `shadow` subcommand.
- `internal/channelhealth/{classify_failfirst,shadow}_test.go`: fail-first
  fixtures and lifecycle coverage.
- `test/channel_health_shadow_smoke.sh`: real-binary startup/key-path/interface
  smoke.

## Fail-first (red before green)

Before the policy, `classify_failfirst_test.go` failed at runtime:

```
--- FAIL: TestProbeFailFirst504BoundedAnd400NotCounted/504_bounded_three_attempts_one_failure
    classify_failfirst_test.go:47: 504 must stay bounded at 3 attempts: result.requests=1 upstream=1
--- FAIL: TestProbeFailFirst504BoundedAnd400NotCounted/400_recorded_but_never_counts
    classify_failfirst_test.go:76: probe 1: 400 classification = "malformed", want bad_request
```

Before `shadow.go`, `shadow_test.go` failed to build:

```
internal/channelhealth/shadow_test.go:62:12: undefined: ShadowChainIDs
internal/channelhealth/shadow_test.go:108:7: undefined: BuildShadowDecision
internal/channelhealth/shadow_test.go:189:12: undefined: AppendShadowDecisionLog
```

After implementation:

```
$ go test ./internal/channelhealth -run TestProbeFailFirst504BoundedAnd400NotCounted -count=1
ok  github.com/stickland1101/bridge/internal/channelhealth  0.135s
$ go test ./internal/channelhealth -run TestShadow -count=1
ok  github.com/stickland1101/bridge/internal/channelhealth  0.151s
```

## Acceptance mapping

- 401/402 transfer after 1, 429/503 after 2, 504 bounded, 400 uncounted:
  `TestShadowClassificationPolicy`, `TestProbeFailFirst504BoundedAnd400NotCounted`,
  plus the pre-existing ticker fixtures for 401/402/429/503.
- Shadow exit: a fresh decision has `cutover_exit_at_ms - generated_at_ms = 24h`
  (acceptance band 12-25h), hard cap 24h, `cutover_overdue` at the exit; an old
  anchor shrinks the remaining window (`TestShadowCutoverBounded`).
- Shadow log real rows: `TestShadowDecisionLogRealRows` parses the JSONL back
  (3 members, 2 transfers, `shadow=true`, `applied=false`, mode 0600, no secret);
  concurrent appends stay intact (`TestShadowDecisionLogAppend`, 12 rows).
- PASS_TO_PASS: no explicit list was supplied; the changed package suite and the
  two channel-health smokes are the baseline and are green.
  `go test ./internal/channelhealth -count=1` -> `ok ... 6.238s`.
  A full `go test ./...` attempt was interrupted by a session gateway error, not
  by a test failure; it has not been completed.

## Smoke (real binary, exact commands)

Built with `go build -o /tmp/s2-classify-f64a3e0f/bridge-smoke ./cmd/bridge`
(rc 0), then:

```
$ bash test/channel_health_shadow_smoke.sh /tmp/s2-classify-f64a3e0f/bridge-smoke
PASS channel_health_shadow_smoke members=3 transfers=2 rows=2 exit_delta_h=24.0
PASS channel_health_shadow_log_mode=600 path=.../shadow/decisions.jsonl
rc=0

$ bash test/channel_health_smoke.sh /tmp/s2-classify-f64a3e0f/bridge-smoke
=== 10. no secret/raw response body in outputs, state, events, or configs ===
SMOKE ASSERT OK: no secret or raw body leaked; all v2 smoke checks passed
rc=0
```

The shadow smoke starts the real binary in a fresh temp dir, loads a real config,
resolves the `$SMOKE_SHADOW_KEY` key path, proves the unresolved-key path
(`binding_unresolved`), exercises missing state, writes two JSONL rows, checks the
24h exit, the 48h clamp and mode 0600. Unit/build alone is not the smoke.

Whole tree: `go build ./...` rc 0, `go vet ./...` rc 0.

## Registration surfaces

- registry: none. The shadow log is a CLI-scoped observational JSONL with a hard
  24h exit, not a daemon or persistent service; `docs/lifecycle-registry.md` is
  not touched.
- env: none. New knobs are CLI flags (`-log`, `-shadow-max`, `-kind`, `-state`,
  `-config`), no `BRIDGE_*` variable.
- schema: one additive state-JSON enum value, `ClassBadRequest = "bad_request"`.
  No field, version or migration change.
- interface: new `bridge channel-health shadow` subcommand.

## Overlap / conflict surface with in-flight branches

- `fix/api-errclass-extract-20261223` (`f0e8dba3`): `internal/channelhealth/types.go`,
  `probe.go` (+ config/decide/laneqsink). Both add `ClassBadRequest`; on merge keep
  one declaration. The errclass extraction and this policy should be reconciled in
  `probe.go`.
- `fix/temp-key-s1-pool-20261223` (`090976dc`): `probe.go` and state schema.
- `fix/temp-key-s2-classify-shadow-20261223` (`633d187e`): the earlier S2 shadow,
  `cmd/bridge/channelhealth.go`, shadow semantics and its
  `docs/channel-health-shadow-20261223.md` (this lane uses a distinct doc path).
- S3 branches (`355bae5a`, `e7aaaae8`, `a936b3ab`, `e6654f0b`, `abe1d5ce`) touch
  `tempkeygate` / `dash`; no file overlap with this lane.

## Full-process lifecycle checklist

Resources: state JSON (read), shadow JSONL (append), adjacent `.lock` (flock),
CLI process.

- not exists: smoke runs with a missing state file; log is created; anchor 0.
- empty: `TestShadowLogLifecycleEdges/empty_log` (anchor 0, one valid row).
- old: old anchor shrinks the window and sets overdue (`TestShadowCutoverBounded`).
- half-done: a partial trailing line is isolated before append
  (`TestShadowLogLifecycleEdges/half_written_trailing_line`).
- broken: a corrupt first row makes the anchor reader return 0 (fresh anchor);
  append still writes a valid isolated row.
- permission error: `TestShadowLogLifecycleEdges/permission_denied` (read-only dir
  returns an error, the CLI exits 1).
- disk full: not simulated. The append has no fallback and returns the write
  error, so the decision is never silently dropped; there is no partial state
  mutation beyond an appended line.
- concurrent start: `TestShadowDecisionLogAppend` (4 writers x 3 rows = 12 rows,
  flock keeps every line valid) and two sequential smoke appends.
- cold-start canary: the shadow smoke starts the real binary in an empty temp
  directory with a fresh config/state/log (applicable and covered).

## New issues

1. `LoadConfig` leaks channel fields positionally. `cfg := DefaultConfig()` is
   followed by `json.Unmarshal(raw, &cfg)`; because the decoder reuses the
   existing channels slice elements, omitted JSON fields inherit the default at
   the same index. Observed in the smoke when config order was TEMP/subq/STABLE:
   `STABLE_MODEL placeholder=true` and `TEMP_MODEL paid=true`. The smoke keeps the
   default channel order as a workaround. Not fixed here (outside lane scope);
   a fix should unmarshal channels into a fresh slice.
2. Environment: no direct GitHub credentials and a global
   `url.<broker>.insteadOf https://github.com/` rewrite. The isolated /tmp clone
   was therefore fetched through the broker once; the repo's configured
   `origin` is the direct GitHub URL with the broker as pushurl, and no broker
   origin is configured. Session /tmp worktrees were lost twice to gateway
   migrations; work was recovered from the pushed branch.
3. The broker push returned a transient `502`; the same push succeeded on retry.
