# OA-VERIFY42-UNNAMED-SESSION REPORT

- Lane: `fix/oa-verify42-unnamed-session-20261222`
- Marker: `OA-VERIFY42-UNNAMED-DONE`
- Repo: `one-agent` (`/work/one-agent`; isolated worktree `/tmp/oa-verify42-unnamed-session-20261222/worktree`)
- Baseline: `main` = `23ff809384ffc82627dfff762010bbb14c7f2ed3` (same tree as `origin/beta`; beta/main untouched, no merge, no deploy)
- Pushed branch head before marker: `9a6f3802857035e44cb7b0b66dad901344dbde26`

## Gate0

| Check | Result |
|---|---|
| hostname != control-plane `hcss-ecs-47d5` | PASS — initial `eed517d485b1`, after gateway migration `93adde55a1d7`; both differ from `hcss-ecs-47d5`. 12-hex hostname is not treated as standalone sandbox proof. |
| `/work` exists and target is a git repo | PASS — `/work/one-agent/.git` |
| remote via `insteadOf` to `code.stickland.top` broker | PASS — `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`; `https://github.com/` and `git@github.com:` rewrite to the broker; credentials via capability broker only, never printed/copied. |
| `df` sufficient | PASS — `overlay 108G`, `104G` available at final check. |

No blocked condition occurred. No anonymous direct GitHub private-repo access was used.

## Root cause and fix

- Baseline already contained the merged `VERIFY42-NEW-01` fix (`66bb65b` / `832e8e2`): the unnamed boot-register block saved the boot row and persisted
  `sessionStore.writeActiveId(activeSessionId)`. Without that persisted active id, each refresh minted a new random id, skipped the restore branch, and grew the unnamed rows `1→2→3`.
- Residual defect found by the independent real-DOM guard: an untouched unnamed boot row is a header-only mirror record with **0 entries**, so `gateway.restore(lastId)` returned `PARSE_FAILED / NO_ENTRIES`. The sidebar kept the same id (no duplicate count) but the old row was not reopened as active, and the fresh boot id became a ghost session.
- Fix in `src/app/wave3-app.tsx` (id-based single source of truth, **not title-based dedup**): in the boot restore failure branch, when `restored.reason === "PARSE_FAILED" && restored.detail === "NO_ENTRIES"` and the persisted active id resolves to the mirrored `未命名会话` record, reopen that exact record via `openSessionRecord(mirroredBoot)`.
- No title-based dedup: legitimate second `未命名会话` rows (new task) remain distinct and survive reload.
- Rebuilt committed release bundle: `wave3-app-D5n1JqOd.js` → `wave3-app-C3v9TJ-v.js`
  (`sha256=5fe7febe8bdad1b3512b485ae570eec22abedfe41f3b4f9352294bb25ec3286c`).
- Immutable history: `reports/oa-verify42-unnamed-dup-20261222/` and `reports/oa-verify46-stale-entry-20261222/` were not edited.

## Registration / env / schema / conflict / dual-write surfaces

- registry/env: **none** — no package registry entry and no runtime env var added (`package.json` / `package-lock.json` unchanged; only local `node_modules` install exists untracked).
- schema: **none** — `schema.sql` is D1 logs only; session history remains client-local, no server schema or migration.
- dual-write: **none** — unnamed boot session remains localStorage-mirror-only (`SessionStore.save` + `ACTIVE_SESSION_KEY`) by contract; first real turn/new task still uses existing durable-history write path.
- conflict surface against 7815 `fix/oa-verify46-stale-entry-20261222`: checked its file list — only `reports/oa-verify46-stale-entry-20261222/*`; no `src/`, `tests/`, or bundle overlap. Also checked `fix/oa-verify42-session-refresh-20261222` (PLAN-only under its own report dir), no overlap. No merge performed.

## Red / green fixture proof

Fixture: `tests/oa_verify42_unnamed_session_20261222.test.tsx` + runner `tests/run_oa_verify42_unnamed_session_20261222.sh`.
It uses real jsdom localStorage, real `Wave3App`, and a fresh `createWave3Services()` per reload; checks 3 reloads keep 1 unnamed row with same id/active/mirror count and persisted `ACTIVE_SESSION_KEY`, plus new-task creates a distinct second row that survives refresh (no over-dedup).

