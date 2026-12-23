---
kind: investigation
title: Context metering T0 and oversized-tool-result spool design (T1, not enabled)
status: active
created: 2026-12-24
updated: 2026-12-24
owners: [bridge]
tags: [context, metering, traffic, compaction]
---

# Context metering T0 / T1 design

Branch: `feat/context-metering-t0t1-20261224`. This document is measurement and
design only. T0 adds no truncation or rewriting. T1 is **not enabled**: no
spool is written, no tool result is replaced, and no reference/retrieval path is
implemented by this branch.

## 1. Scope and non-goals

In scope:

- locate where a pi lane builds and sends its context, across pi core, pi-acp
  and bridge's ACP relay;
- meter the four segment families (system prompt, task book, tool results,
  history) from real pi session JSONL;
- reconcile the observed resend multiple with the "about 40x" traffic claim;
- identify repeated tool-result hashes and what is observable about streaming
  prefix repeats;
- establish the compaction conclusion (`TRIGGERED` / `NOT_TRIGGERED` /
  `UNKNOWN`) from persisted evidence;
- land counters through the existing `metrics_samples` channel, default off;
- design (only) a spool-to-disk + stub-pointer scheme for oversized tool
  results, with a threshold derived from T0 and a shadow upper bound.

Out of scope / explicitly not done:

- lossy truncation, head/tail clipping, or deleting any transcript line;
- enabling spooling, a pointer/reference path, or automatic retrieval;
- redoing per-face relay byte metering (8450 owns that);
- duplicating route-D transcript/forward-copy truncation, dedup or breaker
  behavior (`internal/transcriptz`, `internal/sessionclient/termdisplay.go`);
- changing pi's compaction policy or its `reserveTokens`.

## 2. Where context is assembled and sent

| Layer | Location | Role |
|---|---|---|
| pi system prompt | `/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1153` | builds the system prompt at request time (tools, skills, environment) |
| pi context estimate | `.../dist/core/agent-session.js:2618` | estimates projected context tokens |
| pi compaction decision | `.../dist/core/agent-session.js:2641`, `.../dist/core/compaction/compaction.js:173-176` | `shouldCompact`: enabled and `contextTokens > contextWindow - reserveTokens` |
| pi compaction defaults | `.../dist/core/compaction/compaction.js:53-56` | defaults `reserveTokens=16384`, `keepRecentTokens=20000`; the live deployment overrides reserve |
| pi context usage | `.../dist/core/agent-session.js:3635-3662` | context occupancy from usage/projection after the latest compaction |
| pi session persistence | `.../dist/core/agent-session.js:830-847` | messages are appended to the session JSONL |
| pi-acp occupancy publish | `/work/pi-acp-pkg.cjs:14864-14869`, `:15222-15229` | converts `contextUsage` to ACP `usage_update` |
| bridge ACP request build | `internal/a2aacp/acp.go:369-370` | writes `session/prompt` |
| bridge ACP request parse | `cmd/acp-remote/main.go:1043-1065`, `:2474-2490` | parses prompt text/session id; dispatch checks |
| bridge continue prompt | `internal/sessionclient/turnretry.go:687` | builds another `session/prompt` |
| bridge session sync | `cmd/acp-remote/session_sync.go:113-124` | pulls the session file (`sessionfile.Puller`), optional zstd + transcript truncation |
| bridge transcript truncation | `internal/transcriptz/truncate.go:18-37` | route-D boundary: per-string cap, default 8 KiB when configured |
| bridge ACP updates | `internal/sessionclient/resultcap.go:312-362` | throttles `usage_update` |
| bridge tool-call display | `internal/sessionclient/termdisplay.go:23,45-49,474-480` | accumulates/streams `tool_call_update` output; display path, not model context |

Consequence: the session JSONL is the best persisted view of what the model
saw, but it is not the system prompt itself. System-prompt bytes are therefore
reported as `UNKNOWN`, never as zero. The `usage_update` path is pi's own
occupancy, not a bridge re-count.

## 3. T0 method

Tool: `bridge context-meter` (`cmd/bridge/context_meter.go`) backed by
`internal/contextmeter`. It reads a pi session JSONL read-only and reports:

- per-segment JSON block bytes and a token estimate;
- real prompt tokens from each assistant usage: `input + cacheRead +
  cacheWrite` (fallback `totalTokens - output`);
- resend multiple = sum of prompt tokens / final prompt tokens (and / max);
- tool-result SHA-256 occurrences, duplicate text bytes, and consecutive
  prefix repeats;
