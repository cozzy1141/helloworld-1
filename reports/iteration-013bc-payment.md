# Iteration 013b / 013c — payment channel wiring (Epay, Stripe, Creem, Waffo, Waffo Pancake)

Date: 2026-11-25 · Workspace `/work/newapi` · Upstream reference
`QuantumNous/new-api @ 185e1e5` (local clone `/tmp/upstream-new-api`)

Scope: **wiring only.** `src/billing/index.js` already implemented the whole
upstream payment surface (GAP-013/014) but the host router never dispatched to
it for the third-party gateway paths. This iteration opens those paths in
slices 013b (Epay) and 013c (Stripe / Creem / Waffo / Waffo Pancake), keeps
each channel's own enablement rules (compliance → credentials → pay methods)
inside the module, and fixes the real defects found while driving the live
suite. No gateway was rewritten; `src/billing/payment/*.js` are unchanged in
this iteration.

Not in scope: subscription plan CRUD (done in 013a), the admin quota-edit path
(GAP-041b), and third-party SDKs (see §4).

---

## 1. What was unblocked, and by what

The single wiring lever is `src/billing/activation.js::isFirstBatchBillingPath`
(the gate `src/index.js` consults before delegating to `handleBilling`). The
host router is owned by three parallel sessions, so the gate — not the router —
is where a slice is enabled.

| Slice | Paths now dispatched | Upstream handler |
|---|---|---|
| 013b | `POST /api/user/pay` | `controller/topup.go:291 RequestEpay` |
| | `GET\|POST /api/user/epay/notify` | `controller/topup.go:415 EpayNotify` |
| | `POST /api/subscription/epay/pay` | `controller/subscription_payment_epay.go` |
| | `GET\|POST /api/subscription/epay/notify` | `…/subscription_payment_epay.go` notify |
| | `GET\|POST /api/subscription/epay/return` | browser return page |
| 013c | `POST /api/user/{stripe,creem,waffo,waffo-pancake}/pay` | `controller/topup_stripe.go:154`, `topup_creem.go:153`, `topup_waffo.go`, `topup_waffo_pancake.go` |
| | `POST /api/user/{waffo,waffo-pancake}/amount` | amount previews (`RequestAmount`) |
| | `POST /api/subscription/{stripe,creem,waffo-pancake}/pay` | `controller/subscription_payment_{stripe,creem,waffo_pancake}.go` |
| | `POST /api/stripe/webhook` | `controller/topup_stripe.go:164 StripeWebhook` |
| | `POST /api/creem/webhook` | `controller/topup_creem.go:238 CreemWebhook` |
| | `POST /api/waffo/webhook` | `controller/topup_waffo.go` |
| | `POST /api/waffo-pancake/webhook/:env` | `controller/topup_waffo_pancake.go` |

`/api/user/topup` stays method-gated: `POST` is the redemption-code endpoint
owned by `handleUser`, `GET` is the admin top-up order list owned by billing.
Opening a path never makes an unconfigured channel payable — each handler
re-checks compliance and credentials and answers 403 / "not configured"
exactly like upstream.

---

## 2. Upstream vs. local parity (what drove the fixes)

