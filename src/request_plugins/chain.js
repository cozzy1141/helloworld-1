// request_plugins/chain.js — built-in request-transform plugin chain.
//
// Upstream executes request plugins (Goja bundles under `plugins/tasks/`) in a
// per-channel / global instance list before the relay builds the upstream body.
// Workers cannot run Goja, so every built-in plugin here is a plain module with
// a synchronous pure `apply()`; this file owns the shared chain semantics
// (instance selection, ordering, rejection, step records).
//
// Shape of a built-in request plugin (see ./index.js):
//   key            canonical plugin key, identical to the upstream directory
//   name/label     operator facing
//   stage          'request' (upstream pluginkit stage for these six)
//   transform      true — marks request-transform capability; the plugin
//                  registry uses it to accept request_plugin instances
//   config_schema  declarative schema validated by validateInstanceConfig()
//   apply(ctx, cfg) -> { body, action, rejected?, changed?, notes? }
//
// `ctx` is the request view a relay handler already has:
//   { body, model, group, path }  (body is a plain JSON object, never mutated)
// Nothing in this file performs I/O: no network, no D1, no clock.

import { asArrayOf, clone, isObj, modelMatches } from './shared.js';

export { clone, modelMatches } from './shared.js';

/** Does this instance apply to the request? Mirrors upstream scope matching. */
export function instanceMatches(instance, { model = '', group = '' } = {}) {
  if (!isObj(instance) || instance.enabled === false) return false;
  const groups = asArrayOf(instance.groups);
  if (groups.length && !groups.includes(String(group))) return false;
  const models = asArrayOf(instance.models);
  if (models.length && !models.some((m) => modelMatches(m, model))) return false;
  return true;
}

/**
 * Run every enabled, in-scope instance in declaration order.
 *
 * Returns `{ body, steps, rejected }`. `rejected` is null on success, else
 * `{ status, message, code, instance, plugin }` for the handler to render.
 * The input body is never mutated: each plugin gets its own clone.
 */
export function applyRequestPluginChain(request = {}, instances = [], { plugins = [] } = {}) {
  const byKey = new Map((Array.isArray(plugins) ? plugins : []).map((p) => [p.key, p]));
  let body = clone(request.body);
  const steps = [];
  for (const instance of Array.isArray(instances) ? instances : []) {
    if (!instanceMatches(instance, request)) continue;
    const plugin = byKey.get(String(instance.plugin || ''));
    if (!plugin) {
      steps.push({
        instance: String(instance.id || ''), plugin: String(instance.plugin || ''),
        stage: 'request', action: 'skipped', reason: 'plugin_not_installed',
      });
      continue;
    }
    const out = plugin.apply({ ...request, body }, instance.config || {}) || {};
    const step = {
      instance: String(instance.id || ''), plugin: plugin.key, stage: 'request',
      action: String(out.action || 'continue'),
      ...(out.changed ? { changed: true } : {}),
      ...(out.notes ? { notes: out.notes } : {}),
    };
    if (out.rejected) {
      step.rejected = { ...out.rejected, instance: step.instance, plugin: plugin.key };
      steps.push(step);
      return { body, steps, rejected: step.rejected };
    }
    steps.push(step);
    if (out.body !== undefined && out.body !== null) body = out.body;
  }
  return { body, steps, rejected: null };
}
