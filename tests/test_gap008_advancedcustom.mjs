// GAP-008 · AdvancedCustom declarative templates + task-plugin management.
//   node tests/test_gap008_advancedcustom.mjs
//
// No real upstream is contacted. The HTTP section drives the real Worker with
// an in-process D1 shim, exactly like tests/test_gap001_wiring.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as db from '../src/db.js';
import { signSession, SESSION_COOKIE } from '../src/lib.js';
import {
  CHANNEL_TYPE_ADVANCEDCUSTOM, advancedCustomConfig, applyAdvancedCustomTemplate,
  buildAdvancedCustomRequest, mapAdvancedCustomRequest, mapAdvancedCustomResponse,
  matchAdvancedCustomIncomingPath, matchAdvancedCustomRoute,
  matchAdvancedCustomRouteModelRule, prepareRequest, readJsonPath,
} from '../src/channels/advancedcustom.js';
// Import the registry BEFORE src/index.js: index.js opts in at module load, so
// this file must prove the unregistered contract first.
import * as registry from '../src/channel_registry_gap008.js';
import {
  ensurePluginSchema, listTaskPlugins, getTaskPlugin, activateTaskPlugin,
  setTaskPluginStatus, dryRunTaskPlugin, pluginRuntimeStatus, taskPluginOptions,
  enabledPluginRoutes, refreshEnabledPluginRoutes, getCachedEnabledPluginRoutes,
  parsePluginSource,
} from '../src/plugin_registry_gap008.js';
import { ROUTE_RULES, UPSTREAM_ROUTE_SNAPSHOT, KIND_SESSION } from '../src/auth/access_token.js';

const SECRET = 'dev-only-insecure-secret-change-me';
const ctx = { waitUntil() {}, passThroughOnException() {} };
let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e.stack.split('\n').slice(0, 4).join(' | ')}`); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e.stack.split('\n').slice(0, 5).join(' | ')}`); }
}

