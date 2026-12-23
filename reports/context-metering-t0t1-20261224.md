# Context metering T0 / T1-design settlement

- Lane: context metering T0/T1 (traffic-reduction route 6)
- Branch: `feat/context-metering-t0t1-20261224`
- Base: `origin/beta` `cf064d01` at branch creation. `origin/beta` later advanced
  to `f755576d`; `cf064d01` is still an ancestor, so this branch was not rebased.
- Implementation checkpoint head: `dff624fde8328a4ec6ff69cb26e522145db3c31e`
  (verified on origin before this report commit; the report commit follows and
  the final branch head is re-checked with `ls-remote` after push).
- Worktree: `/tmp/context-metering-20261224/bridge` (isolated). The shared
  `/work/bridge` checkout was not modified.
- Marker: `CONTEXT-METERING-T0T1-DONE`

## 0. Gate0

| Check | Result |
|---|---|
| hostname | `5a27d0ac3994` |
| pwd (gate) | `/work/bridge` |
| `/work` | present |
| `/work/bridge/.git` | directory present |
| credential helper | configured (presence checked; value not echoed) |
| isolated work | `/tmp/context-metering-20261224/` |
| shared checkout | untouched; no writes, no commits |
| `main` / `beta` push | none |

Fetch is the GitHub remote; push uses the broker URL. Neither URL is repeated
here with any credential material.

## 1. 8450 reuse baseline

8450 per-face work is **not merged** into beta:

```text
8450 ancestor of origin/beta: NO
```

Command: `git merge-base --is-ancestor c78a3453 origin/beta` (nonzero → NO).

- 8450 checkpoint: `c78a3453` on `feat/per-face-bytes-r2-20261223`.
- This branch starts from `origin/beta` `cf064d01`, the same baseline inspected
  for 8450, and does **not** cherry-pick 8450 code.
- Reuse method: **interface alignment**. The same generic `metrics_samples`
  table is used, with current-state replace-by-key semantics and a read-only
  CLI query. Per-face wire metering is not redone.
- 8450's report is at
  `/work/bridge-wt-per-face-bytes-r2-20261223T165002-4225/reports/per-face-bytes-r2-20261223.md`
  (outside this worktree).

## 2. Route-D boundary

`fix/tunnel-tool-truncate-r2-20261223` settled transcript/forward-copy
truncation, same-content references, the bounded injection/breaker, and
counters (report `reports/tool-result-truncate-dedup-r2-20261223.md` at
`5a719535`, marker `TOOL-RESULT-TRUNCATE-DEDUP-R2-DONE`). This lane meters only
the copy entering **model context** and does not reimplement that path.

## 3. Where context is assembled / sent

| Layer | Location | Role |
|---|---|---|
| pi system prompt | `pi-coding-agent/dist/core/agent-session.js:1153` | built at request time |
| pi context estimate | `.../agent-session.js:2618` | projected context tokens |
| pi compaction decision | `.../agent-session.js:2641`; `compaction/compaction.js:173-176` | `contextTokens > contextWindow - reserveTokens` |
| pi compaction defaults | `compaction/compaction.js:53-56` | defaults; live reserve is overridden |
| pi context usage | `.../agent-session.js:3635-3662` | occupancy after latest compaction |
| pi session persistence | `.../agent-session.js:830-847` | append messages to JSONL |
| pi-acp occupancy | `/work/pi-acp-pkg.cjs:14864-14869`, `:15222-15229` | publish `usage_update` |
| bridge ACP request | `internal/a2aacp/acp.go:369-370` | build `session/prompt` |
| bridge ACP parse | `cmd/acp-remote/main.go:1043-1065`, `:2474-2490` | prompt text / session id |
| bridge continue | `internal/sessionclient/turnretry.go:687` | another `session/prompt` |
| bridge sync | `cmd/acp-remote/session_sync.go:113-124` | pull session; optional zstd + truncation |
| bridge truncation | `internal/transcriptz/truncate.go:18-37` | route-D boundary |
| bridge ACP updates | `internal/sessionclient/resultcap.go:312-362` | throttle `usage_update` |
| bridge tool display | `internal/sessionclient/termdisplay.go:23,45-49,474-480` | stream `tool_call_update` (display, not model context) |

Consequence: the session JSONL is the best persisted view of model context,
but it does not contain the request-time system prompt. System bytes are
reported as `UNKNOWN`, never zero.

## 4. T0 method and samples

Tool: `bridge context-meter`, backed by `internal/contextmeter` (read-only).
It parses each pi session JSONL, counts JSON block bytes per segment, reads
real prompt tokens as `input + cacheRead + cacheWrite` (fallback
`totalTokens - output`), hashes tool-result text with SHA-256, and classifies
compaction entries.

