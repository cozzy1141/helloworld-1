// GAP-004 part 2 — Midjourney polling + per-call billing unit suite.
//   node tests/test_gap004_mj_poll.mjs
//
// Drives the real submit proxy, the real leased scheduler entry point and the
// real D1 store against an in-memory SQLite D1 and a mock midjourney-proxy.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as db from '../src/db.js';
import * as store from '../src/tasks/store.js';
import { routeMjRequest } from '../src/relay/mjproxy.js';
import { planMjCharge } from '../src/relay/mj_billing.js';
import { pollDueTasks, runPollTick } from '../src/tasks/service.js';
import { chargeMjTask } from '../src/relay/mjpoll.js';
import {
  defaultPricingMaps, OPTION_MODEL_PRICE,
} from '../src/model_pricing.js';
import { OPTION_GROUP_RATIO } from '../src/groups.js';
import { QUOTA_PER_DOLLAR } from '../src/lib.js';

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(here, '..', 'schema.sql'), 'utf8');
const PRICE = 0.02;                 // USD per MJ imagine
const EXPECTED = PRICE * QUOTA_PER_DOLLAR; // 10 000 quota

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e.stack || e.message}`); }
}
const jsonResponse = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json' },
});

function mockUpstream(routes) {
  const calls = [];
  const table = Object.entries(routes).map(([key, fn]) => {
    const sp = key.indexOf(' ');
    return { method: key.slice(0, sp).toUpperCase(), prefix: key.slice(sp + 1), fn };
  });
  return {
    calls,
    fetch: async (rawUrl, init = {}) => {
      const url = new URL(String(rawUrl));
      const method = String(init.method || 'GET').toUpperCase();
      const entry = {
        method, url: String(rawUrl), path: url.pathname,
        headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined,
      };
      calls.push(entry);
      const hit = table.find((r) => r.method === method && url.pathname.startsWith(r.prefix));
      if (!hit) return jsonResponse({ error: `unexpected ${method} ${url.pathname}` }, 500);
      return hit.fn(entry);
    },
  };
}

async function world({
  routes = {}, price = PRICE, groupRatio = null, envExtra = {},
} = {}) {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  if (price !== null) {
    await DB.prepare('INSERT OR REPLACE INTO options (key, value) VALUES (?, ?)').bind(
      OPTION_MODEL_PRICE, JSON.stringify({ ...defaultPricingMaps()[OPTION_MODEL_PRICE], mj_imagine: price, swap_face: price }),
    ).run();
  }
  if (groupRatio !== null) {
    await DB.prepare('INSERT OR REPLACE INTO options (key, value) VALUES (?, ?)').bind(
      OPTION_GROUP_RATIO, JSON.stringify({ default: groupRatio }),
    ).run();
  }
  const user = await db.createUser(DB, { username: 'mj-user', password_hash: 'x', quota: 1000000 });
  const { record: token, key } = await db.createToken(DB, user.id, {
    name: 'mj', remain_quota: 1000000, unlimited_quota: false, model_limits: '', allow_ips: '',
  });
  const channel = await db.createChannel(DB, {
    name: 'mj-channel', type: 2, key: 'mj-upstream-key', base_url: 'https://mj.test',
    models: '', group_name: 'default', weight: 1, priority: 0, status: 1,
    model_mapping: '', remark: '',
  });
  let clock = 1_700_000_000;
  let n = 0;
  const up = mockUpstream({
    'POST /mj/submit/imagine': () => jsonResponse({ code: 1, description: 'SUCCESS', result: `imagine-${++n}` }),
    'POST /mj/insight-face/swap': () => jsonResponse({ code: 1, description: 'SUCCESS', result: `swap-${++n}` }),
    'GET /mj/task/': () => jsonResponse({ status: 'IN_PROGRESS', progress: '45%' }),
    ...routes,
  });
  const env = { DB, SSRF_ALLOW_PRIVATE_IP: 'false', ...envExtra };
  const deps = { fetch: up.fetch, now: () => clock };
  const call = async (path, { method = 'GET', body, apiKey = key } = {}) => {
    const init = { method, headers: {} };
    if (apiKey) init.headers.authorization = `Bearer ${apiKey}`;
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return routeMjRequest(new Request(`https://gw.test${path}`, init), env, {}, { deps, requestId: 'gap004-poll' });
  };
  const wallet = async () => ({
    quota: Number((await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(user.id).first()).quota),
    used: Number((await DB.prepare('SELECT used_quota FROM users WHERE id = ?').bind(user.id).first()).used_quota),
    token: Number((await DB.prepare('SELECT remain_quota FROM tokens WHERE id = ?').bind(token.id).first()).remain_quota),
    tokenUsed: Number((await DB.prepare('SELECT used_quota FROM tokens WHERE id = ?').bind(token.id).first()).used_quota),
  });
  const logs = async () => (await DB.prepare('SELECT * FROM logs WHERE user_id = ? ORDER BY id').bind(user.id).all()).results || [];
  const submit = async () => {
    const res = await call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'a cat' } });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()).slice(0, 200));
    return (await res.json()).result;
  };
  return {
    DB, user, token, key, channel, up, env, deps, call, wallet, logs, submit,
    clock: () => clock, advance: (s) => { clock += s; },
    poll: () => pollDueTasks(env, { deps, limit: 20 }),
    tick: () => runPollTick(env, { deps, limit: 20 }),
    task: (id) => store.getTask(DB, id),
  };
}

