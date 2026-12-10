# colab-lab merge lane: ms-tunnel-selfheal (2026-12-10)

Remote (plaintext, never inferred from lease files):
https://github.com/stickland1101/colab-lab.git
Premise main (Gate0 recheck): `865092a87d2d96e09ad69dc87296453349b9c4ef`
Candidate: `fix/ms-tunnel-selfheal-20261210` @ `b4d9c29318561e3bd298cec8c44084c30bebe610`
Step6 verify: `verify/ms-tunnel-selfheal-step6-20261210` @ `910e83b4a17ce2e0fab2e144a2b6308bba9e93ad`
Merge branch: `merge/ms-tunnel-selfheal-20261210`
Scope: sole colab main writer. No deploy, no spec edit, no controller change,
no local Docker packaging. Report lands via pi-remote landing point only.

## Segment 0: Gate0 (self-proof before any code action)

- `mkdir -p ~/.config/git`
- `cp /work/credstage/git-credentials ~/.config/git/credentials` (source path
  only; content never printed, never written to report or git)
- `chmod 600 ~/.config/git/credentials` -> `-rw-------`, 127 bytes
- `git config --global credential.helper "store --file=$HOME/.config/git/credentials"`
- `git ls-remote https://github.com/stickland1101/colab-lab.git` -> rc=0

Gate0 ls-remote head checks:
- HEAD = `865092a87d2d96e09ad69dc87296453349b9c4ef`
- refs/heads/main = `865092a87d2d96e09ad69dc87296453349b9c4ef` (== premise;
  main did not advance, so no BLOCKED condition)
- refs/heads/fix/ms-tunnel-selfheal-20261210 = `b4d9c29318561e3bd298cec8c44084c30bebe610`
- refs/heads/verify/ms-tunnel-selfheal-step6-20261210 = `910e83b4a17ce2e0fab2e144a2b6308bba9e93ad`

Fresh clone of remote -> detached-checkout verified at premise main
`865092a8...`; merge branch created from that exact head. Skeleton commit
(this segment) pushed before construction.

Plan (segments pushed one at a time, each <=40 lines):
- S1 M1: merge-tree precheck + real merge of candidate into premise main.
- S2 M2a: detached bilateral full suites (premise main vs merge tree), rc + symdiff.
- S3 M2b: red-item classification + same-blob flake falsification + directed test.
- S4 M3: FF main push + ls-remote recheck + marker MS-TUNNEL-SELFHEAL-MERGE-DONE.

## Segment 1: M1 merge of candidate into premise main

Precheck `git merge-tree --write-tree 865092a8... b4d9c29...`:
- rc=0, stderr_bytes=0
- tree=`c05f9cb4e56bc988acd7780cd362968df59ad9ce` (== step6 V4 expected, no conflict)

Real merge on branch `merge/ms-tunnel-selfheal-20261210`:
- `git merge --no-edit b4d9c293...` -> rc=0, "Merge made by the 'ort' strategy"
- merge commit `2ab7928fe02c0d076e07fb8dbbbb4d6569de9298`
- HEAD tree `2277ad8e...`; vs merge-tree tree `c05f9cb4...` the only difference is
  the added `reports/ms-tunnel-selfheal-merge-20261210.md` (this report skeleton).
- Files vs premise: M `harness/modelscope_lease.py`,
  A `reports/ms-tunnel-selfheal-20261210.md`,
  A `tests/test_ms_tunnel_selfheal_20261210.py`,
  A `reports/ms-tunnel-selfheal-merge-20261210.md`.
- No spec/controller/deploy/Dockerfile/kaggle path touched (grep -> NONE).

M1 verdict: PASS (no conflict; only candidate code/test/report + this report).

## Segment 2: M2a bilateral full suites (detached long-run, polled in-turn)

Driver `/work/ms-merge-evidence/run_bilateral.sh` launched detached
(`nohup setsid`, pid 149453); state/super.log polled in-turn, never foreground.
Identical command both sides: `timeout 3600 python3 -m pytest tests/ -q`
(no sleep/retry/skip/assertion loosening), run sequentially.
- main side : detached HEAD `865092a87d2d96e09ad69dc87296453349b9c4ef`
- merge side: detached HEAD `2ab7928fe02c0d076e07fb8dbbbb4d6569de9298`
  (vs merge-tree result `c05f9cb4...` the only extra file is this report
  skeleton; no test impact)

Raw rc + summary (both printed; rc from `main.rc`/`merge.rc`):
    main_rc=1   merge_rc=1
    main : 25 failed, 1595 passed, 8 skipped, 2 warnings,
           66 subtests passed in 1230.30s (0:20:30)
    merge: 25 failed, 1607 passed, 8 skipped, 2 warnings,
           66 subtests passed in 1548.88s (0:25:48)
Passed delta +12 = the 12 new selfheal tests; skips equal (8); ERROR=0 both.

Symdiff verbatim (`comm -3` on sorted FAILED nodeid sets):
    symdiff.failed: <empty, 0 bytes>
Symdiff verbatim (`comm -3` on sorted ERROR nodeid sets):
    symdiff.errors: <empty, 0 bytes>
    diff_main_only.failed: 0 lines
    diff_merge_only.failed: 0 lines
    md5(main.failed) = md5(merge.failed) = 352f0b98eb681f0610af896b61363866
    diff main.elines merge.elines -> rc=0, 0 bytes (full FAILED lines, reason incl.)

M2a verdict: PASS — both rc=1 with byte-identical 25-FAILED / 0-ERROR sets;
only delta is +12 intended passing tests. No main-only or merge-only red id.
