// GAP-002 refunds — exact pre-consume amount, shared settlement path, and
// idempotency under repeated / concurrent failure signals. All upstream calls
// are injected local echoes; no real task provider is contacted.
//   node tests/test_gap002_refund.mjs
import {
  setup, envFor, submitTaskFor, setHandler, jsonResponse, pollDueTasks,
  walletOf, tokenOf, refundLogCount, advance, store, check, named, finish,
  TASK_STATUS, BILLING_STATE, CHARGE, taskConfig,
} from './task_polling_harness.mjs';
import { failTask } from '../src/tasks/service.js';
import { settlementDelta } from '../src/billing.js';

async function logCount(h) {
  return refundLogCount(h);
}
async function requestCount(h) {
  return (await h.DB.prepare('SELECT request_count FROM users WHERE id = ?').bind(h.user.id).first()).request_count;
}

named('failure refund: exact amount via shared settlement, no duplicates');
{
  const h = await setup({ unlimitedToken: false });
  const env = envFor(h);
  setHandler(h, () => jsonResponse({ id: 'vf', status: 'submitted' }));
  const task = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'denied' });
  const w0 = await walletOf(h);
  const k0 = await tokenOf(h);
  const logs0 = await logCount(h);
  const requests0 = await requestCount(h);
  check('negative delta is the refund path', settlementDelta(CHARGE, 0) === -CHARGE, CHARGE);

  // Observe the SQL the refund actually executes: a negative settlement delta
  // subtracts from the wallet, it is not a second hand-written "quota + q".
  const seen = [];
  const spyDB = new Proxy(h.DB, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => {
        if (/UPDATE users SET quota/.test(sql)) seen.push(String(sql));
        return target.prepare(sql);
      };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  setHandler(h, () => jsonResponse({ id: 'vf', status: 'failed', error: { message: 'content policy' } }));
  advance(h, 60);
  await h.DB.prepare('UPDATE task SET next_poll_at = 0 WHERE task_id = ?').bind(task.task_id).run();
  const summary = await pollDueTasks({ ...env, DB: spyDB }, { deps: h.deps });
  check('one failure reported', summary.failed === 1, JSON.stringify(summary));
  check('full quota refunded', summary.refunded_quota === CHARGE, summary.refunded_quota);
  check('settlement subtracts the held quota', seen.some((sql) => /quota = quota - \?/.test(sql)), seen);
  check('no hand-written quota credit', !seen.some((sql) => /quota = quota \+ \?/.test(sql)), seen);

  const row = await store.getTask(h.DB, task.task_id);
  check('terminal failure', row.status === TASK_STATUS.FAILURE, row.status);
  check('billing state refunded', row.billing_state === BILLING_STATE.REFUNDED, row.billing_state);
  check('reason from provider', row.fail_reason === 'content policy', row.fail_reason);
  const w = await walletOf(h);
  const k = await tokenOf(h);
  check('wallet refunded exactly once', w.quota === w0.quota + CHARGE, `${w.quota} vs ${w0.quota}`);
  check('wallet usage rolled back', w.used_quota === w0.used_quota - CHARGE, `${w.used_quota} vs ${w0.used_quota}`);
  check('bounded token quota refunded', k.remain_quota === k0.remain_quota + CHARGE, `${k.remain_quota} vs ${k0.remain_quota}`);
  check('token usage rolled back', k.used_quota === k0.used_quota - CHARGE, `${k.used_quota} vs ${k0.used_quota}`);
  check('refund is not a new request', (await requestCount(h)) === requests0, requests0);
  check('exactly one refund log', (await logCount(h)) === logs0 + 1);

  // Replaying with the stale pre-failure row and with the failed row must not
  // move money again (claimFailure is guarded by status + billing state).
  const replay = await failTask(env, task, 'again', { now: h.clock });
  check('stale-row replay is a no-op', replay.changed === false && replay.refunded === 0, JSON.stringify(replay));
  const replay2 = await failTask(env, row, 'again', { now: h.clock });
  check('terminal-row replay is a no-op', replay2.changed === false && replay2.refunded === 0, JSON.stringify(replay2));
  const later = await pollDueTasks(env, { deps: h.deps });
  check('later ticks skip the terminal task', later.failed === 0 && later.refunded_quota === 0, JSON.stringify(later));
  check('no second refund log', (await logCount(h)) === logs0 + 1);
  check('wallet unchanged after replays', (await walletOf(h)).quota === w.quota);
}

named('timeout refund: exact amount and no provider traffic after the deadline');
{
  const h = await setup({ unlimitedToken: false });
  const env = envFor(h);
  setHandler(h, () => jsonResponse({ id: 'vt', status: 'in_progress', progress: 20 }));
  const task = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'slow' });
  const w0 = await walletOf(h);
  const k0 = await tokenOf(h);
  const logs0 = await logCount(h);
  advance(h, taskConfig(env).timeoutSec + 1);
  const callsBefore = h.calls.length;
  const summary = await pollDueTasks(env, { deps: h.deps });
  check('timeout reported', summary.failed === 1, JSON.stringify(summary));
  check('timeout refunded the hold exactly', summary.refunded_quota === CHARGE, summary.refunded_quota);
  const row = await store.getTask(h.DB, task.task_id);
  check('timed-out task is terminal', row.status === TASK_STATUS.FAILURE, row.status);
  check('timed-out task is refunded', row.billing_state === BILLING_STATE.REFUNDED, row.billing_state);
  check('timeout reason recorded', /Task timed out/.test(row.fail_reason), row.fail_reason);
  check('provider not queried after timeout', h.calls.length === callsBefore, `${callsBefore} -> ${h.calls.length}`);
  check('wallet restored', (await walletOf(h)).quota === w0.quota + CHARGE);
  check('token restored', (await tokenOf(h)).remain_quota === k0.remain_quota + CHARGE);
  check('one refund log', (await logCount(h)) === logs0 + 1);
}

named('concurrent failures refund exactly once');
{
  const h = await setup({ unlimitedToken: false });
  const env = envFor(h);
  setHandler(h, () => jsonResponse({ id: 'vc', status: 'submitted' }));
  const task = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'race' });
  const w0 = await walletOf(h);
  const logs0 = await logCount(h);
  const [a, b] = await Promise.all([
    failTask(env, task, 'race A', { now: h.clock }),
    failTask(env, task, 'race B', { now: h.clock }),
  ]);
  check('exactly one racer claimed the refund', Number(a.changed) + Number(b.changed) === 1, JSON.stringify({ a, b }));
  check('exactly one quota refunded', (a.refunded || 0) + (b.refunded || 0) === CHARGE, JSON.stringify({ a, b }));
  check('wallet credited once', (await walletOf(h)).quota === w0.quota + CHARGE);
  check('single refund log', (await logCount(h)) === logs0 + 1);
}

finish();
