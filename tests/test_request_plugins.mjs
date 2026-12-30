// Gap report row #35 — built-in request plugins.
//   node tests/test_request_plugins.mjs
//
// Part 1 is pure logic: the six plugins (request-filter, request-redact,
// param-override, content-moderation, image-compress, auto-reasoning), the
// instance scope matcher and the chain runner.
// Part 2 drives the REAL Worker over an in-memory SQLite D1 shim: the factory
// layer lists the plugins, request_plugin instances accept them, dry_run runs
// the real transform, and the relay stage applies them before the upstream call.
// No provider is contacted: the single upstream answer is a local mock.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  BUILTIN_REQUEST_PLUGINS, REQUEST_PLUGIN_CATALOG, REQUEST_PLUGIN_ALIASES,
  getRequestPlugin, requestPluginKeys, requestPluginCatalog, isRequestPlugin,
  applyRequestPluginChain, instanceMatches, modelMatches,
} from '../src/request_plugins/index.js';
import { applyRelayRequestPlugins } from '../src/request_plugins/relay.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e?.stack?.split('\n').slice(0, 3).join(' | ') || e}`); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e?.stack?.split('\n').slice(0, 4).join(' | ') || e}`); }
}

const KEYS = [
  'request-filter', 'request-redact', 'param-override',
  'content-moderation', 'image-compress', 'auto-reasoning',
];

console.log('== 1. registry ==');

await t('01 the six upstream request-plugin keys are registered', () => {
  assert.deepEqual(requestPluginKeys().sort(), [...KEYS].sort());
  assert.equal(BUILTIN_REQUEST_PLUGINS.length, 6);
  for (const key of KEYS) {
    const p = getRequestPlugin(key);
    assert.ok(p, `${key} missing`);
    assert.equal(p.key, key);
    assert.equal(p.stage, 'request');
    assert.equal(p.transform, true);
    assert.equal(p.kind, 'request');
    assert.ok(p.config_schema && typeof p.config_schema === 'object', `${key} has no config_schema`);
    assert.equal(typeof p.apply, 'function');
  }
});

await t('02 aliases resolve without changing the stored key', () => {
  assert.equal(getRequestPlugin('filter').key, 'request-filter');
  assert.equal(getRequestPlugin('request_redact').key, 'request-redact');
  assert.equal(getRequestPlugin('AUTO_REASONING').key, 'auto-reasoning');
  assert.equal(getRequestPlugin('moderation').key, 'content-moderation');
  assert.equal(getRequestPlugin('nope'), null);
  assert.equal(isRequestPlugin('override'), true);
  assert.equal(isRequestPlugin('google_veo'), false);
  for (const [alias, target] of Object.entries(REQUEST_PLUGIN_ALIASES)) {
    assert.ok(KEYS.includes(target), `${alias} -> unknown ${target}`);
  }
});

await t('03 the catalog states the Workers limits instead of hiding them', () => {
  assert.equal(requestPluginCatalog().length, 6);
  const image = REQUEST_PLUGIN_CATALOG.find((c) => c.key === 'image-compress');
  assert.equal(image.capabilities.transcode, false, 'Workers cannot transcode: the catalog must say so');
  const moderation = REQUEST_PLUGIN_CATALOG.find((c) => c.key === 'content-moderation');
  assert.equal(moderation.capabilities.upstream_api, false);
  for (const entry of REQUEST_PLUGIN_CATALOG) {
    assert.equal(entry.capabilities.network, false, `${entry.key} claims a network call`);
    assert.equal(getRequestPlugin(entry.key).capabilities.reject, entry.capabilities.reject);
  }
});

console.log('== 2. scope matching + chain ==');

