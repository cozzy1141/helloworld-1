// Q6 · plugin_routes consumption-side parity with upstream 185e1e5.
//   node tests/test_q6_plugin_routes.mjs
//
// The Workers edition has no plugin runtime, so this suite covers exactly the
// consumption side: route matching (method + path + model scope), forwarding
// (declared verb and upstream path) and the error faces the upstream router
// answers instead of forwarding.
//
// Upstream evidence:
//   pkg/jsplugin/routing.go:26      Route{Method,Path,Type,Models}
//   pkg/jsplugin/routing.go:797-863 NormalizeRoutePath / routePathShape (":p" single segment, "*p" trailing)
//   router/plugin-router.go:434     dispatch: owned path, method decides
//   router/plugin_router_test.go:122 405 + empty body on method mismatch
//   router/plugin_router_test.go:145 trailing slash is a miss, no redirect
//   relay/channel/task/jsplugin/adaptor.go:229 model out of route scope -> 400 plugin_request_invalid
//   router/plugin-router.go:402-430 500 plugin_route_error envelope
//
// The HTTP section drives the real Worker entry with the real D1 schema
// (node:sqlite) and a fetch spy: no provider is ever contacted.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  matchAdvancedCustomIncomingPath, matchAdvancedCustomRoute, matchAdvancedCustomRouteMethod,
  pluginRouteErrorFace, prepareRequest, resolvePluginRoute, routeIncomingPath, routeMethods,
  PLUGIN_ROUTE_ERROR_TYPE, PLUGIN_ROUTE_REQUEST_INVALID,
} from '../src/channels/advancedcustom.js';
import * as registry from '../src/channel_registry_gap008.js';
import {
  ensurePluginSchema, refreshEnabledPluginRoutes, getCachedEnabledPluginRoutes,
} from '../src/plugin_registry_gap008.js';

let pass = 0, fail = 0;
const failures = [];
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) {
    fail++;
    failures.push({ name, message: e.message });
    console.log(`  NOT OK - ${name} :: ${String(e.message).split('\n').slice(0, 4).join(' | ')}`);
  }
}

console.log('== 1. route records: upstream shape is consumed, not ignored ==');

await t('01 `path` (jsplugin.Route.Path) and `incoming_path` both resolve', () => {
  assert.equal(routeIncomingPath({ path: '/vendor/jobs' }), '/vendor/jobs');
  assert.equal(routeIncomingPath({ incoming_path: '/legacy' }), '/legacy');
  // An explicit local value wins over the upstream alias.
  assert.equal(routeIncomingPath({ incoming_path: '/local', path: '/upstream' }), '/local');
  assert.equal(routeIncomingPath({}), '');
  assert.equal(routeIncomingPath(null), '');
});

await t('02 method is read from `method` or `methods`, case-insensitively', () => {
  assert.deepEqual(routeMethods({ method: 'get' }), ['GET']);
  assert.deepEqual(routeMethods({ methods: ['GET', 'post'] }), ['GET', 'POST']);
  assert.deepEqual(routeMethods({}), []);
  assert.equal(matchAdvancedCustomRouteMethod({ method: 'GET' }, 'GET'), true);
  assert.equal(matchAdvancedCustomRouteMethod({ method: 'GET' }, 'post'), false);
  // A route with no declared verb keeps the legacy any-verb contract.
  assert.equal(matchAdvancedCustomRouteMethod({ incoming_path: '/x' }, 'DELETE'), true);
  // No client verb (dry-run / bound adapter without a request) accepts all.
  assert.equal(matchAdvancedCustomRouteMethod({ method: 'GET' }, ''), true);
});

