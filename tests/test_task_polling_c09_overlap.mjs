// GAP-002: two scheduled ticks racing — exactly one polls, the lease is
// released afterwards, and the task is queried once.
import {
  setup, setHandler, envFor, submitTaskFor, jsonResponse, runPollTick,
  check, named, finish,
} from './task_polling_harness.mjs';

named('overlapping ticks: exactly one polls');
const h = await setup();
const env = envFor(h, {});
setHandler(h, () => jsonResponse({ id: 'vg', status: 'queued' }));
const task = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'g' });
// start the next poll of the task immediately (skip the backoff window)
await h.DB.prepare('UPDATE task SET next_poll_at = 0 WHERE task_id = ?').bind(task.task_id).run();
const before = h.calls.length;
// Subscribe both evaluations first so both contend for the same lease row.
const p1 = runPollTick(env, { deps: h.deps });
const p2 = runPollTick(env, { deps: h.deps });
const [a, b] = await Promise.all([p1, p2]);
const skipped = [a, b].filter((s) => s.skipped === 'lease');
const ran = [a, b].filter((s) => !s.skipped);
check('exactly one skipped on the lease', skipped.length === 1, JSON.stringify([a, b]));
check('exactly one polled', ran.length === 1 && ran[0].scanned === 1, JSON.stringify(ran));
check('provider queried once', h.calls.length === before + 1, `${before} -> ${h.calls.length}`);
check('lease released after the tick', (await h.DB.prepare("SELECT COUNT(*) AS n FROM options WHERE key = 'TaskPollingLease'").first()).n === 0);
finish();
