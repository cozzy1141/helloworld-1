// GAP-002: a 2xx body with neither task id nor status counts toward the cutoff
// (not an immediate failure), then fails and refunds at the limit.
import {
  setup, setHandler, advance, envFor, submitTaskFor, walletOf, jsonResponse, pollDueTasks, store,
  check, named, finish, TASK_STATUS, BILLING_STATE, POLL_FAIL_REASON, CHARGE,
} from './task_polling_harness.mjs';

named('2xx without a task body counts toward the cutoff');
const h = await setup();
const env = envFor(h, { TASK_POLL_MAX_FAILURES: '3' });
setHandler(h, () => jsonResponse({ id: 'vd', status: 'queued' }));
const task = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'd' });
const w0 = await walletOf(h);
setHandler(h, () => new Response('<html>gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
advance(h, 60);
await pollDueTasks(env, { deps: h.deps });
let row = await store.getTask(h.DB, task.task_id);
check('first odd body: still running, counted', row.status === TASK_STATUS.QUEUED && row.poll_failures === 1, `${row.status} ${row.poll_failures}`);
advance(h, 60);
await pollDueTasks(env, { deps: h.deps });
row = await store.getTask(h.DB, task.task_id);
check('second odd body: still running', row.status === TASK_STATUS.QUEUED && row.poll_failures === 2, `${row.status} ${row.poll_failures}`);
advance(h, 60);
await pollDueTasks(env, { deps: h.deps });
row = await store.getTask(h.DB, task.task_id);
check('third odd body: failed', row.status === TASK_STATUS.FAILURE, row.status);
check('fixed reason', row.fail_reason === POLL_FAIL_REASON, row.fail_reason);
check('refunded', row.billing_state === BILLING_STATE.REFUNDED && (await walletOf(h)).quota === w0.quota + CHARGE);
finish();
