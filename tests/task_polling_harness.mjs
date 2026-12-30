// Shared, flat harness for the GAP-002 polling tests.
//
// One test case per process (`node tests/gap002/<case>.mjs`): a fresh in-memory
// SQLite D1 shim, a simulated clock and a fake provider per case. The harness
// exposes plain module-level functions instead of a bag of properties on one
// object — during this iteration the nested-object form failed in this
// environment in ways that never reproduced in isolation.
//
// Typical case:
//
//   import { ... } from './task_polling_harness.mjs';
//   const h = await setup();
//   setHandler(h, () => jsonResponse({ id: 'v1', status: 'queued' }));
//   const sub = await submitTaskFor(h, env, { model: 'sora-2', prompt: 'x' });
//   advance(h, 60);
//   const s = await pollDueTasks(env, { deps: h.deps });
//   ...
//   finish('case name');          // prints PASS, exit code 0/1
//
// The trailing `finish(...)` call is deliberate (not wrapped in a runner
// function): it reads module-level state only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { defaultPricingMaps } from '../src/model_pricing.js';
import { VIDEO_TASK_PLUGIN } from '../src/video/video.js';
import * as db from '../src/db.js';
import * as store from '../src/tasks/store.js';
import { submitTask } from '../src/tasks/service.js';

const here = dirname(fileURLToPath(import.meta.url));

export { assert, store, db };
export { pollDueTasks, refreshTask, acquirePollLease, runPollTick, runScheduledPoll } from '../src/tasks/service.js';
export { TASK_STATUS, BILLING_STATE, LOG_TYPE_REFUND } from '../src/tasks/protocol.js';
export { POLL_FAIL_REASON, NOT_FOUND_REASON, TIMEOUT_REASON, LEASE_OPTION_KEY, classifyPollHttp, POLL_CLASS } from '../src/tasks/poll_policy.js';
export { taskConfig } from '../src/tasks/protocol.js';

export const START_QUOTA = 50_000_000;
export const CHARGE = 200000; // sora-2, 0.1 USD/s x 500000 x 4 s

let CASE_NAME = 'case';
let CASE_FAILED = false;
let CASE_DETAIL = '';
let CASE_PASSES = 0;

// Record one sub-check. A failed check aborts the case at once (an Error, not
// a bare throw) so the remaining checks are not evaluated against a broken
// world; `finish()` then reports it.
export function record(name, cond, detail) {
  CASE_PASSES += 1;
  if (cond) return;
  CASE_FAILED = true;
  CASE_DETAIL = `${name}${detail !== undefined && detail !== '' ? ` :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`;
  throw new Error(CASE_DETAIL);
}

// Alias: a non-aborting variant is convenient when a case wants a ledger of
// failures, but Error-based aborts are the norm here.
export const check = record;


export function named(name) { CASE_NAME = name; }

// Print the outcome and set the exit code.
export function finish() {
  if (CASE_FAILED) {
    console.log(`  NOT OK - ${CASE_NAME} :: ${CASE_DETAIL}`);
    process.exitCode = 1;
    return;
  }
  console.log(`  ok  - ${CASE_NAME} (${CASE_PASSES})`);
}

export const jsonResponse = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json' },
});

function makeD1() {
  const sqlite = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async first() {
      const row = sqlite.prepare(sql).get(...args);
      return row === undefined ? null : { ...row };
    },
    async all() { return { results: sqlite.prepare(sql).all(...args).map((r) => ({ ...r })) }; },
    async run() {
      const info = sqlite.prepare(sql).run(...args);
      return { meta: { changes: Number(info.changes) } };
    },
  });
  return {
    prepare: (sql) => stmt(sql),
    async batch(stmts) {
      const out = [];
      sqlite.exec('BEGIN');
      try { for (const s of stmts) out.push(await s.run()); sqlite.exec('COMMIT'); } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
      return out;
    },
    execRaw: (sql) => sqlite.exec(sql),
  };
}

// Fresh world: DB (iteration-D task table WITHOUT poll_failures), one user,
// one unlimited token, simulated clock at `startClock`, fake provider.
export async function setup({ startClock, unlimitedToken = true } = {}) {
  const DB = makeD1();
  DB.execRaw(readFileSync(join(here, '..', 'schema.sql'), 'utf8'));
  DB.execRaw(store.TASK_SCHEMA_STATEMENTS.slice(0, 3).map((s) => `${s};`).join('\n'));

  const user = await db.createUser(DB, { username: 'poller', password_hash: 'x', quota: START_QUOTA });
  const { record: token } = await db.createToken(DB, user.id, {
    name: 'tk',
    remain_quota: unlimitedToken ? -1 : 5_000_000,
    unlimited_quota: unlimitedToken,
    model_limits: '',
    allow_ips: '',
  });
  const state = {
    DB,
    user,
    token,
    pricingCfg: { maps: defaultPricingMaps() },
    groupCtx: { ok: true, group: 'default', ratio: 1 },
    clock: Number.isFinite(startClock) ? startClock : Math.floor(Date.now() / 1000),
    calls: [],
    handler: () => jsonResponse({ error: { message: 'unexpected request' } }, 500),
  };
  state.deps = {
    now: () => state.clock,
    fetch: async (rawUrl, init = {}) => {
      state.calls.push({ url: String(rawUrl), method: init.method || 'GET' });
      return state.handler(String(rawUrl), init);
    },
  };
  return state;
}

export function advance(h, seconds) { h.clock += seconds; }

export function setHandler(h, fn) { h.handler = fn; }

export function envFor(h, extra = {}) {
  return { UPSTREAM_BASE_URL: 'https://poll.test', UPSTREAM_API_KEY: 'k', DB: h.DB, ...extra };
}

export async function submitTaskFor(h, env, body) {
  const token = await h.DB.prepare('SELECT * FROM tokens WHERE id = ?').bind(h.token.id).first();
  const r = await submitTask(env, {
    plugin: VIDEO_TASK_PLUGIN, body, token, user: h.user, groupCtx: h.groupCtx,
    pricingCfg: h.pricingCfg, requestId: 'req', deps: h.deps,
  });
  check('submit ok', r.ok === true, JSON.stringify(r).slice(0, 300));
  return r.task;
}

export async function walletOf(h) {
  return h.DB.prepare('SELECT quota, used_quota FROM users WHERE id = ?').bind(h.user.id).first();
}

export async function tokenOf(h) {
  return h.DB.prepare('SELECT remain_quota, used_quota FROM tokens WHERE id = ?').bind(h.token.id).first();
}

export async function refundLogCount(h) {
  return (await h.DB.prepare('SELECT COUNT(*) AS n FROM logs WHERE type = ?').bind(6).first()).n;
}

export async function taskOf(h, id) {
  return store.getTask(h.DB, id);
}
