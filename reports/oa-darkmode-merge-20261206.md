# one-agent darkmode merge — OA-DARKMODE-MERGE (skeleton, in progress)

Status: SKELETON — pushed before rebase/merge work to survive lease rotation. Sections below are filled as evidence lands; final marker is appended only at the end.

## Gate0
- Explicit remote: https://github.com/stickland1101/one-agent.git
- Credentials staged to ~/.config/git/credentials (0600), credential.helper=store. Values never output/written to git or reports.
- ls-remote (initial): main=aaca19f533a9b66f51617298277e2970a3a87a30 feat/oa-darkmode-20261205=e3b6317f41145c628bbe384e1f13c7141713b7e7 verify/oa-darkmode-20261205=6ea8586819ba081abae55538259613f0467c46dd rc=0 — matches expected.

## Source
- feat/oa-darkmode-20261205 @ e3b6317 (impl 8b39c81 + report e3b6317), base 274d9e03d783e7af1ebec02695b831bc848ca75d
- Independent verify: verify/oa-darkmode-20261205 @ 6ea8586, reports/oa-darkmode-verify-20261206.md, OA-DARKMODE-VERIFY-PASS (3471)

## Plan
- [ ] Rebase 8b39c81+e3b6317 onto current main (aaca19f at Gate0; re-check before push)
- [ ] Resolve conflicts block-by-block (expected: src/index.js CSP, public/index.html entry, vault UI x dark tokens)
- [ ] Dual-side full-suite reconciliation: main baseline vs candidate (counts, fail symdiff, skip names)
- [ ] Targeted bash tests/run_oa_darkmode_20261205.sh == 9/9
- [ ] typecheck app + root rc=0
- [ ] CSP inline-script hashes independently recomputed, present in ASSET_CSP
- [ ] Production entry: release/CI (scripts/build-wave3-release.sh) switches public/index.html to new bundle containing oa-theme
- [ ] Residual note preserved: /container and /lab standalone high-saturation pages are pre-existing, out of scope, not fixed here
- [ ] Merge to main + push, ls-remote readback (new main head + merge-base)

## Evidence
TODO — filled during merge work.

## Conflicts
TODO — per-block disposition.

## Reconciliation
TODO — table.

## Result
TODO