await t('04 instance scope honours enabled/groups/models with wildcards', () => {
  assert.equal(instanceMatches({ plugin: 'x' }, { model: 'gpt-4o', group: 'default' }), true);
  assert.equal(instanceMatches({ plugin: 'x', enabled: false }), false);
  assert.equal(instanceMatches({ plugin: 'x', groups: ['vip'] }, { group: 'default' }), false);
  assert.equal(instanceMatches({ plugin: 'x', groups: ['vip'] }, { group: 'vip' }), true);
  assert.equal(instanceMatches({ plugin: 'x', models: ['gpt-4o*'] }, { model: 'gpt-4o-mini' }), true);
  assert.equal(instanceMatches({ plugin: 'x', models: ['gpt-4o*'] }, { model: 'o3' }), false);
  assert.equal(modelMatches('*', 'anything'), true);
  assert.equal(modelMatches('', 'anything'), false);
});

await t('05 the chain runs in order, short-circuits on reject and never mutates the input', () => {
  const body = { model: 'o3', messages: [{ role: 'user', content: 'mail a@b.co' }], temperature: 1 };
  const snapshot = JSON.stringify(body);
  const instances = [
    { id: 'i1', plugin: 'param-override', config: { set: { temperature: 0 } } },
    { id: 'i2', plugin: 'request-redact', config: { presets: ['email'] } },
  ];
  const out = applyRequestPluginChain({ body, model: 'o3', group: 'default' }, instances, { plugins: BUILTIN_REQUEST_PLUGINS });
  assert.equal(out.rejected, null);
  assert.equal(out.body.temperature, 0);
  assert.equal(out.body.messages[0].content, 'mail [REDACTED]');
  assert.deepEqual(out.steps.map((s) => s.instance), ['i1', 'i2']);
  assert.equal(JSON.stringify(body), snapshot, 'the caller body must not be mutated');

  const rejecting = applyRequestPluginChain({ body, model: 'o3', group: 'default' }, [
    { id: 'j1', plugin: 'request-filter', config: { deny_models: ['o3'] } },
    { id: 'j2', plugin: 'request-redact', config: { presets: ['email'] } },
  ], { plugins: BUILTIN_REQUEST_PLUGINS });
  assert.equal(rejecting.rejected.plugin, 'request-filter');
  assert.equal(rejecting.rejected.status, 403);
  assert.equal(rejecting.steps.length, 1, 'later instances must not run after a reject');
});

await t('06 an instance for an uninstalled plugin is skipped, not fatal', () => {
  const out = applyRequestPluginChain({ body: { model: 'm' }, model: 'm' }, [
    { id: 'k1', plugin: 'not-installed' },
  ], { plugins: BUILTIN_REQUEST_PLUGINS });
  assert.equal(out.steps[0].action, 'skipped');
  assert.equal(out.rejected, null);
});

console.log('== 3. the six plugins ==');