- compaction entries (`tokensBefore`, timestamp, request index, summary
  bytes) and a three-way conclusion.

Sample selection: all real pi session JSONL larger than 100 KiB under
`/tmp/.pi/agent/sessions/--tmp--/` at measurement time (2 files), excluding
synthetic test fixtures. Both are real lanes, one of which is the 8450
per-face lane's own session; the other is an unrelated lane. Token percentiles
use `EstimateTokens` (ASCII bytes/4 + one per non-ASCII rune) over 235 persisted
tool results.

Raw context bytes are replayed per request and are an upper bound across a
compaction (old blocks are not subtracted). The usage-based token multiple is
authoritative.

## 4. Real-sample measurements

Common inputs: `contextWindow=1000000`, `reserveTokens=868928`,
`keepRecentTokens=20000`, model `subq-savant-1.4-free` (values read from
`/tmp/.pi/agent/models.json` and `/tmp/.pi/agent/settings.json`; the settings
file has `compaction.enabled=true`). Trigger =
`1000000 - 868928 = 131072`.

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
**2,650**, max **3,086** estimated tokens; total 136,688 estimated tokens.

Three-way compaction conclusion:

- `TRIGGERED`: sample A, two persisted compaction entries, both
  `tokensBefore` (131,815 / 132,914) above the 131,072 trigger, timestamps
  `2026-12-23T15:50:30.643Z` / `2026-12-23T17:04:04.119Z`.
- `NOT_TRIGGERED`: sample B, no entry and max prompt 87,557 < 131,072.
- `UNKNOWN`: no context window/reserve supplied (the meter cannot decide), or
  max prompt ≥ trigger with no entry (compaction may be disabled or usage may
  under-report).

### Reconciliation with "about 40x"

The 40x claim is confirmed as an **order of magnitude**, not a constant:
sample B is 37.338x; sample A is 66.228x against max and 143.292x against the
post-compaction final. Sample A is larger because two compactions reset the
denominator while the numerator still counts all context resent before the
resets. Conclusion: **约 40x 量级成立** (34–143x depending on sample and
denominator). A single "40x" number should always state its denominator.

### Duplicate hashes and streaming prefixes

- Final session JSONL: 6 duplicate occurrences total (4 + 2), 182 text bytes.
  Nothing is deleted; the meter only identifies them.
