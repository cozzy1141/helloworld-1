// GAP-002: runScheduledPoll only runs for the polling schedule; a manual event
// (empty cron) runs it; the completion path settles normally.
import {
  setup, setHandler, envFor, submitTaskFor, jsonResponse, runScheduledPoll,
  check, named, finish,
} from './task_polling_harness.mjs';

named('cron dispatch honours the schedule');
const h = await setup();
const env = envFor(h, {});
const daily = await runScheduledPoll({ cron: '17 3 * * *' }, env, { deps: h.deps });
check('daily maintenance does not poll', daily.skipped === 'schedule', JSON.stringify(daily));
setHandler(h, () => jsonResponse({ id: 'vg2', status: 'completed' }));
const task = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'h' });
await h.DB.prepare('UPDATE task SET next_poll_at = 0 WHERE task_id = ?').bind(task.task_id).run();
const tick = await runScheduledPoll({ cron: '* * * * *' }, env, { deps: h.deps });
check('minute schedule polls', tick.skipped === undefined, JSON.stringify(tick));
check('synchronous completion is collected', tick.succeeded === 1, JSON.stringify(tick));
const manual = await runScheduledPoll({ cron: '' }, env, { deps: h.deps });
check('manual event (no cron) polls', manual.skipped === undefined, JSON.stringify(manual));
finish();