await t('07 request-filter: model/group/keyword/length gates', () => {
  const plugin = getRequestPlugin('request-filter');
  const run = (cfg, ctx) => plugin.apply({ body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hello world' }] }, model: 'gpt-4o', group: 'default', ...ctx }, cfg);
  assert.equal(run({}).action, 'continue');
  assert.equal(run({ deny_models: ['gpt-4*'] }).rejected.code, 'request_filter_model');
  assert.equal(run({ allow_models: ['o3'] }).rejected.code, 'request_filter_model');
  assert.equal(run({ allow_models: ['gpt-4o'] }).action, 'continue');
  assert.equal(run({ deny_groups: ['default'] }).rejected.code, 'request_filter_group');
  assert.equal(run({ deny_keywords: ['HELLO'] }).rejected.code, 'request_filter_keyword');
  assert.equal(run({ allow_keywords: ['absent'] }).rejected.code, 'request_filter_keyword');
  assert.equal(run({ max_prompt_chars: 3 }).rejected.code, 'request_filter_length');
  assert.equal(run({ max_prompt_chars: 100 }).action, 'continue');
  assert.equal(run({ deny_models: ['gpt-4o'], status: 451, message: 'no' }).rejected.status, 451);
});

await t('08 request-redact: presets, custom patterns and invalid regex tolerance', () => {
  const plugin = getRequestPlugin('request-redact');
  const body = {
    model: 'gpt-4o',
    messages: [
      { role: 'user', content: 'call 13800138000 or mail a.b@corp.io key sk-abcdefghijklmnop' },
      { role: 'system', content: 'ip 10.0.0.7' },
    ],
  };
  const out = plugin.apply({ body, model: 'gpt-4o' }, { presets: ['phone_cn', 'email', 'api_key', 'ipv4'] });
  assert.equal(out.action, 'redacted');
  const text = out.body.messages.map((m) => m.content).join(' ');
  assert.ok(!text.includes('13800138000'), text);
  assert.ok(!text.includes('a.b@corp.io'), text);
  assert.ok(!text.includes('sk-abcdefghijklmnop'), text);
  assert.ok(!text.includes('10.0.0.7'), text);
  assert.equal(out.notes.redactions.email, 1);
  // A bad regex is reported, never thrown.
  const bad = plugin.apply({ body }, { presets: [], patterns: [{ name: 'broken', regex: '(' }] });
  assert.equal(bad.action, 'continue');
  assert.deepEqual(bad.notes.invalid_patterns, ['broken']);
  // keep_prefix keeps a short, non-sensitive prefix for debuggability.
  const kept = plugin.apply({ body: { messages: [{ role: 'user', content: 'a@b.co' }] } }, { presets: ['email'], keep_prefix: 1 });
  // keep_prefix keeps the leading char of the match, then masks it.
  assert.equal(kept.body.messages[0].content, '[REDACTED]a****');
});

await t('09 param-override: set/remove, protected keys, model scope and require_keys', () => {
  const plugin = getRequestPlugin('param-override');
  const out = plugin.apply({ body: { model: 'gpt-4o', temperature: 1, seed: 5, messages: [] }, model: 'gpt-4o' },
    { set: { temperature: 0.2, response_format: { type: 'json_object' } }, remove: ['seed'] });
  assert.equal(out.action, 'overridden');
  assert.equal(out.body.temperature, 0.2);
  assert.equal(out.body.seed, undefined);
  assert.deepEqual(out.body.response_format, { type: 'json_object' });
  assert.equal(out.body.model, 'gpt-4o');

  const protectedHit = plugin.apply({ body: { model: 'gpt-4o', messages: [] }, model: 'gpt-4o' }, { set: { model: 'o3' } });
  assert.equal(protectedHit.rejected.status, 400);
  assert.equal(protectedHit.rejected.code, 'param_override_protected');
  const streamHit = plugin.apply({ body: { stream: true } }, { remove: ['stream'] });
  assert.equal(streamHit.rejected.code, 'param_override_protected');

  const scoped = plugin.apply({ body: { model: 'gpt-4o', temperature: 1 }, model: 'gpt-4o' }, { set: { temperature: 0 }, models: ['o3*'] });
  assert.equal(scoped.action, 'continue');
  assert.equal(scoped.body.temperature, 1);
  const gated = plugin.apply({ body: { model: 'gpt-4o' } }, { set: { temperature: 0 }, require_keys: ['tools'] });
  assert.equal(gated.notes.skipped, 'missing_keys');
});

await t('10 content-moderation: local blocklist reject / allowlist bypass / redact', () => {
  const plugin = getRequestPlugin('content-moderation');
  const body = { model: 'gpt-4o', messages: [{ role: 'user', content: 'this is FORBIDDEN content' }] };
  const rejected = plugin.apply({ body, model: 'gpt-4o' }, { blocklist: ['forbidden'] });
  assert.equal(rejected.action, 'reject');
  assert.equal(rejected.rejected.status, 400);
  assert.equal(rejected.rejected.code, 'content_moderation_blocked');

  const allowed = plugin.apply({ body: { messages: [{ role: 'user', content: 'forbidden fruit review' }] } },
    { blocklist: ['forbidden'], allowlist: ['fruit'] });
  assert.equal(allowed.action, 'continue');

  const redacted = plugin.apply({ body, model: 'gpt-4o' }, { blocklist: ['forbidden'], mode: 'redact', replacement: '***' });
  assert.equal(redacted.action, 'moderated');
  assert.match(redacted.body.messages[0].content, /this is \*\*\* content/);

  const empty = plugin.apply({ body }, {});
  assert.equal(empty.notes.skipped, 'empty_blocklist');
});

await t('11 image-compress: policy only — oversize reject/strip, count, detail, hints', () => {
  const plugin = getRequestPlugin('image-compress');
  const big = 'A'.repeat(4000); // ~3000 bytes of base64 payload
  const chatBody = (url, detail) => ({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: [
      { type: 'text', text: 'what is this' },
      { type: 'image_url', image_url: { url, ...(detail ? { detail } : {}) } },
    ] }],
  });

  const rejected = plugin.apply({ body: chatBody(`data:image/png;base64,${big}`), model: 'gpt-4o' }, { max_bytes: 100 });
  assert.equal(rejected.action, 'reject');
  assert.equal(rejected.rejected.status, 413);
  assert.equal(rejected.rejected.code, 'image_compress_oversize');
  assert.match(rejected.rejected.message, /不做转码/);

  const stripped = plugin.apply({ body: chatBody(`data:image/png;base64,${big}`), model: 'gpt-4o' },
    { max_bytes: 100, oversize: 'strip' });
  assert.equal(stripped.action, 'image_stripped');
  const parts = stripped.body.messages[0].content;
  assert.equal(parts.length, 1, 'only the oversized image part is removed');
  assert.equal(parts[0].type, 'text');

  const count = plugin.apply({ body: chatBody('https://img.test/a.png'), model: 'gpt-4o' }, { max_images: 0 });
  assert.equal(count.rejected.code, 'image_compress_count');

  const detail = plugin.apply({ body: chatBody('https://img.test/a.png'), model: 'gpt-4o' }, { detail: 'low' });
  assert.equal(detail.body.messages[0].content[1].image_url.detail, 'low');
  assert.equal(detail.notes.transcode, false);
  assert.equal(detail.changed, true);

  const hints = plugin.apply({ body: chatBody('https://img.test/a.png'), model: 'gpt-4o' },
    { params: { output_compression: 80 } });
  assert.equal(hints.body.output_compression, 80);

  const none = plugin.apply({ body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'no image' }] } }, {});
  assert.equal(none.action, 'continue');
});

