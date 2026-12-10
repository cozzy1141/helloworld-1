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
- S4 M3: FF main push + ls-remote recheck + closing tail marker.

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

## Segment 3: M2b red classification, flake falsification, directed test

Classification of the shared 25 (identical E-lines both sides; zero ERROR/
collection entries either side):
- script-error / executor-env (21): `ModuleNotFoundError: No module named
  'mcp_server_colab_exec'` — optional module absent in executor env, identical
  on both blobs; not a regression from the merge.
- test-failure / assertion (4): `True is not false`, `False is not true`,
  HOME-shape `PosixPath('/tmp/.config/colab-lab') != PosixPath('/root/.config/colab-lab')`,
  `'missing' unexpectedly found in 'missing (not installed)' : mcp_server_colab_exec`.
  All four shared and pre-existing on premise main.
No red id is main-only or merge-only, so no flake can mask a regression.

Flake falsification on same blob (known `tests/test_executor_lease.py`
tmp-cleanup flake), nodeid
`tests/test_executor_lease.py::LeaseManagerTest::test_maybe_rotate_switches_before_expiry`,
rerun twice each side with `-p no:cacheprovider`:
    main  run1 rc=0 (1 passed 0.42s)   run2 rc=0 (1 passed 0.83s)
    merge run1 rc=0 (1 passed 0.62s)   run2 rc=0 (1 passed 0.38s)
    blob both sides = 8302376d3fc800df0f9e9b6cc2234b8c42d64257 (identical)
Logs `/work/ms-merge-evidence/{main,merge}_flake_{1,2}.log`. Same blob,
repeated rc=0 -> flake hypothesis falsified.

Directed test on merge tree (detached HEAD 2ab7928):
`python3 -m pytest tests/test_ms_tunnel_selfheal_20261210.py -q` -> rc=0,
`12 passed in 2.08s` (`/work/ms-merge-evidence/directed_merge.log`). All green.

M2 verdict: PASS.

## Segment 4: M3 fast-forward push to remote main + closeout

Pre-push state:
- remote main = `865092a87d2d96e09ad69dc87296453349b9c4ef` (== premise,
  unchanged by any other lane; sole main writer discipline)
- merge branch tip = `2a151a8da0f6bfc17443c4035c8be0ed875733e9`
- `git merge-base --is-ancestor 865092a8... HEAD` -> rc=0 (FF eligible)

`git push origin merge/ms-tunnel-selfheal-20261210:main`
-> rc=0, transport reported `865092a..2a151a8` (non-forced fast-forward)

ls-remote recheck (`git ls-remote https://github.com/stickland1101/colab-lab.git`):
    2a151a8da0f6bfc17443c4035c8be0ed875733e9  HEAD
    2a151a8da0f6bfc17443c4035c8be0ed875733e9  refs/heads/main
    2a151a8da0f6bfc17443c4035c8be0ed875733e9  refs/heads/merge/ms-tunnel-selfheal-20261210
(new main head == merge branch tip; ls-remote rc=0)

Final verdict table:
| check | result | basis |
|---|---|---|
| Gate0 | PASS | cred via mandated path 600; ls-remote rc=0; skeleton first |
| M1 | PASS | merge-tree rc=0 tree c05f9cb4; real merge rc=0, no conflict |
| M2 | PASS | both rc=1, 25F/0E each, symdiff 0 bytes, +12 passed; flake rc=0 |
| M3 | PASS | FF main 865092a..2a151a8, ls-remote recheck matches |

Overall: PASS — candidate merged into premise main and pushed to remote main.
No deploy, no spec edit, no controller change, no local Docker packaging;
report landed segment-by-segment on merge/ms-tunnel-selfheal-20261210 via
pi-remote landing point. No token/nonce material appears in this report.
The report-tail commit carrying the marker is then fast-forwarded to main as
the final closeout; ultimate head re-verified by ls-remote at turn end.

## Segment 5: closeout compliance (conv4403 续跑)

Continuation verified live state via fresh clone: merge branch and remote main
both at `7dc044fa88f1b256830458eb5a53394e48cfbd78`; the previously reported
`536d46de...` premise was stale (S2/S3/S4 had already landed). M1 not redone.

Gate0 re-proved this turn: staged credential from
`/work/gitcred-stage/.git-credentials` to `~/.config/git/credentials`
(600, 127 bytes), `git ls-remote ... HEAD` rc=0 = `7dc044fa...`.
No remote inferred from lease files; no secret printed.

M2b evidence re-read from the detached run (no re-run needed, logs intact):
main_rc=1 `25 failed, 1595 passed, 8 skipped`; merge_rc=1
`25 failed, 1607 passed, 8 skipped`; symdiff.failed/symdiff.errors 0 bytes;
md5 sets both `352f0b98...`; flake same-blob 4x rc=0; directed 12 passed rc=0.

This segment removes the Segment-0 plan-line reference to the closing marker
so that marker string occurs exactly once, at the very end of the report.

Final verdict: PASS — M1 clean merge, M2 bilateral PASS, M3 FF landed.
Evidence index: S1 merge-tree/merge rc; S2 dual rc + symdiff; S3 classification
+ flake + directed; S4 FF push + ls-remote head. No deploy/spec/controller/
kaggle change; no token/nonce plaintext.

MS-TUNNEL-SELFHEAL-MERGE-DONE
