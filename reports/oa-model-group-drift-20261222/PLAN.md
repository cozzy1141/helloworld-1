# OA-MODEL-GROUP-DRIFT PLAN

- Lane: `fix/oa-model-group-drift-20261222`
- Marker: `OA-MODEL-GROUP-DRIFT-DONE`
- Repo: one-agent (`/work/one-agent`, isolated worktree `.worktrees/fix-oa-model-group-drift-20261222`)
- Baseline: `origin/beta` = `66bb65b` (push this branch only; no main merge/deploy)

## Defect

Model picker provider section counts drift with the current model
(live PLAN: OPENAI 19/OPENROUTER 208 <-> 20/207, total 256 unchanged).
Selecting a model updates `最近使用`, which removes whole canonical groups from
provider sections; the section header count was read from the transient
post-shortcut row list (`section.groups.length`), so one group moving in/out of
recent shortcuts redistributed the header counts.

## Root cause / fix

Section counts had no stable source of truth: they were derived from the
rendered rows after `withoutPinnedVariants` + `withoutShortcutGroups`.
Add pure `providerGroupCounts(groups)` in `src/providers/modelPicker.ts` and
compute picker header counts from the canonical provider grouping before
shortcut/current-model filtering in `src/app/wave3-app.tsx`. Row dedup behavior
is unchanged; only the displayed header counts stop drifting.

## Acceptance (failing repro first)

- New real-DOM regression `tests/oa_model_group_drift_20261222.test.tsx` +
  `tests/run_oa_model_group_drift_20261222.sh`; before fix it fails with
  `openai 16->15, openrouter 216->217, total 265 unchanged`; after fix counts
  stay `{deepseek:3,openai:16,anthropic:11,google:19,openrouter:222}` total 271.
- Pure count-source test asserts canonical count map agrees with sections and is
  unchanged when shortcut filtering would drift.
- `npm run typecheck:app` -> rc=0.
- Full-tree suite `bash tests/run_oa_wave3_full_suite.sh` -> rc=0.
- Build/bundle-fresh gate if source affects committed assets -> rc=0.
- Real browser smoke (local wrangler/static + Chromium) key pages: page boots,
  picker opens, select OpenAI then OpenRouter model, header counts stay stable;
  raw rc in settlement.
- Push branch + marker; `ls-remote` head differs from baseline and has unique
  commits.

## Gate0 / process

- Hostname `680cc6b40cab` != control plane `hcss-ecs-47d5`; `/work` exists;
  target is a git repo; `insteadOf` maps GitHub to `code.stickland.top` broker;
  disk >100G free.
- Touched resources: `src/providers/modelPicker.ts`, `src/app/wave3-app.tsx`,
  new regression test + run script, this report directory, rebuilt committed
  bundle only if bundle-fresh gate requires it.
- Missing resource policy: missing Chromium/playwright -> UNKNOWN not PASS;
  broker unreachable -> blocked zero-write; no npm registry dependency added.
- Credentials only via capability broker; never logged/copied/committed.
- Debts: merge into beta/main, deploy, canary are out of scope (UNKNOWN).

## Registration surfaces

- registry: none (pure UI helper, no provider registry entries changed).
- env: none (no env var read/write).
- dual-write: none (no persistence format/key change; existing recents/favorites
  localStorage keys untouched).
- schema: none (no SQL/D1/localStorage schema change).
- conflict surface: checked against verify42 lanes (`7824`/`7833` as available
  local refs/reports and verify42 worktree); only `wave3-app.tsx` shared with
  verify42 session-refresh (different boot-register hunk vs picker hunk),
  no overlapping edits in `modelPicker.ts`.

## Settlement 2026-12-22 (continued from 7839 checkpoint)

- Status: fix complete; focused regression, whole-tree typecheck, whole-tree
  suite, bundle-fresh gate, wrangler HTTP smoke and real-Chromium picker smoke
  all green. Branch pushed; marker `OA-MODEL-GROUP-DRIFT2-DONE`.
- Debts (out of scope here): merge into beta/main, deploy and canary = UNKNOWN.
  `7864` conflict check = UNKNOWN (no ref exists); re-check when it appears.
  Beta moved to `ba457dc` after this branch's base `66bb65b`; not merged here by
  instruction. Browser smoke depends on an ad-hoc Playwright install, not a
  repo dependency.