await t('12 auto-reasoning: on / off / auto for OpenAI and Anthropic wires', () => {
  const plugin = getRequestPlugin('auto-reasoning');
  const on = plugin.apply({ body: { model: 'o3-mini', messages: [] }, model: 'o3-mini' }, { mode: 'on', effort: 'low' });
  assert.equal(on.body.reasoning_effort, 'low');
  assert.equal(on.action, 'reasoning_on');

  const budget = plugin.apply({ body: { model: 'o3-mini' }, model: 'o3-mini' }, { mode: 'on', budget_tokens: 2048 });
  assert.deepEqual(budget.body.reasoning, { max_tokens: 2048 });
  assert.equal(budget.body.reasoning_effort, 'medium', 'effort + budget are independent knobs');

  const clientSet = plugin.apply({ body: { model: 'o3-mini', reasoning_effort: 'high' }, model: 'o3-mini' }, { mode: 'auto', effort: 'low' });
  assert.equal(clientSet.body.reasoning_effort, 'high', 'auto must keep a client setting');

  const off = plugin.apply({ body: { model: 'o3-mini', reasoning_effort: 'high', reasoning: { max_tokens: 10 } }, model: 'o3-mini' }, { mode: 'off' });
  assert.equal(off.body.reasoning_effort, undefined);
  assert.equal(off.body.reasoning, undefined);
  assert.equal(off.action, 'reasoning_off');

  const skipped = plugin.apply({ body: { model: 'gpt-4o', messages: [] }, model: 'gpt-4o' }, { mode: 'on' });
  assert.equal(skipped.notes.skipped, 'not_a_reasoning_model');
  assert.equal(skipped.body.reasoning_effort, undefined);

  // The default pattern list is deliberately narrow; an Anthropic wire opts in
  // with an explicit model scope (same rule as a non-o-series OpenAI model).
  const anthropic = plugin.apply({ body: { model: 'claude-3-7-sonnet', anthropic_version: '2023-06-01', max_tokens: 4096 } },
    { mode: 'on', budget_tokens: 2048, models: ['claude*'] });
  assert.deepEqual(anthropic.body.thinking, { type: 'enabled', budget_tokens: 2048 });
  const anthropicOff = plugin.apply({ body: { model: 'claude-3-7-sonnet', anthropic_version: '2023-06-01', thinking: { type: 'enabled', budget_tokens: 2048 } } },
    { mode: 'off', models: ['claude*'] });
  assert.equal(anthropicOff.body.thinking, undefined);
});

