# OA-LIVE-BUNDLE-STALE PLAN

- Lane: `fix/oa-live-bundle-stale-20261221`
- Marker: `OA-LIVE-BUNDLE-STALE-DONE`
- Repo: one-agent (isolated clone `/tmp/lane-oabundle2103`)
- Baseline: `beta` = `b808388` (do not merge into beta/main; push this branch only)

## Defect

VERIFY46-NEW-01 (P1): committed live bundle `public/assets/wave3-app-YeuVCotF.js`
(last refreshed by `21ec9e0`) predates source fix `354aa71`, so
`bash scripts/build-wave3-release.sh --check` exits 1 and the served bundle
lacks the source behavior.

## Root-cause fix (not a one-off manual refresh)

1. Rebuild the live bundle from the current source with
   `bash scripts/build-wave3-release.sh`, commit `public/index.html` + assets,
   then prove `--check` is green.
2. Wire the existing freshness check into CI for the branches where drift
   accumulates: `.github/workflows/deploy.yml` gets `pull_request` and `beta`
   push triggers (deploy job still main-only). No duplicated check logic.
3. Add a regression test guarding that wiring so it cannot silently disappear.

## Acceptance

- `bash scripts/build-wave3-release.sh --check` -> rc=0 on the branch head.
- Real browser smoke against `wrangler dev`: page boots, key page works, and
  the `去配置` focus behavior now matches source (`gateway-base` when only the
  gateway is missing), with raw rc output in the settlement report.
- Full 696-test tree suite -> rc=0 (new test makes the count grow).
- Branch pushed with marker; `ls-remote` head differs from baseline and has
  unique commits.

## Process / resources

- Touched: `public/index.html`, `public/assets/wave3-app-*` (rebuilt), 
  `.github/workflows/deploy.yml`, one regression test, this report dir.
- If a resource is missing (npm registry, Playwright browser CDN, wrangler):
  report UNKNOWN/blocked honestly, never convert it to PASS.
- Debts go to the settlement report + PLAN; no deploy/merge in this lane.

## Outcome / debts (2026-12-21)

- Fixed: live bundle rebuilt from beta source (`wave3-app-Bv3O2v3X`, sha256
  `01b8515f…bf20`), `--check` rc=0.
- Fixed: freshness gate now also runs on `beta` pushes and PRs (not only main
  deploy), guarded by `tests/oa_live_bundle_ci_wiring_20261221.test.ts`.
- Observed once in the full suite: `oa_gap_q4_wave3_live` async-after-test flake
  (`window is not defined`); single-test rerun and the next full suite passed.
  Watch item, not reproduced as a product failure.
- Push transport: default chunked push of the ~3 MB bundle pack got HTTP 400
  from the relay; `git -c http.postBuffer=104857600 push` (Content-Length)
  succeeded. Environment/tooling note, no credential involved.
- Debt outside lane scope: beta/main merge + deploy + canary are NOT done
  (backpressure/canary UNKNOWN by design).
