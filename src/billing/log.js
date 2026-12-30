// newapi · iteration E · top-up / subscription log entries.
//
// Upstream writes these through RecordLog / RecordTopupLog with log type 1
// (LogTypeTopup) and English message templates that the console localises.
// This build logs the same facts in Chinese (single language) plus the
// upstream English template verbatim, so log searches built for either
// wording keep working.

import { nowSec } from './util.js';

const TYPE_TOPUP = 1;

function fmtQuota(quota) {
  // logger.FormatQuota default (USD display): "＄%.6f" of quota/QuotaPerUnit.
  return `＄${(Number(quota) / 500000).toFixed(6)}`;
}

export function topUpLogContent({ provider, quota, money }) {
  return `在线充值成功，充值额度: ${fmtQuota(quota)}，支付金额: ${(Number(money) || 0).toFixed(6)}\nOnline top-up succeeded, amount added: ${fmtQuota(quota)}, payment amount: ${(Number(money) || 0).toFixed(6)}`;
}

// provider=admin → upstream ManualCompleteTopUp wording.
export function adminCompleteLogContent({ quota, money }) {
  return `管理员完成订单，充值额度: ${fmtQuota(quota)}，支付金额: ${(Number(money) || 0).toFixed(6)}\nAdministrator completed the order, amount added: ${fmtQuota(quota)}, payment amount: ${(Number(money) || 0).toFixed(6)}`;
}

export function subscriptionLogContent({ plan, money, method }) {
  return `订阅购买成功，计划: ${plan}，支付金额: ${(Number(money) || 0).toFixed(2)}，支付方式: ${method}\nSubscription purchased, plan: ${plan}, payment amount: ${(Number(money) || 0).toFixed(2)}, payment method: ${method}`;
}

export function subscriptionBalanceLogContent({ plan, money, quota }) {
  return `使用余额购买订阅，计划: ${plan}，支付金额: ${(Number(money) || 0).toFixed(2)}，扣除额度: ${quota}`;
}

// The logs table of this Worker (schema.sql) has no `ip` / `other` columns;
// the caller IP is appended to the content so it stays auditable. The group
// column is the owner's current group (billing logs are not group-scoped).
export async function recordTopUpLog(DB, { userId, content, requestId, callerIp, channelId = 0 }) {
  const u = await DB.prepare('SELECT group_name FROM users WHERE id = ?').bind(userId).first();
  await DB.prepare(
    `INSERT INTO logs (user_id, token_id, token_name, model_name, type, content, quota, prompt_tokens, completion_tokens, created_at, group_name, channel_id, request_id)
     VALUES (?, NULL, '', '', ?, ?, 0, 0, 0, ?, ?, ?, ?)`
  ).bind(userId, TYPE_TOPUP, callerIp ? `${content}\ncaller_ip: ${callerIp}` : content, nowSec(), u?.group_name || 'default', channelId, requestId || '').run();
}
