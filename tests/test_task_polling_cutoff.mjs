// GAP-002: consecutive 5xx polls count up; the task fails on the Nth poll with
// a full wallet + token refund, exactly one type-6 refund log.
import {
  setup, setHandler, advance, envFor, submitTaskFor, walletOf, tokenOf, refundLogCount,
  check, named, finish, jsonResponse, pollDueTasks, store, CHARGE,
  TASK_STATUS, BILLING_STATE, POLL_FAIL_REASON,
} from './task_polling_harness.mjs';

named('consecutive 503s fail on the Nth poll with a full refund');
const h = await setup();
const env = envFor(h, { TASK_POLL_MAX_FAILURES: '3' });
setHandler(h, () => jsonResponse({ id: 'v1', status: 'queued' }));
const task = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'a', seconds: 4 });
const w0 = await walletOf(h);
const k0 = await tokenOf(h);
const r0 = await refundLogCount(h);

setHandler(h, () => jsonResponse({ error: { message: 'down' } }, 503));
for (const expected of [1, 2]) {
  advance(h, 60);
  const s = await pollDueTasks(env, { deps: h.deps });
  const row = await store.getTask(h.DB, task.task_id);
  check(`poll ${expected}: still pending`, s.pending === 1, JSON.stringify(s));
  check(`poll ${expected}: failures counted`, row.poll_failures === expected, row.poll_failures);
  check(`poll ${expected}: not refunded yet`, (await walletOf(h)).quota === w0.quota);
}
advance(h, 60);
const last = await pollDueTasks(env, { deps: h.deps });
const row = await store.getTask(h.DB, task.task_id);
check('final poll reports one failure', last.failed === 1, JSON.stringify(last));
check('refunded amount returned', last.refunded_quota === CHARGE, last.refunded_quota);
check('task FAILURE', row.status === TASK_STATUS.FAILURE, row.status);
check('fixed fail reason', row.fail_reason === POLL_FAIL_REASON, row.fail_reason);
check('billing refunded', row.billing_state === BILLING_STATE.REFUNDED, row.billing_state);
const w = await walletOf(h);
check('wallet restored', w.quota === w0.quota + CHARGE, `${w.quota} vs ${w0.quota}`);
check('wallet used reduced', w.used_quota === w0.used_quota - CHARGE, w.used_quota);
const k = await tokenOf(h);
check('unlimited token remain untouched', k.remain_quota === k0.remain_quota, k.remain_quota);
check('token used reduced', k.used_quota === k0.used_quota - CHARGE, k.used_quota);
check('exactly one refund log', (await refundLogCount(h)) === r0 + 1);
finish();