await t('03 gin-style path shapes: ":param" single segment, trailing "*rest"', () => {
  assert.equal(matchAdvancedCustomIncomingPath('/vendor/jobs/:task_id', '/vendor/jobs/task-1'), true);
  // A param never spans a separator and never matches an empty segment.
  assert.equal(matchAdvancedCustomIncomingPath('/vendor/jobs/:task_id', '/vendor/jobs/a/b'), false);
  assert.equal(matchAdvancedCustomIncomingPath('/vendor/jobs/:task_id', '/vendor/jobs/'), false);
  assert.equal(matchAdvancedCustomIncomingPath('/vendor/*rest', '/vendor/a/b/c'), true);
  assert.equal(matchAdvancedCustomIncomingPath('/vendor/*rest', '/vendor'), false);
  // Trailing slash stays a miss (upstream never redirects a plugin route).
  assert.equal(matchAdvancedCustomIncomingPath('/vendor/job', '/vendor/job/'), false);
  assert.equal(matchAdvancedCustomIncomingPath('/vendor/job/', '/vendor/job'), false);
  // Existing local shapes keep working: {model} placeholder and glob.
  assert.equal(matchAdvancedCustomIncomingPath('/v1/{model}:generateContent', '/v1/gemini-2.5-flash:generateContent'), true);
  assert.equal(matchAdvancedCustomIncomingPath('/v1/{model}:generateContent', '/v1/gemini-2.5-flash:streamGenerateContent'), true);
  assert.equal(matchAdvancedCustomIncomingPath('/v1/echo*', '/v1/echo/anything'), true);
});

await t('04 matchAdvancedCustomRoute honours method + model scope', () => {
  const config = { routes: [
    { method: 'GET', path: '/vendor/jobs/:task_id', plugin_key: 'vendor' },
    { method: 'POST', path: '/vendor/jobs/:task_id', models: ['job-model'], plugin_key: 'vendor' },
  ] };
  assert.equal(matchAdvancedCustomRoute(config, { path: '/vendor/jobs/t1', method: 'GET' })?.method, 'GET');
  assert.equal(matchAdvancedCustomRoute(config, { path: '/vendor/jobs/t1', method: 'POST', model: 'job-model' })?.method, 'POST');
  // POST on the path but outside the route's model scope: no match.
  assert.equal(matchAdvancedCustomRoute(config, { path: '/vendor/jobs/t1', method: 'POST', model: 'other' }), null);
  assert.equal(matchAdvancedCustomRoute(config, { path: '/vendor/jobs/t1', method: 'DELETE' }), null);
});

console.log('== 2. consumption faces: hit / miss / 405 / model scope ==');

await t('05 resolvePluginRoute: hit, miss, 405 with Allow, 400 out of scope', () => {
  const config = { routes: [
    { method: 'GET', path: '/vendor/jobs/:task_id', type: 'query', plugin_key: 'vendor' },
    { method: 'POST', path: '/v1/echo', plugin_key: 'vendor', models: ['echo-model'] },
  ] };
  assert.equal(resolvePluginRoute(config, { path: '/vendor/jobs/t1', method: 'GET' }).route.method, 'GET');
  assert.equal(resolvePluginRoute(config, { path: '/nobody/owns/this', method: 'GET' }).miss, true);

  const mismatch = resolvePluginRoute(config, { path: '/vendor/jobs/t1', method: 'POST' });
  assert.equal(mismatch.face.status, 405);
  assert.equal(mismatch.face.body, null);
  assert.equal(mismatch.face.headers.allow, 'GET');

  const scope = resolvePluginRoute(config, { path: '/v1/echo', method: 'POST', model: 'other-model' });
  assert.equal(scope.face.status, 400);
  assert.equal(scope.face.body.error.code, PLUGIN_ROUTE_REQUEST_INVALID);
});

await t('06 a channel-owned advanced_custom route keeps the lenient legacy path', () => {
  // No plugin_key: this is a channel template, not a plugin route. Upstream's
  // plugin faces must not shadow the channel's own forwarding (deviation D4).
  const config = { routes: [{ incoming_path: '/v1/echo', models: ['only-this'] }] };
  assert.equal(resolvePluginRoute(config, { path: '/v1/echo', method: 'POST', model: 'other' }).miss, true);
});

