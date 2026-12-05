# Dash mobile merge report 20261205

- Status: IN PROGRESS — rebase + bilateral tests done; merge/Actions pending below.
- Remote (explicit): https://github.com/stickland1101/bridge.git
- Base main: d57484f33434244461c4f96ff7173c4659b62698 (list-ux landed)
- Incoming: feat/dash-mobile-20261205 @ cc15f5707c76437f6c5ff29fd8f9fff85533f7b8
- Independent verify: verify/dash-mobile-20261205-r2 @ f7d0faffb1010997ce07ff603c776ff7b10f6a23 (PASS, see reports/dash-mobile-verify-r2-20261205.md)
- Deprecated prep branch merge/dash-mobile-mergeprep-20261205: not used.
- Clone: first attempt `git clone --filter=tree:0`; skeleton checkpoint pushed first:
  merge/dash-mobile-20261205 @ 7bf0bbb (report skeleton), within minutes of Gate0.
- Gate0 credential: PASS. `mkdir -p ~/.config/git; cp /work/credstage/.git-credentials
  ~/.config/git/credentials; chmod 600 ~/.config/git/credentials;
  git config --global credential.helper store;
  git ls-remote https://github.com/stickland1101/bridge.git HEAD` -> rc=0,
  HEAD=d57484f33434244461c4f96ff7173c4659b62698.
- Session migration note: the first attempt's local clone was lost with its
  container mid-test (gateway/session migration). Remote state was intact
  (skeleton 7bf0bbb pushed, main unchanged); work resumed from disk/remote
  state, re-cloned, and the rebase reproduced the identical 20-file diffstat.
- Rebase topology: feat rebased `--onto origin/main` from merge-base
  4da252d37d6d231b983ad59d9df3c27e75c91d3c -> rebase-dash-mobile @
  533777e0b4684eabc5a4ea1efd6aeef1853a9a18 (2 docs commits remain on main),
  merged --no-ff into merge/dash-mobile-20261205 @ c60fac98a6c78df50ffb0c34fc567e7336b2cd3f.
- Key finding: feat's code commits are already in main in superset form.
  Main commit d18049c restored feat 4371cca's mobile CSS (identical blocks)
  and c3ea322/6e41580 (list-ux) added data-label/tbl-stack + 44px list
  controls. Rebasing therefore yields ZERO code diff vs main (verified:
  `git diff --stat origin/main..HEAD -- '*.go'` empty; all 20 changed files
  are under reports/). The merge lands feat's reports/evidence and records
  this reconciliation; no list-ux or mobile semantics are dropped.
