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
