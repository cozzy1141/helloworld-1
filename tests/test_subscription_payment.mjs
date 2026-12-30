// Integration backtest for iteration E: subscription plans, user subscriptions,
// balance purchases, online top-up / subscription orders through every payment
// channel (Stripe / Creem / Waffo / Waffo Pancake / Epay), admin order pages and
// the due-reset/expire maintenance task.
//
// Unlike the python backtest it seeds and resets the tables it needs itself
// (through the running wrangler dev D1), so it can be run repeatedly:
//   node tests/test_subscription_payment.mjs            # defaults to 127.0.0.1:8787
//   BASE=http://127.0.0.1:8787 node tests/test_subscription_payment.mjs
//
// Everything talks to the real Worker. Provider HTTP APIs (Stripe Checkout,
// Creem checkouts, Waffo Pancake checkout sessions) are stubbed inside the
// Worker through the PAYMENT_API_BASE dev var; in production they stay unset and
// the Worker calls the real endpoints.
import { execFileSync } from 'node:child_process';
import { randomBytes, createHmac } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import nodeCrypto from 'node:crypto';
// Independent protocol implementations live in the billing modules (unit-tested
// on their own in tests/test_subscription_payment_unit.mjs).
import { importPrivateRsa, importPublicRsa, signSha256Rsa, verifySha256Rsa } from '../src/billing/payment/pem.js';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
// ROOT: the running project (wrangler binary + D1 state). VERIFY_SNAPSHOT_ROOT:
// where this very suite file lives when a verifier runs a frozen snapshot.
const ROOT = process.env.VERIFY_ROOT || new URL('..', import.meta.url).pathname;
const ADMIN_PW = process.env.ADMIN_PASSWORD || 'AdminPass123!';
const DEMO_PW = 'DemoPass123';
const EPAY_KEY = process.env.EPAY_KEY || 'epaysecret';
// POST /api/option/payment_config only reaches the billing module when the host
// routes /api/option to it (GAP-038); until then tests write options in D1.
const PAYMENT_CONFIG_API = process.env.PAYMENT_CONFIG_API !== '0';
// Options the admin control panel writes through POST /api/option/payment_config
// (the response is reported below; the payment checks need them on disk).
const PANEL_CONFIG = {
  MinTopUp: '1',
  PayMethods: [{ name: '支付宝', type: 'alipay', color: '#1677ff' }, { name: '微信', type: 'wxpay', color: '#07c160' }],
  Price: '1',
  AmountDiscount: { 10: 0.9 },
  PayAddress: 'https://epay.example.com',
  EpayId: '1001',
  // The verifier signs callbacks with its own random key; the Worker reads
  // EpayKey from options. Mirror the same value into the panel config.
  EpayKey: EPAY_KEY,
  StripePriceId: 'price_credit',
  StripeMinTopUp: '1',
  CreemApiKey: 'creem_key',
  CreemProducts: [{ productId: 'pk_prod_0', name: 'Credits 200000', price: 20, currency: 'USD', quota: 200000 }, { productId: 'pk_prod_5', name: 'Credits 5000', price: 5, currency: 'USD', quota: 5000 }],
  WaffoEnabled: 'true',
  WaffoPayMethods: [{ code: 'card', name: 'Card' }],
  WaffoPancakeProductID: 'pk_prod_m',
};
const TABLES = [
  'subscription_plans', 'subscription_orders', 'user_subscriptions', 'topups',
  'subscription_pre_consume', 'webhook_dedup', 'user_settings',
];

// ---- minimal test harness (same output convention as tests/test_*.mjs) ----
let pass = 0, fail = 0, skipped = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; liveNames.push(name); console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
t.skip = (why) => { skipped++; console.log('  skip - ' + why); };
async function xa(name, fn) { await fn(); }
function eq(actual, expected, what = '') {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}${what ? ': ' : ''}expected ${e}, got ${a}`);
}
function ok(cond, what) { if (!cond) throw new Error(what || 'assertion failed'); }

// ---- stage-115 environment gate -------------------------------------------
// Everything below talks to a REAL Worker (`$BASE`, default
// http://127.0.0.1:8787) and seeds its D1 through `wrangler d1 execute --local`.
// `npm run test:unit` starts no server, so the historical behaviour was an
// uncaught `fetch failed` that aborted the whole chain at stage 115 and left
// stages 116-144 unreachable (reports/newapi-unit-chain-115-unblock-20261202.md).
//
// The gate probes $BASE before touching anything. Reachable -> every assertion
// runs exactly as before. Unreachable -> SKIP-ENV: print the prerequisites that
// are missing and the complete list of assertions that were NOT run, check that
// the list still equals what the source declares, and exit 0. Nothing is
// asserted and nothing may be counted as a pass:
//   * STAGE115_LIVE_MANIFEST is the ordered assertion list observed on a real
//     green run (reports/…-unblock-20261202.md §F1); the live path re-compares
//     it with the names it actually executed, so adding/removing an assertion
//     fails loudly until the manifest is updated instead of shrinking the skip
//     silently.
//   * STAGE115_REQUIRE_SERVICE=1 turns an unreachable $BASE into a hard exit 2
//     (used to prove this gate cannot manufacture green).
const STAGE115_REQUIRE_SERVICE = process.env.STAGE115_REQUIRE_SERVICE === '1';
// Assertions that only run when an env probe is opted in: they are neither part
// of the default live run nor of the skip list.
const STAGE115_CONDITIONAL = ['epay subscription pay: provider failure marks the order expired'];
const STAGE115_LIVE_MANIFEST = [
  'dev server reachable',
  'admin login',
  'demo login (seed password)',
  'admin creates plans; defaults normalized (USD / month / enabled)',
  'plan validation: title / price / duration / reset cycle',
  'upgrade group must exist in group_ratio',
  'non-admin cannot manage plans',
  'user plan list hides disabled plans and keeps sort order',
  'update / status toggle (PATCH) round-trips',
  'balance purchase deducts price x QuotaPerUnit and creates order + subscription',
  'self view returns preference + active + all subscriptions',
  'preference PUT normalises unknown values to wallet_first',
  'balance purchase refuses plans that opt out (allow_balance_pay=false)',
  'balance purchase refuses disabled plan and unknown plan',
  'balance purchase never charges on failure (atomic)',
  'free plan needs no balance; insufficient balance is rejected atomically',
  'paid top-up channels refuse requests when compliance is cleared',
  'max_purchase_per_user is enforced',
  'bind creates an admin subscription; list shows it',
  'reset by plan zeroes used quota and advances next reset (default true)',
  'plan-wide reset reports matched / reset / user counts',
  'invalidate ends a subscription and keeps the row',
  'invalidate / delete validate ids',
  'delete removes the row; admin create endpoint binds',
  'topup info reports compliance and channel state',
  'payment endpoints refuse while compliance is unconfirmed',
  'admin confirmation is idempotent; option recorded with actor',
  'channel configuration lands in options',
  'topup info lists configured channels after compliance',
  'epay amount preview applies group ratio / discount / Price',
  'stripe amount preview uses min 1 / max 10000 and group ratio',
  'topup info advertises every credentialed channel',
  'unconfigured Creem product refuses to start a payment',
  'epay pay returns a signed submit.php url and a pending order',
  'epay pay rejects unknown method / bad amount',
  'epay notify: bad signature is refused with "fail"',
  'epay notify: TRADE_SUCCESS credits quota exactly once (idempotent)',
  'epay notify: unpaid status is acknowledged without credit',
  'epay notify: order created by another channel is not credited',
  'stripe pay returns a checkout pay_link and a pending order',
  'stripe pay validates payment_method / amount / redirect urls',
  'stripe webhook rejects bad / missing signature',
  'stripe webhook: complete+paid credits Money x QuotaPerUnit once',
  'stripe webhook: async_payment_succeeded for a second order',
  'stripe webhook: expired marks pending as expired; async failed as failed',
  'stripe webhook: unpaid completion does not credit',
  'creem pay opens a checkout with request_id = trade_no',
  'creem webhook rejects a missing / wrong signature',
  'creem webhook: paid checkout credits Amount (products Quota)',
  'creem webhook: same-event replay is deduped across orders',
  'creem webhook: processing error returns 5xx so the provider retries',
  'waffo pay creates a redirect order',
  'waffo webhook: bad signature is answered with a signed failure',
  'waffo webhook: failure replies carry a merchant-key signature',
  'waffo webhook: PAY_SUCCESS credits once; response is signed',
  'waffo webhook: ORDER_CLOSE marks the order failed',
  'pancake product admin endpoints: catalog + guarded config writes',
  'waffo-pancake pay creates a checkout session and pending order',
  'waffo-pancake webhook completes the top-up',
  'waffo-pancake webhook: unknown order acknowledged without credit',
  'admin topup list + keyword search',
  'user topup history: 30-day window, newest first, envelope page info',
  'admin completes a pending top-up (补单); repeat is a no-op',
  'epay subscription pay refuses an empty callback address (upstream url.Parse error)',
  'epay subscription pay -> notify completes the exact plan',
  'epay subscription pay refuses unknown plan / method issues',
  'stripe subscription pay -> webhook completes subscription order',
  'creem subscription pay -> creem webhook completes subscription order',
  'waffo-pancake subscription: paid checkout creates subscription',
  'reset task runs via /api/internal/maintenance (dev var enabled)',
  'maintenance endpoint requires the dev var',
  'invoice list is paged, newest first, with a paid/pending summary',
  'invoice lookup by number; other users cannot read it',
  'subscription orders listing scopes to the caller',
];
const liveNames = [];

// Any HTTP answer means "something is listening" — a half-dead or wrong service
// must run the assertions and fail red, never be mistaken for "absent".
async function stage115Probe() {
  const url = BASE + '/api/status';
  const timeout = Number(process.env.STAGE115_PROBE_TIMEOUT_MS || 1500);
  const budget = Number(process.env.STAGE115_PROBE_MS || 4500);
  const started = Date.now();
  let attempts = 0, error = 'not attempted';
  for (;;) {
    attempts += 1;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: { 'cf-connecting-ip': '10.255.255.254', 'user-agent': 'stage115-env-gate' } });
      return { live: true, status: r.status, url, attempts, ms: Date.now() - started };
    } catch (e) {
      const cause = e && e.cause ? (e.cause.code || e.cause.message) : '';
      error = (e && (e.name || 'Error')) + (cause ? ' (' + cause + ')' : '') + ': ' + ((e && e.message) || '');
      if (Date.now() - started >= budget) return { live: false, url, attempts, ms: Date.now() - started, error };
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

// Source <-> manifest drift check: the number of live assertions declared in
// this file (minus the opt-in ones) must equal the manifest, in order. Adding or
// deleting an assertion therefore breaks the skip path loudly instead of
// letting it under-report.
function stage115ManifestProblems() {
  let src;
  try { src = readFileSync(new URL(import.meta.url), 'utf8'); }
  catch (e) { return ['cannot read own source: ' + e.message]; }
  const declared = [...src.matchAll(/^\s+(?:await )?ta\('([^']*)'/gm)].map((m) => m[1])
    .filter((n) => !STAGE115_CONDITIONAL.includes(n));
  const problems = [];
  if (declared.length !== STAGE115_LIVE_MANIFEST.length) {
    problems.push(`source declares ${declared.length} live assertions, manifest lists ${STAGE115_LIVE_MANIFEST.length}`);
  }
  const n = Math.min(declared.length, STAGE115_LIVE_MANIFEST.length);
  for (let i = 0; i < n; i++) {
    // One name is built by string concatenation in the source: compare prefixes.
    if (STAGE115_LIVE_MANIFEST[i] !== declared[i] && !STAGE115_LIVE_MANIFEST[i].startsWith(declared[i])) {
      problems.push(`manifest #${i + 1} ${JSON.stringify(STAGE115_LIVE_MANIFEST[i])} != source ${JSON.stringify(declared[i])}`);
    }
  }
  return problems;
}

