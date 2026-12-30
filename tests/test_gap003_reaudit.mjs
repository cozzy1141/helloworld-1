// GAP-003 re-audit (2026-11-30): the seven host-protocol operations are not
// just declared in the registry — every one of them resolves to a registered
// plugin owner and to a concrete production route handler. Also pins the
// three behaviour suites into `test:unit` so the queue-audit finding cannot
// regress silently.
//
//   node tests/test_gap003_reaudit.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HOST_PROTOCOL_OPERATIONS, getTaskPlugin, getTaskProtocolOperation,
} from '../src/tasks/plugins.js';
import { matchTaskProtocolRoute } from '../src/tasks/routes_gap003.js';
import { RESPONSES_PROTOCOL, VIDEO_PROTOCOL } from '../src/tasks/protocols.js';
import { IMAGE_PLUGIN_KEY, IMAGE_TASK_PLUGIN } from '../src/tasks/image_plugin.js';
import { VEO_TASK_PLUGIN } from '../src/tasks/veo.js';
import { VIDEO_TASK_PLUGIN } from '../src/video/video.js';

const here = dirname(fileURLToPath(import.meta.url));
const text = (rel) => readFileSync(join(here, '..', rel), 'utf8');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e?.message || e}`); }
}

// Upstream QuantumNous/new-api @185e1e5
// pkg/jsplugin/routing.go::hostProtocols and
// router/task-plugin-protocol-router.go::taskPluginProtocolHandlers.
const EXPECTED = [
  ['openai_responses', 'create', ['POST'], '/v1/responses', 'responses_create', VEO_TASK_PLUGIN],
  ['openai_responses', 'retrieve', ['GET'], '/v1/responses/:response_id', 'responses_retrieve', VEO_TASK_PLUGIN],
  ['openai_image', 'generate', ['POST'], '/v1/images/generations', 'image_generate', IMAGE_TASK_PLUGIN],
  ['openai_image', 'edit', ['POST'], '/v1/images/edits', 'image_edit', IMAGE_TASK_PLUGIN],
  ['openai_video', 'create', ['POST'], '/v1/videos', 'video_create', VIDEO_TASK_PLUGIN],
  ['openai_video', 'retrieve', ['GET'], '/v1/videos/:task_id', 'video_retrieve', VIDEO_TASK_PLUGIN],
  ['openai_video', 'content', ['GET', 'HEAD'], '/v1/videos/:task_id/content', 'video_content', VIDEO_TASK_PLUGIN],
];

console.log('== GAP-003 host operations ==');

await t('all seven upstream operations are declared with their canonical wire shape', () => {
  assert.equal(Object.keys(HOST_PROTOCOL_OPERATIONS).length, 3);
  for (const [protocol, op, methods, path] of EXPECTED) {
    const spec = getTaskProtocolOperation(protocol, op);
    assert.ok(spec, `${protocol}.${op} missing`);
    assert.deepEqual([...spec.methods], methods, `${protocol}.${op} methods`);
    assert.equal(spec.path, path, `${protocol}.${op} path`);
  }
  assert.equal(getTaskProtocolOperation('openai_image', 'retrieve'), null);
});

await t('each declared operation resolves to its real plugin and route handler', () => {
  for (const [protocol, op, , path, kind, plugin] of EXPECTED) {
    const spec = getTaskProtocolOperation(protocol, op);
    assert.equal(spec.plugin, plugin.key, `${protocol}.${op} owner`);
    assert.equal(getTaskPlugin(protocol), plugin, `${protocol} plugin object`);
    const routePath = path.replace(/:[a-z_]+/g, 'x');
    assert.equal(matchTaskProtocolRoute(routePath)?.kind, kind, `${protocol}.${op} route`);
  }
  assert.equal(RESPONSES_PROTOCOL, 'openai_responses');
  assert.equal(VIDEO_PROTOCOL, 'openai_video');
  assert.equal(IMAGE_PLUGIN_KEY, 'openai_image');
});

await t('registry owners are derived from the declared operations (no stale TODO table)', () => {
  const src = text('src/tasks/plugins.js');
  assert.equal(/\bTODO\b/.test(src), false);
  assert.match(src, /PROTOCOL_OWNER[\s\S]*HOST_PROTOCOL_OPERATIONS/);
});

await t('worker entry dispatches the protocol router before the generic relay', () => {
  const src = text('src/index.js');
  assert.match(src, /import \{ routeTaskProtocolRequest \} from '\.\/tasks\/routes_gap003\.js'/);
  const hook = src.indexOf('await routeTaskProtocolRequest(request.clone(), env, ctx, { requestId })');
  assert.ok(hook > 0, 'protocol route hook missing');
  const generic = src.indexOf("path.startsWith('/v1/') || path.startsWith('/v1beta/')", hook);
  assert.ok(generic > hook, 'generic relay must come after the protocol router');
});

await t('GAP-003 behaviour suites are in the test:unit chain', () => {
  const script = JSON.parse(text('package.json')).scripts['test:unit'];
  for (const name of ['test_gap003_unit.mjs', 'test_gap003_module.mjs', 'test_gap003_e2e.mjs']) {
    assert.ok(script.includes(`node tests/${name}`), `${name} missing from test:unit`);
  }
});

console.log(`\nGAP-003 re-audit: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
