# one-agent darkmode merge — OA-DARKMODE-MERGE

Status: IN PROGRESS (intermediate checkpoint pushed to survive lease/session migration; final marker appended at the end of the final version)

## Gate0
- Explicit remote: https://github.com/stickland1101/one-agent.git (never inferred from lease files)
- `mkdir -p ~/.config/git`; copied `/work/credstage/.git-credentials` to `~/.config/git/credentials` and `~/.git-credentials`, chmod 600; `git config --global credential.helper store` read back. Credential values never output or written to git/reports/logs.
- `git ls-remote ... main feat/oa-darkmode-20261205 merge/oa-darkmode-20261205 verify/oa-darkmode-20261205` rc=0:
  - main = aaca19f533a9b66f51617298277e2970a3a87a30 (unchanged at every re-check; no "main advanced" event so far)
  - feat/oa-darkmode-20261205 = e3b6317f41145c628bbe384e1f13c7141713b7e7
  - verify/oa-darkmode-20261205 = 6ea8586819ba081abae55538259613f0467c46dd
  - merge/oa-darkmode-20261205 = bb80ac4 (skeleton, first push) -> 829f7aa (candidate, see below)
- Skeleton-first: branch `merge/oa-darkmode-20261205` created from main aaca19f with only this report skeleton (bb80ac4), pushed and ls-remote read back BEFORE any rebase work.

## Source / candidate construction
- feat base = old main 274d9e03d783e7af1ebec02695b831bc848ca75d; feat commits: 8b39c81 (implementation) + e3b6317 (implementation report). Independent verify PASS @ 6ea8586 (OA-DARKMODE-VERIFY-PASS, reports/oa-darkmode-verify-20261206.md on verify branch).
- Target main = aaca19f (contains P2 merge 41cbe33 and vault merge b71ccd3/aaca19f on top of 274d9e0).
- Candidate = cherry-pick/rebase of 8b39c81 then e3b6317 onto `merge/oa-darkmode-20261205` (main aaca19f + skeleton bb80ac4): new commits 75c56cf + 829f7aa, pushed. History: bb80ac4 -> 75c56cf -> 829f7aa -> aaca19f.

## Conflicts (per-block disposition)
Git auto-merged ALL overlapping files with ZERO conflict markers; each block was then manually verified to retain BOTH sides (main functional changes + darkmode tokens). Overlapping files (touched by both main-since-274d9e0 and feat):
- `src/ui/McpServerConfig.tsx`: main added MCP protocol-mode UI (`MCP_PROTOCOL_MODES`, protocol select `data-testid="mcp-config-protocol"`, protocol field on submit/edit) in the top/middle; feat tokenized the `styles` constants at the bottom. Disjoint hunks; candidate contains both (verified by grep markers).
- `src/ui/Terminal.tsx`: main changed truncation-reason/timeout/cancel messages (exit codes 124/130) in `runCommandToBuffer`; feat tokenized `styles` (code-bg/text, success/error/accent). Disjoint; candidate contains both.
- `src/ui/VaultUnlockPanel.tsx`: main added first-time vault initialization (probeInitialization, `describeInitFailure`, init form/toggle) reusing BUTTON/INPUT/NOTICE/ERROR style constants; feat tokenized those constants (`var(--oa-…)` with light fallbacks). Disjoint; candidate contains both — new init UI inherits themed constants.
Predicted-but-not-conflicting surfaces:
- `src/index.js` CSP hashes: main did not touch ASSET_CSP since 274d9e0, so feat's hash alignment applied cleanly (see CSP section).
- `public/index.html` entry: main still points at `wave3-app-BZUnn3qe.js` (unchanged since 274d9e0); feat also leaves the committed entry unchanged (CI/release switches it — see production entry section). No conflict.

## CSP (independent recompute, Python hashlib+base64 over inline <script> bodies)
- public/index.html (2 inline scripts): sha256-way6OgrcFZ2uh4WzFZ0a3Sq6luPiOCVMhw/oTdXh+yw= IN ASSET_CSP; sha256-ufxZ7fpI6hol0RYv9HWRwhKXzCiVvQ6ruLMf63AukZs= IN ASSET_CSP
- public/logs.html (1 inline script): sha256-mlhcl8KvRMBubolx1UzRVvtrLvmdAfcDS8F4933afDE= IN ASSET_CSP
- Baseline main for contrast: index hashes wzQpQEujdNwn9dcUJw3RsOXqDI7oKioq41yvXThKXUM= + ufxZ… (logs.html had no inline theme script); candidate replaces the boot-script hash accordingly. Worker still only serves assets/CSP — no new server execution dependency (pure frontend constraint preserved).

## Gates run so far (this candidate @829f7aa)
- Targeted: `bash tests/run_oa_darkmode_20261205.sh` -> 9/9 pass, 0 fail, rc=0 (resolution matrix, persistence/hostile storage, applyOaTheme, palette grayscale/saturation/contrast, no-hardcoded-color source audit incl. the 3 auto-merged UI files, boot+CSP audit, SSR toggle, jsdom toggle->persist->remount, jsdom live system-follow).
- Typecheck candidate: `tsc -p tsconfig.json` (root) rc=0; `npm run typecheck:app` rc=0.
- Typecheck baseline main aaca19f: root rc=0; app rc=0 (prior run).
- Full suite candidate (prior completed run): tests/run_oa_wave3_full_suite.sh -> 624 tests / 623 pass / 0 fail / 1 skipped, rc=0. Re-run in progress at this checkpoint (shared-host contention); baseline full re-run queued in same script. Final numbers + per-name symdiff filled in the final version of this report.

## Residual note (preserved verbatim in substance from independent verify)
`/container` (CONTAINER_HTML) and `/lab` (LAB_HTML) standalone pages in src/index.js still contain high-saturation colors (e.g. #2563eb/#1d4ed8 primary buttons, #7ee2a8 badges, #5ae6a0/#0f2027 template gradient) and do not follow the theme. Pre-existing, out of declared palette scope, unchanged by feat (this merge touches src/index.js only for CSP hashes). NOT fixed here — separate follow-up. UI additions in this merge remain functional-only (theme toggle), no decorative elements.

## Production entry
TODO (final): verify scripts/build-wave3-release.sh (CI step on main push) builds a wave3-app entry containing oa-theme + mcp-server-retry and switches public/index.html to it; committed public/index.html intentionally still references the previous entry until CI rebuilds.

## Merge to main
TODO (final): after dual-side reconciliation is green, fast-forward main to this branch (no force-push), push, ls-remote readback of new main head + merge-base. If main moves meanwhile: stop, re-rebase to new main, re-run reconciliation.