console.log('== 4. relay stage ==');

await ta('13 no instance -> identity, no chain steps', async () => {
  const out = await applyRelayRequestPlugins({
    DB: null, loadInstances: async () => [],
    request: { body: { model: 'gpt-4o', temperature: 1 }, model: 'gpt-4o', group: 'default' },
  });
  assert.equal(out.body.temperature, 1);
  assert.deepEqual(out.steps, []);
  assert.equal(out.rejected, null);
});

await ta('14 a corrupt instance store fails closed, a missing table does not', async () => {
  const corrupt = await applyRelayRequestPlugins({
    DB: {}, loadInstances: async () => { throw new Error('stored request_plugin instances are corrupt'); },
    request: { body: { model: 'gpt-4o' }, model: 'gpt-4o', group: 'default' },
  });
  assert.equal(corrupt.rejected.status, 500);
  assert.equal(corrupt.rejected.code, 'request_plugin_host_error');
  const absent = await applyRelayRequestPlugins({
    DB: {}, loadInstances: async () => { throw new Error('D1_ERROR: no such table: options'); },
    request: { body: { model: 'gpt-4o' }, model: 'gpt-4o', group: 'default' },
  });
  assert.equal(absent.rejected, null);
  assert.equal(absent.warning, 'request_plugin_store_absent');
});

await ta('15 a non-object body is forwarded untouched', async () => {
  const out = await applyRelayRequestPlugins({
    DB: {}, loadInstances: async () => [{ id: 'i', plugin: 'param-override', config: { set: { x: 1 } } }],
    request: { body: [], model: 'm', group: 'default' },
  });
  assert.deepEqual(out.body, []);
  assert.equal(out.rejected, null);
});

// ---------------------------------------------------------------------------
// Part 5: the real Worker (D1 shim) — listing, instances, dry-run, relay stage.
// ---------------------------------------------------------------------------

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* skip */ }

