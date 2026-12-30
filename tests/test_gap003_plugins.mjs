// GAP-003 registry coverage: the task-plugin protocol family that used to be
// a TODO in src/tasks/plugins.js. Offline only; no D1, network or wrangler.
//
//   node tests/test_gap003_plugins.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getTaskPlugin, taskPluginKeys, HOST_PROTOCOL_OPERATIONS, getTaskProtocolOperation,
} from '../src/tasks/plugins.js';
import { IMAGE_TASK_PLUGIN, IMAGE_PLUGIN_KEY } from '../src/tasks/image_plugin.js';
import { VEO_TASK_PLUGIN, VEO_PLUGIN_KEY } from '../src/tasks/veo.js';
import { VIDEO_TASK_PLUGIN, VIDEO_PLUGIN_KEY } from '../src/video/video.js';
import { RESPONSES_PROTOCOL, VIDEO_PROTOCOL } from '../src/tasks/protocols.js';
import { VENDOR_TASK_PLUGINS } from '../src/tasks/vendors/index.js';
import { matchTaskProtocolRoute } from '../src/tasks/routes_gap003.js';
import { pluginFor } from '../src/tasks/protocol_engine.js';

const here = dirname(fileURLToPath(import.meta.url));
let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass += 1; console.log(`  ok  - ${name}`); }
  catch (e) { fail += 1; console.log(`  NOT OK - ${name} :: ${e?.message || e}`); }
}

// Upstream @185e1e5 pkg/jsplugin/routing.go::hostProtocols and
// router/task-plugin-protocol-router.go::taskPluginProtocolHandlers.
const EXPECTED = {
  [RESPONSES_PROTOCOL]: {
    create: { methods: ['POST'], path: '/v1/responses', plugin: VEO_PLUGIN_KEY },
    retrieve: { methods: ['GET'], path: '/v1/responses/:response_id', plugin: VEO_PLUGIN_KEY },
  },
  [IMAGE_PLUGIN_KEY]: {
    generate: { methods: ['POST'], path: '/v1/images/generations', plugin: IMAGE_PLUGIN_KEY },
    edit: { methods: ['POST'], path: '/v1/images/edits', plugin: IMAGE_PLUGIN_KEY },
  },
  [VIDEO_PROTOCOL]: {
    create: { methods: ['POST'], path: '/v1/videos', plugin: VIDEO_PLUGIN_KEY },
    retrieve: { methods: ['GET'], path: '/v1/videos/:task_id', plugin: VIDEO_PLUGIN_KEY },
    content: { methods: ['GET', 'HEAD'], path: '/v1/videos/:task_id/content', plugin: VIDEO_PLUGIN_KEY },
  },
};

console.log('== host protocol operations ==');

await t('all upstream operations are registered with their methods, paths and owner', () => {
  assert.deepEqual(Object.keys(HOST_PROTOCOL_OPERATIONS).sort(), Object.keys(EXPECTED).sort());
  for (const [protocol, ops] of Object.entries(EXPECTED)) {
    assert.deepEqual(Object.keys(HOST_PROTOCOL_OPERATIONS[protocol]).sort(), Object.keys(ops).sort(), protocol);
    for (const [name, spec] of Object.entries(ops)) {
      const got = getTaskProtocolOperation(protocol, name);
      assert.ok(got, `${protocol}.${name}`);
      assert.deepEqual([...got.methods], spec.methods, `${protocol}.${name} methods`);
      assert.equal(got.path, spec.path, `${protocol}.${name} path`);
      assert.equal(got.plugin, spec.plugin, `${protocol}.${name} owner`);
      assert.equal(getTaskPlugin(got.plugin), {
        [VEO_PLUGIN_KEY]: VEO_TASK_PLUGIN,
        [IMAGE_PLUGIN_KEY]: IMAGE_TASK_PLUGIN,
        [VIDEO_PLUGIN_KEY]: VIDEO_TASK_PLUGIN,
      }[spec.plugin], `owner ${spec.plugin} must be a registered plugin`);
    }
  }
  assert.equal(getTaskProtocolOperation('openai_responses', 'unknown'), null);
  assert.equal(getTaskProtocolOperation('nope', 'create'), null);
});

