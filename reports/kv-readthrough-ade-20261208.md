# KV read-through fixes A + D + E (2026-12-08)

## Context

- Run 47993494581 (head `bd2f90e`): `ci` success; `deploy-production` fails
  at 「线上回测」 — 736/829 passed, 31 skipped, **62 FAIL**.
- Investigation `investigate/group3-mrl-20261208` (@704d12d,
  `reports/group3-mrl-investigation-20261208.md`): 32 of the 33 remaining
  failures share one root-cause class — read-after-write staleness through
  the KV hot-path cache (GAP-050). Writers do D1-write-then-`KV.delete`; a
  read landing on a colo the delete has not reached returns the pre-write
  value (propagation window up to ~60s).
- This change implements the investigation fixes A + D + E. B1 (relay
  reads pricing/group ratios from D1 per request) vs C (backtest polls after
  each config PUT) is still an open decision and is NOT implemented here.
- Groups 4/5 (22 Anthropic + 7 Gemini, 503 no channel in production) are
  out of scope — they await API keys from the user.

## Fix A — admin read paths bypass the KV cache (product)

Same pattern as bd2f90e (admin `GET /api/user/:id` via
`getUserByIdAnyStatusDirect`): new direct-D1 readers, used only by the
three admin read endpoints. Same return shapes as the cached reads.

- `src/groups.js`: `getRatioMapsDirect(DB)` → `loadRatioMapsUncached(DB)`.
- `src/model_pricing.js`: `loadModelPricingDirect(DB)` →
  `loadModelPricingUncached(DB)`.
- `src/index.js` switches, admin paths only:
  - `handlePricing` — `GET /api/pricing` (both the ratio maps and the
    pricing snapshot).
  - `handleGroup` — `GET /api/group/ratio` (and `GET /api/group/`), plus
    the PUT response re-read so it reflects the just-written map.
  - `handleOption` — `GET /api/option/` root, `GET /api/option/model_pricing`,
    and the two PUT/POST response re-reads (`rest_model_ratio`,
    pricing-key update) so they reflect the just-written values.
- NOT switched (deliberate): every relay/billing hot-path caller
  (`src/relay/mjproxy.js`, `src/tasks/http.js`, `src/index.js` relay
  sections, `handleUser`, `handleChannel`, `handleRatioConfig`,
  `handleAutoGroupsAdmin`) keeps the cached reads. `GET /api/pricing`
  is also served to signed-in dashboard users (not admin-gated), so the
  direct read adds two small D1 queries per pricing-page load — accepted
  as the price of read-after-write correctness on an admin surface.
- What A can flip in CI: the admin read-after-write assertions —
  `pricing reflects new ratios`, `group_group_ratio persisted`,
  `group_group_ratio override applied to vip viewer`,
  `options: override persists and merges with catalog defaults`,
  `pricing: reflects live ModelRatio override (2)`,
  `pricing: ModelPrice switches quota_type to fixed price`.
  It does NOT fix the relay billing assertions (spent values) or the mrl
  checks — the relay still bills and rate-limits from the KV-cached
  snapshot / user row, which is the B1/C decision.

## Fix D — atomic admin quota adjustment (product bug, lost update)

- Root cause: `manage add_quota subtract` — `adminManageUser`
  (`src/index.js:1947`) computed the new absolute quota from the
  KV-cached user row, so a subtract running on a colo the previous add
  invalidation had not reached overwrote D1 with a stale base: add +5000
  then subtract 234 landed at 1000 = 1234-234 instead of 6000 = 6234-234.
  Unlike the billing checks (which only mis-READ), this one mis-WRITES.
- `src/db.js`: new `adjustUserQuotaAtomic(DB, id, {mode, value, base, user,
  requestId})`. The delta is applied by the UPDATE itself — saturating
  `MIN()` for credits, a conditional `quota >= ?` for debits (same
  patterns as `saturatingAddColumn` / `deductUserQuota`) — so no read is
  needed for correctness and concurrent adjustments cannot lose each
  other. `base` (a D1-direct read, audit only) lets the signed delta
  actually applied be computed exactly; the returned quota is re-read
  from D1. A 0-change UPDATE (subtract with insufficient balance)
  returns `insufficient` and writes no log row, so a delta that never
  happened is never recorded. The manage-log + aggregate statements are
  shared with `setUserQuotaAbsolute` via `quotaManageLogStatements`
  (behaviour unchanged for override).
