// GAP-002: TASK_POLL_MAX_FAILURES=0 disables the cutoff; the timeout sweep is
// then the only backstop.
import {
  setup, setHandler, advance, envFor, submitTaskFor, walletOf, jsonResponse, pollDueTasks, store,
  check, named, finish, TASK_STATUS, BILLING_STATE, TIMEOUT_REASON,
} from './task_polling_harness.mjs';

named('TASK_POLL_MAX_FAILURES=0 keeps failing polls alive until the timeout sweep');
const h = await setup();
const env = envFor(h, { TASK_POLL_MAX_FAILURES: '0' });
setHandler(h, () => jsonResponse({ id: 've', status: 'queued' }));
const task = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'e' });
const w0 = await walletOf(h);
setHandler(h, () => jsonResponse({}, 500));
for (let i = 0; i < 6; i += 1) { advance(h, 60); await pollDueTasks(env, { deps: h.deps }); }
let row = await store.getTask(h.DB, task.task_id);
check('still running after 6 failures', row.status === TASK_STATUS.QUEUED && row.poll_failures === 6, `${row.status} ${row.poll_failures}`);
h.clock = Number(row.timeout_at) + 1;
setHandler(h, () => jsonResponse({ id: 've', status: 'queued' }));
await pollDueTasks(env, { deps: h.deps });
row = await store.getTask(h.DB, task.task_id);
check('timeout sweep fails it', row.status === TASK_STATUS.FAILURE && row.fail_reason.startsWith(TIMEOUT_REASON), row.fail_reason);
check('and refunds', row.billing_state === BILLING_STATE.REFUNDED && (await walletOf(h)).quota === w0.quota + 200000);
finish();
