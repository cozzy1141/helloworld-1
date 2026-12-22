# OA-MODEL-GROUP-DRIFT3 PLAN

- Lane: `fix/oa-model-group-drift3-20261222`
- Marker: `OA-MODEL-GROUP-DRIFT3-DONE`
- Repo: one-agent (isolated clone `/work/oa-drift3-ac12762b`)
- Baseline: `origin/beta` `3c1436c` (`origin/main` `0fda30a1` has the same DRIFT2 fix)
- In-flight lanes avoided: `7930` verify48 / `7948` verify51 / `7958` verify52
- Push this fix branch only; no main/beta push, no branch deletion.

## Residual defect

DRIFT2 already computes section headers from the canonical grouping, and its
test passes on the baseline. One current-model-dependent input remained:
`chatOptions` injects the current model as a synthetic `自定义` entry whenever
`settings.provider/modelId` is absent from the committed catalog (legacy/removed
snapshot id or custom persisted settings). Counts were taken from groups built
from that injected list, so a persisted unknown current model inflated its
provider count (`openai 17`, total `280`); selecting a catalog model removed the
injected row and dropped the count (`openai 16`, total `279`).

## Minimal fix

- Keep the injected current-model row reachable in the picker.
- Add a catalog-only group list from `chatModelOptions(services.catalog)` and
  compute `sectionCounts` from it (after search filter + pinned-variant removal),
  so section headers do not depend on the current model/settings.

## Acceptance (failing fixture first)

- New real-DOM regression `tests/oa_model_group_drift3_20261222.test.tsx` +
  `tests/run_oa_model_group_drift3_20261222.sh`: before fix fails with
  `openai 17 -> 16`, total `280 -> 279`, rc=1; after fix both `279`, rc=0.
- Existing DRIFT2 focused test still passes (rc=0).
- `npm run typecheck:app` -> rc=0.
- Whole-tree suite `bash tests/run_oa_wave3_full_suite.sh` -> rc=0.
- Bundle freshness: build/switch `public/index.html` + add required assets;
  `npm run check:bundle-fresh` -> rc=0.
- Real wrangler + Chromium smoke against served bundle, raw rc in settlement.
- Push branch + marker; `git ls-remote --heads origin <branch>` self-check.

## Registration surfaces (checklist)

- [x] registry: none — no provider/catalog entry or registry source changed.
- [x] env: none — no env var read/written.
- [x] schema: none — no SQL/D1/localStorage key or shape changed.
- [x] dual-write: none — no persistence path changed/duplicated.
- [x] shadow: none — one count source (catalog-only canonical groups);
  `providerGroupCounts`/render fallback unchanged.
- [x] conflict surface: checked against in-flight lanes; not merged:
  - 7930 / `fix/oa-verify48-20261222`: `src/app/globalSearch.ts`, its tests/report; disjoint source/tests.
  - 7948 / `fix/oa-verify51-20261222`: `src/ui/DiffPreview.tsx`, its tests, and generated `public/index.html` + assets; source/tests disjoint, generated bundle/index overlap only.
  - 7958 / `fix/oa-verify52-20261222`: tests only; disjoint.

## Process

- Gate0 PASS: `/work` git repo, GitHub remote rewritten to `code.stickland.top`
  broker via `insteadOf`, `/work` 108G with ~106G free, isolated clone created
  with unique suffix and session-specific `/tmp` dir.
- Credentials only through broker; not logged/copied/committed.
- Merge into beta/main, deploy and canary are out of scope (UNKNOWN).
