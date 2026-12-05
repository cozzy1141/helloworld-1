# Dash mobile F1 CSS fix 20261206

- Status: IN PROGRESS (seg0 skeleton)
- Branch: fix/dash-mobile-f1-20261206 (branch-only; no main write, no deploy, no local packaging)
- Remote (explicit): https://github.com/stickland1101/bridge.git
- Base main: f0f697a16d4da83d03f7e14d63e65c1c700774bb
- Defect basis: conv 3542 mobile merge re-verify PARTIAL F1 — log page `#logSource`
  intrinsic width 393px overflows a 390px viewport. Not introduced by the merge
  (d18049c fixed `.src-add` but missed `.log-tools` / `#logSource`).
- Scope: `.log-tools/#logSource` responsive containment (390px no horizontal
  overflow, touch targets >=44px, no desktop regression).

## Gate0

- Credential staging checked by byte count and mode only (397 bytes, mode 600);
  credential values were not printed or copied into any file/report/prompt.
- `mkdir -p ~/.config/git`, copied staging credentials to the git credential
  store location, `chmod 600`, `git config --global credential.helper store`.
- `timeout 60 git ls-remote https://github.com/stickland1101/bridge.git HEAD`
  -> rc=0, HEAD=f0f697a16d4da83d03f7e14d63e65c1c700774bb (matches stated main).
- Clone: exclusive directory, `--filter=tree:0 --sparse --no-checkout`
  (no `blob:none`, no full/raw clone or fetch).

## Segments

- seg0: this skeleton report. Push + `ls-remote` read-back of the branch.
- seg1: CSS fix in `internal/dash/page.go` (+ targeted regression test).
- seg2: agent-browser local preview verification (390px + desktop, screenshots,
  console/network), targeted + bilateral test reconciliation.
- seg3: final report closure.

## Findings so far

- `internal/dash/page.go`: `#logSource` is a `select.input` inside a `label`
  inside `.log-tools` (flex-wrap). Options are rendered as
  `name + ' · ' + size + ' · ' + age [+ ' [自动]']`, so the select's intrinsic
  (min-content) width can exceed the card content width at 390px; neither the
  label nor the select has `min-width:0` / `max-width:100%` containment.
- d18049c-era mobile rules give `.input` min-height 44px at <=640px, but do not
  constrain `.log-tools` labels/selects horizontally (`.src-add .input` got
  `min-width:0;width:100%`, `.log-tools` did not).

## Verification (pending)

- agent-browser headless (`--session dash-mobile-f1`, skills core + dogfood
  fetched first) against a local build/preview: logs page at 390px and desktop,
  screenshots retained as Drive data products (not committed to git), console /
  network zero errors.
- Targeted Go tests + bilateral failure-set symmetric difference = 0.

DASH-MOBILE-F1FIX-PARTIAL