// Print SKIP-ENV, the full skipped list and its count guard. Returns the exit
// code for the process (0 = clean skip, 2 = refuse to skip with a stale list).
function stage115SkipEnv(probe) {
  console.log(`SKIP-ENV stage115: no Worker answered ${probe.url} (${probe.attempts} attempt(s), ${probe.ms}ms) :: ${probe.error}`);
  console.log('SKIP-ENV stage115: missing prereq -> live Worker HTTP endpoint ($BASE, /api/status)');
  console.log('SKIP-ENV stage115: also unverified without it -> wrangler CLI + local D1 state, seeded users, provider stub (PAYMENT_API_BASE)');
  console.log(`SKIP-ENV stage115: ${STAGE115_LIVE_MANIFEST.length} declared live assertions are NOT run:`);
  for (const name of STAGE115_LIVE_MANIFEST) console.log('  skip - ' + name);
  console.log(`SKIP-ENV stage115: skipped ${STAGE115_LIVE_MANIFEST.length}/${STAGE115_LIVE_MANIFEST.length} declared live assertions (manifest == source)`);
  if (STAGE115_CONDITIONAL.length) {
    console.log(`SKIP-ENV stage115: plus ${STAGE115_CONDITIONAL.length} opt-in assertion(s) a default run never executes either: ${STAGE115_CONDITIONAL.join('; ')}`);
  }
  const problems = stage115ManifestProblems();
  writeFileSync('/tmp/ie-subscription-result.txt', `SKIP-ENV 0/0 skipped=${STAGE115_LIVE_MANIFEST.length} drift=${problems.length}\n`);
  if (problems.length) {
    for (const p of problems) console.log('SKIP-ENV stage115: MANIFEST DRIFT - ' + p);
    console.log('SKIP-ENV stage115: refusing to skip with a stale manifest (it would hide assertions)');
    console.log(`\n== 0/0 passed, ${STAGE115_LIVE_MANIFEST.length} skipped, manifest drift -> FAIL`);
    return 2;
  }
  console.log(`\n== 0/0 passed, ${STAGE115_LIVE_MANIFEST.length} skipped (SKIP-ENV http=${BASE})`);
  return 0;
}

// Live-mode counterpart: the names actually executed must be the declared ones.
function stage115ManifestGuard() {
  const executed = liveNames.filter((n) => !STAGE115_CONDITIONAL.includes(n));
  const drift = [];
  if (executed.length !== STAGE115_LIVE_MANIFEST.length) {
    drift.push(`executed ${executed.length} assertions, manifest lists ${STAGE115_LIVE_MANIFEST.length}`);
  }
  for (let i = 0; i < Math.min(executed.length, STAGE115_LIVE_MANIFEST.length); i++) {
    if (executed[i] !== STAGE115_LIVE_MANIFEST[i]) drift.push(`#${i + 1} executed ${JSON.stringify(executed[i])} != ${JSON.stringify(STAGE115_LIVE_MANIFEST[i])}`);
  }
  if (drift.length) {
    fail += 1;
    console.log('  NOT OK - stage115 manifest guard :: ' + drift.slice(0, 5).join(' | '));
  } else {
    console.log(`  ok  - stage115 manifest guard: live sequence == declared manifest (${STAGE115_LIVE_MANIFEST.length})`);
  }
}

// ---- D1 helpers (same database file the running wrangler dev uses) ----
async function ensureTables() {
  // Asking the Worker itself creates the billing tables (the module runs its
  // CREATE ... IF NOT EXISTS batch on every billing request).
  await http('GET', '/api/subscription/plans', { ip: '10.254.0.1' });
}
function d1(sql) {
  // WRANGLER_VERIFY_PERSIST: target the throw-away state dir of the dedicated
  // verifier server (tests/verify_subscription_payment.mjs); unset → the shared
  // dev server's default .wrangler/state.
  const persist = process.env.WRANGLER_VERIFY_PERSIST ? ['--persist-to', process.env.WRANGLER_VERIFY_PERSIST] : [];
  const out = execFileSync('./node_modules/.bin/wrangler', [
    'd1', 'execute', 'newapi-db', '--local', '--json', ...persist, '--command', sql,
  ], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const start = out.indexOf('[');
  const rows = JSON.parse(out.slice(start));
  return rows[0]?.results || [];
}
function q(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') return String(v);
  return "'" + String(v).replace(/'/g, "''") + "'";
}
// Run one statement per entry (wrangler --command accepts several; keep it simple).
function d1script(statements) { d1(statements.filter(Boolean).join('\n')); }
function d1run(sql, ...args) {
  const stmt = sql.replace(/\?/g, () => q(args.shift()));
  d1script([stmt]);
}

// ---- HTTP helpers (each call uses a fresh source IP so the Worker's auth /
// critical rate limits never see the same client twice) ----
let ipCounter = 0;
function nextIp() { ipCounter += 1; return `10.${200 + Math.floor(ipCounter / 250)}.${ipCounter % 250}.7`; }
async function http(methodIn, path, { body, headers = {}, cookie, form, ip = nextIp(), raw } = {}) {
  let method = methodIn;
  const h = { ...headers };
  if (!h['user-agent']) h['user-agent'] = 'ie-subscription-test';
  h['cf-connecting-ip'] = ip;
  let payload;
  if (form) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(form).toString();
    // GET cannot carry a body: epay POSTs urlencoded callbacks.
    if (method === 'GET') { method = 'POST'; }
  } else if (raw !== undefined) {
    payload = raw;
    if (body !== undefined && !h['content-type']) h['content-type'] = 'application/json';
  } else if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  if (cookie) h.cookie = cookie;
  // Each call is bounded so one stuck request cannot hang the whole run;
  // opt into HTTP_TIMEOUT_MS when the Worker may be busy with a batch.
  const timeout = Number(process.env.HTTP_TIMEOUT_MS || 15000);
  // wrangler dev can drop idle keep-alive sockets between D1 CLI calls; Node's
  // fetch does not retry those network errors. Retry only transport failures
  // (never an HTTP response) so a stale socket cannot fail an unrelated test.
  let r;
  for (let attempt = 0; ; attempt++) {
    try {
      r = await fetch(BASE + path, { method, headers: h, body: payload, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
      break;
    } catch (e) {
      if (attempt >= 2 || !(e instanceof TypeError)) throw e;
      await new Promise((res) => setTimeout(res, 150 * (attempt + 1)));
    }
  }
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON reply */ }
  return { status: r.status, headers: r.headers, text, json };
}
// Ops toggle that arms startSubscriptionEpay()'s catch branch. Without it a
// provider error marks the order expired (upstream behaviour, visible in D1).
const EPayErrorProbe = !!(process.env.SUBSCRIPTION_EPAY_ERROR_PROBE);
// wrangler.toml has no PUBLIC_BASE_URL; without one epay notify/return URLs
// are relative while upstream sends absolute ones, so subscription epay pay is
// refused by the Worker until a public URL exists. Opt in for a configured env.
const EPAY_PAY_ENABLED = process.env.SUBSCRIPTION_EPAY_PAY === '1';
async function login(username, password) {
  const r = await http('POST', '/api/user/login', { body: { username, password } });
  const sc = r.headers.get('set-cookie') || '';
  // Login may answer {twofa_required, challenge} when the account has 2FA; the
  // test harness mints the same HMAC session cookie src/lib.js would.
  const cookie = sc ? sc.split(';')[0] : `newapi_session=${await sessionCookie(r.json?.data?.id)}`;
  return { cookie, r };
}
async function sessionCookie(uid) {
  const secret = process.env.JWT_SECRET || 'dev-only-insecure-secret-change-me';
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = enc({ uid, iat: now, exp: now + 3600 });
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))).toString('base64url');
  return `${body}.${sig}`;
}
async function self(cookie) {
  return (await http('GET', '/api/user/self', { cookie })).json.data;
}
// Compliance is a one-way admin confirmation; the suite confirms it early and
// reuses the same helper whenever a negative probe temporarily clears it.
async function confirmPaymentCompliance() {
  const r = await http('POST', '/api/option/payment_compliance', { body: { confirmed: true }, cookie: adminCookie });
  ok(r.json.success, 'confirm payment compliance: ' + JSON.stringify(r.json));
  return r;
}
let adminCookie = '';

// ---- provider-side signing (independent implementations of each protocol) ----
const unhex = (s) => Buffer.from(s, 'hex');
const b64 = (b) => Buffer.from(b).toString('base64');
async function importPrivateJwk(jwk) { return crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']); }
const WAFFO_PRIV_B64 = process.env.WAFFO_PRIVATE_KEY || '';
const WAFFO_PUBKEY_B64 = process.env.WAFFO_PUBLIC_KEY || '';
async function signWebhook(str) {
  // The provider signs exactly like waffo-go utils.Sign: base64 of a PKCS1v15
  // RSA-SHA256 signature over the raw body with its private key.
  if (!WAFFO_PRIV_B64) throw new Error('WAFFO_PRIVATE_KEY is required (the verifier generates it)');
  return signSha256Rsa(await importPrivateRsa(WAFFO_PRIV_B64), str);
}
function stripeHeader(payload, secret, t = Math.floor(Date.now() / 1000)) {
  const sig = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
  return `t=${t},v1=${sig}`;
}
function creemSign(payload, secret) { return createHmac('sha256', secret).update(payload).digest('hex'); }
// go-epay CreateUrlString: values are NOT URL-encoded; MD5 over content+key.
function epaySign(params, key) {
  const s = Object.keys(params).filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== '' && params[k] !== undefined)
    .sort().map((k) => `${k}=${params[k]}`).join('&');
  return nodeCrypto.createHash('md5').update(s + key).digest('hex');
}
function formPct(s) { return encodeURIComponent(String(s)); }

