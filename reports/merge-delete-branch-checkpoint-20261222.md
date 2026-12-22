# MERGE-DELETE-BRANCH-CKPT-20261222 — merge-lane source-branch delete 403 root cause (checkpoint 1)

MERGE-DELETE-BRANCH-CKPT-DONE

- Repo: `bridge`
- Branch: `fix/merge-delete-branch-checkpoint-20261222`
- Base: `main` @ `0de6d2b`
- Scope: first sub-path only — pinpoint the exact 403 path; fixture + minimal fix cut.
- Type: **investigation/report + fail-first E2E fixture only** (no production
  policy/config/schema change, no real branch deleted).

## 1. Gate0 (positive check)

- `hostname` = `680cc6b40cab`, **not** `hcss-ecs-47d5`.
- `/work` exists and `/work/bridge` is a git checkout; remote `origin` =
  `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`.
- `git config --get-regexp '^url\..*insteadof'` shows GitHub SSH/HTTPS rewritten
  to `https://code.stickland.top/v1/cred/v1/git/git/github/`; no anonymous
  direct `github.com` access.
- `df -h /work`: 108G total, 102G available (6% used).
- Credentials came only from capability broker / `BRIDGE_CRED_*`; no credential
  value copied into logs, report, or commit.

## 2. Exact 403 code path (current production shape)

Live read-only grant probe (`/v1/capability/self`, no token material):

```text
grant entry=git/github ops=['fetch', 'push'] delete=False \
  ref_allow=['refs/heads/fix/*', 'refs/heads/feat/*', 'refs/heads/beta', 'refs/heads/crawl/*'] \
  ref_deny=None grant_type=merge merge_ref=refs/heads/beta
```

So the ordinary lane capability has **no `Delete` grant** but does have the
production merge-grant shape and `fix/*`/`feat/*` in `ref_allow`.

The delete request path is:

1. `git push origin --delete fix/<branch>` sends a smart-HTTP receive-pack
   command with `old=<tip>` and `new=000...000`.
2. `internal/credbroker/gitrelay.go` `checkPushCommand`:
   `AuthorizePush(..., deleteRef=true)` + `cap.checkDeleteGrant(...)`.
   For a `fix/*`/`feat/*` source ref this static policy gate **admits** the
   delete (current production merge grant / 72ad7fa behavior; failure is not
   here, and not a missing `Grant.Delete`).
3. `internal/credbroker/gitrelay.go` `checkAncestry` builds a delete proof:
   rejects protected/non-source refs, reads the live source tip and live
   `refs/heads/beta` tip, then runs `walkIsAncestor(sourceTip, betaTip)`.
4. If the live source tip is not an ancestor of live beta, it returns
   HTTP 403 `code=delete-denied` with hint
   `source branch is not merged into beta; refusing the delete`.
   Git `send-pack` hides the JSON body on 403, so the merge lane only prints
   `error: RPC failed; HTTP 403 ...`, which is easily misread as a permission
   error.

Concrete production instance: `MERGE-BRIDGE-FO` merge commit `402346e6` has
parents `41eeeb45` and **`0426152b`**, not the original remote source tip
`658c4505` for `fix/schema-v12-rollback-verify-20261221`. FO rebased the source
(`658c4505` → `0426152b`) and merged the rewritten commit into beta, leaving
the remote source ref at the pre-rebase tip. The broker's ancestry proof was
therefore correct to refuse the delete; the failure is **merge-lane invocation
shape (rewritten source tip)**, not capability delete grant or ref policy.

## 3. Fail-first fixture (synthetic branch, real E2E path)

Added `internal/credbroker/merge_delete_rebased_source_test.go`:
`TestE2EMergeLaneRebasedSourceDeleteDenied` uses the real git client +
real `git-http-backend` + real `GitRelay`/`Store` with the current production
grant shape. It creates a synthetic `fix/rebased` branch, rewrites it by
rebasing onto beta (same tree semantics as the FO incident), merges the
rewritten tip into beta directly on the fixture bare upstream, and then deletes
the original remote source ref through the relay. It asserts the delete fails
with `delete-denied` and that the ref remains; then records the original source
tip as a merge parent and asserts the same delete-less capability deletes the
branch successfully.

Exact run and raw rc:

```text
$ cd /work/bridge-merge-delete-branch-checkpoint-20261222
$ go test ./internal/credbroker -run '^TestE2EMergeLaneRebasedSourceDeleteDenied$' -count=1 -v -timeout 120s
=== RUN   TestE2EMergeLaneRebasedSourceDeleteDenied
    merge_delete_rebased_source_test.go:66: raw git delete failure: error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
        send-pack: unexpected disconnect while reading sideband packet
        fatal: the remote end hung up unexpectedly
--- PASS: TestE2EMergeLaneRebasedSourceDeleteDenied (2.83s)
PASS
ok  	github.com/stickland1101/bridge/internal/credbroker	2.856s
FIXTURE_RC=0
```

Live read-only broker probe (non-destructive, synthetic nonexistent ref; deletes
no real branch):

```text
$ bash scripts/acceptance-cred-delete-grant-verify-20261219.sh --mode static
== capability self (no secrets) ==
grant entry=git/github ops=['fetch', 'push'] delete=False ref_allow=['refs/heads/fix/*', 'refs/heads/feat/*', 'refs/heads/beta', 'refs/heads/crawl/*'] ref_deny=None grant_type=merge merge_ref=refs/heads/beta
== non-destructive receive-pack delete probe: refs/heads/fix/cred-delete-accept-probe-81368 (does not exist) ==
HTTP=403
body={"code":"delete-denied","entry":"git/github","hint":"source branch is not present upstream; cannot prove it is merged into beta","op":"push","scope":"refs/heads/fix/cred-delete-accept-probe-81368"}
PASS (post-6205): delete-less lane capability passed the static gate; ancestry refused the missing tip
STATIC_RC=0
```

