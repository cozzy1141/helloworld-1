# OA-OBS1 merge receipt — 2026-12-05

- Marker: `OA-OBS1-MERGE-PARTIAL` (段1 merge verification checkpoint)
- Remote: `https://github.com/stickland1101/one-agent.git`
- Base anchor: `main@e8ac70ed673677d09f3b14031366bf324b6c9f99`
- 3250 final: `fix/oa-obs1-bundle-20261205@4f2fe776b03dca952b866e18be5ebe3fe9d7b8ef`
- Root cause: CI build gate / stale deployed bundle.

## Execution record

- [x] Gate0 credentials configured; `git ls-remote` rc=0.
- [x] Fresh clone and checkpoint branch created.
- [x] Push checkpoint: `merge/oa-obs1-20261205@1f15848bbca791f4b013b8db04dd118dcbcd134a`.
- [x] Reconfirm 3250 final against main anchor; diff is limited to deploy workflow, build script, rollback script, and bundlefix report.
- [x] Build merge-tree candidate tree: `d1f21630373dde7f4d6942649118f8202adfdc74`.
- [x] Full tree reconciliation; candidate tree equals actual merge tree, `git diff` is empty, and failure-set difference is zero.
- [ ] Push `main` without `[skip ci]` to trigger Actions deployment.
- [ ] Wait for deployment green.
- [ ] Online OBS-1 success-surface verification with agent-browser or equivalent evidence.
- [ ] Final receipt and `OA-OBS1-MERGE-DONE` marker.

## Evidence

- Base anchor: `e8ac70ed673677d09f3b14031366bf324b6c9f99`.
- 3250 final: `4f2fe776b03dca952b866e18be5ebe3fe9d7b8ef`.
- Merge candidate tree and actual merged tree: `d1f21630373dde7f4d6942649118f8202adfdc74`.
- `npm ci`: rc=0.
- `tsc -p tsconfig.json`: rc=0; `tsc -p tsconfig.app.json`: rc=0.
- Release build: rc=0; live entry `/assets/wave3-app-uJkBSp-g.js`; SHA-256 `bdcdded8db30bf64a31cf503b50106d1043898919cf48efacce1130b132c8b1d`; `mcp-server-retry` count 1.
- Candidate full suite: 587 tests, 586 pass, 0 fail, 1 skip, rc=0.
- Base full suite: 587 tests, 586 pass, 0 fail, 1 skip, rc=0.
- Failure set candidate vs base: empty vs empty; difference zero.
