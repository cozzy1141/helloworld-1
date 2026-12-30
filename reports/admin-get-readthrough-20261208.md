# Admin GET /api/user/:id reads through to D1 (group 2 fix, 2026-12-08)

## Context

- Run 47981787155: `ci` success; `deploy-production` fails at 「线上回测」 with
  42 FAILs. Admin login already passes (production admin row is id=700).
- Group 2, `updated email persisted`: the backtest PUTs a newly created user's
  email to `updated@newapi.local`, then GETs the user 3ms later and still sees
  `created@newapi.local`. The PUT response itself carries the NEW email, so the
  D1 write succeeded and the read went stale.

## Root cause (verified in the previous investigation)

- `GET /api/user/:id` read through `db.getUserByIdAnyStatus` (`src/db.js:753`),
  which serves a KV-cached user row (TTL 600s, `src/hotpath_cache.js`
  `cacheGetOrLoad`). `adminUpdateUser` writes D1, then issues KV.delete +
  re-put of the fresh row, but Cloudflare KV is only eventually consistent
  across edge locations: a read hitting a different colo inside the
  propagation window (up to ~60s) still returns the pre-update cached row.
  It passes locally because miniflare's KV is strongly consistent in-process.

## Fix (this change)

- New `db.getUserByIdAnyStatusDirect(DB, id)` (`src/db.js`): plain
  `SELECT * FROM users WHERE id = ?` against D1, no KV. Same row shape as the
  cached read, so `accountAlive` / `adminUserView` behave identically.
- Admin `GET /api/user/:id` (`src/index.js`) now uses the direct read.
- Scope is exactly the admin GET path. The auth hot path, login flow, DELETE
  branch, `updateUserAdmin` / `adminUpdateUser` write path, seed, backtest
  and deploy config are untouched.

## Verification (local)

- New tests in `tests/test_gap050_hotpath_cache.mjs` (4 cases, all pass):
  cached read goes stale after a D1 write (reproduces the mechanism with a
  JSON-aware fake KV); direct read bypasses KV and sees the fresh row with
  zero KV gets; direct read returns null for a missing user; source
  assertion that the admin GET block calls the direct read.
- `npm run test:unit` rc=0 (131 "passed, 0 failed" summaries, 0 NOT OK).
- Local backtest 1005/1005, rc=0 (fresh local D1 + `wrangler dev --local`).
- What local verification CANNOT prove: the cross-colo KV staleness itself
  (miniflare KV is strongly consistent). The online backtest in CI is the
  real check: `updated email persisted` must flip to PASS there.

## Note for the next verifier: test_subscription_payment.mjs live path

- `npm run test:unit` starts no Worker, so `test_subscription_payment.mjs`
  takes its SKIP-ENV path and exits 0 — that is also what CI does.
- If a local Worker IS running on :8787 without the payment stubs
  (`PAYMENT_API_BASE`), the file takes its live path and fails (~44/75,
  all Stripe/Creem channel-credential failures). That is a setup artifact,
  not a regression: verified on a fresh D1 + fresh Worker, and the failing
  assertions never touch the admin user GET path. Do not chase it as a
  failure of this change; run `test:unit` with no Worker up.

## Out of scope (unchanged, facts only)

- Group 3: 10 billing-oracle mismatches (production D1 group ratios /
  ModelPrice config vs oracle assumptions; local backtest passes 1005/1005).
- Group 4: 22 Anthropic messages — 503, no channel for claude-sonnet-4 in
  production.
- Group 5: 7 gemini — 503, no channel for gemini-2.5-pro under group
  `default`.

## CI run

- CI run: TBD (filled after merge; the merge triggers the run).
