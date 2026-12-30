// auto-reasoning — upstream `plugins/tasks/auto-reasoning`
//
// Turn reasoning on or off per request, so a client that does not know whether
// a model is a reasoning model still gets the expected behaviour:
//
//   mode = 'on'    add reasoning parameters to matching models
//   mode = 'off'   strip reasoning parameters from matching models
//   mode = 'auto'  default: add them only when the client asked for none
//
// Two wire shapes are covered, both before any protocol conversion:
//   OpenAI  `reasoning_effort` ('low' | 'medium' | 'high') and, when
//           `budget_tokens` is configured, `reasoning.max_tokens`;
//   Anthropic `/v1/messages` `thinking: { type: 'enabled', budget_tokens }`.
//
// Configuration:
//   mode          'on' | 'off' | 'auto'          default 'auto'
//   effort        'low' | 'medium' | 'high' | 'minimal' | 'none'  default 'medium'
//   budget_tokens number                        optional reasoning budget
//   models        string[]  patterns (trailing `*`) considered reasoning models;
//                 defaults cover the o-series / gpt-5 / *reasoner* / *thinking*
//   effort_key    string    override the OpenAI key (default 'reasoning_effort')
//
// The default model patterns are deliberately narrow: a wrong guess on a
// non-reasoning model would buy a 400 from the upstream.

import { asArrayOf, modelMatches } from './shared.js';

const DEFAULT_MODELS = Object.freeze([
  'o1*', 'o3*', 'o4*', 'gpt-5*', '*reasoner*', '*-thinking', '*thinking*', 'deepseek-r1*',
]);

function isAnthropicBody(body) {
  // /v1/messages carries `max_tokens` + a non-chat key; `thinking` is only valid
  // there. Detect the wire by the keys the handler already forwarded.
  return isObj(body) && ('anthropic_version' in body || (typeof body.system !== 'undefined' && 'messages' in body));
}

function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

export const AUTO_REASONING_PLUGIN = Object.freeze({
  key: 'auto-reasoning',
  name: 'Auto Reasoning',
  label: '自动推理开关',
  description: '按模型能力自动开关 reasoning_effort / thinking 参数',
  stage: 'request',
  transform: true,
  kind: 'request',
  config_schema: {
    mode: { type: 'string', default: 'auto', enum: ['on', 'off', 'auto'] },
    effort: { type: 'string', default: 'medium', enum: ['minimal', 'low', 'medium', 'high', 'none'] },
    budget_tokens: { type: 'number' },
    models: { type: 'array', default: [] },
    effort_key: { type: 'string', default: 'reasoning_effort' },
  },
  capabilities: { reject: false, rewrite_body: true, network: false },
  apply(ctx = {}, config = {}) {
    const body = ctx.body || {};
    const model = String(ctx.model || body.model || '');
    const patterns = asArrayOf(config.models);
    const targets = patterns.length ? patterns : [...DEFAULT_MODELS];
    if (!targets.some((p) => modelMatches(p, model))) {
      return { body, action: 'continue', notes: { skipped: 'not_a_reasoning_model' } };
    }

    const mode = String(config.mode || 'auto');
    const effortKey = String(config.effort_key || 'reasoning_effort');
    const anthropic = isAnthropicBody(body);
    const budget = Number(config.budget_tokens);
    const out = { ...body };
    const present = anthropic ? isObj(out.thinking) : (effortKey in out || isObj(out.reasoning));

    if (mode === 'off') {
      if (!present) return { body, action: 'continue', notes: { already_off: true } };
      if (anthropic) delete out.thinking;
      delete out[effortKey];
      if (isObj(out.reasoning)) {
        const rest = { ...out.reasoning };
        delete rest.max_tokens;
        delete rest.effort;
        if (Object.keys(rest).length) out.reasoning = rest; else delete out.reasoning;
      }
      return { body: out, action: 'reasoning_off', changed: true };
    }

    const effort = String(config.effort || 'medium');
    if (anthropic) {
      if (mode === 'auto' && present) return { body, action: 'continue', notes: { kept_client_setting: true } };
      if (effort === 'none') {
        if (!present) return { body, action: 'continue' };
        delete out.thinking;
        return { body: out, action: 'reasoning_off', changed: true };
      }
      const tokens = Number.isFinite(budget) && budget > 0 ? budget : 1024;
      // Anthropic requires budget_tokens < max_tokens.
      const maxTokens = Number(out.max_tokens);
      const usable = Number.isFinite(maxTokens) && maxTokens > 1024 ? Math.min(tokens, maxTokens - 1) : tokens;
      out.thinking = { type: 'enabled', budget_tokens: Math.max(1024, usable) };
      return { body: out, action: 'reasoning_on', changed: true, notes: { thinking: 'enabled' } };
    }

    if (mode === 'auto' && present && !isObj(out.reasoning)) {
      return { body, action: 'continue', notes: { kept_client_setting: true } };
    }
    if (effort === 'none') {
      if (!present) return { body, action: 'continue' };
      delete out[effortKey];
      delete out.reasoning;
      return { body: out, action: 'reasoning_off', changed: true };
    }
    out[effortKey] = effort;
    if (Number.isFinite(budget) && budget > 0) {
      out.reasoning = { ...(isObj(out.reasoning) ? out.reasoning : {}), max_tokens: Math.floor(budget) };
    }
    return {
      body: out, action: 'reasoning_on', changed: true,
      notes: { [effortKey]: effort, ...(Number.isFinite(budget) && budget > 0 ? { max_tokens: Math.floor(budget) } : {}) },
    };
  },
});
