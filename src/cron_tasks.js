// GAP-053 · registered periodic jobs.
//
// Every entry is a (name, cron, handler, timeout, allowOverlap) definition in
// the same registry. Cron expressions are the ones already present in
// wrangler.toml — Cloudflare triggers, not an in-process scheduler.
//
// Upstream mapping (@185e1e5):
//   midjourney_poll / async_task_poll / channel_test / channel_balance /
//   model_update / system_task_cleanup  -> service/system_task.go +
//   controller/system_task_handlers.go.
// Trade-offs (see the report): D1-only jobs are ported, network-dependent
// channel probes stay administrator-triggered; the local auth flow/redemption
// tables stand in for upstream's MySQL-only cleanup jobs.

import * as db from './db.js';
import { defaultCronRegistry, getRegisteredTask, registerCronTask } from './cron_registry.js';
import { applyAuthSchema } from './auth/schema.js';
import { ensureAuthSchema, cleanupAuthTables } from './auth/auth_database.js';
import { ensureStepUpSchema, cleanupExpiredProofs } from './auth/step_up.js';
import { ensureSystemSchema } from './system_ops.js';
import { scheduledTaskPoll } from './tasks/service.js';
import { pollDueProtocolTasks } from './tasks/protocol_engine.js';
import { runScheduled as runBillingScheduled } from './billing/index.js';
import { authRateLimitConfig } from './rate_limit.js';
import { cleanupModelRateLimits } from './model_rate_limit.js';
// GAP-056: pre-aggregation repair, R2 backups and sampled metric flush.
import * as quotaData from './quota_data.js';
import * as quotaPreagg from './quota_preagg.js';
import * as dataBackup from './data_backup.js';
import * as dataOpsMetrics from './data_ops_metrics.js';

export const MINUTE_CRON = '* * * * *';
export const DAILY_CRON = '17 3 * * *';
export const BACKUP_CRON = '23 4 * * *';

// Expired panel access tokens are kept for upstream's revoked-session
// retention window before deletion (common.UserSessionRevokedRetentionDays).
const PAT_RETENTION_SEC = 30 * 24 * 3600;
const SYSTEM_TASK_RETENTION_SEC = 7 * 24 * 3600;

