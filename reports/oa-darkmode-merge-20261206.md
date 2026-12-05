# one-agent darkmode merge — OA-DARKMODE-MERGE-DONE

Serial merge lane (sole main writer for this merge), relaying independent verify
3471 `OA-DARKMODE-VERIFY-PASS`. Remote taken explicitly as
`https://github.com/stickland1101/one-agent.git` (never inferred from lease files).

## Gate0 (hard gate, passed before any merge work)
- `mkdir -p ~/.config/git`; copied `/work/credstage/.git-credentials` to
  `~/.config/git/credentials` and `~/.git-credentials`, chmod 600;
  `git config --global credential.helper store` set and read back. Credential
  values were never output and never written to git, reports, or logs.
- `git ls-remote https://github.com/stickland1101/one-agent.git main feat/oa-darkmode-20261205` rc=0, matching the task book exactly:
  - main = `aaca19f533a9b66f51617298277e2970a3a87a30`
  - feat/oa-darkmode-20261205 = `e3b6317f41145c628bbe384e1f13c7141713b7e7`
  - (also read back: verify/oa-darkmode-20261205 = `6ea8586819ba081abae55538259613f0467c46dd`)
- Checkpoints: skeleton-first — `merge/oa-darkmode-20261205` created from main
  aaca19f with only this report skeleton (`bb80ac4`), pushed and ls-remote
  read back BEFORE rebase work; candidate (`829f7aa`) and a seg1 evidence
  checkpoint (`f087443`) were likewise pushed before long test runs, so lease/
  session rotations could not lose the work. Main was re-read at merge time
  and was still `aaca19f` (no advance during this lane; no re-rebase needed).

## Source and candidate construction
- feat base = old main `274d9e03d783e7af1ebec02695b831bc848ca75d`.
  feat commits: `8b39c81` implementation + `e3b6317` implementation report.
- Independent verify: verify/oa-darkmode-20261205 @ `6ea8586`,
  `reports/oa-darkmode-verify-20261206.md`, `OA-DARKMODE-VERIFY-PASS` (3471).
- Target main at merge time = `aaca19f` (contains P2 merge `41cbe33` and vault
  merge `b71ccd3`/`aaca19f` on top of 274d9e0 — feat had to cross both merges).
- Candidate history (on merge/oa-darkmode-20261205):
  `aaca19f` -> `bb80ac4` (seg0 skeleton) -> `75c56cf` (replayed 8b39c81) ->
  `829f7aa` (replayed e3b6317) -> `f087443` (seg1 evidence checkpoint) ->
  this final report commit. Replay was cherry-pick onto main+skeleton, i.e.
  rebase of the two feat commits onto current main.

## Conflicts — per-block disposition (zero conflict markers; both sides retained)
Overlapping files (changed by both main-since-274d9e0 and feat) auto-merged
cleanly; every block was then marker-checked to keep main's functionality AND
feat's dark tokens:
- `src/ui/McpServerConfig.tsx` — main added MCP protocol-mode UI (imports
  `MCP_PROTOCOL_MODES`/`normalizeMcpProtocolMode`, protocol state, select
  `data-testid="mcp-config-protocol"`, protocol in submit/edit payloads);
  feat tokenized only the bottom `styles` constants. Disjoint hunks; candidate
  contains both (grep-verified).
- `src/ui/Terminal.tsx` — main changed `runCommandToBuffer` truncation-reason
  text and timeout/cancel messages with exit codes 124/130; feat tokenized
  only the `styles` constants (`--oa-code-bg/text`, success/error/accent).
  Disjoint; candidate contains both.
- `src/ui/VaultUnlockPanel.tsx` — main added first-time vault initialization
  (probeInitialization effect, `describeInitFailure`, init toggle/form)
  reusing BUTTON/INPUT/NOTICE/ERROR style constants; feat tokenized exactly
  those constants to `var(--oa-…)` with light fallbacks. Disjoint; candidate
  contains both — the new init UI inherits themed styles.
Predicted surfaces that did NOT conflict:
- `src/index.js` ASSET_CSP: main did not touch ASSET_CSP since 274d9e0, so
  feat's hash alignment applied cleanly (independent recompute below).
- `public/index.html` entry: neither side changed the committed entry since
  274d9e0 (still `wave3-app-BZUnn3qe.js` in the candidate); the release/CI
  script switches it at build time (verified below). No conflict.
Candidate diff vs main aaca19f is exactly the feat diff (23 files incl. this
report skeleton): theme.ts + ThemeToggle.tsx (new), wave3-app + 13 ui panels
tokenized, public/index.html + public/logs.html boot shells,
public/assets/index-7282b95bd7.css vars, src/index.js CSP hashes, darkmode
tests (9) + runner, feat report + this merge report. Pure frontend preserved:
execution stays in WebContainer/Pyodide, Worker remains proxy/gateway/D1 log
only; the only new UI element is the functional theme toggle (no decorative
elements). No server execution dependency was introduced.

