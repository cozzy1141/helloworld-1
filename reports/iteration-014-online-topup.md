# Iteration 014 — online top-up (GAP-014)

## Scope and baseline

* Workspace `/work/newapi`, branch `migration/colab-20261126`. Step 0 verified
  `.git`, `wrangler.toml`, `scripts/`, `schema.sql`; `git pull --ff-only` was
  clean when work started at `3e2cf6c`. Before committing, the branch was
  re-fetched; parallel sessions had advanced it to `197f997`, and this work is
  based on that head (fast-forward only, no force push).
* Upstream baseline: `QuantumNous/new-api` commit
  `185e1e51a0110b09098f466cebbdf4633cea2855` (`chore(deps): 升级 moego …`,
  tagged `relaykit/v0.3.8`), fetched into `/tmp/newapi-upstream-185e1e5`.
* Files changed: **only new files** in the top-up/payment area. No existing
  router/controller/test/report from a parallel session was touched:
  * `src/billing/payment/gap014.js`
  * `src/billing/verify/gap014_worker.js`
  * `tests/test_gap014_topup.mjs`
  * this report.

## What upstream actually does (read before coding)

| Upstream file | Behaviour reused |
| --- | --- |
| `router/api-router.go` | Gateway registration order: Epay → Stripe → Creem → Waffo → Waffo Pancake. Anonymous webhooks `/api/stripe/webhook`, `/api/creem/webhook`, `/api/waffo/webhook`, `/api/waffo-pancake/webhook/:env`; signed-in `/api/user/epay/notify` (GET+POST), `/api/user/{stripe,creem,waffo,waffo-pancake}/{pay,amount}`, `/api/user/topup/info`, `/api/user/topup/self`, `/api/user/amount`. |
| `controller/topup.go` | `getMaxTopUpAmount()` respects wallet ceiling and display type; `ValidateTopUpQuotaCapacity()` checks room for the full credit *before* checkout; `EpayNotify` verifies the provider signature before `RechargeEpay`; completion is idempotent by `trade_no`. |
| `controller/topup_stripe.go` | `webhook.ConstructEventWithOptions` (HMAC `t=…,v1=…`, timestamp tolerance); `checkout.session.completed` credits only when `status=complete` and `payment_status=paid`; `async_payment_succeeded` credits; `expired` / `async_payment_failed` close the order. |
| `controller/topup_creem.go` | `checkout.completed` + `request_id` + `order.status=paid`; SDK webhook secret verification. |
| `controller/topup_waffo.go` / `topup_waffo_pancake.go` | `PAYMENT_NOTIFICATION` / `PAY_SUCCESS` and `merchantOrderId`; Pancake `order.completed`, `mode` must match the webhook `:env` segment, `order_merchant_external_id` carries the trade number. |
| `model/topup.go` | Transaction + `WHERE status = pending` CAS, provider check, wallet ceiling check, `alreadyDone` on replay. |

## Reusable-solution search (adopt / not adopt)

| Candidate | Decision | Reason |
| --- | --- | --- |
| `src/billing/payment/epay.js` (sorted/filtered MD5 signing, `verifyEpayCallback`) | **Adopt** | Exact upstream Epay protocol, already dependency-free and testable; the new layer calls it instead of rewriting MD5. |
| `src/billing/payment/stripe.js` (`verifyStripeWebhook`, `createCheckout`, `buildStripeSignatureHeader`) | **Adopt** | WebCrypto HMAC implementation of `webhook.ConstructEvent`; injected fetch keeps tests offline. |
| `src/billing/payment/creem.js` (`verifyCreemWebhook`, product catalog, checkout) | **Adopt** | HMAC-SHA256 hex verification + product price/quota mapping already matches upstream `checkout.completed`. |
| `src/billing/payment/waffo.js` and `waffo_pancake.js` (RSA-SHA256 verify, event parsers, env constants) | **Adopt** | Provider-specific body signatures and event shapes; new code only normalises them to one settlement entry point. |
| `src/billing/topup.js` (`createTopUp`, `completeTopUp`, `markTopUpStatus`, `topUpQuota`) | **Adopt** | Existing `ON CONFLICT(trade_no) DO NOTHING` and CAS `pending → success` are the idempotency mechanism. |
| `src/billing/safe_quota.js` (`MAX_WALLET_QUOTA`, `safeQuota`) | **Adopt** | Local counterpart of upstream `common.MaxWalletQuota` / saturation policy. |
| Upstream Go controllers copied verbatim | **Not adopt** | Go + GORM + gin cannot run in the Workers runtime; only their protocol/semantics are ported. |
| Adding Stripe/Creem/Waffo npm SDKs | **Not adopt** | Would add real network clients and secrets to a unit-test path; the existing adapters already implement the official verification algorithms and accept injected `fetch`. |
| Third-party “new-api top-up” forks / generic payment aggregators | **Not adopt** | Different trade-no and signature contracts, unknown maintenance and credential handling; no need to widen the supply chain. |
| Directly editing `src/index.js` to mount routes | **Not adopt** | Four parallel sessions are editing the same branch; a separate verifier-worker entry (`src/billing/verify/gap014_worker.js`) mounts the new endpoint without touching the shared router. |

## New implementation

