# 8247 / audit 8257: session-git next slice, R2

- repo: `bridge`
- base: `origin/beta` = `75851e64d0c2c4c0a8015aa98f4d10b7d0659c1d`
- branch: `fix/session-git-fix-r2-1233-20261223`
- checkpoint head: `e2e2cdfb` (final head is pushed after this report)
- marker: `SESSION-GIT-FIX-R2-1233-DONE`
- production apply: **UNKNOWN** - not requested, not enabled, no apply round
  outside the isolated test trees.

## Gate0

`/work/bridge` exists on the execution host and `df -h /work` reports
`overlay 108G ... 106G available` (well above 20G). The control-plane
workspace reports `control_host=hcss-ecs-47d5`. All work happened in the
isolated worktree `/work/wt-disk-session-git-d7b9875b` (random suffix), with
session-specific temp dirs. No production writes.

## Dedupe with disk-session-git-prune-0903

`origin/beta` already contains `d49e525b` ("fix(retention): prune source-gone
session-git history safely") from `disk-session-git-prune-0903`, with the same
policy keys (`source_gone_after_hours`, `source_gone_keep_per_session`,
`session_max_age_hours`), the same 4-file surface, and its own
`deploy/test_session_git_prune_acceptance.py` plus Makefile wiring.

Resolution: rebased onto `origin/beta`; kept beta's implementation and test as
the only surface; extended that test with the missing cases; deleted the
duplicate `deploy/test_session_git_next_acceptance.py` and its
`test-session-git-next` Makefile target. Policy keys are unchanged and now have
one normalizer (`_session_git_limits`) for defaults and types.

## Fail-first evidence

The extended acceptance was run against `origin/beta`'s
`deploy/disk-retention.py` (a temp copy of `deploy/`, no worktree changes):

```
cd <tmp>/deploy && python3 test_session_git_prune_acceptance.py
rc=1  Ran 6 tests  FAILED (failures=4)
```

Four failures, exactly the audited cases:

- `test_expired_session_keeps_newest_recovery_point`: the newest snapshot of
  a 960h-idle session was a `reclaim-session-git` candidate.
- `test_missing_or_malformed_head_is_never_pruned`: rows with `head=""` and
  `head="not-a-sha"` were reclaimed as `settled-source-gone`.
- `test_production_shape_prunes_without_losing_recovery_point`:
  `summary.session_git == {}` (no machine-readable counters).
- `test_size_gate_keeps_newest_and_honors_history_budget`:
  `protected_files is None` (counters absent).

After the fix the same command is green: `rc=0`, `Ran 6 tests ... OK`.

## Fix

`deploy/disk-retention.py`:

- `_snapshot_age_hours`: conservative age = min(file-mtime age, snapshot
  `at` age), so a new `at` cannot be bypassed by an old mtime or vice versa.
- `_snapshot_repo_problem`: rejects malformed repo rows, repo-level dirty,
  missing/invalid path, and missing/malformed/ non-hex head.
- `_snapshot_source_gone`: only true when every repo path is absent **and**
  every row is clean with a well-formed head.
- `_classify_session_git_doc/_file`: use the problem check and the
  conservative age; source-gone grace still applies.
- `_plan_session_git`: an expired session now protects its newest recovery
  point (`keep-newest-expired-session`); source-gone precedence is explicit;
  `keep_per_session=0` cannot drop the newest snapshot; root-latest entries
  that are newer than history (or orphans) are kept as recovery points.
- `_session_git_limits`: single source for every session-git key/default;
  planner, classifier config and the `retention.session_git` block all read
  through it.
- `summary.session_git` counters: files/bytes, protected, candidate,
  deferred, source-gone (and source-gone candidates), skip reasons.

`deploy/test_session_git_prune_acceptance.py`: added fixtures/assertions for
missing/malformed head, repo-level dirty, expired-session newest recovery
point, cold-start counters, size budget, and escape zero-write. Existing
production-shape, dry-run, apply-inventory and idempotence checks kept.

`deploy/disk-retention-policy.json` and `docs/disk-retention.md`: text updated
to state that expiry never deletes the newest recovery point and that bad
head/dirty rows are uncertain.

## Smoke (real commands)

| command | rc | key output |
|---|---|---|
| `python3 deploy/test_session_git_prune_acceptance.py` | 0 | `Ran 6 tests ... OK` |
| `make test-disk-retention` | 0 | `Ran 23 tests ... OK` + `Ran 6 tests ... OK` |
| `python3 deploy/test_disk_retention_wiring.py` | 0 | `Ran 4 tests ... OK` |
| `python3 deploy/test_disk_retention_apply_gate.py` | 0 | `Ran 5 tests ... OK` |
| `python3 deploy/test_disk_retention_apply_r2.py` | 0 | `Ran 6 tests ... OK` |
| `python3 deploy/test_disk_retention_enable_r2.py` | 0 | `Ran 5 tests ... OK` |
| `python3 deploy/test_retention_apply_prod.py` | 0 | `Ran 8 tests ... OK` |
| `python3 -m json.tool deploy/disk-retention-policy.json` | 0 | valid JSON |
| red run against beta `disk-retention.py` | 1 | `FAILED (failures=4)` as above |

No production command was executed; the apply/enable tests use isolated temp
trees and the explicit acknowledgement gate.

## Registration surface

- `deploy/disk-retention-policy.json`: existing `session_git` keys
  (`keep_per_session`, `history_max_bytes`, `settled_after_hours`,
  `latest_max_age_hours`, `source_gone_after_hours`,
  `source_gone_keep_per_session`, `session_max_age_hours`,
  `integration_refs`); no new key, no schema change.
- `Makefile`: `test-disk-retention` already runs the single canonical
  `deploy/test_session_git_prune_acceptance.py`; the duplicate
  `test-session-git-next` target was removed.
- `docs/disk-retention.md`: policy table, snapshot lifecycle, reclaim
  estimate and acceptance description.
- `deploy/disk-retention.py`: no new CLI flag, service, cron entry, or
  production apply path. `reports/` contains this settlement only.

## Full process

1. Verified Gate0 (`/work`, `df`, control host) and the broker `origin`
   with the injected `insteadOf` rewrite; no anonymous GitHub clone.
2. Fetched `origin/beta` (`75851e64`), audited the old fix branch head
   `1f9fb26`, found the duplicate policy/test surface from
   `disk-session-git-prune-0903`.
3. Created a unique isolated worktree and session-specific `/tmp` dirs;
   rebased onto `origin/beta`; kept beta on every conflict.
4. Added the fail-first fixtures to beta's acceptance test; confirmed the four
   red failures.
5. Fixed the classifier, age, expiry/recovery-point, policy normalizer and
   summary counters; re-ran to green.
6. Removed the duplicate test/target; updated policy text and docs.
7. Ran the full retention, wiring, gate, apply-R2, enable-R2 and prod-wrapper
   suites; pushed the checkpoint branch.
8. Wrote this settlement and pushed the final head.

## New issues

None found. Production enablement remains UNKNOWN/not enabled, as required;
the existing `retention_exit` policy date is unchanged.