Sample selection: all real pi session JSONL > 100 KiB under
`/tmp/.pi/agent/sessions/--tmp--/` at measurement time (2 files), excluding
synthetic fixtures. Token percentiles use `EstimateTokens` over 235 persisted
tool results.

Common inputs: `contextWindow=1000000`, `reserveTokens=868928`,
`keepRecentTokens=20000`, model `subq-savant-1.4-free`, from
`/tmp/.pi/agent/models.json` and `/tmp/.pi/agent/settings.json`
(`compaction.enabled=true`). Trigger = `1000000 - 868928 = 131072`.
`keepRecentTokens` is the post-trigger cut point, not the trigger.

Raw byte resend is an upper bound across compactions (old blocks are not
subtracted); the usage-based token multiple is authoritative.

## 5. Real-sample measurements

| Metric | Sample A `01a2a390…` | Sample B `01a2a39e…` |
|---|---:|---:|
| session file bytes | 1,001,196 | 421,468 |
| lines / messages / requests | 287 / 281 / 114 | 152 / 148 / 72 |
| system segment | 4 B, **UNKNOWN** | 4 B, **UNKNOWN** |
| task book | 1,980 B | 1,884 B |
| user follow-up | 3,533 B | 3,437 B |
| tool results | 444,840 B | 124,535 B |
| assistant text | 1,704 B | 9,158 B |
| assistant thinking | 265,508 B | 170,260 B |
| assistant tool calls | 123,655 B | 32,253 B |
| compaction summaries | 20,975 B | 0 B |
| segment total | 862,199 B | 341,531 B |
| prompt tokens sum | 8,563,249 | 3,269,232 |
| final / max prompt tokens | 59,761 / 129,299 | 87,557 / 87,557 |
| resend `sum/final` | **143.292x** | **37.338x** |
| resend `sum/max` | **66.228x** | **37.338x** |
| raw-byte resend upper bound | 63.616x | 34.394x |
| tool results / unique hashes | 163 / 159 | 72 / 70 |
| duplicate occurrences / text bytes | 4 / 44 B (0.0106%) | 2 / 138 B (0.118%) |
| consecutive prefix pairs / bytes | 0 / 0 | 0 / 0 |
| compaction events | 2 | 0 |
| `tokensBefore` | 131,815; 132,914 | — |
| compaction conclusion | **TRIGGERED** | **NOT_TRIGGERED** |
| distance to trigger | 0 (already triggered) | 43,515 tokens |
| shadow saved bytes at 8192 | 0 | 0 |

Tool-result size distribution (all 235): p50 **334**, p95 **1,821**, p99
**2,650**, max **3,086** estimated tokens; 136,688 estimated tokens total.

### Compaction: three-way conclusion

- `TRIGGERED`: sample A. Two persisted entries, `tokensBefore` 131,815 and
  132,914, both above 131,072; timestamps `2026-12-23T15:50:30.643Z` and
  `2026-12-23T17:04:04.119Z`.
- `NOT_TRIGGERED`: sample B. No entry; max prompt 87,557 < 131,072.
- `UNKNOWN`: no context window/reserve supplied, or max prompt ≥ trigger with
  no entry (compaction may be disabled or usage may under-report).

### Resend multiple vs the "about 40x" claim

**The 40x order of magnitude is confirmed**, but it is not a constant:
sample B is 37.338x; sample A is 66.228x against max and 143.292x against the
post-compaction final. Sample A is larger because two compactions reset the
denominator while the numerator still counts context resent before the
resets. Always state the denominator.

### Duplicate hashes and streaming prefixes

- Final JSONL: 6 duplicate occurrences total (4 + 2), 182 text bytes. Nothing
  is deleted; hashes are identification only.
- Consecutive prefix repeats in final results: **0** in both samples.
- Streaming prefix repeats: **UNKNOWN at this layer**. `tool_call_update`
  prefixes are relay/display events; the session file stores final results.
  Their accumulation/injection lives in
  `internal/sessionclient/termdisplay.go` (route-D boundary).

## 6. T0 landing (default off / shadow only)

- `internal/contextmeter/contextmeter.go` + test: read-only measurement.
  `Options{}` is disabled and returns an empty report without reading input.
- `internal/bridgedb/context_metrics.go` + test: `metrics_samples` rows with
  source `context-meter`, replace-by-key in one transaction, read-only query.
  No schema or table added.
- `cmd/bridge/context_meter.go`: opt-in CLI. `-write` is required to store
  samples; `-read` never creates a database.