await t('07 error faces match the upstream envelopes', () => {
  const face405 = pluginRouteErrorFace(405, { allowed: ['post', 'get'] });
  assert.equal(face405.status, 405);
  assert.equal(face405.body, null);
  assert.equal(face405.headers.allow, 'GET, POST');
  assert.deepEqual(pluginRouteErrorFace(400).body, {
    error: { message: 'plugin route rejected the requested model', type: 'invalid_request_error', code: PLUGIN_ROUTE_REQUEST_INVALID },
  });
  assert.deepEqual(pluginRouteErrorFace(500).body, {
    error: { message: 'internal plugin route error', type: PLUGIN_ROUTE_ERROR_TYPE },
  });
});

await t('08 forwarding uses the route verb, defaulting to POST', async () => {
  const prepared = await prepareRequest({
    baseUrl: 'https://vendor.test', apiKey: 'k', body: { model: 'm' },
    routes: [{ method: 'GET', path: '/vendor/jobs/:task_id', upstream_path: '/query/{model}' }],
    path: '/vendor/jobs/t1', model: 'm',
  });
  assert.equal(prepared.method, 'GET');
  assert.equal(prepared.url, 'https://vendor.test/query/m');
  const legacy = await prepareRequest({
    baseUrl: 'https://vendor.test', apiKey: 'k', body: { model: 'm' },
    routes: [{ incoming_path: '/v1/chat/completions', upstream_path: '/echo' }], model: 'm',
  });
  assert.equal(legacy.method, 'POST');
});

await t('09 the binding threads the client method/path and exposes the gate', async () => {
  const channel = { type: 58, key: 'k', settings: '{}' };
  const pluginRoutes = [{ method: 'GET', path: '/v1/chat/completions', type: 'query', plugin_key: 'q6' }];
  const face = registry.advancedCustomRouteGate(channel, pluginRoutes, { method: 'POST', path: '/v1/chat/completions' });
  assert.equal(face.status, 405);
  assert.equal(registry.advancedCustomRouteGate(channel, pluginRoutes, { method: 'GET', path: '/v1/chat/completions' }), null);
  // No plugin-sourced route => no gate at all.
  assert.equal(registry.advancedCustomRouteGate(channel, [{ incoming_path: '/x' }], { method: 'GET', path: '/x' }), null);
  const bound = registry.bindAdvancedCustomChannel(channel, pluginRoutes, { method: 'GET', path: '/v1/chat/completions' });
  const prepared = await bound.prepareRequest({ baseUrl: 'https://vendor.test', apiKey: 'k', body: { model: 'gpt-4o-mini' } });
  assert.equal(prepared.method, 'GET');
  assert.equal(prepared.route.plugin_key, 'q6');
});

// ---------------------------------------------------------------------------
// HTTP: the faces are answered by the real Worker, never by an upstream call.
// ---------------------------------------------------------------------------

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* skipped below */ }