Pre-fix fixture: isolated `/tmp/.../prefix` worktree at `main` `23ff809` with only the merged boot `sessionStore.writeActiveId(activeSessionId)` line removed (the historical pre-fix commit object was observed red before the gateway migration and is no longer present after the shallow repo snapshot was restored).

```text
$ cd /tmp/oa-verify42-unnamed-session-20261222/prefix && bash tests/run_oa_verify42_unnamed_session_20261222.sh
rc=1
not ok 1 - real DOM: untouched unnamed session stays one row across 3 refreshes (VERIFY42)
    reload #1 must stay at one unnamed row (before=1 after=2)
# tests 2
# pass 1
# fail 1
```

Branch (fixed):

```text
$ cd /tmp/oa-verify42-unnamed-session-20261222/worktree && bash tests/run_oa_verify42_unnamed_session_20261222.sh
rc=0
ok 1 - real DOM: untouched unnamed session stays one row across 3 refreshes (VERIFY42)
ok 2 - real DOM: a new task adds a distinct row that survives refresh (no over-dedup)
# tests 2
# pass 2
# fail 0
```

Pre-existing merged guard re-run in the proper worktree (with `node_modules` present):

```text
$ cd /tmp/oa-verify42-unnamed-session-20261222/worktree && bash tests/run_oa_verify42_unnamed_dup_20261222.sh
rc=0
# tests 1
# pass 1
# fail 0
```

Evidence: `evidence/repro-before-fix.txt`, `evidence/focused-after-fix.txt`, `evidence/existing-focused.txt`.

## Repo-equivalent full-tree gates

```text
$ cd /tmp/oa-verify42-unnamed-session-20261222/worktree && npm run typecheck:app
rc=0
> workspace@1.0.0 typecheck:app
> tsc -p tsconfig.app.json
```

```text
$ cd /tmp/oa-verify42-unnamed-session-20261222/worktree && bash scripts/build-wave3-release.sh --check
rc=1   # expected before rebuilding: STALE committed bundle D5n1JqOd -> source C3v9TJ-v

$ bash scripts/build-wave3-release.sh
rc=0
entry: wave3-app-D5n1JqOd.js -> wave3-app-C3v9TJ-v.js
wave3 release entry: /assets/wave3-app-C3v9TJ-v.js
wave3 release sha256: 5fe7febe8bdad1b3512b485ae570eec22abedfe41f3b4f9352294bb25ec3286c

$ bash scripts/build-wave3-release.sh --check
rc=0
wave3 bundle fresh: /assets/wave3-app-C3v9TJ-v.js
wave3 bundle sha256: 5fe7febe8bdad1b3512b485ae570eec22abedfe41f3b4f9352294bb25ec3286c
```

Full-tree suite:

```text
$ cd /tmp/oa-verify42-unnamed-session-20261222/worktree && OUT=/tmp/oa-verify42-unnamed-session-20261222/state/full bash tests/run_oa_wave3_full_suite.sh
rc=0
warning: tsc reported issues (exit 2); see above. Project gates live in tsconfig(.app).json.
...
1..700
# tests 700
# pass 699
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 294461.539429
full-suite-rc=0
```

Note: the whole-tree script's own `tsc` emits pre-existing warnings (exit 2) but the script returns `0` and all 700 tests pass (`699 pass / 0 fail / 1 skipped`); the project type gate `npm run typecheck:app` is `rc=0`. Full raw log: `evidence/full-suite.txt`.

## Module smoke (real Worker + real Chromium key page refresh)

Module: Cloudflare Worker (`wrangler dev --local`, serving the real built `public/` bundle) + real Chromium via Playwright `1.66.1`.
Reused existing smoke module `reports/oa-verify42-unnamed-dup-20261222/evidence/browser-smoke.mjs` (executed copy in `evidence/browser-smoke.mjs`); it opens `/` and `/logs.html`, performs refresh, new-task path, and narrow viewports.

Setup and exact commands:

```text
$ cd /tmp/oa-verify42-unnamed-session-20261222/worktree && ./node_modules/.bin/wrangler d1 execute one-agent-logs --local --persist-to /tmp/oa-verify42-unnamed-session-20261222/state/wrangler --file schema.sql -y
rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18842 --persist-to /tmp/oa-verify42-unnamed-session-20261222/state/wrangler
GET / HTTP 200
GET /logs.html HTTP 200
GET /api/logs/health HTTP 200

$ cd /tmp/oa-verify42-unnamed-session-20261222/browser && BASE=http://127.0.0.1:18842 OUT=/tmp/oa-verify42-unnamed-session-20261222/browser/out PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-verify42-unnamed-session-20261222/browser/browsers node smoke.mjs
rc=0
PASS  A0 main page real startup :: {"http":200,"title":"one-agent","bootGone":true}
PASS  D1 unnamed session after reload (VERIFY42-NEW-01) :: {"before":["eda339a6-239b-497d-b8c5-ff7b5fd1be47"],"after":["eda339a6-239b-497d-b8c5-ff7b5fd1be47"]}
PASS  A1 desktop console/page errors :: {"errors":[]}
PASS  B1 new task creates a row and the same row is restored after reload :: {"r0":1,"r1":2,"r2":2,"active0":"993f4353-1acd-4442-b89b-e3a676879999","active1":"e868bce3-620e-4198-a5b8-e7787fdbdefd","active2":"e868bce3-620e-4198-a5b8-e7787fdbdefd"}
PASS  B2 new-task console/page errors :: {"errors":[]}
PASS  C-390x844 narrow viewport: no horizontal overflow, composer in view, drawer opens/closes :: {"innerWidth":390,"scrollWidth":390,...}
PASS  C-320x568 narrow viewport: no horizontal overflow, composer in view, drawer opens/closes :: {"innerWidth":320,"scrollWidth":320,...}
PASS  E1 logs page real startup :: {"http":200,"title":"one agent · 日志台"}
SUMMARY {"PASS":8}
browser-rc=0
```

Evidence: `evidence/browser-smoke.txt`, `evidence/browser-results.json`, `evidence/desktop-boot.png`, `evidence/narrow-390x844.png`, `evidence/narrow-320x568.png`, `evidence/d1.txt`, `evidence/browser-smoke.mjs`.

## New problems section

- Gateway session migration interrupted the first full-suite run and wiped `/tmp` (worktree, browser binaries, state logs). No source loss happened because checkpoint `8718f14` was already pushed; recovered with isolated worktree from remote checkpoint, re-ran npm/browser/wrangler setup, rebuild, gates, and smoke from scratch. No credential value was read or copied.
- The restored shallow repo snapshot lacks historical pre-fix commit objects (`b8a5bda` etc.), so the committed repro evidence uses the reproducible reverse-patch fixture described above instead of relying on old `/tmp` logs. The red assertion (`before=1 after=2`) is preserved.
- Git push over default HTTP/2 hit broker `HTTP 400` for the commit containing the rebuilt bundle; `git -c http.version=HTTP/1.1 -c http.postBuffer=524288000 push origin ...` returned `rc=0` and pushed `9a6f380`. No repo config mutation was needed.
- Pre-existing whole-tree tsc warnings remain (script still `rc=0`; `typecheck:app` `rc=0`), recorded as debt in PLAN. Pre-existing merged script `run_oa_verify42_unnamed_dup_20261222.sh` works (`rc=0`) when run inside a worktree with `node_modules`; its earlier non-zero was only a missing-cwd local toolchain artifact, not a product failure.

## Process section (流程节)

- Resources touched: `/work/one-agent` git worktree metadata; branch `fix/oa-verify42-unnamed-session-20261222`; `/tmp/oa-verify42-unnamed-session-20261222/{worktree,prefix,state,browser}`; npm `node_modules`; local Playwright Chromium; local wrangler dev + D1 persistence; broker push; report directory. Credentials were never read/echoed or committed.
- If a resource is missing: checkout missing → verify `insteadOf` broker rewrite, manually add GitHub→broker rewrite if needed, isolated clone; still unreachable → BLOCKED (`lane_notify blocked`, zero write). npm/Chromium unavailable → UNKNOWN/BLOCKED, never fake PASS. `/tmp` reset → recover from pushed remote checkpoint. Push failure → retry with HTTP/1.1/buffer setting; never force-push or bypass broker.
- Debts into PLAN: merge/deploy/canary out of scope (UNKNOWN, untouched); historical duplicate unnamed rows created before the fix are not auto-cleaned; pre-existing whole-tree tsc warnings remain outside this lane; old committed bundles remain immutable history.

`OA-VERIFY42-UNNAMED-DONE`