// ------------------------------------------------------------ pure pricing --
await test('planMjCharge uses ModelPrice first, then configured ModelRatio', () => {
  const cfg = { maps: { ModelPrice: { mj_imagine: 0.02 }, ModelRatio: { mj_imagine: 4 } } };
  assert.equal(planMjCharge({ model: 'mj_imagine', cfg }).quota, EXPECTED);
  assert.equal(planMjCharge({ model: 'mj_imagine', cfg }).mode, 'price');
  assert.equal(planMjCharge({ model: 'mj_imagine', groupRatio: 2, cfg }).quota, EXPECTED * 2);
  const ratioOnly = { maps: { ModelPrice: {}, ModelRatio: { mj_imagine: 4 } } };
  assert.equal(planMjCharge({ model: 'mj_imagine', cfg: ratioOnly }).quota, 2 * QUOTA_PER_DOLLAR);
  assert.equal(planMjCharge({ model: 'mj_imagine', cfg: { maps: { ModelPrice: {}, ModelRatio: {} } } }).quota, 0);
});

// ---------------------------------------------------------- submit reserve --
await test('submit reserves per-call quota and persists billing_state = reserved', async () => {
  const h = await world();
  const before = await h.wallet();
  const id = await h.submit();
  const after = await h.wallet();
  const task = await h.task(id);
  assert.equal(task.billing_state, 'reserved');
  assert.equal(Number(task.quota), EXPECTED);
  assert.equal(Number(task.group_ratio), 1);
  assert.equal(after.quota, before.quota - EXPECTED);
  assert.equal(after.token, before.token - EXPECTED);
  assert.equal((await h.logs()).length, 0, 'no consume log until success');
});

await test('submit with configured group ratio reserves scaled quota', async () => {
  const h = await world({ groupRatio: 2 });
  const id = await h.submit();
  const task = await h.task(id);
  assert.equal(Number(task.quota), EXPECTED * 2);
  assert.equal(Number(task.group_ratio), 2);
});

await test('group ratio 0 bills nothing (free group) and leaves billing_state none', async () => {
  const h = await world({ groupRatio: 0 });
  const id = await h.submit();
  const task = await h.task(id);
  assert.equal(Number(task.quota), 0);
  assert.equal(task.billing_state, 'none');
});

await test('unconfigured action stays unpriced, preserving the part-1 contract', async () => {
  const h = await world({ price: null });
  const id = await h.submit();
  const task = await h.task(id);
  assert.equal(task.billing_state, 'none');
  assert.equal(Number(task.quota), 0);
});

