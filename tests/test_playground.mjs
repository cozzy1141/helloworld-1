// GAP-011 · /pg/chat/completions 单元测试。
// 不调用真实模型：所有 relay / D1 访问都由测试替身完成。
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import * as pg from '../src/playground.js';
import * as billing from '../src/billing.js';
import * as pricing from '../src/model_pricing.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');

function optionsDb() {
  const statement = {
    bind() { return statement; },
    async all() { return { results: [] }; },
    async first() { return null; },
    async run() { return { meta: { changes: 0 } }; },
  };
  return { prepare() { return statement; } };
}

function quotaDb({ tokenChanges = 0, userChanges = 1 } = {}) {
  const calls = [];
  return {
    calls,
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            calls.push({ sql, args });
            return {
              async run() {
                if (sql.startsWith('UPDATE tokens')) return { meta: { changes: tokenChanges } };
                if (sql.startsWith('UPDATE users')) return { meta: { changes: userChanges } };
                return { meta: { changes: 0 } };
              },
            };
          },
        };
      },
    },
  };
}

const user = {
  id: 7,
  status: 1,
  group_name: 'default',
  quota: 100000,
  role: 0,
};

function makeRequest(body, { method = 'POST', pat = false, noBody = false } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (pat) headers.authorization = 'Bearer pat-abcdefghijklmnopqrstuvwxyz0123456789ABCD';
  return new Request('https://newapi.test/pg/chat/completions', {
    method,
    headers,
    body: noBody ? undefined : JSON.stringify(body),
  });
}

function makeDeps(cfg, maps, { sessionUser = user, relay } = {}) {
  return {
    currentUser: async () => sessionUser,
    corsHeaders: () => ({ 'access-control-allow-origin': '*' }),
    loadPricing: async () => cfg,
    loadRatioMaps: async () => maps,
    relayChat: relay || (async () => new Response('relay called', { status: 200 })),
  };
}

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}: ${err.stack || err}`);
    process.exitCode = 1;
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}: ${err.stack || err}`);
    process.exitCode = 1;
  }
}

console.log('== GAP-011 playground backend ==');

const cfg = await pricing.loadModelPricing(optionsDb());
const maps = await (await import('../src/groups.js')).getRatioMaps(optionsDb());
const model = pricing.effectiveModelNames(cfg)[0];
assert.ok(model, 'pricing catalog must expose at least one model');
const validBody = (extra = {}) => ({
  model,
  group: 'default',
  stream: true,
  messages: [{ role: 'user', content: 'hello' }],
  ...extra,
});

check('virtual token never owns a D1 token row', () => {
  const token = pg.buildPlaygroundToken(user, 'custom');
  assert.equal(token.id, 0);
  assert.equal(token.virtual, true);
  assert.equal(token.user_id, 7);
  assert.equal(token.group_name, 'custom');
  assert.equal(token.name, 'playground-custom');
  assert.equal(token.key, '');
  assert.equal(token.unlimited_quota, 1);
});

check('playgroup body validation accepts known model + default group', () => {
  const result = pg.validatePlaygroundBody(validBody(), cfg, maps, user);
  assert.equal(result.ok, true);
  assert.equal(result.group, 'default');
});

check('playgroup body validation rejects unknown model / bad group / bad message', () => {
  assert.equal(pg.validatePlaygroundBody(validBody({ model: 'not-a-model' }), cfg, maps, user).status, 400);
  assert.equal(pg.validatePlaygroundBody(validBody({ group: 'no-such-group' }), cfg, maps, user).status, 403);
  assert.equal(pg.validatePlaygroundBody(validBody({ messages: [{ role: 'tool', content: 'x' }] }), cfg, maps, user).status, 400);
  assert.equal(pg.validatePlaygroundBody(validBody({ messages: [] }), cfg, maps, user).status, 400);
});

await checkAsync('unauthenticated request -> OpenAI-shaped 401', async () => {
  const res = await pg.handlePlaygroundRequest(makeRequest(validBody()), optionsDb(),
    makeDeps(cfg, maps, { sessionUser: null }));
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error.type, 'authentication_error');
});

await checkAsync('PAT credential -> 403 even with a valid session', async () => {
  const res = await pg.handlePlaygroundRequest(makeRequest(validBody(), { pat: true }), optionsDb(),
    makeDeps(cfg, maps));
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, 'ACCESS_DENIED');
});

