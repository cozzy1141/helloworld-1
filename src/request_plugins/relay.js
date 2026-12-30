// request_plugins/relay.js — request-stage application on the relay path.
//
// The six built-in request plugins (gap report row #35) are useful only if an
// enabled instance actually rewrites traffic, so every JSON relay entry point
// calls `applyRelayRequestPlugins()` once, right after the body is parsed and
// before channel selection / quota reservation:
//
//   * no instance configured  -> identity, zero behaviour change (a single
//     indexed `options` point read, the same shape the pricing load already
//     does per request);
//   * instance out of scope   -> skipped step, body untouched;
//   * plugin rejects          -> the caller renders its protocol error and
//     never reserves quota or calls the upstream;
//   * plugin rewrites         -> the transformed body is what gets billed and
//     forwarded, so reservation/estimate and upstream agree.
//
// `loadInstances` is injected instead of imported: this module must not create
// an ESM cycle (plugin_management -> plugin_registry -> request_plugins).

import { applyRequestPluginChain } from './chain.js';
import { BUILTIN_REQUEST_PLUGINS } from './index.js';

function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

export async function applyRelayRequestPlugins({
  DB, loadInstances, request = {}, logger = null,
} = {}) {
  const body = request.body;
  // Only plain JSON objects are transformed: an array or primitive body has no
  // parameter/text slots the plugins understand, and rewriting it would be
  // guesswork.
  if (!isObj(body)) return { body, steps: [], rejected: null, applied: 0 };
  let instances = [];
  try {
    instances = typeof loadInstances === 'function' ? await loadInstances(DB) : [];
  } catch (e) {
    const message = String(e?.message || e);
    // A deployment that never created the options table has no instances; that
    // is not a reason to fail every relay. Corrupt stored instances are: a
    // filter/moderation host that cannot read its own policy must fail closed.
    if (/no such table|no such column/i.test(message)) {
      return { body, steps: [], rejected: null, applied: 0, warning: 'request_plugin_store_absent' };
    }
    if (logger) logger('[request-plugins] instance load failed', message);
    return {
      body, steps: [], applied: 0,
      rejected: {
        status: 500,
        message: `请求插件配置读取失败（fail-closed）：${message}`,
        code: 'request_plugin_host_error',
      },
    };
  }
  if (!instances.length) return { body, steps: [], rejected: null, applied: 0 };
  const out = applyRequestPluginChain(request, instances, { plugins: BUILTIN_REQUEST_PLUGINS });
  return {
    ...out,
    applied: out.steps.filter((s) => s.action !== 'skipped' && s.action !== 'continue').length,
  };
}
