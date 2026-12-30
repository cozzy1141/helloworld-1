// newapi · iteration E · D1 schema for subscriptions and payment orders.
//
// The Worker owns these tables (created lazily with CREATE TABLE IF NOT EXISTS,
// so deploying this module needs no coordinated change to schema.sql). Column
// names and meanings follow the upstream GORM models at
// model/subscription.go (SubscriptionPlan / SubscriptionOrder /
// UserSubscription / SubscriptionPreConsumeRecord) and model/topup.go (TopUp),
// so a later data migration from a new-api MySQL/PostgreSQL instance is a
// column-to-column copy.
//
// Differences that are deliberate:
//  * money is REAL (USD) here; upstream stores float64 too;
//  * nullable booleans (allow_balance_pay / allow_wallet_overflow) use -1 for
//    "not set" so the upstream pointer-default (true) survives a round-trip;
//  * the user preference lives in user_settings (upstream keeps it inside
//    users.setting JSON) because users has no setting column in this build;
//  * webhook_dedup stores provider event ids (Creem retries, Waffo re-delivery)
//    so a replayed event can never complete two orders.

import { nowSec } from './util.js';

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS subscription_plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    subtitle TEXT NOT NULL DEFAULT '',
    price_amount REAL NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'USD',
    duration_unit TEXT NOT NULL DEFAULT 'month',
    duration_value INTEGER NOT NULL DEFAULT 1,
    custom_seconds INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    allow_balance_pay INTEGER NOT NULL DEFAULT -1,
    allow_wallet_overflow INTEGER NOT NULL DEFAULT -1,
    stripe_price_id TEXT NOT NULL DEFAULT '',
    creem_product_id TEXT NOT NULL DEFAULT '',
    waffo_pancake_product_id TEXT NOT NULL DEFAULT '',
    max_purchase_per_user INTEGER NOT NULL DEFAULT 0,
    upgrade_group TEXT NOT NULL DEFAULT '',
    downgrade_group TEXT NOT NULL DEFAULT '',
    total_amount INTEGER NOT NULL DEFAULT 0,
    quota_reset_period TEXT NOT NULL DEFAULT 'never',
    quota_reset_custom_seconds INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS subscription_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    plan_id INTEGER NOT NULL,
    money REAL NOT NULL DEFAULT 0,
    trade_no TEXT NOT NULL UNIQUE,
    payment_method TEXT NOT NULL DEFAULT '',
    payment_provider TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    create_time INTEGER NOT NULL,
    complete_time INTEGER NOT NULL DEFAULT 0,
    provider_payload TEXT NOT NULL DEFAULT ''
  );`,
  `CREATE INDEX IF NOT EXISTS idx_sub_orders_user ON subscription_orders(user_id);`,
  `CREATE INDEX IF NOT EXISTS idx_sub_orders_plan ON subscription_orders(plan_id);`,
  `CREATE INDEX IF NOT EXISTS idx_sub_orders_status ON subscription_orders(status);`,
  `CREATE TABLE IF NOT EXISTS user_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    plan_id INTEGER NOT NULL,
    amount_total INTEGER NOT NULL DEFAULT 0,
    amount_used INTEGER NOT NULL DEFAULT 0,
    start_time INTEGER NOT NULL,
    end_time INTEGER NOT NULL,
    status TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'order',
    last_reset_time INTEGER NOT NULL DEFAULT 0,
    next_reset_time INTEGER NOT NULL DEFAULT 0,
    upgrade_group TEXT NOT NULL DEFAULT '',
    prev_user_group TEXT NOT NULL DEFAULT '',
    downgrade_group TEXT NOT NULL DEFAULT '',
    allow_wallet_overflow INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );`,
  `CREATE INDEX IF NOT EXISTS idx_user_sub_user ON user_subscriptions(user_id);`,
  `CREATE INDEX IF NOT EXISTS idx_user_sub_active ON user_subscriptions(user_id, status, end_time);`,
  `CREATE INDEX IF NOT EXISTS idx_user_sub_next_reset ON user_subscriptions(next_reset_time);`,
  `CREATE TABLE IF NOT EXISTS topups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    amount INTEGER NOT NULL,
    money REAL NOT NULL DEFAULT 0,
    trade_no TEXT NOT NULL UNIQUE,
    payment_method TEXT NOT NULL DEFAULT '',
    payment_provider TEXT NOT NULL DEFAULT '',
    create_time INTEGER NOT NULL,
    complete_time INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL
  );`,
  `CREATE INDEX IF NOT EXISTS idx_topups_user ON topups(user_id, create_time);`,
  `CREATE TABLE IF NOT EXISTS subscription_pre_consume (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL,
    user_subscription_id INTEGER NOT NULL,
    pre_consumed INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS webhook_dedup (
    scope TEXT NOT NULL,
    event_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (scope, event_id)
  );`,
  `CREATE TABLE IF NOT EXISTS user_settings (
    user_id INTEGER PRIMARY KEY,
    setting TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL
  );`,
];

let ensured = null;
let ensuredAt = 0;
const ENSURE_TTL_MS = 10_000;

// Idempotent and safe across isolates: CREATE ... IF NOT EXISTS in one batch.
// Re-runs at most every ENSURE_TTL_MS per isolate so that a request which
// reused this promise object twice (a Workers runtime error) can never
// escape to the caller.
export function ensureBillingSchema(DB) {
  const now = Date.now();
  if (ensured && now - ensuredAt < ENSURE_TTL_MS) return ensured;
  ensuredAt = now;
  ensured = DB.batch(STATEMENTS.map((sql) => DB.prepare(sql))).then(() => undefined, (e) => {
    ensured = null;
    throw e;
  });
  return ensured;
}

// Insert a provider event id once; returns true when it is the first sighting.
export async function claimWebhookEvent(DB, scope, eventId, ttlSeconds = 30 * 86400) {
  if (!eventId) return true;
  const now = nowSec();
  const r = await DB.prepare(
    'INSERT OR IGNORE INTO webhook_dedup (scope, event_id, created_at) VALUES (?, ?, ?)'
  ).bind(scope, String(eventId).slice(0, 200), now).run();
  if ((r.meta?.changes ?? 0) > 0) return true;
  // A re-sent event from weeks ago beyond the TTL is treated as new only if the
  // row was pruned by the maintenance task; otherwise it is a replay.
  return false;
}

export async function cleanupWebhookDedup(DB, ttlSeconds = 30 * 86400) {
  const r = await DB.prepare('DELETE FROM webhook_dedup WHERE created_at < ?').bind(nowSec() - ttlSeconds).run();
  return r.meta?.changes ?? 0;
}

export { STATEMENTS as BILLING_SCHEMA_STATEMENTS };
