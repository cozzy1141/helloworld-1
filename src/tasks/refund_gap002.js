// GAP-002 · failed/timed-out task refund through the shared settlement path.
//
// Upstream (185e1e5) `service/task_billing.go::RefundTaskQuota` reverses the
// pre-consume with a negative delta (`taskAdjustFunding(task, -quota)`),
// returns the token quota, rolls back the usage counters and writes one
// type-6 refund log. This worker already has the exact negative-delta path:
// `billing.settleForRelay(DB, { reserved: q, actual: 0 })` computes
// `settlementDelta(q, 0) === -q` and applies token + wallet atomically.
//
// This module therefore contains **no second quota accounting**: it only
// calls that path and adds the task-specific usage-counter reversal + log
// line that upstream records next to the refund. `store.refundTaskQuota`
// delegates here, so `failTask` (cron, on-demand refresh and timeout sweep)
// all share one refund implementation.
import * as billing from '../billing.js';
import { nowSec } from '../lib.js';
import { LOG_TYPE_REFUND, cleanReason } from './protocol.js';
import { invalidateUserForDB } from '../hotpath_cache.js';
import * as quotaAggregate from '../quota_data.js';
import { insertLogStatement } from '../db.js';

function int(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? n : 0;
}

// Fully refund the amount held for one task. Returns the refunded quota (0
// when there was nothing held). The caller owns the task-row claim, which is
// what makes repeated ticks / racing refreshers idempotent.
export async function refundSettledTaskQuota(DB, task, { reason = '' } = {}) {
  const amount = int(task?.quota);
  if (!(amount > 0)) return 0;
  const userId = int(task.user_id);
  const tokenId = int(task.token_id);
  const now = nowSec();

  // The funds move through the same settlement code that charged the task at
  // submit time. actual=0 against the held quota = a complete refund; the
  // request already happened, so it must not be counted a second time.
  await billing.settleForRelay(DB, {
    tokenId, userId, reserved: amount, actual: 0, countRequest: false,
  });

  // The token's used_quota is already rolled back by the settlement delta
  // above (upstream taskAdjustTokenQuota). The wallet's used_quota is not part
  // of that delta (actual=0), so reverse it here like upstream's
  // UpdateUserUsedQuota, and write the refund log. One D1 batch keeps these
  // two writes together.
  const refundLog = {
    user_id: userId, token_id: tokenId > 0 ? tokenId : null,
    token_name: String(task.token_name || ''), model_name: String(task.model_name || ''),
    type: LOG_TYPE_REFUND, quota: amount, created_at: now,
    group_name: String(task.group_name || 'default'), channel_id: int(task.channel_id),
    request_id: String(task.request_id || '').slice(0, 64),
  };
  const stmts = [
    DB.prepare(
      `UPDATE users SET used_quota = CASE WHEN used_quota >= ? THEN used_quota - ? ELSE 0 END,
         updated_at = ? WHERE id = ?`
    ).bind(amount, amount, now, userId),
  ];
  await quotaAggregate.ensureQuotaDataSchema(DB);
  stmts.push(insertLogStatement(DB, {
    ...refundLog,
    content: `任务退款: ${task.task_id} | 模型: ${task.model_name} | 原因: ${cleanReason(reason, '任务失败')}`.slice(0, 900),
  }, now));
  stmts.push(quotaAggregate.quotaUpsertStatement(
    DB, quotaAggregate.quotaEntryFromLog(refundLog, now),
  ));
  await DB.batch(stmts);
  await invalidateUserForDB(DB, userId);
  return amount;
}