| Concern | Upstream | Local (after this iteration) | Verdict |
|---|---|---|---|
| Epay notify enablement | `payment_webhook_availability.go:113` → compliance + `PayAddress`/`EpayId`/`EpayKey` + `len(PayMethods) > 0` | same three gates in `epayNotify` (pay-method gate added) | fixed |
| Epay notify, verified non-success event | logs the event, still writes `success` so the provider stops retrying (`topup.go:494-500`) | previously wrote `fail` for every non-`TRADE_SUCCESS` callback | fixed |
| Epay amount preview floor | `RequestAmount` rejects `<= 0.01`; `RequestEpay` rejects `< min` | `previewAmount` rejected only `< 0.01` | fixed |
| Epay signing | go-epay `CreateUrlString`: values unencoded, `md5(sorted k=v & … + key)`, `sign_type` excluded; hex **lowercase** | `payment/epay.js` identical (lowercase hex) — the *test* uppercased it | test fixed |
| Epay credit | `RechargeEpay` → `WalletQuotaFromDecimalStrict(Amount × QuotaPerUnit)`, row-locked, status-checked | `completeTopUp` via `safeQuota` + `WHERE status = 'pending'` CAS | parity |
| Stripe enablement | `isStripeTopUpEnabled`: compliance + `StripeApiSecret` + `StripeWebhookSecret` + `StripePriceId` | `ch.stripe.configured` + compliance | parity |
| Stripe console redirects | `ValidateRedirectURL` on caller-supplied `success_url` / `cancel_url` (http(s) + trusted host list) | `trustedRedirectHost()` added; untrusted → `支付成功/取消跳转地址不在受信域名列表内` | added |
| Stripe webhook | `ConstructEventWithOptions` (±tolerance), `checkout.session.{completed,async_payment_succeeded,async_payment_failed,expired}`, credited `Money × QuotaPerUnit` | identical; event id claim table gives replay idempotency | parity |
| Creem enablement | `isCreemTopUpEnabled`: compliance + `CreemApiKey` + non-empty `CreemProducts`; webhook additionally needs `CreemWebhookSecret` | same | parity |
| Creem credit | `RechargeCreem`: `WalletQuotaFromDecimalStrict(Amount)` — **no** `QuotaPerUnit` | `topUpQuota('creem') = trunc(amount)` — the *test* expected ×500000 | test fixed |
| Creem webhook errors | unknown order → `400` (retryable server-side decision belongs to the provider), unpaid `checkout.completed` → no-op `200` | same | test fixed to expect 400 |
| Waffo enablement | `WaffoEnabled` + api/private/public key triple (`Sandbox*` twins) | `waffo.js::topUpEnabled()` identical | parity |
| Waffo webhook reply | JSON `{message}` signed in `x-waffo-signature` | identical (`signResponse`) | parity |
| Waffo Pancake enablement | compliance + merchant id + private key + product id; **every** event carries its own `test`/`prod` mode | same; webhook accepts `x-waffo-signature` and `waffo-pancake-signature` | relaxed header spelling |
| Subscription order completion | `CreateUserSubscriptionFromPlanTx` re-checks `MaxPurchasePerUser` inside the transaction, then `upsertSubscriptionTopUpTx` mirrors the order into `topups` (amount 0, status success) as history | same; the mirror row is why a completed subscription order legitimately has a `topups` row | test fixed |
| Reset task | `ResetDueSubscriptions` only resets rows whose plan has a reset period **and** whose aligned `next_reset_time` is due; a plan with `never` is never reset | `computeReset` mirrors it, including the "period became never → stop scheduling" branch | test fixed |
| Pagination | `common.GetPageQuery`: `p` / `page_size`, legacy `ps` / `size`, default `ItemsPerPage = 10`, cap 100 | `parsePagination` had `toInt(null) → 0 → clamp(min)` so an absent `page_size` collapsed to **1** | fixed |

---

## 3. Defects fixed in product code

1. `src/billing/activation.js` — new gate file; wires 013b/013c paths, method-aware
   on `/api/user/topup`, prefix-aware on `/api/waffo-pancake/webhook/`.
2. `src/billing/index.js`
   - `ownsBillingPath(path, method)` + exported `isBillingPath()`. The old
     fallthrough was `return own ? fail('not found', 404) : null` with **no
     `own` binding anywhere** — a `ReferenceError` that turned every path the
     module did not handle into a 500 instead of "not mine, keep routing". The
     list is now explicit, method-aware, and exported for the host router.
   - `trustedRedirectHost()` + `startStripe(…, request)` — validates
     `success_url`/`cancel_url` before a checkout session is created (upstream
     `ValidateRedirectURL`).
   - `previewAmount` floor `<= 0.01` (upstream `RequestAmount`).
   - `epayNotify`: pay-method gate; verified non-success callback → `success`.
   - `pancakeWebhook`: accept `waffo-pancake-signature` as well.
   - `POST /api/option/payment_compliance` now requires an admin (it was
     reachable by any logged-in user — a compliance bypass).
3. `src/billing/util.js` — `parsePagination` explicit-null handling, `p`/`page`
   and `page_size`/`ps`/`size` aliases, default 10 (upstream
   `common.ItemsPerPage`), cap 100. Symptom before: `/api/user/topup` returned
   one row per page and the admin "keyword search" looked like it ignored the
   filter.

