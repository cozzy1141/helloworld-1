# BRANCH-CLEANUP-BATCH4 (checkpoint)

- lane: `fix/branch-cleanup-batch4-20261219`
- repo: bridge
- isolated clone: `/work/bridge-clean4-1103` (unique suffix `1103`)
- session tmp: `/tmp/lane-branch-cleanup-batch4-20261219`
- marker: `BRANCH-CLEANUP-BATCH4-DONE` (not yet emitted; checkpoint only)
- date: 2026-12-19
- integration target: `beta` (main/beta are never deleted)

## Gate0

| check | result |
|---|---|
| hostname | `786cf766b2f5` (12-hex; **not** used alone as sandbox proof) |
| /work/<repo> checkout | PASS: `/work/bridge` is a git worktree, `git -C /work/bridge rev-parse --is-inside-work-tree` -> `true` |
| remote | `origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` (broker, not anonymous github) |
| insteadOf rewrite | PASS: `https://code.stickland.top/v1/cred/v1/git/git/github/` <- `https://github.com/`, `git@github.com:` (cnb same shape) |
| credential helper | `!cred-git-helper` (broker capability) |
| disk | overlay 108G, Avail 103G >= 20G |

Conclusion: Gate0 PASS (has `/work`, target is a git checkout, broker rewrite injected, disk sufficient).

## Snapshot

- `git ls-remote --heads origin` at start: 157 heads.
- `main=9351369ca1a5b189c06d2ae1cfe3e1d0e76bab06`
- `beta=be16c1d2f7cc2d7681a24d00024dac6116f22d2c`
- Pull-request heads: `git ls-remote origin 'refs/pull/*/head'` = 35 refs.

## Method

1. Isolated clone from the broker remote; only `main` and `beta` refs were fetched (normal fetch; no `--no-filter`, `--unshallow`, `--find-object`, no bulk blob comparison).
2. For every remote head: tip object must exist locally, then `git merge-base --is-ancestor <tip> origin/beta` (and separately `origin/main`). Unproven tips are kept, never guessed.
3. Protected and never deleted: `main`, `beta`, `master`, `backup*`, `*-backup*`, `live*`, PR head SHAs from `refs/pull/*/head`, report/audit/cleanup evidence branches (`fix/branch-*`), and branches checked out in `/work` worktrees.
4. Known in-flight names from the previous audit are kept even when now provable (e.g. `fix/bridge-beta-promote-refresh-20261219`).
5. Branches dated 20261219 are left as the in-flight window, matching batch3's explicit policy (batch3 left 21 proven ancestors, all dated 20261219). This batch deletes only proven ancestors dated before 20261219.
6. Every deletion goes through `bridge branch cleanup` (`git push --delete`, never force), followed by an `ls-remote` re-check.

## Planned batch (9, cap 60)

All are proven ancestors of `beta`, dated before 20261219, not PR heads and not protected by name:

- `feat/deploy-canary-gate-20261217`
- `feat/deploy-manifest-schema-20261217`
- `feat/deploy-manifest-split-a-20261218`
- `feat/deploy-manifest-split-b-20261218`
- `feat/epoch-fencing-gpt62sol-20261216`
- `feat/executor-telemetry-20261217`
- `feat/executor-tier-grading-20261218`
- `feat/lane-ledger-20261217`
- `fix/stale-investigate-cleanup-20261218`

## Status

Checkpoint pushed before deletion. Results, post-delete `ls-remote` re-check and smoke will be appended in the final commit.
