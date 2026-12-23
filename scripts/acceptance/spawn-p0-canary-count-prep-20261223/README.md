# spawn P0 canary count prep (20261223)

Read-only, fail-first counter for the spawn P0 canary: the last 20 consecutive
post-deploy spawn attempts all finalized, with **zero cancelled** and **zero
missing `external_id`**, including OA-shaped paths (`artifact_failed`,
`checkout_not_ready`, `agent_probe_failed`, `artifact` exit=3 / `oa-*` backend).
A newer in-flight attempt is part of the run and breaks it; 20 older completions
cannot hide it.

## Files

- `canary_count.py` — counter CLI; exits `0` PASS, `1` FAIL, `2` UNKNOWN/setup.
- `run.sh` — thin wrapper around `canary_count.py`.

## Usage

```sh
scripts/acceptance/spawn-p0-canary-count-prep-20261223/canary_count.py \
  --since 2026-12-22T20:10:00Z \
  --tasks /home/collin/.local/state/bridge/tasks.jsonl \
  --decisions /home/collin/.local/state/bridge/dispatch-decision.log \
  [--codeg-db /home/collin/.local/share/codeg/codeg.db] \
  [--sessions /home/collin/.local/state/bridge/sessions.jsonl] \
  [--count 20] [--json]
```

`--since` is required and intentionally never guessed from deploy state (the
state file has no deploy timestamp). Inputs are opened read-only.

Sources:
- `tasks.jsonl` (streamed, only `kind=acp`): attempts (`phase=start`), terminal
  ends, external ids, error codes, OA-shaped error text.
- `dispatch-decision.log` (streamed): spawn `select` (attempt fallback when no
  start row), `fatal`/terminal `fail`, candidate failover/OA error codes.
- optional `--sessions`: read-only `sessions.jsonl` liveness evidence (`external_id`/`sid`, last `ts`). A session external id finalizes the trace (spawn established) even if tasks.jsonl has no end/migrate row yet, and recent session activity keeps a trace out of `stale_unfinished`. This closes the false positive where a long-running live spawn looks stale because tasks.jsonl only records external ids on end/migrate rows.
- optional `--codeg-db`: read-only `conversation` diagnostic (`status`,
  `external_id`, `created_at`). It is printed as `codeg_diagnostic INFO` and
  never gates: external conversation status cannot name a spawn attempt, so it
  supplies neither the sample nor a cancelled classification.

A trace is finalized only on an external id, terminal decision/error, explicit
cancellation, a zero-exit end row, or a decision-only terminal trace past
grace. A candidate-level `end` without external id (e.g. `mcp_tunnel_failed`)
followed by failover in the same trace is pending, not a missing-external
failure. The sample check requires `--count` attempts in the consecutive run,
all finalized; a codeg terminal window never substitutes for spawn attempts.

Fewer than `--count` finalized attempts in the consecutive post-deploy run,
missing/unreadable source, or zero source rows => UNKNOWN (exit 2), never a
vacuous PASS. Unfinished post-deploy traces with no activity for longer than
`--stall-seconds` (default 1800) => FAIL.

## R2 classification (20261223)

Every attempt is printed as a `LANE` line with `id/status/external` and a
`cancelled_reason`:

- `spawn_no_ext` — cancelled and no external id was ever produced (spawn-side).
- `model_429` — cancelled with an external id and 429/rate-limit evidence
  (`DS429`, `429`, `rate limit`, `too many requests`, `quota`).
- `model_error` — cancelled with an external id but no 429 evidence.

An empty settlement (no end row, no external id, no terminal decision, no
explicit cancellation) that is followed by a successful attempt in the same
`cwd` (or any later successful attempt when the source has no `cwd`) within
`--successor-window-seconds` (default 3600) is merged into that successor and
printed as `LANE_SUPERSEDED`; it is not a separate stale lane. The report also
prints the consecutive zero-cancelled `streak` and `remaining` lanes needed
for `--count`.

The source has no lane id, so successor matching is attempt-level (same cwd,
otherwise first later success). This is a bounded heuristic, not proof of
lane identity; a genuinely abandoned empty settlement with no successor still
fails `stale_unfinished`.

## Self-test

```sh
TMPDIR=/tmp/spawn-canary-test \
  scripts/acceptance/spawn-p0-canary-count-prep-20261223/canary_count.py \
  --self-test
```

Self-test invokes this same CLI as a real subprocess on fixture files for:
clean 20 with OA shapes/failover => PASS (rc 0); 5 in-flight => UNKNOWN (rc 2);
OA final missing external => FAIL (rc 1); cancelled with external => FAIL;
codeg cancelled with external is diagnostic only => PASS; live session evidence
is not stale and finalizes on external_id => UNKNOWN (not PASS); a newer pending
spawn breaks the consecutive run => UNKNOWN; an empty settlement with a
successor is merged => PASS; an empty settlement without a successor stays
stale => FAIL; cancelled without external => `spawn_no_ext`; cancelled with
external + DS429 => `model_429`; cancelled with external and no 429 =>
`model_error`; missing source => UNKNOWN (rc 2).