## 4. Minimal fix cut

**Do not weaken the broker's ancestry proof, delete grant, or ref policy.**
The minimal cut is the merge-lane invocation shape:

- When a merge lane must rebase/cherry-pick a source branch onto beta, after
  landing the verified rewritten tree it must make the **original remote source
  tip** an ancestor of beta before deleting the source ref, e.g. add an
  ancestry-only merge commit whose second parent is the live remote source tip
  (`git ls-remote origin refs/heads/<source>`), keeping the verified beta tree
  (`git merge --no-ff -s ours <originalRemoteTip>` or equivalent), then delete
  with the existing delete-less capability.
- If the original tip cannot be made an ancestor without polluting beta, leave
  the source branch in place and classify it as
  `source-tip-rewritten` (do not retry, do not force-push, do not report it as
  a permission 403).

This is a tooling/workflow fix (no broker code, env, registry, or schema
change). The fixture's second half proves this cut makes the same capability
delete succeed (raw rc above).

## 5. Registration-surface inventory / conflict / schema

| Surface | Touch points inspected | Change in this checkpoint |
|---|---|---|
| Broker policy | `internal/credbroker/capability.go` (`Grant.Delete`, `MergeRef`, `RefAllow`, `checkDeleteGrant`, `mergeBetaSourceDeleteAllowed`, `AuthorizePush`); `store.go` `AuthorizePush`; `gitrelay.go` `checkPushCommand`/`checkAncestry`; `bundle.go` `X-Cred-Delete`; `delete_merged.go` trusted admin endpoint | none (policy remains fail-closed) |
| Env / credentials | `BRIDGE_CRED_URL`, `BRIDGE_CRED_TOKEN`, `BRIDGE_CRED_LANE`, `BRIDGE_CRED_LEASE`, `BRIDGE_CRED_EXPIRES`; git `credential.helper` + `insteadOf`; no new env var | none |
| Registry / entries | `internal/credbroker/keystore.go` `AllowDelete`/`AllowForce` exception policy; `deploy/cred-broker.example.json`; `deploy/cred-lease.spec.example.json`; `leasebootstrap.go` derive clears `Force/Delete/MergeRef`; `cmd/acp-remote/cred_dispatch.go` declarations | none |
| Dual-write | `GitRelay` and `BundlePush` both go through `Store.AuthorizePush`/`checkDeleteGrant`; admin `delete-merged` is a separate trusted plane; no second grant write path | none introduced |
| In-flight merge batch 1348 | this branch adds only a new test file and this report; no edits to shared production/config files | no textual conflict expected; no merge into `beta` from this lane |
| Schema | `internal/bridgedb` migrations / tables / ledger | **no schema change** |

## 6. Follow-up sub-paths (not done in this checkpoint)

1. **Merge-lane runner fix**: add pre-merge/pre-delete ancestry check using
   live `ls-remote` source tip vs live beta tip; when rebase rewrites commits,
   preserve original tip as parent or emit `source-tip-rewritten` and skip
   delete (no retry/force).
2. **`bridge branch cleanup` / stale CLI**: deployed `/usr/local/bin/bridge`
   was observed at `4c29f40` (predates remote-tip integration fix and 6205);
   redeploy current beta CLI and route merge-lane cleanup through the JSON
   classifier instead of raw `git push --delete` 403 parsing.
3. **Opaque git 403 UX**: consider surfacing the broker denial code/hint via
   CLI or smart-HTTP sideband so `git push` callers do not reduce it to
   “HTTP 403 permission”.
4. **Stuck rewritten sources**: `fix/schema-v12-rollback-verify-20261221`
   @ `658c4505` and any EP/EQ-era sources need an ancestry-preserving merge
   parent or remain intentionally retained; audit EP/EQ timestamps against the
   72ad7fa deploy window separately.
5. **Admin `delete-merged`**: currently uses the same ancestry proof, so it
   does not clean rewritten tips; any patch-equivalence/operator override is a
   separate security-reviewed change (not this cut).
6. **Bundle plane**: production `/v1/bundle/...` returned 404 in prior backtest;
   confirm whether bundle push is disabled before relying on it for cleanup.

## 7. Full-flow (resources touched / absence / PLAN debts)

- **Resources touched**:
  - Local worktree `/work/bridge-merge-delete-branch-checkpoint-20261222`
    (new branch from `main` @ `0de6d2b`).
  - New file `internal/credbroker/merge_delete_rebased_source_test.go` and this
    report.
  - Remote: pushed **only** `fix/merge-delete-branch-checkpoint-20261222`;
    no `beta`/`main` push, no real branch deleted.
  - Live read-only probe hit `/v1/capability/self` and a synthetic nonexistent
    ref receive-pack delete (no upstream ref removed); fixture used only an
    in-process temporary bare repo under Go `t.TempDir()`.
- **If absent**: worktree/scratch dirs checked before creation; `git`
  `insteadOf` and broker remote already present (no manual rewrite needed);
  credentials via broker env only; no `PLAN` file exists in repo (see below).
- **PLAN debts** (no root `PLAN.md` found; record here for the unified PLAN):
  1. `[ ]` Teach merge-lane runner to preserve original remote source tip as a
     beta parent when rebasing, or classify `source-tip-rewritten` and skip
     delete without retry/force.
  2. `[ ]` Redeploy lane CLI from current beta and wire `branch cleanup` JSON
     classification into merge-lane reports.
  3. `[ ]` Audit historical stuck rewritten source refs and decide
     ancestry-preserving cleanup vs intentional retention.
  4. `[ ]` Decide whether broker should expose denial code/hint on smart-HTTP
     403 in a git-visible way.
