# merge-delete-branch next (7842) — WIP checkpoint

Branch: `fix/merge-delete-branch-next-20261222`
Marker: `MERGE-DELETE-BRANCH-NEXT-DONE` (only at settlement)
Base: `fix/merge-delete-branch-checkpoint-20261222` @ `20085f2a`
(ancestor chain includes `41eeeb45`)

## 1. Gate0 (positive check, PASS)

| Check | Evidence | Result |
| --- | --- | --- |
| hostname is not `hcss-ecs-47d5` | `hostname` = `f0e9b598a51b` | PASS |
| `/work` exists | `ls -d /work` ok | PASS |
| target repo is a git checkout | `/work/bridge` is a work tree | PASS |
| remote goes through `insteadOf` to broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`; `url.*.insteadOf` rewrites github/cnb | PASS |
| disk | `/` 108G total, ~102G available, 6% used | PASS |

The 12-hex hostname alone is not treated as sandbox proof; the checkout and
broker rewrite are checked separately.

## 2. Checkpoint payload check (7842)

The brief names `41eeeb45` for the 7842 payload. That SHA is **an ancestor**,
not the checkpoint head: it is a beta-side merge commit in this clone's
history. The actual checkpoint ref is
`origin/fix/merge-delete-branch-checkpoint-20261222` @ `20085f2a`
(`checkpoint(merge-delete): pin rebased-source delete 403 path and fixture
(MERGE-DELETE-BRANCH-CKPT-DONE)`), and the checkpoint adds exactly two files
on top of beta:

- `internal/credbroker/merge_delete_rebased_source_test.go` (+89)
- `reports/merge-delete-branch-checkpoint-20261222.md` (+185)

This is a provenance/concurrency discrepancy in the brief, not a payload
mismatch: the payload is read from the real checkpoint ref and its report is
the source of truth.

## 3. Root cause inherited from the checkpoint

After a merge lane rebases the source onto beta and merges the rewritten tip,
the original remote source tip is no longer an ancestor of beta.
`internal/credbroker/gitrelay.go` `checkAncestry` proves the live source tip is
an ancestor of the live beta tip before forwarding a delete upstream. The
static capability gate admits the delete (`Delete=true`, `fix/` prefix), but
the ancestry proof refuses it, so `git push --delete` returns HTTP 403.
This is an invocation-shape/workflow gap, not a missing delete grant.

## 4. Planned minimal mechanism (single mechanism, split small)

Implement the reconciliation half that the checkpoint explicitly left out,
without weakening the broker ancestry proof:

1. **Writer**: classify a live source tip against the live integration tip
   (`ancestor` / `rewritten-merged` / `not-merged`) and append a JSONL
   proposal record when the source was content-merged but rewritten.
2. **Reader**: list proposal records.
3. **Reconcile**: re-read the live remote refs and mark each proposal
   `resolved` / `still-pending` / `gone`, so a stuck source is visible instead
   of silently retried as 403.
4. **Real broker path**: keep the broker grant unchanged; the acceptance
   fixture reproduces the 403 through the real GitRelay/HTTP upstream and
   proves that preserving the original tip as a merge parent makes the same
   delete-less capability succeed.

Ancestry-only preservation is the documented exit; the broker proof is not
weakened and no tree/patch equivalence is used as a delete proof.

## 5. Registration surface (to fill at settlement)

- CLI: new `bridge branch` subcommand(s) (registry in `cmd/bridge`).
- Env: none planned (no new switch); confirm.
- Schema: none planned (JSONL file, no DB migration); confirm.

## 6. Conflict surface

- **7879** (`fix/merge-lane-delete-branch-20261222`, unmerged): touches
  `internal/branchcleanup/`, `cmd/bridge/branch.go`,
  `internal/credbroker/capability.go`. Our reconcile CLI likely overlaps
  `cmd/bridge/branch.go`; rebase after 7879 lands.
- **7880** (`fix/branch-delete-propose2-20261222`): checkpoint-only, no diff
  from main yet; if it adds a proposal command, our record reader may overlap.
- `beta` is not merged into this branch; 7879 is the single writer in flight.

## 7. Full-process section (to fill at settlement)

Resources touched, absent-resource behavior, and debts will be listed here
before claiming done.

## 8. Status

WIP: mechanism not yet implemented. No done marker.