await test('provider rejection releases the reservation without a task or log', async () => {
  const h = await world({ routes: {
    'POST /mj/submit/imagine': () => jsonResponse({ code: 5, description: 'upstream_rejected', result: '' }, 200),
  } });
  const before = await h.wallet();
  const res = await h.submit().catch(() => null);
  // submit() asserts 200; a rejected submit is an upstream_error body instead.
  assert.equal(res, null);
  const after = await h.wallet();
  assert.deepEqual(after, before);
  assert.equal((await h.logs()).length, 0);
  assert.equal((await h.DB.prepare("SELECT COUNT(*) AS n FROM task WHERE platform = 'midjourney'").first()).n, 0);
});

await test('quota_not_enough is rejected before the upstream call', async () => {
  const h = await world({ price: 200 }); // 100M quota per call > wallet
  const res = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'p' } });
  const body = await res.json();
  assert.equal(body.code, 4);
  assert.match(body.description, /quota_not_enough|token_quota_not_enough/);
  assert.equal(h.up.calls.length, 0);
});

// ------------------------------------------------------------ cron polling --
await test('scheduled poll fetches GET /mj/task/:id/fetch with the stored channel key', async () => {
  const h = await world({ routes: {
    'GET /mj/task/': () => jsonResponse({ status: 'IN_PROGRESS', progress: '70%', promptEn: 'a cat' }),
  } });
  const id = await h.submit();
  h.advance(31);
  const summary = await h.poll();
  assert.equal(summary.pending, 1);
  const call = h.up.calls.find((c) => c.method === 'GET');
  assert.equal(call.url, `https://mj.test/mj/task/${id}/fetch`);
  assert.equal(call.headers['mj-api-secret'], 'mj-upstream-key');
  const task = await h.task(id);
  assert.equal(task.poll_count, 1);
  assert.equal(Number(task.progress), 70);
  assert.equal(JSON.parse(task.data).upstream.status, 'IN_PROGRESS');
  assert.equal(JSON.parse(task.data).promptEn, 'a cat');
});

await test('on-demand GET /mj/task/:id/fetch never dials the provider', async () => {
  const h = await world();
  const id = await h.submit();
  h.advance(31);
  const res = await h.call(`/mj/task/${id}/fetch`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, '');
  assert.equal(h.up.calls.filter((c) => c.method === 'GET').length, 0);
  assert.equal((await h.task(id)).poll_count, 0);
});

await test('SUCCESS settles the hold, writes progress/image/video and a consume log', async () => {
  const h = await world({ routes: {
    'GET /mj/task/': () => jsonResponse({
      status: 'SUCCESS', progress: '100%', imageUrl: 'https://cdn.mj.test/a.png',
      videoUrl: 'https://cdn.mj.test/a.mp4', promptEn: 'a cat',
    }),
  } });
  const id = await h.submit();
  const reserved = await h.wallet();
  h.advance(31);
  const summary = await h.poll();
  assert.equal(summary.succeeded, 1);
  const task = await h.task(id);
  assert.equal(task.status, 'SUCCESS');
  assert.equal(task.billing_state, 'charged');
  assert.equal(Number(task.progress), 100);
  const data = JSON.parse(task.data);
  assert.equal(data.status, 'SUCCESS');
  assert.equal(data.progress, '100%');
  assert.equal(data.imageUrl, 'https://cdn.mj.test/a.png');
  assert.equal(data.videoUrl, 'https://cdn.mj.test/a.mp4');
  assert.equal(data.upstream.status, 'SUCCESS');
  const after = await h.wallet();
  assert.equal(after.quota, reserved.quota);       // settle actual == reservation
  assert.equal(after.token, reserved.token);
  // The wallet's used_quota is incremented at settlement; the token's was
  // already incremented at reservation, so a delta-0 settle leaves it alone.
  assert.equal(after.used, reserved.used + EXPECTED);
  assert.equal(after.tokenUsed, reserved.tokenUsed);
  const logs = await h.logs();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].type, 2);
  assert.equal(Number(logs[0].quota), EXPECTED);
  assert.equal(logs[0].model_name, 'mj_imagine');
  assert.equal(JSON.parse(logs[0].other).task_id, id);
  assert.equal((await h.task(id)).refunded_quota, 0);
});