await checkAsync('non-POST -> 405', async () => {
  const res = await pg.handlePlaygroundRequest(makeRequest(null, { method: 'GET', noBody: true }), optionsDb(),
    makeDeps(cfg, maps));
  assert.equal(res.status, 405);
});

await checkAsync('session user passes virtual token + parsed body into relay', async () => {
  let seen;
  const relay = async (_req, auth) => {
    seen = auth;
    return new Response(JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion', choices: [] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  const res = await pg.handlePlaygroundRequest(makeRequest(validBody({ stream: false })), optionsDb(),
    makeDeps(cfg, maps, { relay }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.object, 'chat.completion');
  assert.equal(seen.token.id, 0);
  assert.equal(seen.token.user_id, user.id);
  assert.equal(seen.user, user);
  assert.equal(seen.virtual, true);
  assert.equal(seen.body.group, 'default');
});

await checkAsync('stream response keeps SSE chunks and headers', async () => {
  const relay = async () => sseResponse([
    'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
    'data: [DONE]\n\n',
  ]);
  const res = await pg.handlePlaygroundRequest(makeRequest(validBody()), optionsDb(),
    makeDeps(cfg, maps, { relay }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const read = await reader.read();
    if (read.done) break;
    text += decoder.decode(read.value, { stream: true });
  }
  const payloads = text.split('\n\n').filter((chunk) => chunk.startsWith('data:') && !chunk.includes('[DONE]'))
    .map((chunk) => JSON.parse(chunk.slice(5).trim()));
  assert.deepEqual(payloads.map((p) => p.choices[0].delta.content), ['你', '好']);
});

await checkAsync('upstream error envelope and status pass through unchanged', async () => {
  const upstream = JSON.stringify({ error: { message: 'upstream failed', type: 'upstream_error', code: 'bad_gateway' } });
  const relay = async () => new Response(upstream, {
    status: 502, headers: { 'content-type': 'application/json', 'x-request-id': 'req-011' },
  });
  const res = await pg.handlePlaygroundRequest(makeRequest(validBody()), optionsDb(),
    makeDeps(cfg, maps, { relay }));
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('x-request-id'), 'req-011');
  assert.deepEqual(await res.json(), JSON.parse(upstream));
});

await checkAsync('virtual token skips token wallet but still holds user quota', async () => {
  const token = pg.buildPlaygroundToken(user, 'default');
  const wallet = quotaDb({ tokenChanges: 0, userChanges: 1 });
  const res = await billing.reserveForRelay(wallet.DB, {
    token, user, model, body: validBody(), groupRatio: 1, cfg: { maps: {}, billing: {} },
    skipTokenQuota: true,
  });
  assert.equal(res.ok, true);
  assert.ok(res.reserved > 0);
  assert.equal(wallet.calls.some((c) => c.sql.startsWith('UPDATE tokens')), false);
  assert.equal(wallet.calls.some((c) => c.sql.startsWith('UPDATE users')), true);
});

await checkAsync('a missing token wallet blocks a normal relay but not a playground', async () => {
  const normal = quotaDb({ tokenChanges: 0, userChanges: 1 });
  const denied = await billing.reserveForRelay(normal.DB, {
    token: { id: 42, group_name: 'default', model_limits: '' }, user, model,
    body: validBody(), groupRatio: 1, cfg: { maps: {}, billing: {} },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'token_quota');
});

console.log('== GAP-011 frontend (static, no build step) ==');

const frontendJs = read('public/js/playground.js');
const html = read('public/pages/playground.html');
const indexJs = read('src/index.js');

check('all public JS files pass node --check', () => {
  const files = readdirSync(path.join(root, 'public/js')).filter((f) => f.endsWith('.js'));
  assert.ok(files.includes('playground.js'));
  files.forEach((file) => {
    execFileSync(process.execPath, ['--check', path.join(root, 'public/js', file)], { stdio: 'pipe' });
  });
});

check('page exposes required controls without inline scripts', () => {
  ['view-playground', 'pg-model', 'pg-group', 'pg-stream', 'pg-messages', 'pg-output',
    'pg-temperature', 'pg-top-p', 'pg-max-tokens', 'pg-presence-penalty',
    'pg-frequency-penalty', 'pg-seed'].forEach((id) => {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  });
  ['pg-send', 'pg-stop', 'pg-clear', 'pg-add', 'pg-remove'].forEach((action) => {
    assert.ok(html.includes(`data-action="${action}"`), `missing ${action}`);
  });
  assert.doesNotMatch(html, /<script|onclick=|onchange=/i);
  assert.match(html, /data-i18n-zh=/);
  assert.match(html, /data-i18n-en=/);
});

check('frontend JS uses session auth + the three real endpoints', () => {
  assert.match(frontendJs, /fetchWithAuth\(/);
  assert.match(frontendJs, /\/pg\/chat\/completions/);
  assert.match(frontendJs, /\/api\/user\/models/);
  assert.match(frontendJs, /\/api\/user\/groups/);
  assert.match(frontendJs, /getReader\(\)/);
  assert.match(frontendJs, /page-loaded/);
  assert.match(frontendJs, /data-action/);
  assert.doesNotMatch(frontendJs, /Authorization|api_key|apiKey/);
});

check('router + dashboard expose the new tab', () => {
  const router = read('public/js/router.js');
  const dashboard = read('public/dashboard.html');
  assert.match(router, /'playground': 'playground'/);
  assert.match(dashboard, /data-nav="playground"/);
  assert.match(dashboard, /<script src="js\/playground\.js"><\/script>/);
});

check('index routes /pg through the shared relay with a virtual token', () => {
  // The import is a runtime requirement: an undeclared PLAYGROUND_PATH makes
  // every routeRequest() call throw, including static asset requests.
  assert.match(indexJs, /import \{ handlePlaygroundRequest, PLAYGROUND_PATH \} from '\.\/playground\.js'/);
  assert.match(indexJs, /path === PLAYGROUND_PATH/);
  assert.match(indexJs, /handlePlaygroundRequest\(request, env/);
  assert.match(indexJs, /authOverride\?\.token/);
  assert.match(indexJs, /relayChat: \(req, auth\) => handleV1\(/);
  assert.match(indexJs, /skipTokenQuota: !!authOverride/);
  assert.match(indexJs, /isRelayPost && !authOverride/);
});

await checkAsync('pure payload builder mirrors upstream parameter toggles', async () => {
  await import('../public/js/playground.js');
  const logic = globalThis.PlaygroundLogic;
  assert.ok(logic && typeof logic.buildPayload === 'function');
  const params = {
    'pg-temperature-toggle': true, 'pg-temperature': '0.42',
    'pg-top-p-toggle': true, 'pg-top-p': '0.8',
    'pg-max-tokens-toggle': false, 'pg-max-tokens': '256',
    'pg-presence-penalty-toggle': true, 'pg-presence-penalty': '0.1',
    'pg-frequency-penalty-toggle': false, 'pg-frequency-penalty': '0.2',
    'pg-seed-toggle': true, 'pg-seed': '17',
  };
  const payload = logic.buildPayload({
    model: 'gpt-4o', group: 'vip', stream: true, params,
    messages: [{ role: 'user', content: ' hi ' }, { role: 'user', content: '   ' }],
  });
  assert.deepEqual(payload, {
    model: 'gpt-4o', group: 'vip', stream: true,
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0.42, top_p: 0.8, presence_penalty: 0.1, seed: 17,
  });
  assert.deepEqual(logic.buildPayload({ model: 'm', stream: false, messages: [], params: {} }),
    { model: 'm', messages: [], stream: false });
});

check('SSE parser handles split events and [DONE]', () => {
  const logic = globalThis.PlaygroundLogic;
  const first = logic.parseSseBuffer('data: {"a":1}\n\ndata: {"a":');
  assert.deepEqual(first.data, ['{"a":1}']);
  assert.equal(first.rest, 'data: {"a":');
  const second = logic.parseSseBuffer(first.rest + '2}\n\ndata: [DONE]\n\n');
  assert.deepEqual(second.data, ['{"a":2}', '[DONE]']);
  assert.equal(second.rest, '');
  assert.equal(logic.extractDelta({ choices: [{ delta: { content: 'x' } }] }), 'x');
  assert.throws(() => logic.extractDelta({ error: { message: 'boom' } }), /boom/);
});

console.log(`\nGAP-011 unit tests: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`);