- No call site in serve/relay/session/ACP was changed, so there is no wire
  change. The transcript file is byte-identical after a run (asserted by the
  acceptance script).
- T1 shadow is off unless `-shadow-threshold-tokens` is explicitly passed; it
  writes no spool and replaces nothing.

## 7. T1 design (not enabled)

Full design: `docs/investigations/2026-12-24-context-metering-t0-t1.md`.

Summary: for a single tool result above the threshold, normalize → SHA-256 →
content-addressed artifact `<state>/context-spool/<sha>.txt` (0600, atomic
rename, fsync) + metadata sidecar → short stub pointer in context. The model
retrieves with the existing `read` tool. The transcript line is never
rewritten; the artifact is a cache. Disk-full keeps the full result and counts
a fallback. Missing artifacts are explicit errors, never empty results.
Retention is age-based; cross-host resume requires moving the spool or
rehydrating from the transcript. Flag default false; rollback is disabling it.

Threshold: **8,192 estimated tokens**, the lower bound of the required
8k–16k band. T0 p50/p95/p99 = 334/1,821/2,650, max 3,086, so this threshold
qualifies zero results today. Review trigger: p99 ≥ 4,096, any result > 8,192,
or an upstream cap change; if p99 reaches 8,192, evaluate 16,384.

Shadow upper bound at 8,192: **0 qualifying results, 0 bytes saved, resend
unchanged** (63.616x / 34.394x). Honest conclusion: T1 at this threshold does
not help these samples; it is designed for a future heavier distribution.

Sensitivity (not the chosen threshold):

| Threshold | A saved bytes (upper) | A resend after | B saved bytes (upper) | B resend after |
|---:|---:|---:|---:|---:|
| 1,024 | 6,161,580 | 56.470x | 2,043,959 | 28.410x |
| 2,048 | 959,017 | 62.504x | 650,064 | 32.491x |
| 2,650 | 58,805 | 63.548x | 650,064 | 32.491x |
| 4,096 | 0 | 63.616x | 0 | 34.394x |
| **8,192 (chosen)** | **0** | **63.616x** | **0** | **34.394x** |

These are upper bounds: no retrieval, no keep-recent modeling, and estimated
rather than per-tool token counts.

## 8. Verification

Fail-first, before implementation:

```text
$ go test ./internal/contextmeter
github.com/stickland1101/bridge/internal/contextmeter: no non-test Go files
FAIL

$ go test ./internal/bridgedb -run TestContextMetrics
undefined: ContextMetric
s.ReplaceContextMetrics undefined
s.ContextMetrics undefined
FAIL
```

After implementation:

```text
$ go test ./internal/contextmeter ./internal/bridgedb ./cmd/bridge -count=1
ok  github.com/stickland1101/bridge/internal/contextmeter  0.005s
ok  github.com/stickland1101/bridge/internal/bridgedb      15.698s
ok  github.com/stickland1101/bridge/cmd/bridge             62.506s

$ go vet ./internal/contextmeter ./internal/bridgedb ./cmd/bridge
rc=0

$ ./scripts/acceptance/context-metering-t0t1-20261224.sh
T0 report assertions: PASS
T1 shadow-only assertions: PASS
metrics_samples round-trip: PASS (15 rows)
CONTEXT-METERING-T0T1-ACCEPTANCE-PASS
```

The acceptance script asserts: input transcript SHA unchanged; system unknown
when not persisted; four segment families; real-usage resend 1.5x on the
fixture; duplicate hash counted but not removed; compaction `TRIGGERED` at the
declared trigger; shadow writes nothing; DB replace-by-key; read of a missing
DB creates no file.

## 9. Push / branch head

Only this branch is pushed. `main` and `beta` were not pushed.

Checkpoint verification before the report commit:

```text
dff624fde8328a4ec6ff69cb26e522145db3c31e  refs/heads/feat/context-metering-t0t1-20261224
```

The report commit follows that checkpoint; the final branch head is checked
again with `git ls-remote origin refs/heads/feat/context-metering-t0t1-20261224`
after push. No merge, no deploy.

## 10. Open / UNKNOWN

- System prompt bytes: `UNKNOWN` at the session layer (request-time construction).
- Streaming prefix repeats: `UNKNOWN` in final JSONL; observable only on the
  ACP relay/display path owned by route D.
- T1 benefit at the mandated threshold: zero on current samples; needs a
  future distribution (or a lower threshold outside the mandated band).
- `lane_notify` start: the tool was not available in this harness. A `done`
  backfill uses `deploy/lane_inbox.py` after the branch push if the inbox tool
  remains unavailable.

CONTEXT-METERING-T0T1-DONE
