// newapi · task plugin registry (iteration D + GAP-003)
//
// POST /v1/tasks/{key} resolves `{key}` here. A plugin is a plain object (see
// VIDEO_TASK_PLUGIN in src/video/video.js for the contract); the engine in
// service.js owns channel selection, billing, persistence, polling and refunds,
// so a plugin only describes one modality's wire format and price.
//
// The host protocol table mirrors upstream new-api @185e1e5
// (pkg/jsplugin/routing.go::hostProtocols and
// router/task-plugin-protocol-router.go):
//
//   openai_responses.create    POST   /v1/responses
//   openai_responses.retrieve  GET    /v1/responses/:response_id
//   openai_image.generate      POST   /v1/images/generations
//   openai_image.edit          POST   /v1/images/edits
//   openai_video.create        POST   /v1/videos
//   openai_video.retrieve      GET    /v1/videos/:task_id
//   openai_video.content       GET|HEAD /v1/videos/:task_id/content
//
// Upstream registers these operations for every plugin that declares the
// protocol; a request whose model is not claimed falls back to the ordinary
// relay. Here the bundled owner of `openai_responses` is the Google Veo plugin
// (plugins/tasks/google/plugin.js declares `protocols: [openai_responses,
// openai_video]`); `openai_image` is owned by IMAGE_TASK_PLUGIN, and
// `openai_video` by VIDEO_TASK_PLUGIN (Veo claims Veo models on the same host
// paths). An unknown key is still answered with 404 rather than silently
// mapped to another modality.

import { VIDEO_TASK_PLUGIN, VIDEO_PLUGIN_KEY } from '../video/video.js';
import { IMAGE_TASK_PLUGIN, IMAGE_PLUGIN_KEY } from './image_plugin.js';
import { VEO_TASK_PLUGIN, VEO_PLUGIN_KEY } from './veo.js';
import { RESPONSES_PROTOCOL, VIDEO_PROTOCOL } from './protocols.js';
import { VENDOR_TASK_PLUGINS, VENDOR_ALIASES } from './vendors/index.js';

// GAP-033: the eight vendor plugins (alibaba / doubao / hailuo / jimeng /
// kling / sunoapi / vidu / xai) register here next to the original three.
export { TASK_PLUGIN_CATALOG, taskPluginCatalog } from './vendors/index.js';

const PLUGINS = new Map([
  [VIDEO_PLUGIN_KEY, VIDEO_TASK_PLUGIN],
  [IMAGE_PLUGIN_KEY, IMAGE_TASK_PLUGIN],
  [VEO_PLUGIN_KEY, VEO_TASK_PLUGIN],
  ...VENDOR_TASK_PLUGINS.map((plugin) => [plugin.key, plugin]),
]);

// Friendly aliases accepted on the submit path only; rows always store the
// canonical plugin key.
const ALIASES = Object.freeze({
  video: VIDEO_PLUGIN_KEY,
  'openai-video': VIDEO_PLUGIN_KEY,
  image: IMAGE_PLUGIN_KEY,
  'openai-image': IMAGE_PLUGIN_KEY,
  veo: VEO_PLUGIN_KEY,
  google: VEO_PLUGIN_KEY,
  'google-veo': VEO_PLUGIN_KEY,
  ...VENDOR_ALIASES,
});

// Upstream HostProtocols(): one frozen table, used by both the router and the
// tests. `plugin` is the bundled owner; `methods`/`path` must match the host
// protocol operation registered by router/task-plugin-protocol-router.go.
export const HOST_PROTOCOL_OPERATIONS = Object.freeze({
  [RESPONSES_PROTOCOL]: Object.freeze({
    create: Object.freeze({
      methods: Object.freeze(['POST']), path: '/v1/responses', plugin: VEO_PLUGIN_KEY,
      modes: Object.freeze(['stream', 'sync', 'background']),
    }),
    retrieve: Object.freeze({
      methods: Object.freeze(['GET']), path: '/v1/responses/:response_id', plugin: VEO_PLUGIN_KEY,
    }),
  }),
  [IMAGE_PLUGIN_KEY]: Object.freeze({
    generate: Object.freeze({ methods: Object.freeze(['POST']), path: '/v1/images/generations', plugin: IMAGE_PLUGIN_KEY }),
    edit: Object.freeze({ methods: Object.freeze(['POST']), path: '/v1/images/edits', plugin: IMAGE_PLUGIN_KEY }),
  }),
  [VIDEO_PROTOCOL]: Object.freeze({
    create: Object.freeze({ methods: Object.freeze(['POST']), path: '/v1/videos', plugin: VIDEO_PLUGIN_KEY }),
    retrieve: Object.freeze({ methods: Object.freeze(['GET']), path: '/v1/videos/:task_id', plugin: VIDEO_PLUGIN_KEY }),
    content: Object.freeze({ methods: Object.freeze(['GET', 'HEAD']), path: '/v1/videos/:task_id/content', plugin: VIDEO_PLUGIN_KEY }),
  }),
});

// A protocol name is not a plugin key, but upstream resolves every host
// operation to the plugin that declared it. Derive this index from the single
// operation table so `openai_image` / `openai_responses` cannot drift back to
// the old unimplemented state where a route exists but no owner is reachable.
const PROTOCOL_OWNER = Object.freeze(Object.fromEntries(
  Object.entries(HOST_PROTOCOL_OPERATIONS).map(([protocol, operations]) => [
    protocol, Object.values(operations)[0].plugin,
  ]),
));

export function getTaskProtocolOperation(protocol, operation) {
  const p = String(protocol || '').trim().toLowerCase();
  const o = String(operation || '').trim().toLowerCase();
  return HOST_PROTOCOL_OPERATIONS[p]?.[o] || null;
}

export function getTaskPlugin(key) {
  const name = String(key || '').trim().toLowerCase();
  if (!name) return null;
  const canonical = ALIASES[name] || PROTOCOL_OWNER[name] || name;
  return PLUGINS.get(name) || PLUGINS.get(canonical) || null;
}

export function taskPluginKeys() {
  return [...PLUGINS.keys()];
}
