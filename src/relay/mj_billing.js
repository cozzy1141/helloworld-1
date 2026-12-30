// GAP-004 part 2 · Midjourney per-call billing helpers.
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   relay/helper/price.go::ModelPriceHelperPerCall
//   service/midjourney.go::PrepareMidjourneyTaskBilling / Settle... / Refund...
//
// The money movement itself is not reimplemented here: reserve/settle/release
// go through src/billing.js, refunds through tasks/refund_gap002.js (via
// store.refundTaskQuota). This module only decides *how much* one Midjourney
// call costs and writes the upstream-shaped consume log. It is kept separate
// from mjproxy.js / mjpoll.js so both the submit and the poll path can import
// it without a module cycle.

import * as db from '../db.js';
import { QUOTA_PER_DOLLAR } from '../lib.js';
import {
  resolveModelPricing, MAX_SETTLED_QUOTA,
} from '../model_pricing.js';
import { logExtraFields } from '../log_fields.js';
import { LOG_TYPE_CONSUME } from '../tasks/protocol.js';

const finiteRatio = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 1;
};

/**
 * Mirror upstream ModelPriceHelperPerCall for one Midjourney action:
 *   - ModelPrice configured -> price * QUOTA_PER_DOLLAR * group ratio;
 *   - otherwise, an explicitly configured ModelRatio -> ratio/2 * QUOTA_PER_DOLLAR
 *     (upstream's per-call pre-consume for ratio-billed models);
 *   - nothing configured -> quota 0, so a part-1 task stays unbilled and the
 *     26 part-1 tests keep their `billing_state = none` contract.
 * Admin-set ModelPrice always wins, exactly like upstream's price lookup.
 */
export function planMjCharge({ model, groupRatio = 1, cfg } = {}) {
  const pricing = resolveModelPricing(model, cfg);
  const ratio = finiteRatio(groupRatio);
  let quota = 0;
  let unit = 0;
  let mode = 'unpriced';
  if (pricing.use_price && Number.isFinite(pricing.model_price) && pricing.model_price > 0) {
    unit = pricing.model_price * QUOTA_PER_DOLLAR;
    quota = unit * ratio;
    mode = 'price';
  } else if (pricing.known && !pricing.use_price && pricing.model_ratio > 0) {
    // Upstream bills ratio-only per-call models at half the model ratio.
    unit = (pricing.model_ratio / 2) * QUOTA_PER_DOLLAR;
    quota = unit * ratio;
    mode = 'ratio';
  }
  quota = Math.min(MAX_SETTLED_QUOTA, Math.max(0, Math.round(quota)));
  return {
    ok: true,
    quota,
    mode,
    unit_quota: Math.min(MAX_SETTLED_QUOTA, Math.max(0, Math.round(unit))),
    model_price: pricing.use_price ? pricing.model_price : -1,
    group_ratio: ratio,
    pricing,
  };
}

/**
 * Type-2 consume log written when a reserved Midjourney task reaches SUCCESS.
 * The row carries the same protocol/task metadata the other relay paths use
 * (logExtraFields), so /api/log queries and dashboards see it like any other
 * charge. Refund rows are written by refund_gap002.js (type 6).
 */
export async function writeMjConsumeLog(DB, task, { now, note = '' } = {}) {
  const model = String(task.model_name || '');
  const quota = Math.max(0, Math.trunc(Number(task.quota) || 0));
  await db.addLog(DB, {
    user_id: Number(task.user_id) || 0,
    token_id: Number(task.token_id) > 0 ? Number(task.token_id) : null,
    token_name: String(task.token_name || ''),
    model_name: model,
    type: LOG_TYPE_CONSUME,
    content: `模型: ${model} | 协议: mj | 动作: ${String(task.action || '')} | 渠道: #${Number(task.channel_id) || 0} | 分组: ${String(task.group_name || 'default')}(x${Number(task.group_ratio) || 1}) | 按次计费${note ? ` | ${note}` : ''} | 任务: ${String(task.task_id || '')}`,
    quota,
    prompt_tokens: 0,
    completion_tokens: 0,
    group_name: String(task.group_name || 'default'),
    channel_id: Number(task.channel_id) || 0,
    request_id: String(task.request_id || ''),
    upstream_request_id: String(task.upstream_task_id || ''),
    ...logExtraFields({
      startedAt: Number(task.submit_time) || now,
      isStream: false,
      now,
      other: {
        protocol: 'mj',
        task_id: String(task.task_id || ''),
        action: String(task.action || ''),
        billing: 'charge',
      },
    }),
  });
}
