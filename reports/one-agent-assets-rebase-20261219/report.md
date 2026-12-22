# one-agent assets stale-cleanup rebase onto beta (2026-12-19)

- Marker: `OA-ASSETS-REBASE-DONE`
- Branch: `fix/oa-assets-rebase-20261219`
- Source: `fix/one-agent-assets-stale-cleanup-20261219@885c372`
- Base: `beta=e158376f8538e55df7c85e4b5a76ccac1ad6c445`
- Merge base of source and beta: `666b198c2d2197ab50b5240587656652a3708f05`
- Worktree: `/work/oa-assets-rebase-20261219-01a28a80`
- Session temp dir: `/tmp/oa-assets-rebase-20261219-01a28a80`
- Nature: rebase/recreate only. No push to `beta` or `main`; only this branch is pushed.

## 1. Result

**Rebased onto beta; beta live/rollback closure preserved exactly; no wave3 bundle is deletable.**

- The two source commits were replayed onto `beta=e158376`.
- The replay hit **9 rename/delete conflicts** (each also reported as a modify/delete pair). All 9 rename
  targets belong to beta's closure union; **1 is in the live closure**
  (`wave3-app-openai-prompt-cache-BmLgioFH.js`). All 9 beta targets were kept.
- Closure was recomputed directly on beta: **3 maximal sets of 25 files, union 63** = all 63
  `wave3-app-*` files (62 JS + 1 wasm), **outside union = []**. Therefore nothing is deleted.
- `git diff --quiet e158376 HEAD -- public/` returns **0**: the branch's `public/` is byte-identical
  to beta.
- The branch carries the original report as provenance plus this rebase report; no asset deletion.

## 2. Gate0

