// GAP-002: a readable answer resets the failure counter; transport and auth
// errors count; the task then completes normally.
import {
  setup, setHandler, advance, envFor, submitTaskFor, jsonResponse, pollDueTasks, store,
  check, named, finish, TASK_STATUS,
} from './task_polling_harness.mjs';

named('readable answers reset the poll-failure counter');
const h = await setup();
const env = envFor(h, { TASK_POLL_MAX_FAILURES: '3' });
setHandler(h, () => jsonResponse({ id: 'vb', status: 'queued' }));
const task = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'b' });
const fails = async () => (await store.getTask(h.DB, task.task_id)).poll_failures;

setHandler(h, () => { throw new Error('ECONNRESET'); });
advance(h, 60);
await pollDueTasks(env, { deps: h.deps });
check('transport error counts', (await fails()) === 1, await fails());

setHandler(h, () => jsonResponse({ id: 'vb', status: 'queued' }));
advance(h, 60);
await pollDueTasks(env, { deps: h.deps });
check('readable answer resets to 0', (await fails()) === 0, await fails());

setHandler(h, () => jsonResponse({}, 401));
advance(h, 60);
await pollDueTasks(env, { deps: h.deps });
const row = await store.getTask(h.DB, task.task_id);
check('401 counts but keeps running', row.poll_failures === 1 && row.status === TASK_STATUS.QUEUED, `${row.poll_failures} ${row.status}`);

setHandler(h, () => jsonResponse({ id: 'vb', status: 'completed' }));
advance(h, 60);
const s = await pollDueTasks(env, { deps: h.deps });
check('completes', s.succeeded === 1 && (await store.getTask(h.DB, task.task_id)).status === TASK_STATUS.SUCCESS, JSON.stringify(s));
finish();