- `src/index.js` `adminManageUser`: the add_quota branch now reads the
  base from D1 directly (`getUserByIdAnyStatusDirect`) and routes
  add/subtract through `adjustUserQuotaAtomic`. Override keeps
  `setUserQuotaAbsolute` (absolute write, no balance dependency). Role
  checks still use the cached target row, as before.

## Fix E — bounded retry on strict KV.delete (revocation robustness)

- Root cause: `delete token success` — `KV.delete` threw during strict
  first-invalidation (`deleteToken`, `src/db.js:218` →
  `invalidateTokenById` → `cacheDeleteStrict`), so the D1 UPDATE never ran
  and the token stayed live. Failed in 1 of 3 runs: most likely a transient
  KV service error amplified by the fail-closed design (GAP-034 KVFIX).
- `src/hotpath_cache.js` `deleteKeys`: the strict branch now retries each
  key `KV.delete` up to 3 attempts total (backoff 50ms, 200ms) before
  throwing. Fail-closed is unchanged — a delete that still fails after the
  retries throws and the D1 write never runs. The full underlying error is
  logged to the Worker console (`[hotpath] strict KV.delete failed for
  <key> after 3 attempts: <detail>`, retrievable via wrangler tail /
  dashboard) and kept in the thrown message; the API still only surfaces a
  truncated copy to callers. Non-strict deletes keep their best-effort
  single attempt.

## Local verification

- `tests/test_gap050_hotpath_cache.mjs`: 34 passed, 0 failed (12 new
  tests: stale-cache mechanism + direct-read bypass for ratios and
  pricing, handler-wiring source assertions, relay-path guard, atomic
  subtract/add/saturation/insufficient, strict-delete retry / fail-closed /
  best-effort guard).
- `npm run test:unit`: rc=0 (131 "passed, 0 failed" summaries, 0 NOT OK).
- Local backtest: 1005/1005, rc=0 (fresh local D1 + wrangler dev; miniflare KV is strongly
  consistent, so the stale-read bugs cannot be reproduced locally — the
  online CI run is the real verification for A/D/E).

## Out of scope (unchanged)

- B1 vs C (relay billing assertions, mrl checks) — open decision.
- Groups 4/5 (no Claude/Gemini channels) — await keys/token from user.
- seed.py, backtest.py, deploy.yml, offline-echo fallback — untouched.

## CI run: 48084466648 (2026-12-08 ~23:12 CST, head 82720a6)

- ci job: success. deploy-production: deploy + seed steps success,
  线上回测 failed (expected — full green needs B1/C + groups 4/5).
- Result: **743/829 passed, 31 skipped, 55 FAIL** (was 736/829, 62 FAIL
  on run 47993494581). **+7 net, 0 new failures.**

Flipped to PASS (7 = 6 from A + 1 from D):
- A: group_group_ratio override applied to vip viewer; group_group_ratio
  persisted (nested map); pricing reflects new ratios; pricing: reflects
  live ModelRatio override (2); pricing: ModelPrice switches quota_type
  to fixed price; options: override persists and merges with catalog
  defaults.
- D: manage add_quota subtract (quota 6000 after +5000 add — the lost
  update is fixed).

Remaining 55 FAIL:
- delete token success (1): fix E did NOT flip it this run. The retry is
  live (same deploy as the A/D flips), so KV.delete failed all 3 attempts
  in ~250 ms for key g050:token:f866... — the underlying KV error is
  still not visible: the CI log truncates it at 100 chars and the full
  copy E logs to the Worker console needs Cloudflare credentials the
  control plane does not have to retrieve. Not a new failure mode
  (failed 1 of 3 runs before); no speculative second fix bundled.
- Relay/oracle billing (17): vip-group billing matches oracle (0.5x);
  vip costs less than default at same usage (oracle); relay exposes
  x-newapi-group-ratio 1 / 0.5 (oracle); token group overrides default
  user group for billing (0.5x oracle); override billing matches oracle
  (0.2x); options: relay bills with configured ModelRatio (oracle);
  options: fixed ModelPrice bills 5000 quota per request (oracle);
  messages: usage: user_quota appears after opt-in toggle (oracle);
  embeddings x3; moderations x2; rerank x3; completions x1. All need
  B1 or C — as predicted, A does not touch the relay path.
- mrl (8): all unchanged, need B1 or C.
- Groups 4/5 (29): messages x10, messages stream x12, gemini x7 —
  no channels, unchanged.
