// newapi · built-in request plugins (gap report row #35)
//
// The frontend/backend gap report (reports/newapi-gap-frontend-backend-20261214.md
// §6, row #35) lists six request-transform plugins that upstream ships under
// `plugins/tasks/` and this Workers edition was missing:
//
//   request-filter      model / group / keyword / size gate on the request
//   request-redact      redact PII and secrets from prompt text
//   param-override      force or drop request parameters
//   content-moderation  block or redact disallowed content (local lists)
//   image-compress      image input policy (Workers cannot transcode)
//   auto-reasoning      reasoning switch / effort for reasoning models
//
// Each module is a plain descriptor, not a Goja bundle: Workers have no
// evaluator and no image codec, so the semantics are declarative where the
// runtime cannot do more (see each `capabilities` block). The chain runner in
// ./chain.js selects instances and applies them in order; the plugin registry
// (src/plugin_registry_gap008.js) lists these keys as factory plugins so
// `/api/plugin/task`, `/api/task_plugin_options`, request_plugin instance
// validation and `/api/request_plugin/dry_run` all see them.
//
// No network, no credentials, no billing side effects: a plugin only rewrites
// the already-parsed JSON body or rejects the request before the upstream call.

import { REQUEST_FILTER_PLUGIN } from './request_filter.js';
import { REQUEST_REDACT_PLUGIN } from './request_redact.js';
import { PARAM_OVERRIDE_PLUGIN } from './param_override.js';
import { CONTENT_MODERATION_PLUGIN } from './content_moderation.js';
import { IMAGE_COMPRESS_PLUGIN } from './image_compress.js';
import { AUTO_REASONING_PLUGIN } from './auto_reasoning.js';

export const BUILTIN_REQUEST_PLUGINS = Object.freeze([
  REQUEST_FILTER_PLUGIN,
  REQUEST_REDACT_PLUGIN,
  PARAM_OVERRIDE_PLUGIN,
  CONTENT_MODERATION_PLUGIN,
  IMAGE_COMPRESS_PLUGIN,
  AUTO_REASONING_PLUGIN,
]);

export { REQUEST_FILTER_PLUGIN, REQUEST_REDACT_PLUGIN, PARAM_OVERRIDE_PLUGIN,
  CONTENT_MODERATION_PLUGIN, IMAGE_COMPRESS_PLUGIN, AUTO_REASONING_PLUGIN };

// Upstream keys are the directory names; the short aliases exist only on the
// submit/lookup path and never change what an instance stores.
export const REQUEST_PLUGIN_ALIASES = Object.freeze({
  filter: 'request-filter',
  request_filter: 'request-filter',
  redact: 'request-redact',
  request_redact: 'request-redact',
  'param-override': 'param-override',
  param_override: 'param-override',
  override: 'param-override',
  moderation: 'content-moderation',
  content_moderation: 'content-moderation',
  'image-compress': 'image-compress',
  image_compress: 'image-compress',
  'auto-reasoning': 'auto-reasoning',
  auto_reasoning: 'auto-reasoning',
});

const BY_KEY = new Map(BUILTIN_REQUEST_PLUGINS.map((p) => [p.key, p]));

export function getRequestPlugin(key) {
  const name = String(key || '').trim().toLowerCase();
  if (!name) return null;
  return BY_KEY.get(name) || BY_KEY.get(REQUEST_PLUGIN_ALIASES[name]) || null;
}

export function requestPluginKeys() {
  return [...BY_KEY.keys()];
}

export function isRequestPlugin(key) {
  return !!getRequestPlugin(key);
}

/**
 * Operator-facing table: what each plugin rewrites, which config keys exist and
 * which parts the Workers runtime cannot perform. Kept next to the plugins so
 * the gap-report evidence and the admin close-up come from one source.
 */
export const REQUEST_PLUGIN_CATALOG = Object.freeze([
  {
    key: 'request-filter', label: '请求过滤 request-filter',
    rewrites: '拒绝：模型/分组/关键词/提示长度',
    capabilities: { reject: true, rewrite_body: false, network: false },
  },
  {
    key: 'request-redact', label: '敏感信息脱敏 request-redact',
    rewrites: '提示文本中的邮箱/手机号/身份证/密钥/IP 替换',
    capabilities: { reject: false, rewrite_body: true, network: false },
  },
  {
    key: 'param-override', label: '参数改写 param-override',
    rewrites: '顶层请求参数 set / remove（受保护键除外）',
    capabilities: { reject: true, rewrite_body: true, network: false },
  },
  {
    key: 'content-moderation', label: '内容审核 content-moderation',
    rewrites: '本地词表命中后拒绝或脱敏（不调用外部审核 API）',
    capabilities: { reject: true, rewrite_body: true, network: false, upstream_api: false },
  },
  {
    key: 'image-compress', label: '图片压缩策略 image-compress',
    rewrites: '图片输入策略：超限拒绝、detail 覆盖（Workers 无法转码）',
    capabilities: { reject: true, rewrite_body: true, network: false, transcode: false },
  },
  {
    key: 'auto-reasoning', label: '自动推理开关 auto-reasoning',
    rewrites: '推理模型的 reasoning_effort / thinking 参数',
    capabilities: { reject: false, rewrite_body: true, network: false },
  },
]);

export function requestPluginCatalog() {
  return REQUEST_PLUGIN_CATALOG;
}

export * from './chain.js';
