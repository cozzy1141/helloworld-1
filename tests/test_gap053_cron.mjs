// GAP-053: cron registry, cron validation, execution ledger, failure/timeout
// isolation and the shared manual-trigger path. No network, no real Worker.
//   node tests/test_gap053_cron.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import {
  parseCron, validateCron, nextRunAt,
  validateTaskDefinition, createCronRegistry, registerCronTask,
  listRegisteredTasks, executeCronTask, dispatchScheduled, runCronTaskByName,
  listCronTasks, listCronRuns, setCronTaskEnabled, ensureCronSchema,
  defaultCronRegistry,
} from '../src/cron_registry.js';
import {
  BUILTIN_CRON_TASKS, registerBuiltinCronTasks, MINUTE_CRON, DAILY_CRON,
} from '../src/cron_tasks.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel) => readFileSync(join(here, '..', rel), 'utf8');
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e.stack || e.message}`); }
}
function freshEnv() {
  const DB = createFakeD1();
  return { DB };
}
function utc(y, mo, d, h = 0, mi = 0) {
  return Date.UTC(y, mo - 1, d, h, mi) / 1000;
}

await test('registry defines every required field for all built-in tasks', () => {
  assert.ok(BUILTIN_CRON_TASKS.length >= 10);
  const defs = validateTaskDefinitionList(BUILTIN_CRON_TASKS);
  const names = new Set(defs.map((d) => d.name));
  for (const required of [
    'task_poll', 'protocol_task_poll', 'billing_maintenance',
    'auth_failure_cleanup', 'model_rate_limit_cleanup', 'log_export_lock_cleanup',
    'expired_credential_cleanup', 'auth_artifact_cleanup',
    'daily_usage_rollup', 'system_task_cleanup',
  ]) assert.ok(names.has(required), `missing ${required}`);
  for (const def of defs) {
    assert.match(def.name, /^[a-z0-9][a-z0-9_.-]{1,63}$/);
    assert.equal(validateCron(def.cron), true);
    assert.equal(typeof def.handler, 'function');
    assert.ok(def.timeoutMs >= 100 && def.timeoutMs <= 600000);
    assert.equal(typeof def.allowOverlap, 'boolean');
  }
});
function validateTaskDefinitionList(list) {
  return list.map((d) => validateTaskDefinition(d));
}

await test('every registered cron expression is configured in wrangler triggers', () => {
  registerBuiltinCronTasks(defaultCronRegistry);
  const toml = src('wrangler.toml');
  const block = toml.match(/\[triggers\][\s\S]*?crons\s*=\s*\[([^\]]*)\]/);
  assert.ok(block, 'no [triggers].crons');
  const configured = block[1].split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
  const used = new Set(listRegisteredTasks(defaultCronRegistry).map((d) => d.cron));
  assert.ok(used.has(MINUTE_CRON) && used.has(DAILY_CRON));
  for (const expr of used) assert.ok(configured.includes(expr), `missing trigger ${expr}`);
  const worker = src('src/index.js');
  const scheduled = worker.indexOf('async scheduled(event, env, ctx)');
  assert.ok(scheduled > 0 && worker.indexOf('dispatchScheduled(event, env, ctx,', scheduled) > scheduled);
});

await test('cron expression validation accepts bounded fields and steps', () => {
  for (const expr of ['* * * * *', '17 3 * * *', '*/15 1-5/2 * 1,6 0,7', '0 0 29 2 *']) {
    assert.equal(validateCron(expr), true, expr);
    assert.ok(parseCron(expr).minute.size > 0);
  }
  for (const expr of [
    '', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *',
    '* * * 13 *', '* * * * 8', '*/0 * * * *', '5-1 * * * *', '? * * * *',
    'jan * * * *', 'a * * * *',
  ]) {
    assert.equal(validateCron(expr), false, expr);
    assert.throws(() => parseCron(expr));
  }
});

await test('nextRunAt computes the next matching UTC instant', () => {
  assert.equal(nextRunAt('*/15 * * * *', utc(2026, 1, 1, 0, 1)), utc(2026, 1, 1, 0, 15));
  assert.equal(nextRunAt('*/15 * * * *', utc(2026, 1, 1, 0, 15)), utc(2026, 1, 1, 0, 30));
  assert.equal(nextRunAt('17 3 * * *', utc(2026, 1, 1, 3, 18)), utc(2026, 1, 2, 3, 17));
  assert.equal(nextRunAt('0 0 * * 1', utc(2026, 1, 1, 0, 1)), utc(2026, 1, 5, 0, 0));
  assert.equal(nextRunAt('0 0 29 2 *', utc(2026, 1, 1, 0, 0)), utc(2028, 2, 29, 0, 0));
});

await test('listCronTasks includes next run time and persisted enable switch', async () => {
  const env = freshEnv();
  registerBuiltinCronTasks(defaultCronRegistry);
  const before = await listCronTasks(env, { nowSec: utc(2026, 1, 1) });
  assert.equal(before.length, BUILTIN_CRON_TASKS.length);
  const task = before.find((t) => t.name === 'daily_usage_rollup');
  assert.equal(task.cron, DAILY_CRON);
  assert.equal(task.next_run_at, utc(2026, 1, 1, 3, 17));
  assert.equal(task.enabled, true);
  await setCronTaskEnabled(env.DB, 'daily_usage_rollup', false);
  const after = await listCronTasks(env, { nowSec: utc(2026, 1, 1) });
  assert.equal(after.find((t) => t.name === 'daily_usage_rollup').enabled, false);
  assert.equal((await setCronTaskEnabled(env.DB, 'missing', true)).ok, false);
});

await test('execution ledger records start/end/duration/success/affected rows', async () => {
  const env = freshEnv();
  await ensureCronSchema(env.DB);
  const def = {
    name: 'ledger_task', cron: MINUTE_CRON, timeoutMs: 1000, allowOverlap: false,
    handler: () => ({ affected_rows: 7, note: 'ok' }),
  };
  const out = await executeCronTask(def, env, { trigger: 'cron', nowSec: 5000 });
  assert.equal(out.status, 'succeeded');
  assert.equal(out.affected_rows, 7);
  assert.ok(out.started_at >= 5000 && out.ended_at >= out.started_at);
  assert.ok(out.duration_ms >= 0);
  const rows = await listCronRuns(env.DB, { name: 'ledger_task' });
  assert.equal(rows.total, 1);
  const row = rows.items[0];
  assert.equal(row.status, 'succeeded');
  assert.equal(row.trigger, 'cron');
  assert.equal(row.affected_rows, 7);
  assert.ok(row.ended_at >= row.started_at);
  assert.ok(row.duration_ms >= 0);
  assert.equal(row.error, '');
  assert.match(row.detail, /"note":"ok"/);
});

await test('handler failure is recorded as error and does not stop later tasks', async () => {
  const env = freshEnv();
  const registry = createCronRegistry();
  let reached = 0;
  registerCronTask({
    name: 'broken_task', cron: MINUTE_CRON, timeoutMs: 1000,
    handler: () => { throw new Error('boom from handler'); },
  }, registry);
  registerCronTask({
    name: 'after_failure', cron: MINUTE_CRON, timeoutMs: 1000,
    handler: () => { reached++; return { affected_rows: 2 }; },
  }, registry);
  const summary = await dispatchScheduled({ cron: MINUTE_CRON }, env, { waitUntil() {} }, { registry });
  assert.deepEqual(summary.map((r) => r.name), ['broken_task', 'after_failure']);
  assert.equal(summary[0].status, 'failed');
  assert.match(summary[0].error, /boom from handler/);
  assert.equal(summary[1].status, 'succeeded');
  assert.equal(reached, 1);
  const failed = await listCronRuns(env.DB, { failedOnly: true });
  assert.equal(failed.total, 1);
  assert.equal(failed.items[0].name, 'broken_task');
  assert.match(failed.items[0].error, /boom from handler/);
  assert.equal(failed.items[0].affected_rows, 0);
});

await test('manual trigger uses the same executor and writes its own record', async () => {
  const env = freshEnv();
  const registry = createCronRegistry();
  let calls = 0;
  registerCronTask({
    name: 'shared_path', cron: MINUTE_CRON, timeoutMs: 1000, allowOverlap: false,
    handler: () => { calls++; return { affected_rows: calls }; },
  }, registry);
  const viaCron = await dispatchScheduled({ cron: MINUTE_CRON }, env, null, { registry });
  const manual = await runCronTaskByName('shared_path', env, { registry, trigger: 'manual' });
  assert.equal(calls, 2);
  assert.equal(viaCron[0].status, 'succeeded');
  assert.equal(manual.status, 'succeeded');
  assert.equal(manual.affected_rows, 2);
  for (const key of ['name', 'run_id', 'status', 'trigger', 'started_at', 'ended_at', 'duration_ms', 'affected_rows']) {
    assert.ok(key in viaCron[0], `cron result missing ${key}`);
    assert.ok(key in manual, `manual result missing ${key}`);
  }
  assert.deepEqual(
    (await listCronRuns(env.DB, { name: 'shared_path' })).items.map((r) => r.trigger).sort(),
    ['cron', 'manual'],
  );
  assert.equal(await runCronTaskByName('unknown_task', env, { registry }), null);
});

await test('timeout aborts the handler signal, records timeout and runs the next task', async () => {
  const env = freshEnv();
  const registry = createCronRegistry();
  let interrupted = false;
  let laterRan = false;
  registerCronTask({
    name: 'slow_task', cron: MINUTE_CRON, timeoutMs: 100, allowOverlap: false,
    handler: ({ signal }) => new Promise((resolve) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort);
        interrupted = true;
        resolve({ cancelled: true });
      };
      signal.addEventListener('abort', onAbort);
      setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        if (!interrupted) resolve({ finished: true });
      }, 400);
    }),
  }, registry);
  registerCronTask({
    name: 'next_task', cron: MINUTE_CRON, timeoutMs: 1000,
    handler: () => { laterRan = true; return 1; },
  }, registry);
  const started = Date.now();
  const summary = await dispatchScheduled({ cron: MINUTE_CRON }, env, null, { registry });
  assert.ok(Date.now() - started < 350, 'timeout must not wait for the slow handler');
  assert.equal(summary[0].status, 'timeout');
  assert.equal(summary[0].timed_out, true);
  assert.match(summary[0].error, /timed out after 100ms/);
  assert.equal(interrupted, true);
  assert.equal(laterRan, true);
  const timedOut = await listCronRuns(env.DB, { status: 'timeout' });
  assert.equal(timedOut.total, 1);
  assert.match(timedOut.items[0].error, /timed out/);
  assert.equal((await listCronRuns(env.DB, { name: 'next_task' })).items[0].status, 'succeeded');
});

await test('overlapping executions are refused and disabled tasks are skipped', async () => {
  const env = freshEnv();
  const registry = createCronRegistry();
  let calls = 0;
  const def = {
    name: 'exclusive_task', cron: MINUTE_CRON, timeoutMs: 1000, allowOverlap: false,
    handler: () => { calls++; return 1; },
  };
  registerCronTask(def, registry);
  await ensureCronSchema(env.DB);
  const now = 5000;
  await env.DB.prepare(
    `INSERT INTO cron_task_runs
       (run_id, name, cron, trigger, status, started_at, affected_rows, error)
     VALUES ('manual-holder', 'exclusive_task', ?, 'cron', 'running', ?, 0, '')`
  ).bind(MINUTE_CRON, now).run();
  const skipped = await executeCronTask(def, env, { trigger: 'cron', nowSec: now, registry });
  assert.equal(skipped.skipped, 'overlap');
  assert.equal(calls, 0);
  await setCronTaskEnabled(env.DB, 'exclusive_task', false, registry);
  const dispatch = await dispatchScheduled({ cron: MINUTE_CRON }, env, null, { registry, nowSec: now });
  assert.equal(dispatch[0].skipped, 'disabled');
  assert.equal(calls, 0);
});

console.log(`GAP-053 cron: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