const route = {
  incoming_path: '/v1/{model}:generateContent',
  upstream_path: '/v1beta/models/{model}:generateContent',
  models: ['re:^gemini-'],
  auth: { type: 'header', name: 'x-goog-api-key', value: '{api_key}' },
  request_template: {
    contents: '$.messages',
    model: '{model}',
    generationConfig: { maxOutputTokens: '$.max_tokens' },
  },
  response_template: {
    choices: {
      $source: '$.candidates',
      $each: {
        index: '$.index',
        message: { role: 'model', content: '$.content.parts[0].text' },
        finish_reason: '$.finishReason',
      },
    },
    usage: { prompt_tokens: '$.usageMetadata.promptTokenCount', completion_tokens: '$.usageMetadata.candidatesTokenCount' },
  },
  rerank_template: {
    results: { $source: '$.data', $each: { index: '$.idx', relevance_score: '$.score', document: '$.text' } },
    usage: { prompt_tokens: '$.usage.prompt_tokens', completion_tokens: 0 },
  },
};
const config = { advanced_routes: [route] };
const body = {
  model: 'gemini-2.5-flash',
  messages: [{ role: 'user', content: 'hi' }],
  max_tokens: 64,
};
const reply = {
  candidates: [{ index: 0, content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 3 },
};

console.log('== 1. JSONPath template engine (bounded jsonpath-plus subset) ==');

t('01 model rules: exact string and explicit re: regex only', () => {
  assert.equal(matchAdvancedCustomRouteModelRule('gpt-4o', 'gpt-4o'), true);
  assert.equal(matchAdvancedCustomRouteModelRule('gpt-4o', 'gpt-4o-mini'), false);
  assert.equal(matchAdvancedCustomRouteModelRule('re:^gemini-', 'gemini-2.5-flash'), true);
  assert.equal(matchAdvancedCustomRouteModelRule('re:^gemini-', 'gpt-4o'), false);
  assert.equal(matchAdvancedCustomRouteModelRule('gpt-*', 'gpt-4o'), false); // no implicit globbing
});

t('02 path matching: {model} placeholder and upstream stream alias', () => {
  assert.equal(matchAdvancedCustomIncomingPath(route.incoming_path, '/v1/gemini-2.5-flash:generateContent'), true);
  assert.equal(matchAdvancedCustomIncomingPath(route.incoming_path, '/v1/gemini-2.5-flash:streamGenerateContent'), true);
  assert.equal(matchAdvancedCustomIncomingPath(route.incoming_path, '/v1/gpt-4o:generateContent'), true); // path shape only
  assert.equal(matchAdvancedCustomRoute(config, { path: '/v1/gpt-4o:generateContent', model: 'gpt-4o' }), null); // model rule rejects
  assert.equal(matchAdvancedCustomRoute(config, {
    path: '/v1/gemini-2.5-flash:streamGenerateContent', model: 'gemini-2.5-flash',
  })?.upstream_path, route.upstream_path);
});

t('03 config layering: settings/setting/other + activated plugin routes', () => {
  const ch = {
    setting: JSON.stringify({ advanced_routes: [route] }),
    other: { unrelated: true },
  };
  const pluginRoute = { incoming_path: '/v1/plugin-echo', upstream_path: '/echo' };
  const cfg = advancedCustomConfig(ch, { plugin_routes: [pluginRoute] });
  assert.equal(cfg.routes.length, 2);
  assert.equal(cfg.routes[1].incoming_path, '/v1/plugin-echo');
  assert.equal(cfg.unrelated, true);
});

t('04 JSONPath reader handles members, indexes, wildcards and recursive descent', () => {
  const source = { a: { b: [{ c: 7 }, { c: 9 }] }, deep: { c: 11 } };
  assert.equal(readJsonPath(source, '$.a.b[0].c'), 7);
  assert.deepEqual(readJsonPath(source, '$.a.b[*].c'), [7, 9]);
  assert.deepEqual(readJsonPath(source, '$..c'), [7, 9, 11]);
  assert.equal(readJsonPath(source, "$['a']['b'][1]['c']"), 9);
  assert.equal(readJsonPath(source, '$.missing'), undefined);
});

t('05 $source/$each maps a provider list into OpenAI items', () => {
  const mapped = applyAdvancedCustomTemplate(route.response_template, reply, { model: 'gemini-2.5-flash' });
  assert.equal(mapped.choices.length, 1);
  assert.equal(mapped.choices[0].message.content, 'hello');
  assert.equal(mapped.choices[0].finish_reason, 'STOP');
  assert.equal(mapped.usage.prompt_tokens, 11);
  assert.equal(mapped.usage.completion_tokens, 3);
});

t('06 template budget: script expressions and huge paths are rejected', () => {
  assert.throws(() => readJsonPath({}, '$.a[(@length-1)]'), /unsupported/);
  assert.throws(() => readJsonPath({}, `$.${'a'.repeat(600)}`), /too long/);
  assert.throws(() => applyAdvancedCustomTemplate({ x: '{{ $.a + 1 }}' }, {}), /unsupported/);
});

console.log('== 2. request rewrite / response extraction / rerank ==');

t('07 request template rewrites model, messages and max_tokens', () => {
  const mapped = mapAdvancedCustomRequest(body, {
    advanced_custom: config, model: 'gemini-2.5-pro', path: '/v1/gemini-2.5-pro:generateContent',
  });
  assert.equal(mapped.model, 'gemini-2.5-pro');
  assert.deepEqual(mapped.contents, body.messages);
  assert.equal(mapped.generationConfig.maxOutputTokens, 64);
  assert.equal(mapped.messages, undefined);
});

t('08 header auth and headers_template are applied', () => {
  const routeWithHeaders = { ...route, headers_template: { 'x-upstream-model': '{model}' } };
  const built = buildAdvancedCustomRequest(body, {
    route: routeWithHeaders, model: 'gemini-2.5-flash', apiKey: 'sk-secret',
  });
  assert.equal(built.headers['x-goog-api-key'], 'sk-secret');
  assert.equal(built.headers['x-upstream-model'], 'gemini-2.5-flash');
  assert.equal(String(built.body.contents), '[object Object]'); // template returns the raw messages array
});

t('09 prepareRequest resolves {model} URL and query auth', async () => {
  const queryRoute = {
    ...route,
    upstream_path: '/v1beta/models/{model}:generateContent',
    auth: { type: 'query', name: 'key', value: '{api_key}' },
  };
  const prepared = await prepareRequest({
    baseUrl: 'https://vendor.test/', route: queryRoute, model: 'gemini-2.5-flash',
    apiKey: 'abc123', body,
  });
  assert.ok(prepared.url.startsWith('https://vendor.test/v1beta/models/gemini-2.5-flash:generateContent?'));
  assert.match(prepared.url, /key=abc123/);
  assert.equal(prepared.headers['x-goog-api-key'], undefined);
  assert.equal(prepared.body.model, 'gemini-2.5-flash');
});

t('10 upstream_path must be absolute or root-relative', async () => {
  await assert.rejects(() => prepareRequest({
    baseUrl: 'https://vendor.test', route: { upstream_path: 'relative/path' }, body,
  }), /full URL or a path starting with \//);
});

t('11 response template extracts OpenAI choices and usage', () => {
  const mapped = mapAdvancedCustomResponse(reply, { route, model: 'gemini-2.5-flash', body });
  assert.equal(mapped.choices[0].message.role, 'model');
  assert.equal(mapped.choices[0].message.content, 'hello');
  assert.equal(mapped.usage.total_tokens, 14);
});

t('12 rerank template produces scored results and prompt usage', () => {
  const raw = {
    data: [
      { idx: 1, score: 0.9, text: 'second' },
      { idx: 0, score: 0.2, text: 'first' },
    ],
    usage: { prompt_tokens: 23 },
  };
  const mapped = mapAdvancedCustomResponse(raw, { route, kind: 'rerank', body: { query: 'q', documents: ['a'] } });
  assert.equal(mapped.results.length, 2);
  assert.deepEqual(mapped.results.map((r) => r.index), [1, 0]);
  assert.equal(mapped.results[0].relevance_score, 0.9);
  assert.equal(mapped.usage.prompt_tokens, 23);
  assert.equal(mapped.usage.total_tokens, 23);
});

console.log('== 3. opt-in registry (GAP-005 contract preserved) ==');

t('13 before opt-in, channel type 58 is not registered', () => {
  assert.equal(registry.isAdvancedCustomRegistered(), false);
  assert.equal(registry.adapterForChannelType(CHANNEL_TYPE_ADVANCEDCUSTOM), null);
  assert.deepEqual(Object.keys(registry.REGISTRY).map(Number), [58]);
});

t('14 opt-in registers 58 without touching GAP-005 types', () => {
  // GAP-005 is now statically wired into channel_adapter.js; GAP-008's opt-in
  // must leave that resolution intact rather than replacing it.
  assert.equal(registry.adapterForChannelType(3)?.id, 'azure');
  registry.registerAdvancedCustomAdapter();
  assert.equal(registry.isAdvancedCustomRegistered(), true);
  assert.equal(registry.adapterForChannelType(58).id, 'advancedcustom');
  assert.equal(registry.adapterForRelay('openai', 58).id, 'advancedcustom');
  assert.equal(registry.adapterForRelay('anthropic', 58), null);
  const plan = registry.channelSelectPlanFor('openai');
  const tier = plan.native.find((x) => Array.isArray(x.types) && x.types.includes(58));
  assert.deepEqual(tier.types, [58]);
  const other = registry.channelSelectPlanFor('anthropic').native;
  assert.equal((Array.isArray(other) ? other : [other]).some((x) => x?.types?.includes?.(58)), false);
});

t('15 bound adapter reads channel settings and cached plugin routes', async () => {
  const bound = registry.bindAdvancedCustomChannel(
    { type: 58, settings: JSON.stringify({ advanced_routes: [route] }), key: 'k' },
    [{ incoming_path: '/v1/echo', upstream_path: '/echo', models: ['echo-model'] }],
  );
  const prepared = await bound.prepareRequest({
    baseUrl: 'https://vendor.test', apiKey: 'k', model: 'gemini-2.5-flash', body,
  });
  assert.match(prepared.url, /v1beta\/models\/gemini-2\.5-flash/);
  assert.equal(prepared.body.model, 'gemini-2.5-flash');
  assert.equal(bound.id, 'advancedcustom');
});

console.log('== 4. plugin registry (declarative bundles in D1) ==');

const SQLITE = await import('node:sqlite').then(() => true).catch(() => false);
if (!SQLITE) {
  console.log('  SKIP - node:sqlite unavailable; plugin DB/HTTP tests skipped');
} else {
  const DB = createFakeD1();
  // Full schema so the Worker's auth/user lookups work alongside the new table.
  DB._exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  // The Worker initialises billing + auth schemas concurrently; the in-process
  // shim's batch() opens a SQLite transaction, so serialise batches here.
  const rawBatch = DB.batch.bind(DB);
  let batchQueue = Promise.resolve();
  DB.batch = (stmts) => {
    const next = batchQueue.then(() => rawBatch(stmts));
    batchQueue = next.catch(() => {});
    return next;
  };
  await ensurePluginSchema(DB);
  await ta('16 list includes the already-implemented factory plugins', async () => {
    const plugins = await listTaskPlugins(DB);
    assert.ok(plugins.some((p) => p.key === 'google_veo'));
    assert.ok(plugins.some((p) => p.key === 'openai_image'));
    assert.ok(plugins.some((p) => p.key === 'openai_video'));
    assert.equal((await pluginRuntimeStatus(DB)).registered.length >= 3, true);
  });

  await ta('17 activation validates the bundle and refreshes routes', async () => {
    const source = JSON.stringify({
      routes: [{ incoming_path: '/v1/acme-chat', upstream_path: '/upstream/acme', models: ['acme-1'],
        request_template: { model: '{model}', prompt: '$.messages[0].content' } }],
    });
    await DB.prepare(
      `INSERT INTO task_plugins (plugin_key, version, name, source, enabled, active) VALUES (?, ?, ?, ?, 1, 0)`
    ).bind('acme', 'v1', 'Acme declarative plugin', source).run();
    const activated = await activateTaskPlugin(DB, 'acme', { version: 'v1' });
    assert.equal(activated.active, true);
    const routes = await enabledPluginRoutes(DB);
    assert.equal(routes.some((r) => r.incoming_path === '/v1/acme-chat'), true);
    assert.equal((await getCachedEnabledPluginRoutes()).some((r) => r.plugin_key === 'acme'), true);
    assert.equal((await getTaskPlugin(DB, 'acme', 'v1')).routes.length, 1);
  });

  await ta('18 status disable removes the plugin from options and routes', async () => {
    const disabled = await setTaskPluginStatus(DB, 'acme', { enabled: false });
    assert.equal(disabled.enabled, false);
    assert.equal((await taskPluginOptions(DB)).some((p) => p.key === 'acme'), false);
    assert.equal((await enabledPluginRoutes(DB)).some((r) => r.incoming_path === '/v1/acme-chat'), false);
    const status = await pluginRuntimeStatus(DB);
    assert.ok(status.disabled.includes('acme'));
    assert.equal(status.errors.acme, 'disabled');
    await setTaskPluginStatus(DB, 'acme', { enabled: true });
  });

  await ta('19 dry_run runs the template once, without any upstream call', async () => {
    const result = await dryRunTaskPlugin(DB, 'acme', {
      hook: 'transform_request', path: '/v1/acme-chat', args: [{ messages: [{ content: 'hello' }] }],
    });
    assert.equal(result.template_applied, true);
    assert.equal(result.result.prompt, 'hello');
    assert.equal(result.result.model, '');
    const factory = await dryRunTaskPlugin(DB, 'google_veo', { hook: 'dry_run', input: { ok: 1 } });
    assert.equal(factory.template_applied, false);
    assert.deepEqual(factory.result, { ok: 1 });
  });

  await ta('20 JavaScript sources are refused (no Goja/WASM evaluator)', async () => {
    assert.throws(() => parsePluginSource('function convert() { return 1 }'), /JavaScript plugin sources are not supported/);
    assert.throws(() => parsePluginSource('{not json'), /invalid plugin source JSON/);
    assert.equal(parsePluginSource('{}').routes.length, 0);
  });

  await ta('21 factory status override persists without a source row', async () => {
    const off = await setTaskPluginStatus(DB, 'openai_video', { enabled: false });
    assert.equal(off.enabled, false);
    assert.equal((await listTaskPlugins(DB)).find((p) => p.key === 'openai_video').enabled, false);
    assert.equal((await taskPluginOptions(DB)).some((p) => p.key === 'openai_video'), false);
    await setTaskPluginStatus(DB, 'openai_video', { enabled: true });
  });

  console.log('== 5. HTTP surface (real Worker, root-only) ==');
  const worker = (await import('../src/index.js')).default;
  const env = { DB, JWT_SECRET: SECRET };
  const seed = await db.createUser(DB, { username: 'gap008root', password_hash: 'x', role: 100 });
  const normal = await db.createUser(DB, { username: 'gap008user', password_hash: 'x', role: 1 });
  const rootCookie = `${SESSION_COOKIE}=${await signSession(seed.id, SECRET)}`;
  const userCookie = `${SESSION_COOKIE}=${await signSession(normal.id, SECRET)}`;
  const req = (method, path, { cookie = rootCookie, body } = {}) => new Request(`http://gw.test${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const call = (method, path, opts) => worker.fetch(req(method, path, opts), env, ctx);

  await ta('22 GET /api/plugin/task is root-only', async () => {
    const denied = await call('GET', '/api/plugin/task', { cookie: userCookie });
    assert.equal(denied.status, 403);
    const res = await call('GET', '/api/plugin/task');
    assert.equal(res.status, 200);
    const data = (await res.json()).data;
    assert.ok(Array.isArray(data) && data.length >= 4);
  });

  await ta('23 status / options / instances read routes', async () => {
    const status = await call('GET', '/api/plugin/task/runtime/status');
    assert.equal(status.status, 200);
    assert.ok(Array.isArray((await status.json()).data.registered));
    const options = await call('GET', '/api/task_plugin_options');
    assert.equal(options.status, 200);
    assert.ok((await options.json()).data.some((p) => p.key === 'openai_image'));
    const instances = await call('GET', '/api/request_plugin/instances');
    assert.equal(instances.status, 200);
  });

  await ta('24 activate / status / dryrun POST routes', async () => {
    const act = await call('POST', '/api/plugin/task/acme/activate', { body: { version: 'v1' } });
    assert.equal(act.status, 200);
    assert.equal((await act.json()).data.activated, true);
    const status = await call('POST', '/api/plugin/task/acme/status', { body: { enabled: false } });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).data.enabled, false);
    const dry = await call('POST', '/api/plugin/task/acme/dryrun', {
      body: { hook: 'transform_request', path: '/v1/acme-chat', args: [{ messages: [{ content: 'x' }] }] },
    });
    assert.equal(dry.status, 200);
    assert.equal((await dry.json()).data.result.prompt, 'x');
    await call('POST', '/api/plugin/task/acme/status', { body: { enabled: true } });
  });

  await ta('25 icon / versions / uploads / marketplace / instances have HTTP surfaces', async () => {
    // GAP-008 part 2 replaced the former 501 placeholders. The part-1
    // contract is still checked here; the full write semantics are in
    // tests/test_gap008_plugins_part2.mjs.
    const icon = await call('GET', '/api/plugin/task/acme/icon');
    assert.equal(icon.status, 200);
    assert.match(icon.headers.get('content-type'), /^image\//);
    assert.equal(icon.headers.get('x-plugin-icon-default'), '1');
    const versions = await call('GET', '/api/plugin/task/acme/versions');
    assert.equal(versions.status, 200);
    assert.equal((await versions.json()).data[0].key, 'acme');
    const upload = await call('POST', '/api/plugin/task', { body: { source: 'function bad() {}' } });
    assert.equal(upload.status, 400);
    const market = await call('GET', '/api/plugin/marketplace');
    assert.equal(market.status, 200);
    assert.equal((await market.json()).data.upstream_data, false);
    const instances = await call('PUT', '/api/request_plugin/instances', { body: { instances: [] } });
    assert.equal(instances.status, 200);
  });

  await ta('26 request_plugin/dry_run resolves the plugin key from the body', async () => {
    const res = await call('POST', '/api/request_plugin/dry_run', {
      body: { key: 'acme', hook: 'transform_request', path: '/v1/acme-chat', args: [{ messages: [{ content: 'y' }] }] },
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).data.result.prompt, 'y');
  });
}

t('27 PAT tokens are session-only for every plugin management route', () => {
  const pluginRules = Object.entries(ROUTE_RULES).filter(([k]) => /\/(api\/plugin|api\/task_plugin_options|api\/request_plugin)/.test(k));
  assert.ok(pluginRules.length >= 10);
  assert.ok(pluginRules.every(([, v]) => v.kind === KIND_SESSION));
  assert.equal(Object.keys(UPSTREAM_ROUTE_SNAPSHOT).some((k) => k.includes('/api/plugin/task')), false);
});

t('28 wiring: index.js opts in once and refreshes plugin routes per request', () => {
  const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(index, /registerAdvancedCustomAdapter\(\);/);
  assert.match(index, /refreshEnabledPluginRoutes\(env\.DB\)\.catch\(\(\) => \{\}\)/);
  // Q6: the binding now also carries the client {method, path}, so plugin
  // routes are consumed per method+path like upstream's router does.
  assert.match(index, /bindAdvancedCustomChannel\(channel, pluginRoutes, requestInfo\)/);
  assert.match(index, /advancedCustomRouteGate\(channel, pluginRoutes, requestInfo\)/);
  const auth = readFileSync(new URL('../src/auth/access_token.js', import.meta.url), 'utf8');
  assert.match(auth, /session\('GET', '\/api\/plugin\/task'\)/);
  assert.equal(auth.includes("'GET /api/plugin/task': 'plugin:read'"), false);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