export const CRON_USAGE_DAILY_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS cron_usage_daily (
     day                INTEGER NOT NULL,
     model_name         TEXT NOT NULL DEFAULT '',
     group_name         TEXT NOT NULL DEFAULT '',
     request_count      INTEGER NOT NULL DEFAULT 0,
     quota              INTEGER NOT NULL DEFAULT 0,
     prompt_tokens      INTEGER NOT NULL DEFAULT 0,
     completion_tokens  INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, model_name, group_name)
   )`,
  'CREATE INDEX IF NOT EXISTS idx_cron_usage_daily_day ON cron_usage_daily(day)',
]);

const schemaByDb = new WeakSet();
async function ensureUsageSchema(DB) {
  if (schemaByDb.has(DB)) return;
  for (const sql of CRON_USAGE_DAILY_SCHEMA) await DB.prepare(sql).run();
  schemaByDb.add(DB);
}

function changesOf(result) {
  return Number(result?.meta?.changes || 0);
}

// ---- migrated pre-existing jobs (behaviour preserved) --------------------

const legacyTasks = [
  {
    name: 'task_poll',
    cron: MINUTE_CRON,
    timeoutMs: 55000,
    allowOverlap: false,
    description: 'GAP-002 leased task/video poll, timeout sweep and refund',
    handler: ({ event, env, ctx }) => scheduledTaskPoll(event, env, ctx),
  },
  {
    name: 'protocol_task_poll',
    cron: MINUTE_CRON,
    timeoutMs: 30000,
    allowOverlap: false,
    description: 'GAP-003 Google Veo protocol task polling',
    handler: ({ env }) => pollDueProtocolTasks(env),
  },
  {
    name: 'billing_maintenance',
    cron: MINUTE_CRON,
    timeoutMs: 30000,
    allowOverlap: false,
    description: 'Subscription reset and webhook dedup cleanup',
    handler: ({ env, ctx }) => runBillingScheduled(env, ctx),
  },
  {
    name: 'auth_failure_cleanup',
    cron: MINUTE_CRON,
    timeoutMs: 15000,
    allowOverlap: false,
    description: 'Purge expired auth_failures rate-limit windows',
    handler: ({ env, nowSec }) => db.cleanupAuthFailures(
      env.DB, nowSec - authRateLimitConfig(env).duration,
    ),
  },
  {
    name: 'model_rate_limit_cleanup',
    cron: MINUTE_CRON,
    timeoutMs: 15000,
    allowOverlap: false,
    description: 'Purge model_rate_limits windows older than 48h',
    handler: ({ env, nowSec }) => cleanupModelRateLimits(env.DB, nowSec - 172800),
  },
  {
    name: 'log_export_lock_cleanup',
    cron: MINUTE_CRON,
    timeoutMs: 15000,
    allowOverlap: false,
    description: 'Release expired log export locks',
    handler: ({ env, nowSec }) => db.cleanupExpiredLogExportLocks(env.DB, nowSec),
  },
];

// ---- new upstream-derived jobs (all locally verifiable with D1) ----------

async function cleanupExpiredCredentials({ env, nowSec }) {
  const DB = env.DB;
  const redemptions = await db.deleteInvalidRedemptions(DB);
  const tokens = changesOf(await DB.prepare(
    `UPDATE tokens SET status = 3
      WHERE status = 1 AND expired_time > 0 AND expired_time < ? AND deleted_at IS NULL`
  ).bind(nowSec).run());
  return {
    redemptions_deleted: redemptions,
    tokens_expired: tokens,
    affected_rows: redemptions + tokens,
  };
}

async function cleanupAuthArtifacts({ env, nowSec }) {
  await applyAuthSchema(env);
  await ensureAuthSchema(env);
  await ensureStepUpSchema(env);
  const DB = env.DB;
  const deleted = await cleanupAuthTables(env, nowSec);
  const proofs = await cleanupExpiredProofs(env, nowSec);
  const pats = changesOf(await DB.prepare(
    'DELETE FROM auth_access_tokens WHERE expires_at != 0 AND expires_at < ?'
  ).bind(nowSec - PAT_RETENTION_SEC).run());
  const sum = (list) => list.reduce((n, v) => n + Number(v || 0), 0);
  return {
    auth_tables_deleted: sum(deleted),
    proofs_deleted: proofs,
    access_tokens_deleted: pats,
    affected_rows: sum(deleted) + proofs + pats,
  };
}

async function rollupDailyUsage({ env, nowSec }) {
  const DB = env.DB;
  await ensureUsageSchema(DB);
  const day = Math.floor(nowSec / 86400) - 1;
  const from = day * 86400;
  const to = from + 86400;
  const res = await DB.prepare(
    `INSERT INTO cron_usage_daily
       (day, model_name, group_name, request_count, quota, prompt_tokens, completion_tokens)
     SELECT ?, model_name, group_name, COUNT(*),
            COALESCE(SUM(quota), 0), COALESCE(SUM(prompt_tokens), 0), COALESCE(SUM(completion_tokens), 0)
       FROM logs
      WHERE type = 2 AND created_at >= ? AND created_at < ?
      GROUP BY model_name, group_name
     ON CONFLICT(day, model_name, group_name) DO UPDATE SET
       request_count = excluded.request_count,
       quota = excluded.quota,
       prompt_tokens = excluded.prompt_tokens,
       completion_tokens = excluded.completion_tokens`
  ).bind(day, from, to).run();
  return { day, affected_rows: changesOf(res) };
}

// Rebuild the last two UTC days: enough to cover refunds that arrive after
// midnight, and bounded so a busy database is never fully rewritten per tick.
async function reconcileRecentQuotaData({ env, nowSec }) {
  const check = await quotaData.reconcileQuotaData(env.DB, {
    start_ts: nowSec - 2 * 86400,
    end_ts: nowSec,
  });
  return { ok: check.ok ? 1 : 0, affected_rows: check.ok ? 1 : 0, detail: check };
}

// Bounded incremental materialisation of the last sealed UTC hour. The row
// and time caps live in quota_preagg; an unfinished hour keeps its cursor and
// is resumed by the next minute tick, so this never scans all of `logs`.
async function materializeRecentQuotaHour({ env, nowSec }) {
  const tick = await quotaPreagg.materializeHour(env.DB, { nowSec });
  return { affected_rows: tick.rows, detail: tick };
}

// Full logical D1 dump to R2 with timestamp + checksum in the object key.
async function backupD1ToR2({ env, nowSec }) {
  const payload = await dataBackup.createD1Backup(env.DB, { now: new Date(nowSec * 1000) });
  const result = await dataBackup.putD1Backup(env, payload);
  return { affected_rows: Object.values(result.counts || {}).reduce((a, b) => a + b, 0), detail: result };
}

async function cleanupSystemTaskHistory({ env, nowSec }) {
  const DB = env.DB;
  await ensureSystemSchema(DB);
  const cutoff = nowSec - SYSTEM_TASK_RETENTION_SEC;
  const res = await DB.prepare(
    `DELETE FROM system_tasks
      WHERE status IN ('succeeded', 'failed') AND updated_at < ?
        AND id NOT IN (SELECT MAX(id) FROM system_tasks GROUP BY type)`
  ).bind(cutoff).run();
  return { deleted_count: changesOf(res), affected_rows: changesOf(res) };
}

const newTasks = [
  {
    name: 'expired_credential_cleanup',
    cron: DAILY_CRON,
    timeoutMs: 30000,
    allowOverlap: false,
    description: 'Expire time-limited API tokens and delete invalid redemption codes',
    handler: cleanupExpiredCredentials,
  },
  {
    name: 'auth_artifact_cleanup',
    cron: DAILY_CRON,
    timeoutMs: 30000,
    allowOverlap: false,
    description: 'Delete expired auth flows, passkey pendings, proofs and panel access tokens',
    handler: cleanupAuthArtifacts,
  },
  {
    name: 'daily_usage_rollup',
    cron: DAILY_CRON,
    timeoutMs: 30000,
    allowOverlap: false,
    description: 'Materialize yesterday consumption logs into cron_usage_daily',
    handler: rollupDailyUsage,
  },
  {
    name: 'system_task_cleanup',
    cron: DAILY_CRON,
    timeoutMs: 30000,
    allowOverlap: false,
    description: 'Prune old finished system task rows, keeping the newest per type',
    handler: cleanupSystemTaskHistory,
  },
  {
    name: 'quota_hourly_materialize',
    cron: MINUTE_CRON,
    timeoutMs: 30000,
    allowOverlap: false,
    description: 'GAP-056: incrementally materialise one sealed UTC hour into quota_data_hourly/flow',
    handler: materializeRecentQuotaHour,
  },
  {
    name: 'quota_data_reconcile',
    cron: DAILY_CRON,
    timeoutMs: 60000,
    allowOverlap: false,
    description: 'GAP-056: rebuild the last two UTC days of quota_data from detail logs',
    handler: reconcileRecentQuotaData,
  },
  {
    name: 'd1_r2_backup',
    cron: BACKUP_CRON,
    timeoutMs: 300000,
    allowOverlap: false,
    description: 'GAP-056: export D1 to R2 with timestamped checksummed backup + manifest',
    handler: backupD1ToR2,
  },
  {
    name: 'ops_metrics_flush',
    cron: MINUTE_CRON,
    timeoutMs: 30000,
    allowOverlap: false,
    description: 'GAP-056: flush sampled request/channel/D1/KV counters into D1',
    handler: async ({ env }) => ({ affected_rows: await dataOpsMetrics.flushOpsMetrics(env.DB) }),
  },
];

export const BUILTIN_CRON_TASKS = Object.freeze([...legacyTasks, ...newTasks]);

export function registerBuiltinCronTasks(registry = defaultCronRegistry) {
  for (const def of BUILTIN_CRON_TASKS) {
    if (!getRegisteredTask(def.name, registry)) registerCronTask(def, registry);
  }
  return BUILTIN_CRON_TASKS;
}
