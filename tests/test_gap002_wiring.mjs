// GAP-002 wiring — no real upstream task interface is ever contacted.
//   node tests/test_gap002_wiring.mjs
//
// Part 1: the Worker entry really registers the minute cron and calls the
// poller; Part 2: drive the real `scheduled` handler with the offline D1 shim
// and an injected clock/fetch, advancing a task pending -> running -> success
// across two scheduled fires, and proving the daily fire is a no-op.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import worker from '../src/index.js';
import { recommendedCrons, DEFAULT_POLL_CRON } from '../src/tasks/poll_policy.js';
import {
  setup, envFor, submitTaskFor, setHandler, jsonResponse, store, advance,
  check, named, finish, TASK_STATUS, CHARGE, START_QUOTA,
} from './task_polling_harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel) => readFileSync(join(here, '..', rel), 'utf8');
let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e.stack.split('\n').slice(0, 3).join(' | ')}`); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e.stack.split('\n').slice(0, 4).join(' | ')}`); }
}

console.log('== GAP-002 static cron / entry wiring ==');

t('wrangler.toml registers the recommended minute cron alongside daily maintenance', () => {
  const toml = src('wrangler.toml');
  const block = toml.match(/\[triggers\][\s\S]*?crons\s*=\s*\[([^\]]*)\]/);
  assert.ok(block, 'no [triggers].crons');
  const crons = block[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
  // GAP-056 adds the daily 04:23 D1→R2 backup cron; keep the assertion in
  // sync with the registered schedule (daily maintenance + poll + backup).
  assert.deepEqual(crons, recommendedCrons(['17 3 * * *', '23 4 * * *']));
  assert.ok(crons.includes(DEFAULT_POLL_CRON));
});

t('src/index.js scheduled() calls scheduledTaskPoll', () => {
  const code = src('src/index.js');
  assert.match(code, /import \{ scheduledTaskPoll \} from '\.\/tasks\/service\.js'/);
  const scheduled = code.indexOf('async scheduled(event, env, ctx)');
  const hook = code.indexOf('scheduledTaskPoll(event, env, ctx);', scheduled);
  assert.ok(scheduled > 0 && hook > scheduled, 'poller must be called inside scheduled()');
});

t('test:unit includes the GAP-002 suites', () => {
  const pkg = JSON.parse(src('package.json'));
  assert.match(pkg.scripts['test:unit'], /tests\/test_gap002_wiring\.mjs/);
  assert.match(pkg.scripts['test:unit'], /tests\/test_gap002_refund\.mjs/);
});

t('refund delegates to the shared settlement path', () => {
  assert.match(src('src/tasks/refund_gap002.js'), /billing\.settleForRelay\(DB, \{/);
  assert.match(src('src/tasks/store.js'), /refundSettledTaskQuota\(DB, task, opts\)/);
});

console.log('== GAP-002 scheduled handler (real Worker entry, offline D1/fetch) ==');

const h = await setup();
const env = envFor(h);
// The real Worker entry has no injectable fetch, so route global fetch to the
// harness's local echo handler for the duration of this file. No provider is
// ever contacted (submit itself already used the harness's injected fetch).
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  h.calls.push({ url: String(url), method: init.method || 'GET' });
  return h.handler(String(url), init);
};
setHandler(h, () => jsonResponse({ id: 'vg2', status: 'submitted', progress: 10 }));
const task = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'poll me' });
const submitWallet = await h.DB.prepare('SELECT quota FROM users WHERE id = ?').bind(h.user.id).first();
await h.DB.prepare('UPDATE task SET next_poll_at = 0 WHERE task_id = ?').bind(task.task_id).run();

function makeCtx() {
  const pending = [];
  return { pending, waitUntil: (p) => { pending.push(p); } };
}
async function fire(cron) {
  const ctx = makeCtx();
  await worker.scheduled({ cron }, env, ctx);
  const out = await Promise.all(ctx.pending);
  return { ctx, out };
}

await ta('daily maintenance fire does not poll the task', async () => {
  const callsBefore = h.calls.length;
  const { ctx } = await fire('17 3 * * *');
  assert.ok(ctx.pending.length > 0, 'scheduled() must register maintenance waitUntils');
  const row = await store.getTask(h.DB, task.task_id);
  assert.notEqual(row.status, TASK_STATUS.FAILURE);
  assert.equal(h.calls.length, callsBefore, 'daily cron must not touch the provider');
});

await ta('minute fire advances the due task to running', async () => {
  setHandler(h, () => jsonResponse({ id: 'vg2', status: 'in_progress', progress: 45 }));
  const callsBefore = h.calls.length;
  await fire(DEFAULT_POLL_CRON);
  const row = await store.getTask(h.DB, task.task_id);
  assert.equal(row.status, TASK_STATUS.IN_PROGRESS, row.status);
  assert.equal(row.progress, 45, String(row.progress));
  assert.ok(h.calls.length > callsBefore, 'poller must query the injected provider');
});

await ta('next minute fire completes the task and keeps the charge', async () => {
  const wBefore = await h.DB.prepare('SELECT quota FROM users WHERE id = ?').bind(h.user.id).first();
  setHandler(h, () => jsonResponse({ id: 'vg2', status: 'completed' }));
  advance(h, 60);
  await h.DB.prepare('UPDATE task SET next_poll_at = 0 WHERE task_id = ?').bind(task.task_id).run();
  await fire(DEFAULT_POLL_CRON);
  const row = await store.getTask(h.DB, task.task_id);
  assert.equal(row.status, TASK_STATUS.SUCCESS, row.status);
  assert.equal(row.billing_state, 'charged', row.billing_state);
  const wAfter = await h.DB.prepare('SELECT quota FROM users WHERE id = ?').bind(h.user.id).first();
  assert.equal(wAfter.quota, wBefore.quota, `completion must not charge or refund again: ${wBefore.quota} -> ${wAfter.quota}`);
  assert.equal(wAfter.quota, START_QUOTA - CHARGE, `submit charge missing: ${submitWallet.quota} -> ${wAfter.quota}`);
  assert.equal((await h.DB.prepare('SELECT COUNT(*) AS n FROM task_artifact WHERE task_id = ?').bind(task.task_id).first()).n, 1);
});

globalThis.fetch = realFetch;
named('GAP-002 wiring');
finish();
if (fail > 0) process.exit(1);