- Consecutive prefix repeats in final results: **0** in both samples.
- Streaming prefix repeats: **UNKNOWN at this layer**. `tool_call_update`
  prefixes are relay/display events; the session file stores final results.
  The ACP relay's accumulation/injection is `internal/sessionclient/
  termdisplay.go` (route-D boundary) and is not reimplemented here.

## 5. T1 design: spool + stub pointer (not enabled)

### 5.1 Shape

For a single tool result whose `EstimateTokens(text)` strictly exceeds the
threshold:

1. normalize text exactly as the current context path would (no extra
   rewriting);
2. hash with SHA-256; artifact name is the hash only (no user path input);
3. if `<spool>/<sha256>.txt` exists and its size matches, reuse it
   (dedup); otherwise write `tmp` with mode 0600, fsync, rename to the final
   name, fsync the directory;
4. write a sidecar `<sha256>.json` with `{v,sha256,bytes,tokens_estimate,
   created_at,tool_call_id,session_id,redaction}` (no content, no secret);
5. replace the tool result in the model context with a short stub:

   ```text
   [bridge:tool-output-spooled id=<sha256[:12]> bytes=<n> tokens~=<n>]
   Full output: <state-dir>/context-spool/<sha256>.txt
   Use the read tool (offset/limit) if you need it.
   ```

6. keep the original transcript line untouched. The transcript remains the
   source of truth; the artifact is a cache.

The `read` tool already exists, so no new retrieval tool is needed. A missing
artifact must produce an explicit error in the stub path, never an empty
result.

### 5.2 Threshold

Chosen threshold: **8,192 estimated tokens** (the lower bound of the required
8k–16k band).

Justification from T0: p50=334, p95=1,821, p99=2,650, max=3,086. Every
persisted tool result is already below 8,192, so a threshold in the mandated
band would qualify **zero** results in these samples. The lower bound is chosen
because the distribution gives no evidence for a higher cut, and picking the
middle of the band would be arbitrary. This is a conservative, reversible
choice, not a claim that 8,192 is optimal.

Source and review trigger: T0 distribution above, from real pi session JSONL.
Re-measure when any of the following happens: p99 ≥ 4,096; any single result
> 8,192; the upstream tool-output cap changes (pi or route-D truncation); or a
new model with a different context window is used. If p99 reaches 8,192,
evaluate 16,384 instead of silently keeping the old value.

Caveat: these are **persisted** results. If an upstream layer truncates before
persistence, the true raw result may be larger and this distribution
underestimates it. That is an `UNKNOWN`, not a reason to lower the threshold.

### 5.3 Shadow upper bound at the chosen threshold

`bridge context-meter -shadow-threshold-tokens 8192` assumes every qualifying
result is spooled, replaced by a 200-byte/50-token stub in every later request
of its compaction epoch, and never read back. At 8,192: **0 qualifying
results, 0 bytes saved, resend unchanged** (63.616x / 34.394x). This is the
honest result: T1 at the mandated threshold would not help these lanes.

Sensitivity (not the chosen threshold; shows what would happen if the
distribution grew or the threshold moved):

| Threshold | A saved bytes (upper) | A resend after | B saved bytes (upper) | B resend after |
|---:|---:|---:|---:|---:|
| 1,024 | 6,161,580 | 56.470x | 2,043,959 | 28.410x |
| 2,048 | 959,017 | 62.504x | 650,064 | 32.491x |
| 2,650 | 58,805 | 63.548x | 650,064 | 32.491x |
| 4,096 | 0 | 63.616x | 0 | 34.394x |
| **8,192 (chosen)** | **0** | **63.616x** | **0** | **34.394x** |

These are upper bounds: no retrieval, no compaction keep-recent modeling, and
token estimates rather than a per-tool tokenizer. Real savings can only be
lower.

### 5.4 Lifecycle, safety and rollback

- Location: `<BRIDGE_STATE_DIR>/context-spool/` on the executor that runs pi.
  Never inside a repo or transcript directory.
- Permissions: directory 0700, files 0600. Tool output has the same
  sensitivity as the transcript; no content is logged.
- Atomicity: temp file + fsync + rename; concurrent writers with the same hash
  either reuse the completed file or rename over an identical one.
- Disk full / write error: keep the full tool result (current behavior),
  increment `write_errors`/`fallback_full`, never emit a stub for a missing
  artifact.
- Retention: age-based GC (default 14 days), only under the spool root,
  never while the owning session is live. Content-addressed names mean GC
  cannot delete a different artifact by accident.
- Cross-host resume: if a session moves hosts, the spool directory must move
  with it (or the stub is unresolvable). The transcript still has the original
  result, so rehydration is possible; the stub must say `artifact missing`
  rather than silently dropping the tool result.
- Compaction: stubs are ordinary small messages. Compaction may summarize
  them away; artifacts remain until GC. A summary that drops a stub does not
  delete the artifact.
- Flags: `context_spool.enabled=false` by default; `threshold_tokens=8192`
  is used only when enabled; `retention_days=14`. Rollback is disabling the
  flag; existing artifacts are harmless and GC-able.
- Counters (same `metrics_samples` channel, source `context-meter`):
  eligible, spooled, dedup hits, saved bytes/tokens upper, retrievals, missing
  artifact, write errors, fallback full.

### 5.5 Enablement gate (future work)

Before enabling, require fail-first tests for: threshold boundary (exactly
threshold vs +1), byte-identical transcript, stub exactness, dedup, disk-full
fallback, missing artifact, retrieval via `read`, compaction/resume, and a
shadow diff showing no lost content. This branch implements none of the
spool write path; the shadow meter is read-only.

## 6. Evidence handles

- Code: `internal/contextmeter/contextmeter.go`,
  `internal/contextmeter/contextmeter_test.go`,
  `internal/bridgedb/context_metrics.go`,
  `internal/bridgedb/context_metrics_test.go`,
  `cmd/bridge/context_meter.go`,
  `scripts/acceptance/context-metering-t0t1-20261224.sh`.
- Commands: `go test ./internal/contextmeter ./internal/bridgedb ./cmd/bridge`;
  `bridge context-meter -json -context-window 1000000 -reserve-tokens 868928
  -keep-recent-tokens 20000 -session <file>`;
  `bridge context-meter -shadow-threshold-tokens 8192 ...`.
- Reused baseline: 8450 per-face work at `c78a3453` is **not** merged into
  `beta` (`git merge-base --is-ancestor c78a3453 origin/beta` → NO). This branch
  starts from `origin/beta` `cf064d01` and reuses only the interface pattern:
  the generic `metrics_samples` table, current-state replace semantics, and a
  read-only CLI. No 8450 code was copied.
