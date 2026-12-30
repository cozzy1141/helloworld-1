// GAP-002 policy tests (pure): classification, cutoff, decisions, timeout,
// lease planning, config, cron dispatch, the additive schema migration.
//   node tests/test_task_polling_a_policy.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  POLL_CLASS, POLL_FAIL_REASON, NOT_FOUND_REASON,
  classifyPollHttp, classifyTransport, pollFailureOutcome, pollDecision, isTimedOut,
  planLease, leaseValue, leaseAcquireSql, DEFAULT_LEASE_SEC, DEFAULT_POLL_MAX_FAILURES,
  pollingConfig, shouldRunOnSchedule, recommendedCrons, DEFAULT_POLL_CRON,
} from '../src/tasks/poll_policy.js';


const here = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + (e?.message || e)); }
}

console.log('== GAP-002 poll policy ==');

t('classifyPollHttp mirrors upstream classifyPollHTTP', () => {
  for (const s of [200, 201, 204]) assert.equal(classifyPollHttp(s), POLL_CLASS.OK);
  for (const s of [404, 410]) assert.equal(classifyPollHttp(s), POLL_CLASS.NOT_FOUND);
  for (const s of [401, 403]) assert.equal(classifyPollHttp(s), POLL_CLASS.AUTH);
  for (const s of [429, 500, 502, 503]) assert.equal(classifyPollHttp(s), POLL_CLASS.TRANSIENT);
  for (const s of [400, 422]) assert.equal(classifyPollHttp(s), POLL_CLASS.OTHER_CLIENT);
  assert.equal(classifyPollHttp(0), POLL_CLASS.TRANSIENT);
  assert.equal(classifyPollHttp('abc'), POLL_CLASS.TRANSIENT);
  assert.equal(classifyTransport(), POLL_CLASS.TRANSPORT);
});

t('failure cutoff: reaches TASK_POLL_MAX_FAILURES, 0 disables', () => {
  assert.equal(pollFailureOutcome(0, 20).count, 1);
  assert.equal(pollFailureOutcome(0, 20).giveUp, false);
  assert.equal(pollFailureOutcome(18, 20).giveUp, false);
  const last = pollFailureOutcome(19, 20);
  assert.equal(last.giveUp, true);
  assert.equal(last.retryable, false);
  assert.equal(last.reason, POLL_FAIL_REASON);
  assert.equal(pollFailureOutcome(9999, 0).giveUp, false);
  assert.equal(pollFailureOutcome(9999, -1).giveUp, false);
  assert.equal(pollFailureOutcome(-5, 20).count, 1);
});

t('decisions: 404 fails at once, auth/5xx count, ok proceeds', () => {
  const nf = pollDecision({ class: POLL_CLASS.NOT_FOUND });
  assert.equal(nf.kind, 'fail');
  assert.equal(nf.reason, NOT_FOUND_REASON);
  assert.equal(pollDecision({ class: POLL_CLASS.AUTH }).kind, 'count');
  assert.equal(pollDecision({ class: POLL_CLASS.TRANSIENT, httpStatus: 503 }).httpStatus, 503);
  assert.equal(pollDecision({ class: POLL_CLASS.UNRECOGNIZED }).kind, 'count');
  assert.equal(pollDecision({ class: POLL_CLASS.OK }).kind, 'ok');
});

t('timeout is anchored and disabled at <= 0', () => {
  assert.equal(isTimedOut({ timeoutSec: 60, now: 1000, anchor: 941 }), false);
  assert.equal(isTimedOut({ timeoutSec: 60, now: 1000, anchor: 940 }), true);
  assert.equal(isTimedOut({ timeoutSec: 0, now: 1e9, anchor: 1 }), false);
  assert.equal(isTimedOut({ timeoutSec: 60, now: 1e9, anchor: 0 }), false);
});

t('lease plan: live holder blocks, expired holder is taken over', () => {
  const live = planLease(leaseValue({ token: 'a', until: 2000 }), { now: 1000, token: 'b' });
  assert.equal(live.acquired, false);
  assert.equal(live.holder, 'a');
  const taken = planLease(leaseValue({ token: 'a', until: 1000 }), { now: 1000, ttlSec: 50, token: 'b' });
  assert.equal(taken.acquired, true);
  assert.equal(taken.until, 1050);
  assert.equal(taken.budgetSec, 40);
  assert.equal(planLease(null, { now: 5, token: 'x' }).ttl, DEFAULT_LEASE_SEC);
  assert.equal(planLease('not json', { now: 5, token: 'x' }).acquired, true);
  assert.equal(planLease(leaseValue({ token: 'a', until: 9 }), { now: 10, ttlSec: 99999, token: 'x' }).ttl, 600);
});

t('lease SQL is a conditional takeover on json until', () => {
  const sql = leaseAcquireSql();
  assert.match(sql, /ON CONFLICT\(key\) DO UPDATE/);
  assert.match(sql, /\$\.until/);
  assert.match(sql, /RETURNING/);
});

t('polling config: defaults, env override, disabled sentinel', () => {
  assert.equal(pollingConfig({}).maxFailures, DEFAULT_POLL_MAX_FAILURES);
  assert.equal(pollingConfig({}).cron, DEFAULT_POLL_CRON);
  assert.equal(pollingConfig({ TASK_POLL_MAX_FAILURES: '5' }).maxFailures, 5);
  assert.equal(pollingConfig({ TASK_POLL_MAX_FAILURES: '0' }).maxFailures, 0);
  assert.equal(pollingConfig({ TASK_POLL_MAX_FAILURES: 'junk' }).maxFailures, DEFAULT_POLL_MAX_FAILURES);
  assert.equal(pollingConfig({ TASK_POLL_LEASE_SEC: '1' }).leaseSec, 10);
  assert.equal(pollingConfig({ TASK_POLL_LEASE_SEC: '99999' }).leaseSec, 600);
});

t('cron dispatch: only the polling schedule (or a manual event) runs', () => {
  assert.equal(shouldRunOnSchedule('* * * * *'), true);
  assert.equal(shouldRunOnSchedule('17 3 * * *'), false);
  assert.equal(shouldRunOnSchedule(''), true);
  assert.equal(shouldRunOnSchedule(undefined), true);
  assert.equal(shouldRunOnSchedule('*/5 * * * *', { cron: '*/5 * * * *' }), true);
  assert.deepEqual(recommendedCrons(['17 3 * * *']), ['17 3 * * *', '* * * * *']);
  assert.deepEqual(recommendedCrons(['* * * * *']), ['* * * * *']);
});

t('schema.sql carries the additive poll_failures migration', () => {
  const file = readFileSync(join(here, '..', 'src', 'tasks', 'schema.sql'), 'utf8');
  assert.match(file, /ALTER TABLE task ADD COLUMN poll_failures INTEGER NOT NULL DEFAULT 0/);
  const cols = file.split(';').find((s) => /CREATE TABLE IF NOT EXISTS task \(/.test(s));
  assert.equal(/poll_failures/.test(cols), false, 'must not live in CREATE TABLE (old DBs would not get it)');
});

console.log(`\ntest_task_polling_a_policy: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