if (!DatabaseSync) {
  console.log('  SKIP - node:sqlite unavailable; HTTP face tests skipped');
} else {
  const { createFakeD1 } = await import('./fake_d1_node_sqlite.mjs');
  const db = await import('../src/db.js');
  const worker = (await import('../src/index.js')).default;
  const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  const JWT = 'dev-only-insecure-secret-change-me';
  const MODEL = 'gpt-4o-mini';
  const ctx = { waitUntil() {}, passThroughOnException() {} };

  async function world(pluginRoutes, { channelExtras = {} } = {}) {
    const DB = createFakeD1();
    DB._exec(SCHEMA);
    await ensurePluginSchema(DB);
    const user = await db.createUser(DB, { username: 'q6', password_hash: 'x', quota: 10_000_000 });
    const { key } = await db.createToken(DB, user.id, {
      name: 'q6', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
    });
    await db.createChannel(DB, {
      name: 'q6-advanced-custom', type: 58, key: 'sk-vendor', base_url: 'https://gw.eu.mycorp-gateway.example.com/v1',
      models: MODEL, group_name: 'default', weight: 0, priority: 10, status: 1,
      model_mapping: '', remark: '', settings: '{}', ...channelExtras,
    });
    await DB.prepare(
      `INSERT INTO task_plugins (plugin_key, version, name, source, enabled, active) VALUES (?, ?, ?, ?, 1, 1)`
    ).bind('q6-vendor', '1.0.0', 'Q6 vendor plugin', JSON.stringify({ routes: pluginRoutes })).run();
    await refreshEnabledPluginRoutes(DB);
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {} });
      return new Response(JSON.stringify({
        id: 'chatcmpl-q6', object: 'chat.completion', created: 1, model: MODEL,
        choices: [{ index: 0, message: { role: 'assistant', content: 'vendor' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const env = { DB, JWT_SECRET: JWT };
    async function chat(body = {}) {
      const req = new Request('https://gw.test/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], ...body }),
      });
      const res = await worker.fetch(req, env, ctx);
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* empty / non-json */ }
      return { res, status: res.status, text, json: parsed };
    }
    return { DB, calls, env, chat };
  }

  await t('10 hit: plugin route owns POST /v1/chat/completions and forwards to its upstream_path', async () => {
    const w = await world([{
      method: 'POST', path: '/v1/chat/completions', type: 'submit', upstream_path: '/vendor/chat',
      models: [MODEL], auth: { type: 'header', name: 'x-vendor-key', value: '{api_key}' },
    }]);
    const out = await w.chat();
    assert.equal(out.status, 200, out.text.slice(0, 300));
    assert.equal(w.calls.length, 1, JSON.stringify(w.calls));
    assert.match(w.calls[0].url, /\/vendor\/chat$/);
    assert.equal(w.calls[0].method, 'POST');
    assert.equal(w.calls[0].headers['x-vendor-key'], 'sk-vendor');
  });

  await t('11 method face: a GET route owning the path answers 405 with an empty body', async () => {
    const w = await world([{
      method: 'GET', path: '/v1/chat/completions', type: 'query', upstream_path: '/vendor/chat',
    }]);
    const out = await w.chat();
    assert.equal(out.status, 405, out.text.slice(0, 300));
    assert.equal(out.text, '');
    assert.equal(out.res.headers.get('allow'), 'GET');
    assert.equal(w.calls.length, 0, `no upstream call expected -> ${JSON.stringify(w.calls)}`);
  });

  await t('12 scope face: model outside the route scope answers 400 plugin_request_invalid', async () => {
    const w = await world([{
      method: 'POST', path: '/v1/chat/completions', type: 'submit', upstream_path: '/vendor/chat',
      models: ['some-other-model'],
    }]);
    const out = await w.chat();
    assert.equal(out.status, 400, out.text.slice(0, 300));
    assert.equal(out.json.error.code, PLUGIN_ROUTE_REQUEST_INVALID);
    assert.equal(w.calls.length, 0, `no upstream call expected -> ${JSON.stringify(w.calls)}`);
  });

  await t('13 miss: a plugin route on another path never shadows the host relay', async () => {
    const w = await world([{
      method: 'POST', path: '/vendor/other', type: 'submit', upstream_path: '/vendor/other',
    }]);
    const out = await w.chat();
    assert.equal(out.status, 200, out.text.slice(0, 300));
    assert.equal(w.calls.length, 1, JSON.stringify(w.calls));
    assert.match(w.calls[0].url, /\/v1\/chat\/completions$/);
  });

  await t('14 no plugin route at all keeps the legacy advanced_custom channel relay', async () => {
    const w = await world([]);
    const out = await w.chat();
    assert.equal(out.status, 200, out.text.slice(0, 300));
    assert.equal(w.calls.length, 1, JSON.stringify(w.calls));
    assert.equal((await getCachedEnabledPluginRoutes()).length, 0);
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  for (const f of failures) console.log(`  FAILED: ${f.name} :: ${f.message}`);
  process.exitCode = 1;
}