`src/billing/payment/gap014.js` exports:

* `GAP014_CHANNEL_ORDER` — upstream registration order; `createGap014Channels(env, options, { fetchImpl })` builds all five adapters with injectable fetch.
* `maxTopUpAmount()`, `validateTopUpCapacity()`, `createGuardedTopUp()` — upstream pre-checks (wallet room, amount range, trade-number sanity, provider allowlist) before an order exists.
* `startTopUpCheckout()` — guard → D1 order → provider checkout in upstream order; gateway failures close the pending order and return `{ok:false, reason:'gateway'}` instead of throwing.
* `verifyGatewayCallback()` — delegates each callback to that provider's official verifier. Creem test-mode and Pancake test-mode “skipped verification” results are treated as **failures**, never as success.
* `settleVerifiedCallback()` — extracts trade number and paid status from the verified event, then calls the existing `completeTopUp()` CAS. Replays return `alreadyDone:true` with zero extra quota; unpaid/informational events are no-ops; expired/failed events close pending orders.
* `queryTopUpStatus()` and `handleTopUpStatusRequest()` — `GET /api/user/topup/status?trade_no=…`, authenticated by delegating to `handleBilling`'s `/api/user/topup/self`; owner-scoped, exact trade-number match.

`src/billing/verify/gap014_worker.js` mounts that single new route and forwards
everything else to the existing billing verifier worker. No production worker
file is modified.

## Unit tests (all gateways mocked, fake keys only)

Command: `node tests/test_gap014_topup.mjs` → **25 passed, 0 failed**.

Coverage: ordered channel registry; five pending orders with mocked checkout
URLs and official request fields; capacity guard (no gateway call when the
wallet cannot accept the credit); invalid provider/amount/trade number and
duplicate trade number; Epay MD5 valid/forged/wrong-key; Stripe HMAC valid,
tampered body, stale timestamp, bogus signature; Creem HMAC valid/forged,
unsigned test mode refused; Waffo RSA valid/forged/wrong key; Pancake RSA valid,
forged and skipped verification refused; one replayed callback per provider
credits exactly once; forged callbacks never credit; unpaid events and
expired/failed events; provider mismatch and foreign trade number; HTTP 503
from each gateway; owner-scoped status query and authenticated HTTP handler.

D1 is an in-memory `node:sqlite` fake; RSA keys are generated at runtime; all
URLs, IDs and secrets are `*.example.test` / `*_fake` test values. No network
call and no real gateway credential was used. Focused regressions:
`node tests/test_gap033_topup.mjs` → 7 passed, 0 failed (existing billing
payment/top-up paths unchanged).

## Checkpoint and full isolated backtest

* Checkpoint commit: `0c4c792142e16fa50a3a77647fedff9a6a743588`
  (`feat(topup): add GAP-014 online top-up orchestration for five gateways`).
  Pushed after `git pull --rebase` with autostash protecting the parallel
  sessions' uncommitted files; `git ls-remote origin
  refs/heads/migration/colab-20261126` returned exactly that hash. No force
  push, no shared router/report file staged.
* Isolated worktree: `git worktree add --detach /tmp/gap014-bt 0c4c792`, with a
  symlinked `node_modules`, a gitignored `.dev.vars` in the worktree containing
  `GITHUB_CLIENT_SECRET` fake value, `GITHUB_OAUTH_MOCK=1`,
  `EMAIL_VERIFY_ENABLED=true`, `EMAIL_MOCK=1` and
  `JWT_SECRET=dev-only-insecure-secret-change-me`. `wrangler dev --local
  --port 8837 --ip 127.0.0.1 --persist-to /tmp/gap014-bt-state2` — a port and
  D1 state not used by anybody else (a parallel session owns `:8892`; `:8787`
  was never touched). Fresh `schema.sql` + a fresh `scripts/seed.py` payload
  were applied to that D1 before startup. Only this session's workerd was
  stopped afterwards.
* First attempt (discarded): the committed head `197f997` from the parallel
  GAP-011 session referenced `PLAYGROUND_PATH` in `src/index.js` without its
  import, so token-authenticated `/v1/*` calls returned
  `PLAYGROUND_PATH is not defined` and the oracle crashed after 6 unrelated
  failures. This was parallel-session interference, not a GAP-014 regression.
  The parallel session's uncommitted `src/index.js` / `src/billing.js` fixes
  were copied **into the isolated worktree only** (never committed, never
  written into `/work/newapi`), a new D1 state was seeded, and the full run was
  repeated.
* Authoritative result:
  `JWT_SECRET=dev-only-insecure-secret-change-me python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8837`
  → **993/1003 passed** (process exit 1 because the 10 known baseline failures
  remain). Failure set is item-for-item identical to
  `reports/backtest-local.md`: 9 × `pxr: …` and 1 ×
  `gemini-stream: fragmented functionCall args reach chat as one call`. New
  failures: 0; missing baseline failures: 0. Generated reports stayed in the
  isolated worktree; the parallel sessions' dirty
  `/work/newapi/reports/backtest-local.{json,md}` were not overwritten.
* Cleanup: isolated `:8837` worker stopped, temporary worktree and both D1
  state directories removed. No credential or real gateway URL was committed.

GAP-014-DONE
