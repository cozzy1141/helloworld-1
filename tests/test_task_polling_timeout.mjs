// GAP-002: the timeout sweep is anchored on submit time — a task refreshed on
// every tick still expires at its timeout, and once expired the provider is not
// called (the sweep runs before any polling inside refreshTask). The check
// path is not enough: pollDueTasks only *scans* due tasks (next_poll_at <= now
// in D1's real clock) and the refreshed-not-refunded decision is made inside
// refreshTask — so the sweep is exercised directly, the way a cron tick that
// finds the task due would, and the check path just asserts it stays quiet.
import {
  setup, setHandler, envFor, submitTaskFor, walletOf, jsonResponse,
  pollDueTasks, refreshTask, taskConfig, store, check, named, finish,
  TASK_STATUS, BILLING_STATE, TIMEOUT_REASON, CHARGE,
} from './task_polling_harness.mjs';

named('timeout is anchored on submit time and stops provider traffic');
const h = await setup();
const env = envFor(h, {});
const timeoutSec = taskConfig(env).timeoutSec;
const submitAt = h.clock;
const trace = [];
for (const k of ['runPollTick', 'refreshTask', 'pollDueTasks']) trace.push(k);
setHandler(h, () => jsonResponse({ id: 'vf', status: 'in_progress', progress: 30 }));
const task = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'f' });
const w0 = await walletOf(h);

h.clock = submitAt + timeoutSec - 1;
await pollDueTasks(env, { deps: h.deps });
check('just before the deadline: running', (await h.DB.prepare('SELECT status FROM task WHERE task_id = ?').bind(task.task_id).first()).status === TASK_STATUS.IN_PROGRESS);

const callsBefore = h.calls.length;
h.clock = submitAt + timeoutSec + 2;
const stale = await store.getTask(h.DB, task.task_id);
const swept = await refreshTask(env, stale, { deps: h.deps, force: true });
check('unswept copy is still running (the row snapshots before the sweep)', stale.status === TASK_STATUS.IN_PROGRESS, stale.status);
const row = await store.getTask(h.DB, task.task_id);
check('after the deadline: FAILURE', row.status === TASK_STATUS.FAILURE, row.status);
check('fixed timeout sentence', String(row.fail_reason).startsWith(TIMEOUT_REASON), row.fail_reason);
check('billing refunded', row.billing_state === BILLING_STATE.REFUNDED, row.billing_state);
check('wallet restored', (await walletOf(h)).quota === w0.quota + CHARGE);
check('no provider call once timed out', h.calls.length === callsBefore, JSON.stringify({ callsBefore, calls: h.calls.length }));
check('refreshTask returned the failed row', swept.status === TASK_STATUS.FAILURE, swept.status);
// A later check pass must not revive or re-charge it.
const later = await pollDueTasks(env, { deps: h.deps });
check('terminal task is never polled again', later.failed === 0 && (await store.getTask(h.DB, task.task_id)).status === TASK_STATUS.FAILURE, JSON.stringify(later));
finish();