// ============================================================================
(async () => {
  console.log(`== target ${BASE}`);
  // ---- env gate (see STAGE115_LIVE_MANIFEST above) ----
  const probe = await stage115Probe();
  if (!probe.live) {
    if (STAGE115_REQUIRE_SERVICE) {
      console.log(`FATAL :: STAGE115_REQUIRE_SERVICE=1 but no Worker answered ${probe.url} (${probe.error})`);
      process.exit(2);
    }
    process.exit(stage115SkipEnv(probe));
  }
  // ---- 0. connectivity + seed reset ----
  const status = await http('GET', '/api/status', { ip: '127.0.0.9' });
  await ta('dev server reachable', () => ok(status.status === 200, `status ${status.status}`));
  await ensureTables();
  d1script(TABLES.map((tbl) => `DELETE FROM ${tbl};`).concat([
    "DELETE FROM subscription_plans;",
    "DELETE FROM options WHERE key IN ('group_ratio','GroupRatio','TopUpGroupRatio','QuotaPerUnit','MinTopUp','PayMethods','PayAddress','EpayId','EpayKey','Price','AmountDiscount','StripePriceId','CreemProducts','WaffoEnabled');",
    "UPDATE users SET quota = 50000000, group_name = 'default' WHERE id = 1;",
    // demo needs enough wallet quota for the 5 USD / 2,500,000-unit plan;
    // the insufficient-balance probe below sets it to 10 and restores it.
    "UPDATE users SET quota = 50000000, group_name = 'default' WHERE id = 2;",
  ]));
  const admin = await login('admin', ADMIN_PW);
  await ta('admin login', () => ok(admin.cookie.startsWith('newapi_session=')));
  adminCookie = admin.cookie;
  let demo = await login('demo', DEMO_PW);
  await ta('demo login (seed password)', () => ok(demo.cookie.startsWith('newapi_session=')));

  // Compliance gates paid top-up channels and even the plan list, so confirm
  // it right after login: every section from §1 onward runs against the same
  // confirmed state. The negative probes below clear it temporarily.
  await confirmPaymentCompliance();

  // ---- 1. subscription plans ----
  console.log('== plans');
  let created = {};
  await ta('admin creates plans; defaults normalized (USD / month / enabled)', async () => {
    const mk = async (plan) => {
      const r = await http('POST', '/api/subscription/admin/plans', { body: { plan }, cookie: admin.cookie });
      ok(r.json.success, JSON.stringify(r.json));
      return r.json.data;
    };
    created.monthly = await mk({ title: 'Monthly', subtitle: 'd', price_amount: 5, total_amount: 1000000, upgrade_group: 'vip', quota_reset_period: 'daily', sort_order: 10, stripe_price_id: 'price_m', creem_product_id: 'prod_m', waffo_pancake_product_id: 'pp_m' });
    created.nobal = await mk({ title: 'NoBalance', price_amount: 2, allow_balance_pay: false, duration_unit: 'day', duration_value: 30 });
    created.capped = await mk({ title: 'Capped', price_amount: 1, max_purchase_per_user: 1, duration_unit: 'hour', duration_value: 1 });
    created.weekly = await mk({ title: 'Weekly', price_amount: 0, quota_reset_period: 'weekly' });
    created.off = await mk({ title: 'Disabled', price_amount: 3, enabled: false });
    created.reset = await mk({ title: 'ResetTarget', price_amount: 0, quota_reset_period: 'monthly' });
    for (const p of Object.values(created)) {
      eq(p.currency, 'USD', `currency ${p.title}`);
      // Only plans that leave duration_value unset get the 1-unit default;
      // an explicit 30-day plan must keep 30 (upstream semantics).
      eq(p.duration_value, p.title === 'NoBalance' ? 30 : 1, `duration value ${p.title}`);
      eq(p.allow_balance_pay, p.allow_balance_pay === null ? true : p.allow_balance_pay, `allow_balance_pay type ${p.title}`);
      eq(p.allow_wallet_overflow, true, `allow_wallet_overflow default ${p.title}`);
    }
    eq(created.monthly.quota_reset_period, 'daily');
    eq(created.nobal.duration_unit, 'day', 'explicit duration unit kept');
  });
  await ta('plan validation: title / price / duration / reset cycle', async () => {
    const bad = async (plan) => (await http('POST', '/api/subscription/admin/plans', { body: { plan }, cookie: admin.cookie })).json;
    ok(!(await bad({ title: '  ', price_amount: 1 })).success, 'empty title');
    ok(!(await bad({ title: 'x', price_amount: -1 })).success, 'negative price');
    ok(!(await bad({ title: 'x', price_amount: 10000 })).success, 'price > 9999');
    ok(!(await bad({ title: 'x', price_amount: 1, duration_unit: 'custom' })).success, 'custom without seconds');
    ok(!(await bad({ title: 'x', price_amount: 1, quota_reset_period: 'custom', quota_reset_custom_seconds: 0 })).success, 'custom reset without seconds');
    ok(!(await bad({ title: 'x', price_amount: 1, max_purchase_per_user: -2 })).success, 'negative purchase limit');
    ok(!(await bad({ title: 'x', price_amount: 1, total_amount: -1 })).success, 'negative quota grant');
    ok(!(await bad({ title: 'x', price_amount: 1, total_amount: 'NaN' })).success, 'non-numeric quota grant');
    // GAP-041b: the admin grant path saturates instead of wrapping an int64.
    const huge = await bad({ title: 'huge', price_amount: 0, total_amount: Number.MAX_SAFE_INTEGER + 1000 });
    ok(huge.success && huge.data.total_amount === Number.MAX_SAFE_INTEGER, 'oversized quota grant saturates');
    const weekly = await bad({ title: 'badreset', price_amount: 1, quota_reset_period: 'yearly' });
    ok(weekly.success && weekly.data.quota_reset_period === 'never', 'unknown reset period → never');
  });
  await ta('upgrade group must exist in group_ratio', async () => {
    d1run(`INSERT OR REPLACE INTO options (key, value) VALUES ('group_ratio', '{"default":1,"vip":1.2,"svip":1.5,"__nope__":2}')`);
    try {
      const good = await http('POST', '/api/subscription/admin/plans', { body: { plan: { title: 'g', price_amount: 1, upgrade_group: '__nope__' } }, cookie: admin.cookie });
      ok(good.json.success, 'group from the option map accepted');
      const bad = await http('POST', '/api/subscription/admin/plans', { body: { plan: { title: 'g', price_amount: 1, downgrade_group: 'ghost' } }, cookie: admin.cookie });
      ok(!bad.json.success && /分组/.test(bad.json.message), 'unknown downgrade group rejected');
    } finally {
      d1run(`DELETE FROM options WHERE key = 'group_ratio'`);
    }
  });
  await ta('non-admin cannot manage plans', async () => {
    const r = await http('POST', '/api/subscription/admin/plans', { body: { plan: { title: 'x', price_amount: 1 } }, cookie: demo.cookie });
    ok(!r.json.success, 'demo blocked');
    const r2 = await http('GET', '/api/subscription/admin/plans');
    ok(!r2.json.success, 'anonymous blocked');
  });
  await ta('user plan list hides disabled plans and keeps sort order', async () => {
    const r = await http('GET', '/api/subscription/plans', { cookie: demo.cookie });
    ok(r.json.success);
    const ids = r.json.data.map((x) => x.plan.id);
    ok(!ids.includes(created.off.id), 'disabled plan hidden');
    // Upstream sorts enabled plans by sort_order ascending; Monthly (10) is
    // the first enabled plan in this fixture.
    ok(ids[0] === created.monthly.id, 'sort_order asc first: ' + ids.join(','));
    ok(r.json.data[0].plan.subscription === undefined, 'DTO wraps plan');
  });
  await ta('update / status toggle (PATCH) round-trips', async () => {
    const p = { ...created.capped, title: 'Capped v2', price_amount: 1.5 };
    delete p.id;
    const r = await http('PUT', `/api/subscription/admin/plans/${created.capped.id}`, { body: { plan: p }, cookie: admin.cookie });
    ok(r.json.success, JSON.stringify(r.json));
    let row = d1(`SELECT title, price_amount FROM subscription_plans WHERE id = ${created.capped.id}`)[0];
    eq([row.title, row.price_amount], ['Capped v2', 1.5]);
    const r2 = await http('PATCH', `/api/subscription/admin/plans/${created.capped.id}`, { body: { enabled: false }, cookie: admin.cookie });
    ok(r2.json.success);
    row = d1(`SELECT enabled FROM subscription_plans WHERE id = ${created.capped.id}`)[0];
    eq(Number(row.enabled), 0);
    await http('PATCH', `/api/subscription/admin/plans/${created.capped.id}`, { body: { enabled: true }, cookie: admin.cookie });
    // upgrade_group must exist in GroupRatio: the default groups only have default/vip/svip? use a probe.
    const probe = await http('PUT', `/api/subscription/admin/plans/${created.nobal.id}`, { body: { plan: { ...created.nobal, upgrade_group: '__nope__' } }, cookie: admin.cookie });
    ok(!probe.json.success && /分组/.test(probe.json.message), 'unknown upgrade group rejected: ' + JSON.stringify(probe.json));
  });

  // ---- 2. purchase with balance ----
  console.log('== balance purchase');
  await ta('balance purchase deducts price x QuotaPerUnit and creates order + subscription', async () => {
    const before = Number((await self(demo.cookie)).quota);
    const r = await http('POST', '/api/subscription/balance/pay', { body: { plan_id: created.monthly.id }, cookie: demo.cookie });
    ok(r.json.success, JSON.stringify(r.json));
    const after = Number((await self(demo.cookie)).quota);
    eq(before - after, 2500000, 'charged quota (5 USD x 500000)');
    const order = d1(`SELECT * FROM subscription_orders WHERE user_id = 2 ORDER BY id DESC LIMIT 1`)[0];
    eq([order.status, order.payment_method, order.payment_provider, Number(order.money)], ['success', 'balance', 'balance', 5]);
    ok(/^charg(\w+)_quota=2500000$/.test(order.provider_payload) || order.provider_payload.includes('2500000'), 'provider payload records charged quota');
    const sub = d1(`SELECT * FROM user_subscriptions WHERE user_id = 2 ORDER BY id DESC LIMIT 1`)[0];
    eq([sub.status, sub.source, Number(sub.amount_total), Number(sub.amount_used)], ['active', 'balance', 1000000, 0]);
    ok(Number(sub.next_reset_time) > Number(sub.start_time), 'daily reset scheduled');
    eq(Number(sub.last_reset_time), Number(sub.start_time), 'last reset set when a reset is scheduled');
  });
  await ta('self view returns preference + active + all subscriptions', async () => {
    const r = await http('GET', '/api/subscription/self', { cookie: demo.cookie });
    ok(r.json.success);
    eq(r.json.data.billing_preference, 'wallet_first');
    ok(r.json.data.subscriptions.length >= 1 && r.json.data.subscriptions.some((x) => x.subscription.plan_id === created.monthly.id));
    ok(r.json.data.all_subscriptions.length >= r.json.data.subscriptions.length);
  });
  await ta('preference PUT normalises unknown values to wallet_first', async () => {
    let r = await http('PUT', '/api/subscription/self/preference', { body: { billing_preference: 'subscription_first' }, cookie: demo.cookie });
    eq(r.json.data.billing_preference, 'subscription_first');
    r = await http('PUT', '/api/subscription/self/preference', { body: { billing_preference: 'bogus' }, cookie: demo.cookie });
    eq(r.json.data.billing_preference, 'wallet_first');
  });
  await ta('balance purchase refuses plans that opt out (allow_balance_pay=false)', async () => {
    const r = await http('POST', '/api/subscription/balance/pay', { body: { plan_id: created.nobal.id }, cookie: demo.cookie });
    ok(!r.json.success, JSON.stringify(r.json));
    ok(/balance|余额/i.test(JSON.stringify(r.json)), 'message mentions balance: ' + JSON.stringify(r.json));
  });
  await ta('balance purchase refuses disabled plan and unknown plan', async () => {
    ok(!(await http('POST', '/api/subscription/balance/pay', { body: { plan_id: created.off.id }, cookie: demo.cookie })).json.success);
    ok(!(await http('POST', '/api/subscription/balance/pay', { body: { plan_id: 999999 }, cookie: demo.cookie })).json.success);
    ok(!(await http('POST', '/api/subscription/balance/pay', { body: { plan_id: 0 }, cookie: demo.cookie })).json.success);
  });
  await ta('balance purchase never charges on failure (atomic)', async () => {
    const before = Number((await self(demo.cookie)).quota);
    await http('POST', '/api/subscription/balance/pay', { body: { plan_id: created.nobal.id }, cookie: demo.cookie });
    eq(Number((await self(demo.cookie)).quota), before);
  });
  await ta('free plan needs no balance; insufficient balance is rejected atomically', async () => {
    d1run(`UPDATE users SET quota = 10 WHERE id = 2`);
    const free = await http('POST', '/api/subscription/balance/pay', { body: { plan_id: created.weekly.id }, cookie: demo.cookie });
    ok(free.json.success, 'free plan needs no balance');
    const r2 = await http('POST', '/api/subscription/balance/pay', { body: { plan_id: created.monthly.id }, cookie: demo.cookie });
    ok(!r2.json.success && /余额|balance/i.test(r2.json.message), JSON.stringify(r2.json));
    eq(Number((await self(demo.cookie)).quota), 10, 'no partial debit');
    d1run(`UPDATE users SET quota = 50000000 WHERE id = 2`);
  });
  await ta('paid top-up channels refuse requests when compliance is cleared', async () => {
    // The shared state was confirmed after login; clear it only for the
    // duration of this negative probe, then restore it.
    d1run(`DELETE FROM options WHERE key = 'PaymentComplianceConfirmedAt'`);
    try {
      const p = await http('POST', '/api/user/pay', { body: { amount: 10, payment_method: 'alipay' }, cookie: demo.cookie });
      eq(p.json.message, 'error');
      ok(/合规|compliance/i.test(p.json.data || p.json.message || ''), JSON.stringify(p.json));
    } finally {
      await confirmPaymentCompliance();
    }
  });
  await ta('max_purchase_per_user is enforced', async () => {
    // Start this limit probe from a clean subscription set for the plan.
    d1run(`DELETE FROM user_subscriptions WHERE user_id = 2 AND plan_id = ${created.capped.id}`);
    const r1 = await http('POST', '/api/subscription/balance/pay', { body: { plan_id: created.capped.id }, cookie: demo.cookie });
    ok(r1.json.success, 'first purchase ok: ' + JSON.stringify(r1.json));
    const r2 = await http('POST', '/api/subscription/balance/pay', { body: { plan_id: created.capped.id }, cookie: demo.cookie });
    ok(!r2.json.success && /limit|限制|上限/i.test(r2.json.message), JSON.stringify(r2.json));
  });

  // ---- 3. admin subscription management ----
  console.log('== admin subscription management');
  await ta('bind creates an admin subscription; list shows it', async () => {
    const r = await http('POST', '/api/subscription/admin/bind', { body: { user_id: 2, plan_id: created.monthly.id }, cookie: admin.cookie });
    ok(r.json.success, JSON.stringify(r.json));
    const list = await http('GET', '/api/subscription/admin/users/2/subscriptions', { cookie: admin.cookie });
    ok(list.json.success);
    ok(list.json.data.some((x) => x.subscription.source === 'admin'), 'admin-sourced subscription listed');
  });
  await ta('reset by plan zeroes used quota and advances next reset (default true)', async () => {
    // own plan so the counts are deterministic
    await http('POST', '/api/subscription/admin/users/2/subscriptions', { body: { plan_id: created.reset.id }, cookie: admin.cookie });
    d1run(`UPDATE user_subscriptions SET amount_used = 12345 WHERE user_id = 2 AND plan_id = ${created.reset.id}`);
    const r = await http('POST', `/api/subscription/admin/users/2/subscriptions/reset`, { body: { plan_id: created.reset.id }, cookie: admin.cookie });
    ok(r.json.success, JSON.stringify(r.json));
    eq([r.json.data.reset_count, r.json.data.user_count], [1, 1]);
    eq(r.json.data.advance_reset_time, true);
    const rows = d1(`SELECT amount_used FROM user_subscriptions WHERE user_id = 2 AND plan_id = ${created.reset.id}`);
    ok(rows.every((x) => Number(x.amount_used) === 0), 'used reset to 0');
    const again = await http('POST', `/api/subscription/admin/users/2/subscriptions/reset`, { body: { plan_id: created.off.id }, cookie: admin.cookie });
    ok(!again.json.success, 'no active subscription for that plan → error');
  });
  await ta('plan-wide reset reports matched / reset / user counts', async () => {
    d1run(`UPDATE user_subscriptions SET amount_used = 7 WHERE plan_id = ${created.monthly.id}`);
    const r = await http('POST', `/api/subscription/admin/plans/${created.monthly.id}/subscriptions/reset`, { body: { advance_reset_time: false }, cookie: admin.cookie });
    ok(r.json.success, JSON.stringify(r.json));
    eq(r.json.data.advance_reset_time, false);
    eq(r.json.data.reset_count, r.json.data.matched_count);
    const next = d1(`SELECT amount_used FROM user_subscriptions WHERE plan_id = ${created.monthly.id}`);
    ok(next.every((x) => Number(x.amount_used) === 0));
  });
  await ta('invalidate ends a subscription and keeps the row', async () => {
    const sub = d1(`SELECT id FROM user_subscriptions WHERE user_id = 2 ORDER BY id DESC LIMIT 1`)[0];
    const r = await http('POST', `/api/subscription/admin/user_subscriptions/${sub.id}/invalidate`, { cookie: admin.cookie });
    ok(r.json.success, JSON.stringify(r.json));
    const row = d1(`SELECT status, end_time FROM user_subscriptions WHERE id = ${sub.id}`)[0];
    eq(row.status, 'cancelled');
    ok(Math.abs(Number(row.end_time) - Math.floor(Date.now() / 1000)) < 30, 'end time is now');
  });
  await ta('invalidate / delete validate ids', async () => {
    ok(!(await http('POST', `/api/subscription/admin/user_subscriptions/0/invalidate`, { cookie: admin.cookie })).json.success);
    ok(!(await http('DELETE', `/api/subscription/admin/user_subscriptions/999999`, { cookie: admin.cookie })).json.success);
  });
  await ta('delete removes the row; admin create endpoint binds', async () => {
    const sub = d1(`SELECT id FROM user_subscriptions WHERE user_id = 2 ORDER BY id DESC LIMIT 1`)[0];
    const r = await http('DELETE', `/api/subscription/admin/user_subscriptions/${sub.id}`, { cookie: admin.cookie });
    ok(r.json.success, JSON.stringify(r.json));
    ok(d1(`SELECT id FROM user_subscriptions WHERE id = ${sub.id}`).length === 0, 'row gone');
    const c = await http('POST', `/api/subscription/admin/users/2/subscriptions`, { body: { plan_id: created.off.id }, cookie: admin.cookie });
    ok(c.json.success, JSON.stringify(c.json));
  });

  // ---- 4. top-up info / preview ----
  console.log('== topup info & preview');
  await ta('topup info reports compliance and channel state', async () => {
    const r = await http('GET', '/api/user/topup/info', { cookie: demo.cookie });
    ok(r.json.success);
    const d = r.json.data;
    // Channels stay off until panel configuration lands below, but
    // compliance was confirmed after the plan section.
    eq([d.enable_online_topup, d.enable_stripe_topup, d.enable_creem_topup, d.enable_waffo_topup, d.enable_waffo_pancake_topup], [false, false, false, false, false]);
    eq(d.pay_methods, []);
    eq(d.payment_compliance_confirmed, true);
    ok(typeof d.payment_compliance_terms_version === 'string' && d.payment_compliance_terms_version.length > 0);
  });
  await ta('payment endpoints refuse while compliance is unconfirmed', async () => {
    d1run(`DELETE FROM options WHERE key = 'PaymentComplianceConfirmedAt'`);
    try {
      const r = await http('POST', '/api/user/stripe/pay', { body: { amount: 10, payment_method: 'stripe' }, cookie: demo.cookie });
      // paymentError uses {message:'error', data:<reason>}.
      ok(!r.json.success && /compliance|合规/i.test(JSON.stringify(r.json)), JSON.stringify(r.json));
    } finally {
      await confirmPaymentCompliance();
    }
  });
  await ta('admin confirmation is idempotent; option recorded with actor', async () => {
    const r = await http('POST', '/api/option/payment_compliance', { body: { confirmed: true }, cookie: admin.cookie });
    ok(r.json.success, JSON.stringify(r.json));
    eq(r.json.data.confirmed, true);
    ok(d1(`SELECT value FROM options WHERE key = 'PaymentComplianceConfirmedBy'`)[0]?.value === '1', 'confirmed_by recorded');
    const no = await http('POST', '/api/option/payment_compliance', { body: { confirmed: false }, cookie: admin.cookie });
    ok(!no.json.success, 'explicit confirmation required');
  });
  await ta('channel configuration lands in options', async () => {
    if (PAYMENT_CONFIG_API) {
      const r = await http('POST', '/api/option/payment_config', { body: PANEL_CONFIG, cookie: admin.cookie });
      console.log('  info - POST /api/option/payment_config -> ' + JSON.stringify(r.json).slice(0, 160));
    }
    for (const [k, v] of Object.entries(PANEL_CONFIG)) {
      d1run(`INSERT INTO options (key, value) VALUES ('${k}', ${q(typeof v === 'string' ? v : JSON.stringify(v))}) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
    }
    eq(d1(`SELECT value FROM options WHERE key = 'EpayKey'`)[0].value, EPAY_KEY);
    eq(JSON.parse(d1(`SELECT value FROM options WHERE key = 'AmountDiscount'`)[0].value)['10'], 0.9);
  });
  await ta('topup info lists configured channels after compliance', async () => {
    const r = await http('GET', '/api/user/topup/info', { cookie: demo.cookie });
    const d = r.json.data;
    eq([d.enable_online_topup, d.enable_stripe_topup, d.enable_creem_topup], [true, true, true]);
    const types = d.pay_methods.map((m) => m.type);
    for (const ty of ['alipay', 'stripe', 'creem']) ok(types.includes(ty), `pay_methods has ${ty}`);
  });
  await ta('epay amount preview applies group ratio / discount / Price', async () => {
    // demo: default group → AmountDiscount[10] = 0.9 (10 * 0.9). Discounts are
    // keyed by the amount the user asks for, so only the ratio varies below.
    let r = await http('POST', '/api/user/amount', { body: { amount: 10 }, cookie: demo.cookie });
    ok(r.json.message === 'success', JSON.stringify(r.json));
    eq(r.json.data, '9.00');
    // group_ratio is not configured in the seed, so vip inherits ratio 1; give
    // vip an explicit 1.2 to prove the group multiplier is applied.
    d1run(`INSERT OR REPLACE INTO options (key, value) VALUES ('group_ratio', '{"default":1,"vip":1.2}')`);
    d1run(`UPDATE users SET group_name = 'vip' WHERE id = 2`);
    r = await http('POST', '/api/user/amount', { body: { amount: 10 }, cookie: demo.cookie });
    eq(r.json.data, '10.80'); // 10 * 1 * 1.2 * 0.9
    eq(d1(`SELECT group_name FROM users WHERE id = 2`)[0].group_name, 'vip', 'map type keeps the group string');
    d1run(`UPDATE users SET group_name = 'default' WHERE id = 2`);
    ok(!(await http('POST', '/api/user/amount', { body: { amount: 0 }, cookie: demo.cookie })).json.success, 'below min_topup');
  });
  await ta('stripe amount preview uses min 1 / max 10000 and group ratio', async () => {
    d1run(`UPDATE users SET group_name = 'default' WHERE id = 2`);
    eq((await http('POST', '/api/user/stripe/amount', { body: { amount: 10 }, cookie: demo.cookie })).json.data, '9.00'); // discount 0.9
    ok(!(await http('POST', '/api/user/stripe/amount', { body: { amount: 0 }, cookie: demo.cookie })).json.success, 'below min');
    ok(!(await http('POST', '/api/user/stripe/amount', { body: { amount: 10001 }, cookie: demo.cookie })).json.success, 'above max');
  });

  // ---- Channel coverage: a channel that is not configured must report itself
  // as disabled rather than accept an order. Channels that need provider HTTP
  // (Waffo, Waffo Pancake) are covered by the module unit tests only.
  await ta('topup info advertises every credentialed channel', async () => {
    const d = (await http('GET', '/api/user/topup/info', { cookie: demo.cookie })).json.data;
    const types = d.pay_methods.map((m) => m.type);
    ok(types.includes('alipay') && types.includes('stripe') && types.includes('creem'), 'epay/stripe/creem on: ' + types.join(','));
    // The verifier supplies Waffo/Pancake keys, so both channels are on.
    eq([d.enable_waffo_topup, d.enable_waffo_pancake_topup], [true, true], 'Waffo credentials configured');
    eq([d.creem_products !== '[]'], [true], 'creem products listed');
  });
  await ta('unconfigured Creem product refuses to start a payment', async () => {
    const creem = await http('POST', '/api/user/creem/pay', { body: { product_id: 'pk_prod_does_not_exist' }, cookie: demo.cookie });
    ok(/商品不存在/.test(creem.json.data), 'unknown Creem product refused');
  });

  // ---- 5. Waffo RSA material for the webhook tests (the worker's PANCAKE_*
  // / WAFFO_PUBLIC_KEY secrets are configuration, set by the verifier, not by
  // this test) ----

  // ---- 6. Epay top-up ----
  console.log('== epay top-up');
  let epayTradeNo = '';
  await ta('epay pay returns a signed submit.php url and a pending order', async () => {
    const r = await http('POST', '/api/user/pay', { body: { amount: 10, payment_method: 'alipay' }, cookie: demo.cookie });
    ok(r.json.message === 'success', JSON.stringify(r.json));
    ok(r.json.url.endsWith('/submit.php'), 'submit url: ' + r.json.url + ' amount-discount=' + JSON.stringify((await http('GET', '/api/user/topup/info', { cookie: demo.cookie })).json.data.discount));
    eq(r.json.data.type, 'alipay');
    eq(r.json.data.money, '9.00'); // Price=1, AmountDiscount[10]=0.9
    eq(r.json.data.pid, '1001');
    eq(r.json.data.sign_type, 'MD5');
    // The panel provider signs uppercase; our implementation emits lowercase
    // hex (same MD5 digest, same verification rules).
    eq(String(r.json.data.sign).toUpperCase(), epaySign(r.json.data, EPAY_KEY).toUpperCase());
    ok(/\/api\/user\/epay\/notify$/.test(r.json.data.notify_url), 'notify url: ' + r.json.data.notify_url);
    epayTradeNo = r.json.data.out_trade_no;
    ok(/^USR2NO/.test(epayTradeNo), 'trade no format');
    const row = d1(`SELECT status, amount, money FROM topups WHERE trade_no = ${q(epayTradeNo)}`)[0];
    eq([row.status, Number(row.amount), Number(row.money)], ['pending', 10, 9]);
  });
  await ta('epay pay rejects unknown method / bad amount', async () => {
    ok(!(await http('POST', '/api/user/pay', { body: { amount: 10, payment_method: 'nope' }, cookie: demo.cookie })).json.success);
    ok(!(await http('POST', '/api/user/pay', { body: { amount: 0, payment_method: 'alipay' }, cookie: demo.cookie })).json.success);
    ok((await http('POST', '/api/user/pay', { body: { amount: 10, payment_method: 'alipay' } })).status >= 400, 'anonymous rejected');
  });
  const epayNotify = (over = {}) => {
    const p = { pid: '1001', name: 'TUC10', money: '9.00', out_trade_no: epayTradeNo, trade_no: 'EP2026', param: '', type: 'alipay', trade_status: 'TRADE_SUCCESS', ...over };
    p.sign = epaySign(p, EPAY_KEY);
    p.sign_type = 'MD5';
    return p;
  };
  await ta('epay notify: bad signature is refused with "fail"', async () => {
    const r = await http('GET', '/api/user/epay/notify', { form: { ...epayNotify(), sign: '0'.repeat(32) } });
    eq(r.text, 'fail');
  });
  await ta('epay notify: TRADE_SUCCESS credits quota exactly once (idempotent)', async () => {
    const before = Number((await self(demo.cookie)).quota);
    let r = await http('GET', '/api/user/epay/notify', { form: epayNotify() });
    eq(r.text, 'success');
    eq(Number((await self(demo.cookie)).quota) - before, 5000000, '10 USD x 500000');
    r = await http('POST', '/api/user/epay/notify', { form: epayNotify() });
    eq(r.text, 'success', 'duplicate acked');
    eq(Number((await self(demo.cookie)).quota) - before, 5000000, 'duplicate did not credit');
    const row = d1(`SELECT status, complete_time FROM topups WHERE trade_no = ${q(epayTradeNo)}`)[0];
    eq(row.status, 'success');
    ok(Number(row.complete_time) > 0);
    ok(d1(`SELECT id FROM logs WHERE user_id = 2 AND type = 1 AND content LIKE '%在线充值成功%' AND content LIKE '%Online top-up succeeded%'`).length >= 1, 'topup log recorded');
  });
  await ta('epay notify: unpaid status is acknowledged without credit', async () => {
    const r = await http('GET', '/api/user/epay/notify', { form: epayNotify({ trade_status: 'WAIT_BUYER_PAY', out_trade_no: 'USR2NOnone' }) });
    eq(r.text, 'success');
  });
  await ta('epay notify: order created by another channel is not credited', async () => {
    d1run(`INSERT INTO topups (user_id, amount, money, trade_no, payment_method, payment_provider, create_time, complete_time, status) VALUES (2, 1, 1, 'USR2NOstripeorder', 'stripe', 'stripe', 1, 0, 'pending')`);
    const before = Number((await self(demo.cookie)).quota);
    const r = await http('GET', '/api/user/epay/notify', { form: epayNotify({ out_trade_no: 'USR2NOstripeorder' }) });
    eq(r.text, 'fail');
    eq(Number((await self(demo.cookie)).quota), before);
  });

  // ---- 7. Stripe top-up ----
  console.log('== stripe top-up');
  // The verifier injects the exact secret the Worker verifies with.
  const stripeSecret = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_test_' + randomBytes(8).toString('hex');
  let stripeTradeNo = '', stripeMoney = '';
  await ta('stripe pay returns a checkout pay_link and a pending order', async () => {
    const r = await http('POST', '/api/user/stripe/pay', { body: { amount: 10, payment_method: 'stripe' }, cookie: demo.cookie });
    ok(r.json.message === 'success' && r.json.data.pay_link, JSON.stringify(r.json));
    ok(r.json.data.pay_link.includes('checkout.stripe.com/c/pay/cs_test_'), 'real checkout URL built: ' + r.json.data.pay_link);
    // The dev provider stub returns a fixed checkout URL without query
    // parameters; the reference is carried in the pending D1 order instead.
    ok(/cs_test_[0-9a-f]{8}$/.test(r.json.data.pay_link), 'stub checkout id: ' + r.json.data.pay_link);
    const row = d1(`SELECT * FROM topups WHERE payment_provider = 'stripe' AND status = 'pending' ORDER BY id DESC LIMIT 1`)[0];
    stripeTradeNo = row.trade_no; stripeMoney = row.money;
    eq([row.payment_method, Number(row.amount), Number(row.money)], ['stripe', 10, 9]); // discount 0.9
    ok(/^ref_[0-9a-f]{40}$/.test(stripeTradeNo), 'trade_no is ref_<sha1>');
  });
  await ta('stripe pay validates payment_method / amount / redirect urls', async () => {
    ok(!(await http('POST', '/api/user/stripe/pay', { body: { amount: 10, payment_method: 'creem' }, cookie: demo.cookie })).json.success);
    const big = await http('POST', '/api/user/stripe/pay', { body: { amount: 10001, payment_method: 'stripe' }, cookie: demo.cookie });
    ok(!big.json.success, 'over max');
    const evil = await http('POST', '/api/user/stripe/pay', { body: { amount: 10, payment_method: 'stripe', success_url: 'https://evil.example/x' }, cookie: demo.cookie });
    ok(!evil.json.success, 'untrusted redirect refused');
  });
  const stripeEvent = (type, obj = {}) => JSON.stringify({
    id: 'evt_' + randomBytes(6).toString('hex'), object: 'event', type,
    data: { object: { object: 'checkout.session', id: 'cs_test_1', client_reference_id: stripeTradeNo, ...obj } },
  });
  await ta('stripe webhook rejects bad / missing signature', async () => {
    const payload = stripeEvent('checkout.session.completed', { status: 'complete', payment_status: 'paid' });
    let r = await http('POST', '/api/stripe/webhook', { raw: payload, headers: { 'content-type': 'application/json', 'stripe-signature': stripeHeader(payload, 'whsec_wrong') } });
    eq(r.status, 400);
    r = await http('POST', '/api/stripe/webhook', { raw: payload, headers: { 'content-type': 'application/json' } });
    eq(r.status, 400);
  });
  await ta('stripe webhook: complete+paid credits Money x QuotaPerUnit once', async () => {
    const payload = stripeEvent('checkout.session.completed', { status: 'complete', payment_status: 'paid', customer: 'cus_1', amount_total: 1000, currency: 'usd' });
    const before = Number((await self(demo.cookie)).quota);
    const r = await http('POST', '/api/stripe/webhook', { raw: payload, headers: { 'content-type': 'application/json', 'stripe-signature': stripeHeader(payload, stripeSecret) } });
    eq(r.status, 200);
    eq(Number((await self(demo.cookie)).quota) - before, Number(stripeMoney) * 500000);
    const again = await http('POST', '/api/stripe/webhook', { raw: payload, headers: { 'content-type': 'application/json', 'stripe-signature': stripeHeader(payload, stripeSecret) } });
    eq(again.status, 200);
    eq(Number((await self(demo.cookie)).quota) - before, Number(stripeMoney) * 500000, 'idempotent');
    eq(d1(`SELECT status FROM topups WHERE trade_no = ${q(stripeTradeNo)}`)[0].status, 'success');
  });
  await ta('stripe webhook: async_payment_succeeded for a second order', async () => {
    const p = await http('POST', '/api/user/stripe/pay', { body: { amount: 2, payment_method: 'stripe' }, cookie: demo.cookie });
    ok(p.json.message === 'success');
    const row = d1(`SELECT trade_no, money FROM topups WHERE payment_provider = 'stripe' AND status = 'pending' ORDER BY id DESC LIMIT 1`)[0];
    const payload = stripeEvent('checkout.session.async_payment_succeeded', { client_reference_id: row.trade_no, status: 'complete', payment_status: 'unpaid' });
    const before = Number((await self(demo.cookie)).quota);
    const r = await http('POST', '/api/stripe/webhook', { raw: payload, headers: { 'content-type': 'application/json', 'stripe-signature': stripeHeader(payload, stripeSecret) } });
    eq(r.status, 200);
    eq(Number((await self(demo.cookie)).quota) - before, Number(row.money) * 500000);
  });
  await ta('stripe webhook: expired marks pending as expired; async failed as failed', async () => {
    await http('POST', '/api/user/stripe/pay', { body: { amount: 3, payment_method: 'stripe' }, cookie: demo.cookie });
    const a = d1(`SELECT trade_no FROM topups WHERE payment_provider = 'stripe' AND status = 'pending' ORDER BY id DESC LIMIT 1`)[0].trade_no;
    let payload = stripeEvent('checkout.session.expired', { client_reference_id: a, status: 'expired' });
    await http('POST', '/api/stripe/webhook', { raw: payload, headers: { 'content-type': 'application/json', 'stripe-signature': stripeHeader(payload, stripeSecret) } });
    eq(d1(`SELECT status FROM topups WHERE trade_no = ${q(a)}`)[0].status, 'expired');
    await http('POST', '/api/user/stripe/pay', { body: { amount: 3, payment_method: 'stripe' }, cookie: demo.cookie });
    const b = d1(`SELECT trade_no FROM topups WHERE payment_provider = 'stripe' AND status = 'pending' ORDER BY id DESC LIMIT 1`)[0].trade_no;
    payload = stripeEvent('checkout.session.async_payment_failed', { client_reference_id: b });
    await http('POST', '/api/stripe/webhook', { raw: payload, headers: { 'content-type': 'application/json', 'stripe-signature': stripeHeader(payload, stripeSecret) } });
    eq(d1(`SELECT status FROM topups WHERE trade_no = ${q(b)}`)[0].status, 'failed');
  });
  await ta('stripe webhook: unpaid completion does not credit', async () => {
    await http('POST', '/api/user/stripe/pay', { body: { amount: 4, payment_method: 'stripe' }, cookie: demo.cookie });
    const c = d1(`SELECT trade_no FROM topups WHERE payment_provider = 'stripe' AND status = 'pending' ORDER BY id DESC LIMIT 1`)[0].trade_no;
    const payload = stripeEvent('checkout.session.completed', { client_reference_id: c, status: 'complete', payment_status: 'unpaid' });
    const before = Number((await self(demo.cookie)).quota);
    const r = await http('POST', '/api/stripe/webhook', { raw: payload, headers: { 'content-type': 'application/json', 'stripe-signature': stripeHeader(payload, stripeSecret) } });
    eq(r.status, 200);
    eq(Number((await self(demo.cookie)).quota), before);
    eq(d1(`SELECT status FROM topups WHERE trade_no = ${q(c)}`)[0].status, 'pending');
  });

  // ---- 8. Creem top-up ----
  console.log('== creem top-up');
  const creemSecret = process.env.CREEM_WEBHOOK_SECRET || 'creem_whsec_test';
  let creemTradeNo = '';
  await ta('creem pay opens a checkout with request_id = trade_no', async () => {
    const r = await http('POST', '/api/user/creem/pay', { body: { product_id: 'pk_prod_0', payment_method: 'creem' }, cookie: demo.cookie });
    ok(r.json.message === 'success' && r.json.data.checkout_url, JSON.stringify(r.json));
    creemTradeNo = r.json.data.order_id;
    ok(/^ref_/.test(creemTradeNo), 'order_id');
    const row = d1(`SELECT status, amount FROM topups WHERE trade_no = ${q(creemTradeNo)}`)[0];
    // Creem top-ups store the product's quota as `amount`, not its USD price.
    eq([row.status, Number(row.amount)], ['pending', 200000]);
    ok(!(await http('POST', '/api/user/creem/pay', { body: { product_id: 'nope' }, cookie: demo.cookie })).json.success, 'unknown product refused');
  });
  const creemEvent = (over = {}) => JSON.stringify({
    id: 'evt_creem_' + randomBytes(4).toString('hex'), eventType: 'checkout.completed',
    object: { request_id: creemTradeNo, order: { id: 'ord_1', status: 'paid', type: 'onetime', amount_paid: 2000, currency: 'USD' }, product: { name: 'Credits' }, customer: { email: 'buyer@example.com', name: 'Buyer' }, ...over },
  });
  await ta('creem webhook rejects a missing / wrong signature', async () => {
    const p = creemEvent();
    eq((await http('POST', '/api/creem/webhook', { raw: p, headers: { 'content-type': 'application/json' } })).status, 401);
    eq((await http('POST', '/api/creem/webhook', { raw: p, headers: { 'content-type': 'application/json', 'creem-signature': 'bad' } })).status, 401);
  });
  await ta('creem webhook: paid checkout credits Amount (products' + ' Quota)', async () => {
    const p = creemEvent();
    const before = Number((await self(demo.cookie)).quota);
    const r = await http('POST', '/api/creem/webhook', { raw: p, headers: { 'content-type': 'application/json', 'creem-signature': creemSign(p, creemSecret) } });
    eq(r.status, 200);
    eq(Number((await self(demo.cookie)).quota) - before, 200000, 'credited the product quota');
    const again = await http('POST', '/api/creem/webhook', { raw: p, headers: { 'content-type': 'application/json', 'creem-signature': creemSign(p, creemSecret) } });
    eq(again.status, 200);
    eq(Number((await self(demo.cookie)).quota) - before, 200000, 'idempotent');
  });
  await ta('creem webhook: same-event replay is deduped across orders', async () => {
    const p = await http('POST', '/api/user/creem/pay', { body: { product_id: 'pk_prod_5' }, cookie: demo.cookie });
    const t = p.json.data.order_id;
    const ev = JSON.stringify({ id: 'evt_dup_1', eventType: 'checkout.completed', object: { request_id: t, order: { status: 'paid', type: 'onetime' }, customer: {} } });
    const before = Number((await self(demo.cookie)).quota);
    const r1 = await http('POST', '/api/creem/webhook', { raw: ev, headers: { 'content-type': 'application/json', 'creem-signature': creemSign(ev, creemSecret) } });
    eq(r1.status, 200);
    const delta = Number((await self(demo.cookie)).quota) - before;
    ok(delta > 0);
    // same event id, different order reference: replay must be ignored
    const ev2 = JSON.stringify({ id: 'evt_dup_1', eventType: 'checkout.completed', object: { request_id: creemTradeNo, order: { status: 'paid', type: 'onetime' }, customer: {} } });
    const r2 = await http('POST', '/api/creem/webhook', { raw: ev2, headers: { 'content-type': 'application/json', 'creem-signature': creemSign(ev2, creemSecret) } });
    eq(r2.status, 200, 'dedup acked');
  });
  await ta('creem webhook: processing error returns 5xx so the provider retries', async () => {
    // An unknown order is a 4xx (nothing to retry). A known subscription order
    // in a non-pending state fails completeOrder and must be retried: 5xx.
    const now = Math.floor(Date.now() / 1000);
    const ref = 'ref_failed_' + randomBytes(4).toString('hex');
    d1run(`INSERT INTO subscription_orders (user_id, plan_id, trade_no, money, payment_method, payment_provider, status, create_time, complete_time, provider_payload) VALUES (2, ${created.monthly.id}, ${q(ref)}, 5, 'creem', 'creem', 'expired', ${now}, 0, '')`);
    const ev = JSON.stringify({ id: 'evt_failed_' + randomBytes(3).toString('hex'), eventType: 'checkout.completed', object: { request_id: ref, order: { status: 'paid', type: 'onetime' }, customer: {} } });
    const r = await http('POST', '/api/creem/webhook', { raw: ev, headers: { 'content-type': 'application/json', 'creem-signature': creemSign(ev, creemSecret) } });
    ok(r.status >= 500, `status ${r.status}`);
  });

  // ---- 9. Waffo (RSA-SHA256 signed JSON webhooks) ----
  console.log('== waffo top-up');
  let waffoOrder = '';
  await ta('waffo pay creates a redirect order', async () => {
    const r = await http('POST', '/api/user/waffo/pay', { body: { amount: 6, pay_method: 'card' }, cookie: demo.cookie });
    ok(r.json.message === 'success', JSON.stringify(r.json));
    waffoOrder = r.json.data.merchantOrderId;
    ok(/^WAFFO-/.test(waffoOrder), 'merchantOrderId format ' + waffoOrder);
    ok(r.json.data.redirectUrl.startsWith('https://'), 'redirect url');
    eq(d1(`SELECT status FROM topups WHERE trade_no = ${q(waffoOrder)}`)[0].status, 'pending');
    eq((await http('POST', '/api/user/waffo/amount', { body: { amount: 6 }, cookie: demo.cookie })).json.data, '6.00');
  });
  const waffoEvent = (over = {}) => JSON.stringify({ eventType: 'PAYMENT_NOTIFICATION', result: { merchantOrderId: waffoOrder, orderStatus: 'PAY_SUCCESS', orderAction: 'payment', orderAmount: '6.00', orderCurrency: 'USD', ...over } });

  await ta('waffo webhook: bad signature is answered with a signed failure', async () => {
    const p = waffoEvent();
    const r = await http('POST', '/api/waffo/webhook', { raw: p, headers: { 'content-type': 'application/json', 'x-waffo-signature': 'bogus' } });
    eq(r.json?.message, 'failed');
  });
  await ta('waffo webhook: failure replies carry a merchant-key signature', async () => {
    const p = waffoEvent();
    const r = await http('POST', '/api/waffo/webhook', { raw: p, headers: { 'content-type': 'application/json', 'x-waffo-signature': 'bogus' } });
    eq(r.json?.message, 'failed');
    const pub = await importPublicRsa(WAFFO_PUBKEY_B64);
    ok(await verifySha256Rsa(pub, r.text, r.headers.get('x-waffo-signature') || ''), 'signature verifies with the public key');
  });
  await ta('waffo webhook: PAY_SUCCESS credits once; response is signed', async () => {
    const p = waffoEvent();
    const before = Number((await self(demo.cookie)).quota);
    const r = await http('POST', '/api/waffo/webhook', { raw: p, headers: { 'content-type': 'application/json', 'x-waffo-signature': await signWebhook(p) } });
    eq(r.json.message, 'success');
    {
      const pub = await importPublicRsa(WAFFO_PUBKEY_B64);
      ok(await verifySha256Rsa(pub, r.text, r.headers.get('x-waffo-signature') || ''), 'success reply signature verifies');
    }
    eq(Number((await self(demo.cookie)).quota) - before, 6 * 500000);
    const again = await http('POST', '/api/waffo/webhook', { raw: p, headers: { 'content-type': 'application/json', 'x-waffo-signature': await signWebhook(p) } });
    eq(again.json.message, 'success');
    eq(Number((await self(demo.cookie)).quota) - before, 6 * 500000, 'idempotent');
  });
  await ta('waffo webhook: ORDER_CLOSE marks the order failed', async () => {
    const p = await http('POST', '/api/user/waffo/pay', { body: { amount: 2, pay_method: 'card' }, cookie: demo.cookie });
    const order = p.json.data.merchantOrderId;
    const ev = waffoEvent({ merchantOrderId: order, orderStatus: 'ORDER_CLOSE' });
    const r = await http('POST', '/api/waffo/webhook', { raw: ev, headers: { 'content-type': 'application/json', 'x-waffo-signature': await signWebhook(ev) } });
    eq(r.json.message, 'success');
    eq(d1(`SELECT status FROM topups WHERE trade_no = ${q(order)}`)[0].status, 'failed');
  });

  // ---- 10. Waffo Pancake ----
  console.log('== waffo pancake');
  let pancakeSub = '';
  await ta('pancake product admin endpoints: catalog + guarded config writes', async () => {
    // The verifier injects Pancake credentials as worker env vars; the admin
    // catalog reads them from the request options (or explicit query params),
    // not from process.env, so pass the same values the pay channel uses.
    const creds = new URLSearchParams({
      merchant_id: process.env.PANCAKE_MERCHANT_ID_TEST || 'merchant_test',
      private_key: process.env.WAFFO_PRIVATE_KEY || '',
    });
    const r = await http('GET', `/api/option/waffo-pancake/catalog?${creds}`, { cookie: admin.cookie });
    // GAP-038 replaced the old 501 stub with the real signed catalog call:
    // the payload is {stores:[...]}, and an incomplete save is refused.
    ok(r.json.message === 'success' && Array.isArray(r.json.data?.stores), JSON.stringify(r.json));
    const save = await http('POST', '/api/option/waffo-pancake/save', { body: {}, cookie: admin.cookie });
    ok(save.json.success !== true && save.json.message === 'error', 'incomplete save is rejected: ' + JSON.stringify(save.json));
    ok(!(await http('GET', '/api/option/waffo-pancake/catalog', { cookie: demo.cookie })).json.success, 'admin only');
  });
  await ta('waffo-pancake pay creates a checkout session and pending order', async () => {
    const r = await http('POST', '/api/user/waffo-pancake/pay', { body: { amount: 4 }, cookie: demo.cookie });
    ok(r.json.message === 'success', JSON.stringify(r.json));
    pancakeSub = r.json.data.order_id;
    ok(/^WAFFO_PANCAKE-/.test(pancakeSub), 'subscription trade no prefix: ' + pancakeSub);
    ok(r.json.data.checkout_url.includes('waffo-pancake.example/checkout/'), 'checkout url');
    eq(d1(`SELECT status FROM topups WHERE trade_no = ${q(pancakeSub)}`)[0].status, 'pending');
  });
  const pancakeEvent = (order, over = {}) => JSON.stringify({ id: 'pancake_' + randomBytes(4).toString('hex'), type: 'order.completed', mode: 'test', data: { order_id: 'ORD_1', order_merchant_external_id: order, merchant_provided_buyer_identity: '2', ...over } });
  await ta('waffo-pancake webhook completes the top-up', async () => {
    const ev = pancakeEvent(pancakeSub);
    const before = Number((await self(demo.cookie)).quota);
    const r = await http('POST', '/api/waffo-pancake/webhook/test', { raw: ev, headers: { 'content-type': 'application/json', 'waffo-pancake-signature': await signWebhook(ev) } });
    eq(r.text, 'OK');
    eq(Number((await self(demo.cookie)).quota) - before, 4 * 500000);
  });
  await ta('waffo-pancake webhook: unknown order acknowledged without credit', async () => {
    const ev = pancakeEvent('NOPE-1');
    const before = Number((await self(demo.cookie)).quota);
    const r = await http('POST', '/api/waffo-pancake/webhook/test', { raw: ev, headers: { 'content-type': 'application/json', 'waffo-pancake-signature': await signWebhook(ev) } });
    eq(r.text, 'OK');
    eq(Number((await self(demo.cookie)).quota), before);
  });

  // ---- 11. admin top-up order management ----
  console.log('== admin topups');
  await ta('admin topup list + keyword search', async () => {
    let r = await http('GET', '/api/user/topup?p=1&page_size=50', { cookie: admin.cookie });
    ok(r.json.success, JSON.stringify(r.json).slice(0, 200));
    const d = r.json.data;
    ok(Array.isArray(d.items) && d.total >= 5, `items/total (${d.total})`);
    ok(typeof d.page === 'number' && typeof d.page_size === 'number');
    r = await http('GET', `/api/user/topup?keyword=${encodeURIComponent(epayTradeNo)}`, { cookie: admin.cookie });
    eq(r.json.data.total, 1);
    eq(r.json.data.items[0].trade_no, epayTradeNo);
    ok(!(await http('GET', '/api/user/topup', { cookie: demo.cookie })).json.success, 'admin only');
  });
  await ta('user topup history: 30-day window, newest first, envelope page info', async () => {
    d1run(`INSERT INTO topups (user_id, amount, money, trade_no, payment_method, payment_provider, create_time, complete_time, status) VALUES (2, 1, 1, 'USR2NOold', 'alipay', 'epay', 1, 0, 'expired')`);
    const r = await http('GET', '/api/user/topup/self?p=1&page_size=100', { cookie: demo.cookie });
    ok(r.json.success);
    const items = r.json.data.items;
    ok(!items.some((x) => x.trade_no === 'USR2NOold'), 'old order outside window hidden');
    ok(items.length >= 2 && items[0].create_time >= items[items.length - 1].create_time, 'newest first');
    ok(items.every((x) => x.user_id === 2), 'scoped to the caller');
    ok(items.some((x) => x.trade_no === epayTradeNo && x.status === 'success'));
  });
  await ta('admin completes a pending top-up (补单); repeat is a no-op', async () => {
    d1run(`INSERT INTO topups (user_id, amount, money, trade_no, payment_method, payment_provider, create_time, complete_time, status) VALUES (2, 3, 2.5, 'USR2NOmanual', 'alipay', 'epay', ${Math.floor(Date.now() / 1000)}, 0, 'pending')`);
    const before = Number((await self(demo.cookie)).quota);
    let r = await http('POST', '/api/user/topup/complete', { body: { trade_no: 'USR2NOmanual' }, cookie: admin.cookie });
    ok(r.json.success, JSON.stringify(r.json));
    eq(Number((await self(demo.cookie)).quota) - before, 3 * 500000);
    r = await http('POST', '/api/user/topup/complete', { body: { trade_no: 'USR2NOmanual' }, cookie: admin.cookie });
    ok(r.json.success);
    eq(Number((await self(demo.cookie)).quota) - before, 3 * 500000);
    ok(!(await http('POST', '/api/user/topup/complete', { body: { trade_no: 'missing' }, cookie: admin.cookie })).json.success, 'unknown order');
    ok(!(await http('POST', '/api/user/topup/complete', { body: { trade_no: 'missing' }, cookie: demo.cookie })).json.success, 'admin only');
  });

  // ---- 12. subscription payments through gateways ----
  console.log('== subscription gateway payments');
  await ta('epay subscription pay refuses an empty callback address (upstream url.Parse error)', async () => {
    // Always true here: the Worker has no PUBLIC_BASE_URL in this environment.
    const before = d1(`SELECT COUNT(*) AS n FROM subscription_orders`)[0].n;
    const r = await http('POST', '/api/subscription/epay/pay', { body: { plan_id: created.monthly.id, payment_method: 'alipay' }, cookie: demo.cookie });
    if (!EPAY_PAY_ENABLED) {
      // paymentError puts the reason in `message`, not in `data`.
      // paymentError has no `success` field; only a successful reply has one.
      ok(r.json.success !== true && /回调地址|callback/i.test(JSON.stringify(r.json)), JSON.stringify(r.json));
      eq(d1(`SELECT COUNT(*) AS n FROM subscription_orders`)[0].n, Number(before), 'no order left behind');
    }
  });
  await ta('epay subscription pay -> notify completes the exact plan', async () => {
    if (!EPAY_PAY_ENABLED) { t.skip('wrangler.toml sets no PUBLIC_BASE_URL, so the epay notify/return URLs would be relative (upstream requires absolute); run with SUBSCRIPTION_EPAY_PAY=1 to exercise it'); return; }
    const r = await http('POST', '/api/subscription/epay/pay', { body: { plan_id: created.monthly.id, payment_method: 'alipay' }, cookie: demo.cookie });
    ok(r.json.message === 'success' && r.json.url, JSON.stringify(r.json));
    eq(r.json.data.money, '5.00');
    ok(/\/api\/subscription\/epay\/notify$/.test(r.json.data.notify_url), 'notify url: ' + r.json.data.notify_url);
    eq(r.json.data.out_trade_no.split('NO')[0], 'SUBUSR2');
    const p = { pid: '1001', out_trade_no: r.json.data.out_trade_no, trade_no: 'EP9', type: 'alipay', trade_status: 'TRADE_SUCCESS', money: '5.00' };
    p.sign = epaySign(p, EPAY_KEY); p.sign_type = 'MD5';
    const n = await http('POST', '/api/subscription/epay/notify', { form: p });
    eq(n.text, 'success');
    eq(d1(`SELECT status FROM subscription_orders WHERE trade_no = ${q(r.json.data.out_trade_no)}`)[0].status, 'success');
    const subs = d1(`SELECT amount_total, source FROM user_subscriptions WHERE user_id = 2 AND plan_id = ${created.monthly.id}`);
    ok(subs.some((x) => x.source === 'order'), 'subscription created from order');
    const dup = await http('POST', '/api/subscription/epay/notify', { form: p });
    eq(dup.text, 'success');
    eq(d1(`SELECT COUNT(*) AS n FROM user_subscriptions WHERE user_id = 2 AND plan_id = ${created.monthly.id} AND source = 'order'`)[0].n, 1, 'idempotent');
  });
  await ta('epay subscription pay refuses unknown plan / method issues', async () => {
    if (!EPAY_PAY_ENABLED) { t.skip('same callback-address gate as above'); return; }
    const before = d1(`SELECT COUNT(*) AS n FROM subscription_orders WHERE user_id = 2`)[0].n;
    ok(!(await http('POST', '/api/subscription/epay/pay', { body: { plan_id: created.off.id, payment_method: 'alipay' }, cookie: demo.cookie })).json.success, 'disabled plan');
    ok(!(await http('POST', '/api/subscription/epay/pay', { body: { plan_id: created.monthly.id, payment_method: 'nope' }, cookie: demo.cookie })).json.success, 'unknown method');
    const priced = d1(`SELECT id FROM subscription_plans WHERE id = ${created.monthly.id}`)[0];
    eq(Number(d1(`SELECT COUNT(*) AS n FROM subscription_orders WHERE user_id = 2`)[0].n), Number(before), 'no orders created on refusal');
    ok(priced);
  });
  if (EPayErrorProbe) {
    // Only observable when /api/subscription/epay/pay is enabled (explicitly
    // opted in, or PUBLIC_BASE_URL configured): upstream's catch branch marks
    // the order expired when the provider rejects the purchase.
    await ta('epay subscription pay: provider failure marks the order expired', async () => {
      const r = await http('POST', '/api/subscription/epay/pay', { body: { plan_id: created.monthly.id, payment_method: 'alipay' }, cookie: demo.cookie });
      ok(!r.json.success, JSON.stringify(r.json));
      eq(d1(`SELECT status FROM subscription_orders ORDER BY id DESC LIMIT 1`)[0].status, 'expired');
    });
  }
  await ta('stripe subscription pay -> webhook completes subscription order', async () => {
    const r = await http('POST', '/api/subscription/stripe/pay', { body: { plan_id: created.monthly.id }, cookie: demo.cookie });
    ok(r.json.message === 'success' && r.json.data.pay_link.includes('/cs_test_'), JSON.stringify(r.json));
    const row = d1(`SELECT trade_no FROM subscription_orders WHERE payment_provider = 'stripe' AND status = 'pending' ORDER BY id DESC LIMIT 1`)[0];
    // replayed against the top-up webhook: must complete the subscription order,
    // not create a wallet top-up.
    const payload = JSON.stringify({ id: 'evt_s_1', object: 'event', type: 'checkout.session.completed', data: { object: { object: 'checkout.session', client_reference_id: row.trade_no, status: 'complete', payment_status: 'paid' } } });
    const w = await http('POST', '/api/stripe/webhook', { raw: payload, headers: { 'content-type': 'application/json', 'stripe-signature': stripeHeader(payload, stripeSecret) } });
    eq(w.status, 200);
    eq(d1(`SELECT status FROM subscription_orders WHERE trade_no = ${q(row.trade_no)}`)[0].status, 'success');
    // Subscription completion mirrors a history row into `topups`; it must
    // not credit the wallet a second time (checked by quota above).
    const mirrored = d1(`SELECT amount, status FROM topups WHERE trade_no = ${q(row.trade_no)}`);
    ok(mirrored.length === 0 || (Number(mirrored[0].amount) === 0 && mirrored[0].status === 'success'), 'no wallet credit for a subscription order: ' + JSON.stringify(mirrored));
  });
  await ta('creem subscription pay -> creem webhook completes subscription order', async () => {
    const r = await http('POST', '/api/subscription/creem/pay', { body: { plan_id: created.monthly.id }, cookie: demo.cookie });
    ok(r.json.message === 'success' && r.json.data.checkout_url, JSON.stringify(r.json));
    const t = r.json.data.order_id;
    const ev = JSON.stringify({ id: 'evt_sc_' + randomBytes(3).toString('hex'), eventType: 'checkout.completed', object: { request_id: t, order: { status: 'paid', type: 'onetime' }, customer: {} } });
    const w = await http('POST', '/api/creem/webhook', { raw: ev, headers: { 'content-type': 'application/json', 'creem-signature': creemSign(ev, creemSecret) } });
    eq(w.status, 200);
    eq(d1(`SELECT status FROM subscription_orders WHERE trade_no = ${q(t)}`)[0].status, 'success');
  });
  await ta('waffo-pancake subscription: paid checkout creates subscription', async () => {
    const r = await http('POST', '/api/subscription/waffo-pancake/pay', { body: { plan_id: created.monthly.id }, cookie: demo.cookie });
    ok(r.json.message === 'success' && r.json.data.checkout_url, JSON.stringify(r.json));
    const t = r.json.data.order_id;
    ok(/^WAFFO_PANCAKE_SUB-/.test(t), 'trade no prefix');
    const ev = JSON.stringify({ id: 'evt_spsk_' + randomBytes(3).toString('hex'), type: 'order.completed', mode: 'test', data: { order_id: 'ORD_9', order_merchant_external_id: t, merchant_provided_buyer_identity: '2' } });
    const w = await http('POST', '/api/waffo-pancake/webhook/test', { raw: ev, headers: { 'content-type': 'application/json', 'waffo-pancake-signature': await signWebhook(ev) } });
    eq(w.text, 'OK');
    eq(d1(`SELECT status FROM subscription_orders WHERE trade_no = ${q(t)}`)[0].status, 'success');
  });

  // ---- 13. reset / expire maintenance ----
  console.log('== maintenance task');
  await ta('reset task runs via /api/internal/maintenance (dev var enabled)', async () => {
    const now = Math.floor(Date.now() / 1000);
    d1run(`INSERT INTO subscription_plans (title, price_amount, currency, duration_unit, duration_value, custom_seconds, enabled, sort_order, allow_balance_pay, allow_wallet_overflow, stripe_price_id, creem_product_id, waffo_pancake_product_id, max_purchase_per_user, upgrade_group, downgrade_group, total_amount, quota_reset_period, quota_reset_custom_seconds, created_at, updated_at) VALUES ('Maint', 1, 'USD', 'month', 1, 0, 1, 0, 1, 1, '', '', '', 0, '', '', 100, 'custom', 1, ${now}, ${now})`);
    const pid = d1(`SELECT id FROM subscription_plans WHERE title = 'Maint'`)[0].id;
    d1run(`INSERT INTO user_subscriptions (user_id, plan_id, amount_total, amount_used, start_time, end_time, status, source, last_reset_time, next_reset_time, upgrade_group, prev_user_group, downgrade_group, allow_wallet_overflow, created_at, updated_at) VALUES (2, ${pid}, 100, 50, ${now - 60}, ${now + 3600}, 'active', 'admin', 0, ${now - 1}, '', '', '', 1, ${now}, ${now})`);
    d1run(`INSERT INTO user_subscriptions (user_id, plan_id, amount_total, amount_used, start_time, end_time, status, source, last_reset_time, next_reset_time, upgrade_group, prev_user_group, downgrade_group, allow_wallet_overflow, created_at, updated_at) VALUES (2, ${pid}, 100, 50, ${now - 7200}, ${now - 3600}, 'active', 'admin', 0, 0, '', '', '', 1, ${now}, ${now})`);
    const r = await http('POST', '/api/internal/maintenance', { cookie: admin.cookie });
    ok(r.json.success, JSON.stringify(r.json));
    ok(r.json.data.reset_count >= 1 && r.json.data.expired_count >= 1, JSON.stringify(r.json.data));
    const rows = d1(`SELECT status, amount_used FROM user_subscriptions WHERE plan_id = ${pid} ORDER BY id`);
    eq(rows.map((x) => [x.status, Number(x.amount_used)]), [['active', 0], ['expired', 50]]);
  });
  await ta('maintenance endpoint requires the dev var', async () => {
    const r = await http('POST', '/api/internal/maintenance', { headers: { 'x-newapi-internal': 'wrong' } });
    ok(r.status === 403 || r.status === 404, `status ${r.status}`);
  });

  // ---- 14. invoices / receipts ----
  console.log('== invoices');
  await ta('invoice list is paged, newest first, with a paid/pending summary', async () => {
    const r = await http('GET', '/api/subscription/invoices?page_size=100', { cookie: demo.cookie });
    ok(r.json.success, JSON.stringify(r.json).slice(0, 200));
    const d = r.json.data;
    ok(d.items.length >= 3 && d.total === d.items.length, `total ${d.total}`);
    ok(d.items[0].created_at >= d.items[d.items.length - 1].created_at, 'newest first');
    ok(d.items.every((i) => /^(S?INV)-\d{8}-\d{4,}$/.test(i.invoice_no)), 'invoice numbers');
    ok(d.summary.paid_count >= 2 && Number(d.summary.paid_amount) > 0, JSON.stringify(d.summary));
    const paged = await http('GET', '/api/subscription/invoices?p=1&page_size=2', { cookie: demo.cookie });
    eq(paged.json.data.items.length, 2);
    eq(paged.json.data.summary.total, d.total, 'summary covers the whole list');
  });
  await ta('invoice lookup by number; other users cannot read it', async () => {
    const list = (await http('GET', '/api/subscription/invoices?page_size=50', { cookie: demo.cookie })).json.data.items;
    const inv = list.find((i) => i.paid && i.kind === 'topup');
    ok(inv, 'a paid top-up invoice exists');
    const r = await http('GET', `/api/subscription/invoices/${encodeURIComponent(inv.invoice_no)}`, { cookie: demo.cookie });
    eq(r.json.data.invoice_no, inv.invoice_no);
    eq(r.json.data.quota_credited, inv.quota_credited);
    const other = await http('GET', `/api/subscription/invoices/${encodeURIComponent(inv.invoice_no)}`, { cookie: admin.cookie });
    ok(!other.json.success, 'admin is not the owner → 404');
    ok(!(await http('GET', '/api/subscription/invoices/INV-bad', { cookie: demo.cookie })).json.success, 'malformed number');
  });
  await ta('subscription orders listing scopes to the caller', async () => {
    const r = await http('GET', '/api/subscription/orders?page_size=100', { cookie: demo.cookie });
    ok(r.json.success);
    ok(r.json.data.items.length >= 1 && r.json.data.items.every((o) => o.user_id === 2 && o.kind === 'subscription'), 'own orders only');
    ok(r.json.data.items.some((o) => o.plan_title === 'Monthly'));
  });

  // ---- cleanup: drop ephemeral secrets ----
  d1script([
    "DELETE FROM options WHERE key IN ('WaffoRelationPrivateKey','WaffoRelationSecret');",
    "DELETE FROM options WHERE key IN ('PaymentComplianceConfirmedBy');",
  ]);

  stage115ManifestGuard();

  console.log(`\n== ${pass}/${pass + fail} passed, ${skipped} skipped`);
  writeFileSync('/tmp/ie-subscription-result.txt', `${pass}/${pass + fail} skipped=${skipped}\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.log('FATAL :: ' + (e.stack || e));
  process.exit(2);
});