await t('all seven operations have a concrete production route', () => {
  const kinds = new Map([
    ['openai_responses.create', 'responses_create'],
    ['openai_responses.retrieve', 'responses_retrieve'],
    ['openai_image.generate', 'image_generate'],
    ['openai_image.edit', 'image_edit'],
    ['openai_video.create', 'video_create'],
    ['openai_video.retrieve', 'video_retrieve'],
    ['openai_video.content', 'video_content'],
  ]);
  for (const [protocol, ops] of Object.entries(HOST_PROTOCOL_OPERATIONS)) {
    for (const [name, spec] of Object.entries(ops)) {
      const path = spec.path.replace(/:[a-z_]+/g, 'x');
      assert.equal(matchTaskProtocolRoute(path)?.kind, kinds.get(`${protocol}.${name}`), `${protocol}.${name} -> ${path}`);
    }
  }
});

await t('responses modes follow the Google plugin declaration', () => {
  assert.deepEqual([...getTaskProtocolOperation(RESPONSES_PROTOCOL, 'create').modes], ['stream', 'sync', 'background']);
  assert.equal(VEO_TASK_PLUGIN.capabilities.responses, true);
  assert.equal(VEO_TASK_PLUGIN.key, VEO_PLUGIN_KEY);
});

console.log('== plugin keys and protocol owners ==');

await t('image / responses / video resolve to their real plugin objects', () => {
  assert.equal(getTaskPlugin(IMAGE_PLUGIN_KEY), IMAGE_TASK_PLUGIN);
  assert.equal(getTaskPlugin(RESPONSES_PROTOCOL), VEO_TASK_PLUGIN);
  assert.equal(getTaskPlugin(VIDEO_PROTOCOL), VIDEO_TASK_PLUGIN);
  assert.equal(getTaskPlugin(VEO_PLUGIN_KEY), VEO_TASK_PLUGIN);
  assert.equal(getTaskPlugin('image'), IMAGE_TASK_PLUGIN);
  assert.equal(getTaskPlugin('google'), VEO_TASK_PLUGIN);
  assert.equal(getTaskPlugin('OPENAI_RESPONSES'), VEO_TASK_PLUGIN);
  assert.equal(getTaskPlugin(''), null);
  assert.equal(getTaskPlugin('unknown'), null);
  assert.deepEqual(taskPluginKeys(), [
    VIDEO_PLUGIN_KEY, IMAGE_PLUGIN_KEY, VEO_PLUGIN_KEY,
    ...VENDOR_TASK_PLUGINS.map((plugin) => plugin.key),
  ]);
});

await t('engine pluginFor agrees with the protocol owners', () => {
  assert.equal(pluginFor(IMAGE_PLUGIN_KEY), IMAGE_TASK_PLUGIN);
  assert.equal(pluginFor(RESPONSES_PROTOCOL), VEO_TASK_PLUGIN);
  assert.equal(pluginFor(VIDEO_PROTOCOL), VIDEO_TASK_PLUGIN);
  assert.equal(pluginFor('google'), VEO_TASK_PLUGIN);
});

await t('image plugin exposes both formerly-TODO actions', () => {
  assert.deepEqual([...IMAGE_TASK_PLUGIN.actions], ['generate', 'edit']);
  assert.equal(IMAGE_TASK_PLUGIN.key, IMAGE_PLUGIN_KEY);
  for (const fn of ['normalize', 'plan', 'buildSubmit', 'parseSubmit', 'localArtifacts']) {
    assert.equal(typeof IMAGE_TASK_PLUGIN[fn], 'function', `IMAGE_TASK_PLUGIN.${fn}`);
  }
});

await t('plugins.js no longer declares image/responses as a TODO', () => {
  const src = readFileSync(join(here, '..', 'src', 'tasks', 'plugins.js'), 'utf8');
  assert.equal(/\bTODO\b/.test(src), false);
  assert.match(src, /HOST_PROTOCOL_OPERATIONS/);
});

console.log(`\nGAP-003 plugins: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