No behavioural change was needed in `payment/{epay,stripe,creem,waffo,
waffo_pancake}.js`; their only working-tree diff (`safeQuota` clamping in
`creem.js` / `invoice.js`, plus `topup.js` / `subscription.js` / `billing.js`)
predates this iteration (GAP-041a) and is untouched here.

---

## 4. Reusable OSS: evaluated, and why not adopted

| Candidate | What it would give us | Decision |
|---|---|---|
| `stripe` (stripe-node) | typed client, `webhooks.constructEvent`, retries | **rejected.** The module needs three calls (create session, retrieve session) and one HMAC verify; `payment/stripe.js` already implements `t=…,v1=…` verification in ~40 lines against `crypto.subtle`. Adding the SDK costs bundle size and node-only `Buffer` paths for no parity gain. |
| `creem` official SDK | checkout links + signature helper | **rejected** — thin REST wrapper; the upstream Go code also calls the REST API directly (`genCreemLink`), and the webhook signature is one HMAC-SHA256 hex compare. |
| `waffo-go` (upstream's SDK) | signed order create + signed webhook reply | **rejected as a dependency** (Go only), **adopted as a protocol spec**: `payment/waffo.js` + `payment/pem.js` reproduce `utils.Sign` (base64 RSASSA-PKCS1-v1_5-SHA256, base64 DER keys, no PEM armour) exactly and are verified by an independent signer in the suite. |
| `go-epay` (upstream's Epay SDK) | `CreateUrlString` / `Verify` | **rejected as a dependency** (Go only), reimplemented in `payment/epay.js` (unencoded values, sorted MD5 content+key, lowercase hex, RSA-SHA256 branch). |
| `tweetnacl` / `@noble/hashes` | MD5 / SHA-256 in pure JS | **rejected.** Workers + `nodejs_compat` expose `node:crypto` and `crypto.subtle`; the container's Node 24 provides both, so no vendored crypto. |
| `zod` / `ajv` for body validation | schema validation of `{amount, payment_method, …}` | **rejected.** Handlers already normalise through tiny helpers (`toInt`, `str`, `parseAmountDiscount`), and a validator would not change the upstream-parity error messages the dashboard shows. |
| Existing in-repo `src/billing/*` + `safe_quota.js` | the whole settlement/idempotency layer | **adopted.** All crediting paths go through `safeQuota` / `topUpQuota` / `completeTopUp` (GAP-041a) — this iteration only wired routes into them. |

Net: **zero new runtime dependencies**; the only reused artefacts beyond the
repo are the upstream Go sources as the specification (read, not vendored).

---

## 5. Changed files

Product:

- `src/billing/activation.js` — **new** (97 lines): slice gate. The only file
  `src/index.js` needs to reach.
- `src/billing/index.js` — +134/−~20: `ownsBillingPath`/`isBillingPath`,
  `trustedRedirectHost` + stripe redirect validation, amount floor, Epay notify
  gates, Pancake header, admin check on the compliance option.
- `src/billing/util.js` — `parsePagination` rewritten to upstream `PageQuery`
  semantics (default 10, `ps`/`size` aliases).

Tests / harness:

- `tests/test_subscription_payment.mjs` — 14-section live suite: verifier-secret
  plumbing (`EPAY_KEY`, `STRIPE_WEBHOOK_SECRET`), compliance bootstrap,
  per-test quota reset, upstream-correct expectations (creem credit units,
  AmountDiscount money, mirrored subscription history row, reset-period rules,
  lowercase Epay hex), D1-CLI retry, epay callback-address probe.
- `tests/test_subscription_payment_unit.mjs` — pins the new pagination
  contract (`p`/`page_size`/`ps`/`size`, default 10).
- `tests/test_gap013a_wiring.mjs` — the "third-party stays closed" probe became
  "third-party is dispatched (never 404)", so a gate regression fails loudly.
- `tests/verify_subscription_payment.mjs` — two additions on top of the
  existing verifier: `--var PUBLIC_BASE_URL=…` per spawn (absolute Epay
  callback address, re-derived after a port-collision retry) and
  `STRIPE_WEBHOOK_SECRET` exported to the suite so salted webhooks verify.

Untouched by design: `src/index.js`, `src/auth/*`, `src/tasks/*`,
`src/responses.js`, `src/protocol_convert.js`, `tests/backtest.py`.

---

## 6. Test results

All numbers from this workspace; commands reproducible as shown.

| Suite | Command | Result |
|---|---|---|
| Live payment suite (isolated verifier, fresh D1 + seed) | `SKIP_FULL_BACKTEST=1 node tests/verify_subscription_payment.mjs` | **70/70 passed, 0 skipped** (exit 0), log `/tmp/verify-013bc-full2.log` |
| Unit contract suite | `node tests/test_subscription_payment_unit.mjs` | **35/35** |
| Quota-clamp suite (GAP-041a) | `node tests/test_safe_quota.mjs` | **29/29** |
| First-batch wiring e2e (real router, :8787) | `node tests/test_gap013a_wiring.mjs` | **7/7** |
| Full backtest (shared dev `:8787`) | `python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8787` | **974/981**, exit 1 — identical to the recorded baseline; `reports/backtest-local.*` restored |

Backtest failures are the seven known, pre-existing ones (3 × oracle
session-cookie, 3 × pxr chain, 1 × gemini-stream fragmented `functionCall`);
`tests/backtest.py` itself was not modified. Suite progression across this
iteration: 49/70 → 60/70 → 67/70 → 69/70 → 70/70.

### Webhook replay → credit exactly once (acceptance)

Each provider's replay is exercised live inside the suite, all green
(`/tmp/verify-013bc-full2.log`):

| Test | Mechanism proven |
|---|---|
| `epay notify: TRADE_SUCCESS credits quota exactly once (idempotent)` | second identical signed GET notify credits nothing; `success` still returned |
| `epay notify: unpaid status is acknowledged without credit` | verified non-success → `success`, no credit |
| `epay notify: order created by another channel is not credited` | provider/row mismatch is refused |
| `stripe webhook: complete+paid credits Money × QuotaPerUnit once` | same event id twice → one credit |
| `stripe webhook: unpaid completion does not credit` / `expired … failed` | status transitions without crediting |
| `creem webhook: same-event replay is deduped across orders` | event-id claim table is provider-wide |
| `creem webhook: unknown order is refused with 400` | unknown order is retryable, not credited |
| `waffo webhook: PAY_SUCCESS credits once; response is signed` | replay no-op, signed ack |
| `waffo-pancake webhook: unknown order acknowledged without credit` | ack without credit |

### Suite repairs worth flagging (test-vs-product, not product bugs)

The suite had drifted from upstream in six places; each fix cites the upstream
line it now matches (see §2):

1. Creem credits `amount` as quota units — not `amount × QuotaPerUnit`.
2. Stripe/Creem `money` must reflect `AmountDiscount` (`10 → 9.00`).
3. A completed subscription order *does* create a zero-amount `topups` history
   row (`upsertSubscriptionTopUpTx`).
4. A `quota_reset_period = never` plan is never reset — the fixture had to use a
   real period with a reset that is aligned and due.
5. Epay signatures are lowercase hex.
6. Unknown Creem order → 400 (not 5xx); the retry decision is the provider's.

---

## 7. Residual risks / notes for the next iteration

- **Epay key source.** `payment/epay.js` reads `options.EpayKey` only
  (upstream parity: it is an operation setting). The verifier also injects
  `EPAY_KEY` into the worker env; that variable is inert for Epay and is now
  mirrored into the option by the suite so worker and suite sign with one key.
  If a deployment expects `EPAY_KEY` to win, that is a deliberate upstream
  divergence to decide separately.
- **Waffo Pancake header.** Both `x-waffo-signature` and
  `waffo-pancake-signature` are accepted. Upstream reads only the former; the
  fallback exists because the console documents the latter. Remove the fallback
  if strict parity is preferred.
- **`/api/internal/maintenance`** is a dev-only trigger (`BILLING_MAINTENANCE_ENABLED`,
  admin session or bearer token). It is not part of any slice; the cron path in
  `src/index.js::scheduled` is the production entry point (still owned by the
  router session).
- **`/api/user/topup` GET default page size** changed from 1 (bug) to 10. Any
  dashboard code that relied on the old collapse will now receive full pages —
  which is the upstream behaviour.
- The verifier writes `reports/backtest-local.{md,json}` and restores them; do
  not run two verifiers concurrently.