await test('poll result is idempotent: no second fetch, charge or log', async () => {
  let fetches = 0;
  const h = await world({ routes: {
    'GET /mj/task/': () => { fetches += 1; return jsonResponse({ status: 'SUCCESS', progress: '100%', imageUrl: 'https://cdn.mj.test/a.png' }); },
  } });
  const id = await h.submit();
  h.advance(31);
  await h.poll();
  h.advance(6000);
  await h.poll();
  await h.poll();
  assert.equal(fetches, 1);
  assert.equal((await h.logs()).length, 1);
  assert.equal(Number((await h.task(id)).quota), EXPECTED);
});

await test('FAILURE refunds a charged reservation and writes a type-6 refund log', async () => {
  const h = await world({ routes: {
    'GET /mj/task/': () => jsonResponse({ status: 'FAILURE', progress: '100%', failReason: 'upstream failed' }),
  } });
  const before = await h.wallet();
  const id = await h.submit();
  // Charge first (as a SUCCESS poll would), then let a late upstream failure
  // reach the poll: the whole charge must be reversed exactly once.
  const charged = await chargeMjTask(h.env, await h.task(id));
  assert.equal(charged.charged, EXPECTED);
  h.advance(31);
  const summary = await h.poll();
  assert.equal(summary.failed, 1);
  assert.equal(summary.refunded_quota, EXPECTED);
  const task = await h.task(id);
  assert.equal(task.status, 'FAILURE');
  assert.equal(task.billing_state, 'refunded');
  assert.equal(Number(task.refunded_quota), EXPECTED);
  assert.equal(task.fail_reason, 'upstream failed');
  assert.equal(JSON.parse(task.data).status, 'FAILURE');
  const after = await h.wallet();
  assert.equal(after.quota, before.quota);
  assert.equal(after.token, before.token);
  const logs = await h.logs();
  assert.deepEqual(logs.map((l) => l.type), [2, 6]);
  assert.equal(Number(logs[1].quota), EXPECTED);
});

await test('failure before settlement only releases the hold (no refund log)', async () => {
  const h = await world({ routes: {
    'GET /mj/task/': () => jsonResponse({ status: 'FAILURE', failReason: 'bad prompt' }),
  } });
  const id = await h.submit();
  const reserved = await h.wallet();
  h.advance(31);
  await h.poll();
  const task = await h.task(id);
  assert.equal(task.billing_state, 'released');
  assert.equal(Number(task.refunded_quota), 0);
  const after = await h.wallet();
  assert.equal(after.quota, reserved.quota + EXPECTED);
  assert.equal(after.token, reserved.token + EXPECTED);
  assert.equal((await h.logs()).length, 0);
});

await test('repeated poll after FAILURE never refunds twice', async () => {
  const h = await world({ routes: {
    'GET /mj/task/': () => jsonResponse({ status: 'FAILURE', failReason: 'bad prompt' }),
  } });
  await h.submit();
  h.advance(31);
  await h.poll();
  h.advance(5000);
  const again = await h.poll();
  assert.equal(again.scanned, 0);
  assert.equal((await h.logs()).length, 0);
});

await test('progress-only 100% completes an unpriced job without a charge', async () => {
  const h = await world({ price: null, routes: {
    'GET /mj/task/': () => jsonResponse({ progress: 100, imageUrl: 'https://cdn.mj.test/x.png' }),
  } });
  const id = await h.submit();
  h.advance(31);
  await h.poll();
  const task = await h.task(id);
  assert.equal(task.status, 'SUCCESS');
  assert.equal(task.billing_state, 'none');
  assert.equal((await h.logs()).length, 0);
  const dto = await (await h.call(`/mj/task/${id}/fetch`)).json();
  assert.equal(dto.imageUrl, 'https://cdn.mj.test/x.png');
});

