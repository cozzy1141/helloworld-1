# OA-OBS1 merge receipt — 2026-12-05

- Marker: `OA-OBS1-MERGE-PARTIAL` (段0 checkpoint)
- Remote: `https://github.com/stickland1101/one-agent.git`
- Base anchor: `main@e8ac70ed673677d09f3b14031366bf324b6c9f99`
- 3250 final: `fix/oa-obs1-bundle-20261205@4f2fe776b03dca952b866e18be5ebe3fe9d7b8ef`
- Root cause: CI build gate / stale deployed bundle.

## Execution record

- [x] Gate0 credentials configured; `git ls-remote` rc=0.
- [x] Fresh clone and checkpoint branch created.
- [ ] Push checkpoint.
- [ ] Reconfirm 3250 final against main anchor.
- [ ] Build merge-tree candidate tree.
- [ ] Full tree reconciliation; failure-set difference must be zero.
- [ ] Push `main` without `[skip ci]` to trigger Actions deployment.
- [ ] Wait for deployment green.
- [ ] Online OBS-1 success-surface verification with agent-browser or equivalent evidence.
- [ ] Final receipt and `OA-OBS1-MERGE-DONE` marker.

## Evidence

Pending.
