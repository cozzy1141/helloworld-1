# Online backtest: hardcoded admin id=1 + email-update staleness (2026-12-08)

## Context

- Run 47981787155: `ci` success; `deploy-production` fails at 「线上回测」 with
  42 FAILs. Admin login already passes (production admin row is id=700,
  username `admin`, created by the seed username-upsert fix 050aa27).
- This change fixes group 1 (2 FAILs). Group 2 was investigated only, per
  instruction; no product code was changed for it.

## Group 1 — fixed (test-assumption bugs, `tests/backtest.py` only)

- `session token structure/payload valid (online)`: asserted
  `payload['uid'] == 1`; production uid is 700.
- `admin GET /api/user/:id`: did `GET /api/user/1` expecting username
  `admin`; id 1 is `collin` in production.
- Root cause: the admin id is not stable across environments. The local seed
  creates the admin as id=1; the production seed upserts by username and the
  row keeps its AUTOINCREMENT id (700 at last check, not stable).
- Fix: read the admin id once from the admin login response (`data.id` — the
  login handler returns `ok({id, username})`, `src/index.js` login route) and
  use it in the online token-structure check, the local oracle check, and the
  `GET /api/user/:id` check. No id number is hardcoded anywhere.
- Local verification: `npm run test:unit` rc=0; local backtest 1005/1005
  (admin IS id=1 locally, proving the fix is not prod-only).

## Group 2 — product bug, NOT fixed in this change (decision needed)

- Check: `updated email persisted`. The backtest PUTs a newly created user's
  email to `updated@newapi.local`, then GETs the user and still sees
  `created@newapi.local`.
- Evidence (online log, run 47981787155): the PUT response itself carries the
  NEW email (`用户更新成功`, `data.email` = `updated@...`), while the GET
  3ms later returns the OLD email. The D1 write succeeded; the read went
  stale.
- Verdict: real product bug, not a test bug. The test's expectation matches
  the product's own documented contract ("a ban / token disable / config
  change is visible on the very next read", `src/hotpath_cache.js`).
- Root cause: `GET /api/user/:id` reads through `db.getUserByIdAnyStatus`
  (`src/db.js:753`), which serves a KV-cached user row (TTL 600s,
  `src/hotpath_cache.js` `cacheGetOrLoad`). `adminUpdateUser`
  (`src/index.js:1892`) writes D1, then issues KV.delete + re-put of the
  fresh row (`src/db.js:811-822`), but Cloudflare KV is only eventually
  consistent across edge locations: a read hitting a different colo inside
  the propagation window (up to ~60s) still returns the pre-update cached
  row. It passes locally because miniflare's KV is strongly consistent
  in-process.
- Proposed fix (not implemented here, needs a decision): make the admin
  `GET /api/user/:id` path read through to D1, bypassing the KV user cache
  — admin inspection is low-volume and does not need the auth hot-path
  cache. Keep the `accountAlive` check. The same staleness class can affect
  any immediate read-after-write on a cached user row.

## Out of scope (unchanged, facts only)

- Group 3: 10 billing-oracle mismatches (production D1 group ratios /
  ModelPrice config vs oracle assumptions; local backtest passes 1005/1005).
- Group 4: 22 Anthropic messages — 503, no channel for claude-sonnet-4 in
  production.
- Group 5: 7 gemini — 503, no channel for gemini-2.5-pro under group
  `default`.