await test('404 fails the task immediately; transport errors retry with backoff', async () => {
  const h = await world({ routes: {
    'GET /mj/task/': () => jsonResponse({ error: 'not found' }, 404),
  } });
  const id = await h.submit();
  const before = await h.wallet();
  h.advance(31);
  const summary = await h.poll();
  assert.equal(summary.failed, 1);
  assert.equal((await h.task(id)).billing_state, 'released');
  assert.deepEqual(await h.wallet(), { ...before, quota: before.quota + EXPECTED, token: before.token + EXPECTED, tokenUsed: before.tokenUsed - EXPECTED });
  assert.equal((await h.logs()).length, 0);

  const retry = await world({ routes: {
    'GET /mj/task/': () => { throw new Error('ECONNRESET'); },
  } });
  const id2 = await retry.submit();
  retry.advance(31);
  await retry.poll();
  const t2 = await retry.task(id2);
  assert.equal(t2.status, 'SUBMITTED');
  assert.equal(Number(t2.poll_failures), 1);
  assert.ok(Number(t2.next_poll_at) > retry.clock());
});

await test('consecutive-failure cutoff fails and releases the reservation', async () => {
  const h = await world({
    envExtra: { TASK_POLL_MAX_FAILURES: '2' },
    routes: { 'GET /mj/task/': () => jsonResponse({ error: 'boom' }, 500) },
  });
  const id = await h.submit();
  const before = await h.wallet();
  h.advance(31);
  await h.poll();
  assert.equal((await h.task(id)).poll_failures, 1);
  h.advance(60);
  await h.poll();
  assert.equal((await h.task(id)).status, 'FAILURE');
  assert.deepEqual(await h.wallet(), { ...before, quota: before.quota + EXPECTED, token: before.token + EXPECTED, tokenUsed: before.tokenUsed - EXPECTED });
});

await test('timeout sweep refunds a job that never answers, without dialing upstream', async () => {
  const h = await world({ routes: {
    'GET /mj/task/': () => jsonResponse({ status: 'SUCCESS', progress: '100%' }),
  } });
  const id = await h.submit();
  h.advance(601);
  const summary = await h.poll();
  assert.equal(summary.failed, 1);
  assert.equal(h.up.calls.filter((c) => c.method === 'GET').length, 0);
  const task = await h.task(id);
  assert.equal(task.status, 'FAILURE');
  assert.equal(task.billing_state, 'released');
  assert.match(task.fail_reason, /timed out/i);
});

await test('the existing leased runPollTick is the MJ polling trigger', async () => {
  const h = await world({ routes: {
    'GET /mj/task/': () => jsonResponse({ status: 'SUCCESS', progress: '100%', imageUrl: 'https://cdn.mj.test/a.png' }),
  } });
  const id = await h.submit();
  h.advance(31);
  const result = await h.tick();
  assert.equal(result.succeeded, 1);
  assert.ok(result.lease_until > h.clock());
  assert.equal((await h.task(id)).status, 'SUCCESS');
  const second = await h.tick();
  // The tick releases its lease in `finally`; a later tick is free to run but
  // the SUCCESS row must not be polled or charged again.
  assert.equal(second.succeeded, 0);
  assert.equal(h.up.calls.filter((c) => c.method === 'GET').length, 1);
});

await test('swap_face submit reserves quota and settles on SUCCESS', async () => {
  const h = await world({ routes: {
    'GET /mj/task/': () => jsonResponse({ status: 'SUCCESS', progress: '100%', videoUrl: 'https://cdn.mj.test/a.mp4' }),
  } });
  const res = await h.call('/mj/insight-face/swap', { method: 'POST', body: {
    sourceBase64: 'AAAA', targetBase64: 'BBBB',
  } });
  assert.equal(res.status, 200);
  const id = (await res.json()).result;
  const task = await h.task(id);
  assert.equal(task.action, 'SWAP_FACE');
  assert.equal(task.model_name, 'swap_face');
  assert.equal(task.billing_state, 'reserved');
  h.advance(31);
  await h.poll();
  assert.equal((await h.task(id)).billing_state, 'charged');
  assert.equal((await h.logs()).length, 1);
});

console.log(`\nGAP-004 MJ poll/billing suite: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