## CSP — independent recompute (Python hashlib/base64 over inline <script> bodies)
- public/index.html inline #1: `sha256-way6OgrcFZ2uh4WzFZ0a3Sq6luPiOCVMhw/oTdXh+yw=` — IN ASSET_CSP
- public/index.html inline #2: `sha256-ufxZ7fpI6hol0RYv9HWRwhKXzCiVvQ6ruLMf63AukZs=` — IN ASSET_CSP
- public/logs.html inline #1: `sha256-mlhcl8KvRMBubolx1UzRVvtrLvmdAfcDS8F4933afDE=` — IN ASSET_CSP
(Baseline main for contrast: index hashes were `wzQpQEujdNwn9dcUJw3RsOXqDI7oKioq41yvXThKXUM=`
+ `ufxZ…`, and logs.html had no inline theme script; the candidate replaces
the boot-script hash and adds the logs hash accordingly.)

## Dual-side reconciliation (both sides really run, tests/run_oa_wave3_full_suite.sh)
| Run | tests | pass | fail | skipped | rc |
|---|---|---|---|---|---|
| baseline main `aaca19f` (detached worktree) | 615 | 614 | 0 | 1 | 0 |
| candidate (merge branch code @829f7aa) | 624 | 623 | 0 | 1 | 0 |
Per-test-name parsing of both TAP logs:
- Failure-set symmetric difference: **∅** (both empty).
- Skip set identical on both sides (symdiff ∅): the single pre-existing
  `A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]`.
- Pass-only-in-candidate = exactly the 9 new darkmode tests (resolution,
  persistence, applyOaTheme, palette, source audit, boot+CSP, SSR toggle,
  toggle-persist-remount, live system-follow); pass-only-in-baseline = ∅;
  status-changed common names = ∅; names-only-in-baseline = ∅.
For context, the pre-merge lanes measured 606/605/0/1 (main 274d9e0) vs
615/614/0/1 (feat e3b6317) — main since gained the P2/vault tests, candidate
adds the same 9 on top, consistent with the table above.

## Targeted + typecheck gates (candidate)
- `bash tests/run_oa_darkmode_20261205.sh` -> **9/9 pass, 0 fail, rc=0**.
- `tsc -p tsconfig.json` (root) -> **rc=0**; `npm run typecheck:app` -> **rc=0**.
- Baseline main aaca19f: root rc=0 and app rc=0 as well (same commands).

## Production entry (release/CI switch verified in a disposable worktree)
- `bash scripts/build-wave3-release.sh` in a detached candidate worktree ->
  rc=0; produced entry `wave3-app-RuhluSPe.js`
  (sha256 9e6bd87ace2cad9a20eff7b506cd49c622dea91d7fa1d8b352a8beb22af27f57),
  which contains `oa-theme` and `mcp-server-retry`; the script switched that
  worktree's public/index.html line 42 to the new entry.
- The committed candidate public/index.html intentionally still references
  `wave3-app-BZUnn3qe.js`; `.github/workflows/deploy.yml` runs the same
  `scripts/build-wave3-release.sh` in both the CI job and the production
  deploy job on every main push, so production switches to the newly built
  oa-theme bundle at merge/CI time. Build artifacts were NOT committed
  (worktree discarded), matching prior lanes.

## Residual note (preserved from independent verify; NOT fixed here)
The worker-served standalone pages `/container` (`CONTAINER_HTML`, src/index.js:994)
and `/lab` (`LAB_HTML`, src/index.js:1403) still contain high-saturation colors
(e.g. `#2563eb`/`#1d4ed8` primary buttons, `#7ee2a8` badges,
`#5ae6a0`/`#0f2027` template gradient) and do not follow the theme. This is a
pre-existing issue outside the declared palette scope; feat/this merge touch
src/index.js only for CSP hashes. It needs a separate follow-up lane — do not
treat this merge as worker-wide saturation zero.

## Merge to main
- After all gates above were green, main was re-read via ls-remote (still
  `aaca19f533a9b66f51617298277e2970a3a87a30` — no concurrent advance, so no
  stop/re-rebase was triggered) and this branch was fast-forward pushed to
  main (no force-push, no history rewrite, no other lane's commits touched).
- Push readback after the fast-forward push (this seg-final commit is a
  docs-only follow-up on top of it):
  - `git push origin merge/oa-darkmode-20261205:main` -> `aaca19f..180f404`
    (fast-forward, rc=0, no force-push).
  - `git ls-remote` after push: main = `180f404157620df8e91913633dc6bf298d8d97e7`
    = merge/oa-darkmode-20261205 head at that moment; feat unchanged at
    `e3b6317f41145c628bbe384e1f13c7141713b7e7`.
  - `git merge-base origin/main origin/merge/oa-darkmode-20261205` =
    `180f404157620df8e91913633dc6bf298d8d97e7` (branch fully contained in main);
    `git merge-base origin/main origin/feat/oa-darkmode-20261205` =
    `274d9e03d783e7af1ebec02695b831bc848ca75d` (feat's original base, as
    expected after replay). `aaca19f` verified ancestor of new main.
  - New main history added by this merge: `bb80ac4` skeleton -> `75c56cf`
    replayed implementation (8b39c81) -> `829f7aa` replayed report (e3b6317)
    -> `f087443` seg1 checkpoint -> `180f404` this final report, then this
    seg-final docs commit (pushed to both main and the merge branch).
  - The main push triggers GitHub Actions (deploy.yml on push to main),
    which rebuilds via scripts/build-wave3-release.sh and deploys.

OA-DARKMODE-MERGE-DONE
