# OA history slice — 20261203 — CHECKPOINT 0 (skeleton pushed)

Branch `feat/oa-history-slice-20261203` @0b98f5e (based on main 095b674).

## Gate0 (creds via /work/credstage, this time)
```
test -f /work/credstage/.git-credentials   → present (root, 0600)
git config --system|--global credential.helper "store --file=/work/credstage/.git-credentials" → rc=0
timeout 60 git ls-remote https://github.com/stickland1101/one-agent.git HEAD
  095b674d1b251110b62382947baef946fcc11369	HEAD   rc=0
```
Clone: `/work/oa-hi-2f526ef7` — `--filter=tree:0 --no-checkout --sparse`, sparse `/*` minus `data/`.
Branch HEAD `0b98f5e`; `origin/main` = `095b674` (parent of the branch commit).

## Lane gap being closed
`SessionHistoryStore` (durable) and `SessionStore` (localStorage mirror) both existed,
but the shell's three user-facing entry points were mirror-only:

| entry | before | bug |
|---|---|---|
| list | `sessionStore.list()` + one mount-time merge | durable-only row (mirror evicted/cleared/other tab) invisible after mount |
| restore | `sessionStore.get(id)`; `undefined` → `return` | click on durable-only session does nothing, no message |
| delete | `void history.remove(id)` fire-and-forget | durable remove failure → row disappears now, record resurrects on reload |

## Segment 0 (this checkpoint)
New module `src/app/session-history-wiring.ts` — `SessionHistoryGateway` with
`list() / restore(id) / delete(id)`, precedence rules in one testable place:
- list   = durable ∪ mirror, newest-per-id wins, hydrate mirror via `merge`;
- restore= mirror first, durable fallback, decoded (entries count), durable hit merged back;
- delete = mirror + durable as one op, durable failure rolls the mirror row back
           (`DELETE_FAILED`), unknown id is idempotent (`existed:false`), per-id in-flight coalescing.

`tsc -p tsconfig.app.json` → rc=0 at this commit.

Next: wire `wave3-app.tsx` (mount list, active-session restore, delete) onto the gateway,
add `tests/oa_history_wiring_20261203.test.ts`, secret-surface assertions
(128 cap + CREDENTIAL_SHAPES byte-identical), full suite, real-machine list/restore/delete.

OA-HISTORY-CHECKPOINT0