| Check | Measured | Verdict |
|---|---|---|
| hostname | `7aca8f1dc8ea` (container id; the 12-hex name is not used as sandbox evidence, same convention as earlier lanes) | PASS |
| `/work` | exists; `df -h /work` → overlay 108G, 100G available (≥20G) | PASS |
| repo checkout | `/work/one-agent` has `.git`; `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote | `origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` and `git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/` | PASS |

No anonymous clone was used; credentials came from the capability broker and no token is echoed here.

## 3. Rebase and conflict resolution

Commands in the isolated worktree:

```console
$ git reset --hard 885c372
$ git rebase --onto e158376 666b198
```

Rebased commits: `a02af2e` (checkpoint report/evidence) and `3c6e65f` (cleanup report, conflict-resolved).
`3c6e65f` is not the final head; this report is a follow-up commit.

The 9 conflicts, and the beta closure membership of each beta target:

| Old name deleted by 885c372 | Beta rename target kept | In beta closure | Resolution |
|---|---|---|---|
| `wave3-app-github-copilot-headers-DJz8daDq.js` | `wave3-app-github-copilot-headers-Ben9Z35M.js` | rollback/keep A | keep beta |
| `wave3-app-google-generative-ai-8j36H4iY.js` | `wave3-app-google-generative-ai-BZD0mdn7.js` | rollback/keep B | keep beta |
| `wave3-app-node.browser-CW9JMCPE.js` | `wave3-app-node.browser-7uSrLbFX.js` | rollback/keep A | keep beta |
| `wave3-app-node.browser-JjWe8nZZ.js` | `wave3-app-node.browser-BMC7zY8I.js` | rollback/keep A | keep beta |
| `wave3-app-openai-decisions-6h-ynDK8.js` | `wave3-app-openai-decisions-BXX3L_7G.js` | rollback/keep A | keep beta |
| `wave3-app-client-TztknZZ0.js` | `wave3-app-openai-prompt-cache-BmLgioFH.js` | **live** + A + B | keep beta |
| `wave3-app-openai-responses-BzwsQaaP.js` | `wave3-app-openai-responses-BbqfWgsV.js` | rollback/keep B | keep beta |
| `wave3-app-provider-retry-CYnCh6O4.js` | `wave3-app-provider-retry-Bl17_TPo.js` | rollback/keep B | keep beta |
| `wave3-app-transform-messages-BAjXbwET.js` | `wave3-app-transform-messages-BKwnK_AI.js` | rollback/keep A | keep beta |

Resolution method: `git add <beta target>` for each target; no `git rm` of a beta target. Deleting any of
them to "honor" the old deletion would have removed live/rollback closure members — the 6093-class hazard.

## 4. Closure recomputation on beta

Same conservative algorithm as beta's `reports/one-agent-assets-wave3-cleanup-20261218/audit_closure.py`:
read asset text, match every existing asset basename, recurse from the entry until fixed point. Any text
hit counts as an edge, so this can only over-keep.

| Set | Root | Size |
|---|---|---:|
| live (`public/index.html` module entry) | `wave3-app-DqWKKpuX.js` | 25 |
| rollback/keep A (non-live maximal closure) | `wave3-app-CHuEiZOY.js` | 25 |
| rollback/keep B (non-live maximal closure) | `wave3-app-CQfSJAWS.js` | 25 |

Pairwise shared = 6 each; triple shared = 6; union = `25×3 − 6×3 + 6 = 63`, equal to the total wave3
count. All three roots close 25/25 with no missing reference. The two non-live sets are the historical/
rollback assets that beta preflight treats as rollback material; all three are preserved.

## Smoke

All commands were run in `/work/oa-assets-rebase-20261219-01a28a80`.

### Typecheck

```console
$ npm run typecheck:app
TYPECHECK_RC=0
```

### Build

```console
$ npm run build:wave3 -- --outDir /tmp/oa-assets-rebase-20261219-01a28a80/build --emptyOutDir
BUILD_RC=0
✓ built in 33.20s
```

Build produced **25** `wave3-app-*` files. The build entry is byte-identical to the committed live entry:

```text
4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56  public/assets/wave3-app-DqWKKpuX.js
4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56  /tmp/.../build/assets/wave3-app-DqWKKpuX.js
```

### Real HTTP serve

`ThreadingHTTPServer` on `127.0.0.1:<ephemeral>` with `SimpleHTTPRequestHandler --directory public`,
fetched with `urllib` (not a unit/build mock). The script GETs every local HTML reference and the union
of all wave3 closures, and checks all 16 old deleted names.

```console
$ python3 reports/one-agent-assets-rebase-20261219/smoke_http.py --public public
server=http://127.0.0.1:34439 public=/work/oa-assets-rebase-20261219-01a28a80/public
GET /index.html -> 200 bytes=3249
GET /logs.html -> 200 bytes=4550
live_entry=wave3-app-DqWKKpuX.js live_closure=25 closure_sets=3 union=63
all_union_200=True missing=[]
LIVE GET /assets/wave3-app-DqWKKpuX.js -> 200 bytes=6726971 sha256=4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
deleted_all_404=True not_404=[]
SMOKE_RC=0 failures=[]
```

All 16 old deleted names answered 404 (full log: `smoke-http.txt`); the 2 shared chunks that the old
lane kept remain present and are part of the 200 closure checks.

### Public identity

```console
$ git diff --quiet e158376 HEAD -- public/; echo $?
0
```

## 5. New Issues

- **No blocking new issue.**
- Observation (policy): beta still carries 3 complete 25-file closure sets (63 wave3 files). If the
  product policy is "current live + one rollback", one whole set could be retired later, but that is a
  policy decision and is deliberately not done here.
- Observation (provenance): the original `885c372` report describes deleting 16 main-era names. After
  rebasing onto beta those names are already absent, or their rename targets are inside beta's closure
  union, so the rebased branch performs no asset deletion. The old report is kept for provenance and
  marked with a rebase note; this report is authoritative for the rebased branch.
- Observation (rename-detection hazard): git paired the old `client-TztknZZ0` bundle with the live
  `openai-prompt-cache-BmLgioFH` bundle. Resolving the rename/delete conflict by deletion would have
  broken the live closure even though the old name itself looked stale. Keeping all beta targets avoids it.

## 6. Settlement

- Marker: `OA-ASSETS-REBASE-DONE`
- Branch: `fix/oa-assets-rebase-20261219` (only branch pushed)
- Rebase: `885c372` (2 commits) onto `beta=e158376`; 9 rename/delete conflicts resolved by keeping beta targets
- Asset deletions: **0**; beta live + rollback closure preserved; `public/` identical to beta
- Closure: live 25, rollback/keep A 25, B 25; union 63; outside union `[]`
- Typecheck: rc=0
- Build: rc=0; 25 wave3 outputs; live entry sha256 `4adcfbcc…8f56` matches committed
- HTTP smoke: rc=0; entry + all 63 union files 200; 16 old deleted samples 404
