// request-filter — upstream `plugins/tasks/request-filter`
//
// Gate a request before it reaches the upstream: model allow/deny lists, group
// denial, prompt keyword denial and a prompt-length ceiling. The plugin never
// rewrites the body; it either continues or rejects.
//
// Configuration (all optional; empty config rejects nothing):
//   allow_models   string[]  if non-empty, the model must match one entry
//   deny_models    string[]  model patterns rejected outright
//   deny_groups    string[]  request groups rejected outright
//   deny_keywords  string[]  substrings rejected when found in prompt text
//   allow_keywords string[]  when non-empty, prompt text must contain one
//   max_prompt_chars number  reject when the total prompt text exceeds this
//   status         number    rejection status (default 403)
//   message        string    rejection message
//
// Model entries accept a trailing `*` wildcard, matching the channel model-list
// convention already used by token model limits.

import { asArrayOf, reject, modelMatches, collectTexts } from './shared.js';

const DEFAULT_MESSAGE = '请求被内置 request-filter 规则拒绝';

export const REQUEST_FILTER_PLUGIN = Object.freeze({
  key: 'request-filter',
  name: 'Request Filter',
  label: '请求过滤',
  description: '按模型/分组/关键词/提示长度拦截请求',
  stage: 'request',
  transform: true,
  kind: 'request',
  config_schema: {
    allow_models: { type: 'array', default: [] },
    deny_models: { type: 'array', default: [] },
    deny_groups: { type: 'array', default: [] },
    deny_keywords: { type: 'array', default: [] },
    allow_keywords: { type: 'array', default: [] },
    max_prompt_chars: { type: 'number' },
    status: { type: 'number', default: 403 },
    message: { type: 'string' },
  },
  capabilities: { reject: true, rewrite_body: false, network: false },
  apply(ctx = {}, config = {}) {
    const body = ctx.body || {};
    const model = String(ctx.model || body.model || '');
    const group = String(ctx.group || '');
    const denyModels = asArrayOf(config.deny_models);
    const allowModels = asArrayOf(config.allow_models);
    const denyGroups = asArrayOf(config.deny_groups);
    const status = Number.isFinite(Number(config.status)) ? Number(config.status) : 403;
    const message = String(config.message || DEFAULT_MESSAGE);

    if (denyGroups.includes(group)) {
      return { body, action: 'reject', rejected: reject(status, `${message}：分组 ${group}`, 'request_filter_group') };
    }
    if (denyModels.some((p) => modelMatches(p, model))) {
      return { body, action: 'reject', rejected: reject(status, `${message}：模型 ${model}`, 'request_filter_model') };
    }
    if (allowModels.length && !allowModels.some((p) => modelMatches(p, model))) {
      return { body, action: 'reject', rejected: reject(status, `${message}：模型 ${model} 不在白名单`, 'request_filter_model') };
    }

    const texts = collectTexts(body);
    const denyKeywords = asArrayOf(config.deny_keywords).map((k) => k.toLowerCase());
    if (denyKeywords.length) {
      const haystack = texts.join('\n').toLowerCase();
      const hit = denyKeywords.find((k) => haystack.includes(k));
      if (hit) {
        return { body, action: 'reject', rejected: reject(status, `${message}：命中关键词`, 'request_filter_keyword') };
      }
    }
    const allowKeywords = asArrayOf(config.allow_keywords).map((k) => k.toLowerCase());
    if (allowKeywords.length) {
      const haystack = texts.join('\n').toLowerCase();
      if (!allowKeywords.some((k) => haystack.includes(k))) {
        return { body, action: 'reject', rejected: reject(status, `${message}：未命中白名单关键词`, 'request_filter_keyword') };
      }
    }
    const maxChars = Number(config.max_prompt_chars);
    if (Number.isFinite(maxChars) && maxChars >= 0) {
      const total = texts.reduce((n, t) => n + t.length, 0);
      if (total > maxChars) {
        return {
          body, action: 'reject',
          rejected: reject(status, `${message}：提示长度 ${total} 超过上限 ${maxChars}`, 'request_filter_length'),
        };
      }
    }
    return { body, action: 'continue' };
  },
});
