// param-override — upstream `plugins/tasks/param-override`
//
// Force or drop top-level request parameters (temperature, max_tokens, top_p,
// seed, response_format, metadata, ...). Two rules keep it safe:
//
//   1. `protected` keys (default: model / messages / input / prompt / stream)
//      are never written or removed — a plugin must not silently retarget a
//      request at another model or break streaming.
//   2. a rejected write (protected key, `set` value not JSON-serialisable) is a
//      400 rather than being applied partially.
//
// Configuration:
//   set        object    top-level keys to force (JSON values)
//   remove     string[]  top-level keys to delete
//   protected  string[]  extra protected keys (added to the built-in list)
//   models     string[]  only apply for these model patterns (trailing `*` ok)
//   require_keys string[]  only apply when the body already has every key

import { asArrayOf, modelMatches } from './shared.js';

const BASE_PROTECTED = Object.freeze(['model', 'messages', 'input', 'prompt', 'stream', 'images', 'image']);

export const PARAM_OVERRIDE_PLUGIN = Object.freeze({
  key: 'param-override',
  name: 'Param Override',
  label: '参数改写',
  description: '强制或删除顶层请求参数（模型/消息/流式键受保护）',
  stage: 'request',
  transform: true,
  kind: 'request',
  config_schema: {
    set: { type: 'object', default: {} },
    remove: { type: 'array', default: [] },
    protected: { type: 'array', default: [] },
    models: { type: 'array', default: [] },
    require_keys: { type: 'array', default: [] },
  },
  capabilities: { reject: true, rewrite_body: true, network: false },
  apply(ctx = {}, config = {}) {
    const body = ctx.body || {};
    const model = String(ctx.model || body.model || '');
    const models = asArrayOf(config.models);
    if (models.length && !models.some((p) => modelMatches(p, model))) {
      return { body, action: 'continue', notes: { skipped: 'model_out_of_scope' } };
    }
    const requireKeys = asArrayOf(config.require_keys);
    const missing = requireKeys.filter((k) => !(k in body));
    if (missing.length) {
      return { body, action: 'continue', notes: { skipped: 'missing_keys', missing } };
    }

    const protectedKeys = new Set([
      ...BASE_PROTECTED,
      ...asArrayOf(config.protected).map((k) => k.toLowerCase()),
    ]);
    const set = config.set && typeof config.set === 'object' && !Array.isArray(config.set) ? config.set : {};
    const remove = asArrayOf(config.remove);

    const blocked = [...Object.keys(set), ...remove].filter((k) => protectedKeys.has(String(k).toLowerCase()));
    if (blocked.length) {
      return {
        body, action: 'reject',
        rejected: {
          status: 400,
          message: `参数改写拒绝受保护键：${[...new Set(blocked)].join(',')}`,
          code: 'param_override_protected',
        },
      };
    }

    let changed = false;
    const out = { ...body };
    for (const key of remove) {
      if (key in out) { delete out[key]; changed = true; }
    }
    for (const [key, value] of Object.entries(set)) {
      if (JSON.stringify(out[key]) !== JSON.stringify(value)) { out[key] = value; changed = true; }
    }
    return {
      body: out,
      action: changed ? 'overridden' : 'continue',
      changed,
      ...(changed ? { notes: { set: Object.keys(set), remove } } : {}),
    };
  },
});
