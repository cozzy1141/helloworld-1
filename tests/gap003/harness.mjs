// GAP-003 shared fixture: in-memory SQLite D1 shim, simulated clock, fake
// provider, and a `call()` that drives the REAL protocol routes
// (src/tasks/routes_gap003.js) end to end.
//
//   import { world, call, tick } from './harness.mjs';
//   const h = await world();
//   const res = await call(h, 'POST', '/v1/responses', { model: 'veo-3.1-generate-preview', input: 'a cat' });
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import * as db from '../../src/db.js';
import * as store from '../../src/tasks/store.js';
import { defaultPricingMaps } from '../../src/model_pricing.js';
import { routeTaskProtocolRequest } from '../../src/tasks/routes_gap003.js';
import { routeTaskRequest } from '../../src/tasks/routes.js';
import * as modelRateLimit from '../../src/model_rate_limit.js';

const here = dirname(fileURLToPath(import.meta.url));

export { assert, db, store };

export function makeD1() {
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
      return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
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

export const jsonResponse = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json', ...headers },
});

// `routes` maps "METHOD /path/prefix" → handler(url, init). Requests not
// matched get a 500 so a test notices an unexpected upstream call.
export function upstream(routes = {}) {
  const calls = [];
  const table = Object.entries(routes).map(([key, fn]) => {
    const space = key.indexOf(' ');
    return { method: key.slice(0, space).toUpperCase(), prefix: key.slice(space + 1).trim(), fn };
  });
  const fetchFn = async (rawUrl, init = {}) => {
    const url = new URL(String(rawUrl));
    const method = String(init.method || 'GET').toUpperCase();
    const entry = { method, url: String(rawUrl), path: url.pathname, headers: init.headers || {}, body: init.body };
    calls.push(entry);
    const host = method === 'HEAD' ? 'GET' : method;
    const hit = table.find((r) => r.method === host && url.pathname.startsWith(r.prefix));
    if (hit) return hit.fn(url, init, entry);
    return jsonResponse({ error: { message: `unexpected upstream ${method} ${url.pathname}` } }, 500);
  };
  return { routes, fetch: fetchFn, calls };
}

export async function world({ routes = {}, channels = [], startClock = 1_760_000_000, env = {} } = {}) {
  const DB = makeD1();
  DB.execRaw(readFileSync(join(here, '..', '..', 'schema.sql'), 'utf8'));
  // Wall clock: real time keeps moving after the simulated epoch, so every
  // task write races the engine's timeout sweep. The harness pins it too, and
  // `tick` moves both clocks together.
  const state = { clock: startClock, mono: startClock * 1000, calls: [] };
  const user = await db.createUser(DB, { username: 'gap003', password_hash: 'x', quota: 500_000_000 });
  const { record: token, key: tokenKey } = await db.createToken(DB, user.id, {
    name: 'tk', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
  });
  const up = upstream(routes);
  const deps = {
    now: () => state.clock,
    fetch: (url, init) => {
      state.calls.push(`${init?.method || 'GET'} ${url}`);
      return up.fetch(url, init);
    },
    sleep: async (ms) => { state.clock += Math.max(1, Math.round(ms / 1000)); state.mono += ms; },
    monoMs: () => state.mono,
  };
  for (const c of channels) {
    await db.createChannel(DB, {
      name: c.name || 'ch', type: c.type ?? 1, key: c.key || 'sk-up', base_url: c.base_url ?? 'https://up.test',
      models: c.models, group_name: c.group_name || 'default', weight: 1, priority: 0, status: 1,
      model_mapping: c.model_mapping || '', remark: '', ...c,
    });
  }
  const h = {
    DB, user, token, tokenKey, state, deps, upstream: up,
    pricingCfg: { maps: defaultPricingMaps() },
    groupCtx: { ok: true, group: 'default', ratio: 1 },
    env: { DB, ...env },
  };
  h.env = { DB, ...env };
  return h;
}

// Advance the simulated clock (the engine's deps.now reads it).
export function tick(h, seconds) { h.state.clock += seconds; h.state.mono += seconds * 1000; }

// Drive a GAP-003 route exactly like the bridge does (auth resolved).
export async function call(h, method, path, {
  body, form, key = h.tokenKey, headers = {}, user, token, env, opts = {},
} = {}) {
  const u = user || h.user;
  const tk = token || h.token;
  const init = { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers } };
  if (form) {
    init.body = form;
  } else if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (method === 'POST') {
    // POSTs go through the bridge, which takes its own rate-limit lease (like
    // index.js does for a relay POST); the route gets it as opts.rateLease.
    const admission = await modelRateLimit.admitModelRequest(h.DB, { userId: u.id, group: h.groupCtx.group, env: h.env });
    assert.equal(admission.allowed, true, 'rate-limit admission');
    opts.rateLease = admission.lease || null;
  }
  const req = new Request(`https://gw.test${path}`, init);
  return routeTaskProtocolRequest(req, env || h.env, { waitUntil() {} }, {
    auth: { token: tk, user: u, pricingCfg: h.pricingCfg, groupCtx: h.groupCtx },
    deps: h.deps,
    ...opts,
  });
}

// Drive the iteration-D task routes (for the openai_video / shared task API).
export async function callTask(h, method, path, { body, key = h.tokenKey, user, token, env, opts = {} } = {}) {
  const init = { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}) } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const req = new Request(`https://gw.test${path}`, init);
  return routeTaskRequest(req, env || h.env, { waitUntil() {} }, {
    auth: { token: token || h.token, user: user || h.user, pricingCfg: h.pricingCfg, groupCtx: h.groupCtx },
    deps: h.deps,
    ...opts,
  });
}

let pass = 0;
let fail = 0;
export async function test(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ok  - ${name}`);
  } catch (e) {
    fail += 1;
    console.log(`  NOT OK - ${name} :: ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`);
  }
}

export function done() {
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
}

export function wallet(h) {
  return h.DB.prepare('SELECT quota, used_quota FROM users WHERE id = ?').bind(h.user.id).first();
}
