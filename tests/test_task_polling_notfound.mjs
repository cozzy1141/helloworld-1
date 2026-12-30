// GAP-002: a 404 on poll fails the task at once ("Upstream task not found")
// and refunds, without waiting for the failure cutoff.
import {
  setup, setHandler, advance, envFor, submitTaskFor, walletOf, jsonResponse, pollDueTasks, store,
  check, named, finish, TASK_STATUS, BILLING_STATE, NOT_FOUND_REASON, CHARGE,
} from './task_polling_harness.mjs';

named('404 fails at once with "Upstream task not found" and refunds');
const h = await setup();
const env = envFor(h, { TASK_POLL_MAX_FAILURES: '3' });
setHandler(h, () => jsonResponse({ id: 'vc', status: 'queued' }));
const task = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'c' });
const w0 = await walletOf(h);
setHandler(h, () => jsonResponse({ error: { message: 'gone' } }, 404));
advance(h, 60);
const s = await pollDueTasks(env, { deps: h.deps });
const row = await store.getTask(h.DB, task.task_id);
check('single poll failed', s.failed === 1 && s.scanned === 1, JSON.stringify(s));
check('reason', row.fail_reason === NOT_FOUND_REASON, row.fail_reason);
check('refunded', row.billing_state === BILLING_STATE.REFUNDED && row.status === TASK_STATUS.FAILURE, row.billing_state);
check('wallet restored', (await walletOf(h)).quota === w0.quota + CHARGE);
finish();