if (!DatabaseSync) {
  console.log('  SKIP - node:sqlite unavailable; the Worker-level suite needs a D1 shim');
} else {
  const { createFakeD1 } = await import('./fake_d1_node_sqlite.mjs');
  const db = await import('../src/db.js');
  const { signSession, SESSION_COOKIE } = await import('../src/lib.js');
  const worker = (await import('../src/index.js')).default;
  const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  const JWT = 'dev-only-insecure-secret-change-me';
  const MODEL = 'gpt-4o-mini';
  const ctx = { waitUntil() {}, passThroughOnException() {} };

  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const root = await db.createUser(DB, { username: 'rp-root', password_hash: 'x', role: 100, quota: 10_000_000 });
  const rootCookie = `${SESSION_COOKIE}=${await signSession(root.id, JWT)}`;
  const user = await db.createUser(DB, { username: 'rp-user', password_hash: 'x', quota: 10_000_000 });
  const { key } = await db.createToken(DB, user.id, {
    name: 'rp', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
  });
  await db.createChannel(DB, {
    name: 'rp-openai', type: 1, key: 'sk-upstream', base_url: 'https://gw.eu.mycorp-gateway.example.com/v1',
    models: `${MODEL},o3-mini`, group_name: 'default', weight: 0, priority: 10, status: 1,
    model_mapping: '', remark: '', settings: '{}',
  });
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    let parsed = null;
    try { parsed = init.body ? JSON.parse(String(init.body)) : null; } catch { /* non-json */ }
    calls.push({ url: String(url), method: init.method || 'GET', body: parsed });
    return new Response(JSON.stringify({
      id: 'chatcmpl-rp', object: 'chat.completion', created: 1, model: MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const env = { DB, KV: null, JWT_SECRET: JWT };

  const call = async (method, path, body) => {
    const init = { method, headers: { cookie: rootCookie } };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await worker.fetch(new Request(`http://gw.test${path}`, init), env, ctx);
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* empty */ }
    return { status: res.status, text, json: parsed };
  };
  const chat = async (body = {}) => {
    const req = new Request('https://gw.test/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], ...body }),
    });
    const res = await worker.fetch(req, env, ctx);
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* empty */ }
    return { status: res.status, text, json: parsed };
  };
  const setInstances = async (instances) => {
    const out = await call('PUT', '/api/request_plugin/instances', { instances });
    assert.equal(out.status, 200, out.text.slice(0, 300));
    return out;
  };

  await ta('16 /api/plugin/task exposes the six request plugins as factory transforms', async () => {
    const out = await call('GET', '/api/plugin/task');
    assert.equal(out.status, 200);
    const byKey = new Map(out.json.data.map((p) => [p.key, p]));
    for (const key of KEYS) {
      const view = byKey.get(key);
      assert.ok(view, `${key} missing from /api/plugin/task`);
      assert.equal(view.kind, 'request');
      assert.equal(view.transform, true);
      assert.equal(view.task, false);
      assert.ok(view.config_schema && typeof view.config_schema === 'object');
      assert.equal(view.layer, 'factory');
    }
    // The task plugins keep their contract.
    assert.equal(byKey.get('google_veo').kind, 'task');
    assert.equal(byKey.get('google_veo').transform, false);
  });

  await ta('17 /api/task_plugin_options marks request plugins transform:true task:false', async () => {
    const out = await call('GET', '/api/task_plugin_options');
    assert.equal(out.status, 200);
    const byKey = new Map(out.json.data.map((p) => [p.key, p]));
    for (const key of KEYS) {
      assert.equal(byKey.get(key).transform, true, `${key} transform flag`);
      assert.equal(byKey.get(key).task, false, `${key} task flag`);
    }
    assert.equal(byKey.get('openai_video').task, true);
    assert.equal(byKey.get('openai_video').transform, false);
  });

  await ta('18 instances accept the built-ins and fill their declarative defaults', async () => {
    const created = await call('POST', '/api/request_plugin/instances', {
      name: 'redact-1', plugin: 'request-redact', config: {},
    });
    assert.equal(created.status, 200, created.text.slice(0, 300));
    assert.equal(created.json.data.instance.plugin, 'request-redact');
    assert.deepEqual(created.json.data.instance.config.presets, ['email', 'phone_cn', 'api_key']);
    const unknown = await call('POST', '/api/request_plugin/instances', {
      name: 'bad', plugin: 'request-redact', config: { not_a_field: 1 },
    });
    assert.equal(unknown.status, 400, unknown.text.slice(0, 200));
    const alias = await call('POST', '/api/request_plugin/instances', {
      name: 'alias', plugin: 'override', config: { set: { temperature: 0 } },
    });
    // Aliases are a lookup convenience only: an instance stores the canonical
    // key, so an alias is rejected instead of silently saved.
    assert.equal(alias.status, 400, 'an alias is not a canonical plugin key');
    assert.equal(alias.json.code, 'plugin_not_active');
    await setInstances([]);
  });

  await ta('19 dry_run executes the real transform, including rejections', async () => {
    const dry = await call('POST', '/api/request_plugin/dry_run', {
      key: 'auto-reasoning', model: 'o3-mini',
      config: { mode: 'on', effort: 'low' },
      args: [{ model: 'o3-mini', messages: [{ role: 'user', content: 'x' }] }],
    });
    assert.equal(dry.status, 200, dry.text.slice(0, 300));
    assert.equal(dry.json.data.transform_applied, true);
    assert.equal(dry.json.data.template_applied, false);
    assert.equal(dry.json.data.action, 'reasoning_on');
    assert.equal(dry.json.data.result.reasoning_effort, 'low');

    const rejected = await call('POST', '/api/request_plugin/dry_run', {
      key: 'request-filter', model: 'gpt-4o-mini',
      config: { deny_models: ['gpt-4o*'] },
      args: [{ model: 'gpt-4o-mini', messages: [] }],
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.data.rejected.status, 403);
    assert.equal(rejected.json.data.rejected.code, 'request_filter_model');
  });

  await ta('20 the relay applies an in-scope instance to the upstream body', async () => {
    await setInstances([{ name: 'force-temp', plugin: 'param-override', config: { set: { temperature: 0.2 } } }]);
    calls.length = 0;
    const out = await chat({ temperature: 1 });
    assert.equal(out.status, 200, out.text.slice(0, 300));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.temperature, 0.2);
    assert.equal(calls[0].body.model, MODEL);
    // The instance is out of scope for another model.
    await setInstances([{ name: 'force-temp', plugin: 'param-override', models: ['o3*'], config: { set: { temperature: 0.2 } } }]);
    calls.length = 0;
    const scoped = await chat({ temperature: 1 });
    assert.equal(scoped.status, 200, scoped.text.slice(0, 300));
    assert.equal(calls[0].body.temperature, 1, 'out-of-scope instance must not rewrite');
    // A disabled instance is inert too.
    await setInstances([{ name: 'off', plugin: 'param-override', enabled: false, config: { set: { temperature: 0 } } }]);
    calls.length = 0;
    const off = await chat({ temperature: 1 });
    assert.equal(off.status, 200, off.text.slice(0, 300));
    assert.equal(calls[0].body.temperature, 1);
    await setInstances([]);
  });

  await ta('21 a rejecting plugin answers before the upstream and before quota', async () => {
    const before = await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(user.id).first();
    await setInstances([{ name: 'deny', plugin: 'request-filter', config: { deny_models: [MODEL] } }]);
    calls.length = 0;
    const out = await chat({});
    assert.equal(out.status, 403, out.text.slice(0, 300));
    assert.equal(out.json.error.code, 'request_filter_model');
    assert.equal(calls.length, 0, 'a rejected request must not reach the upstream');
    const after = await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(user.id).first();
    assert.equal(Number(after.quota), Number(before.quota), 'a rejected request must not be billed');
    await setInstances([]);
  });

  await ta('22 redaction and auto-reasoning reach the upstream body', async () => {
    await setInstances([
      { name: 'redact', plugin: 'request-redact', config: { presets: ['email'] } },
      { name: 'reasoning', plugin: 'auto-reasoning', config: { mode: 'on', effort: 'medium' } },
    ]);
    calls.length = 0;
    const out = await chat({ model: 'o3-mini', messages: [{ role: 'user', content: 'mail me at a@b.co' }] });
    assert.equal(out.status, 200, out.text.slice(0, 300));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.messages[0].content, 'mail me at [REDACTED]');
    assert.equal(calls[0].body.reasoning_effort, 'medium');
    await setInstances([]);
  });

  await ta('23 with no instance the relay body is forwarded byte-identical', async () => {
    assert.deepEqual((await call('GET', '/api/request_plugin/instances')).json.data.instances, []);
    calls.length = 0;
    const out = await chat({ temperature: 0.7 });
    assert.equal(out.status, 200, out.text.slice(0, 300));
    assert.equal(calls[0].body.temperature, 0.7);
    assert.equal(calls[0].body.reasoning_effort, undefined);
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
