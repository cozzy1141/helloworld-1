// tool_proxy.js — /v1/alpha/search and DeepSeek /v1/tools/* helpers.
//
// Upstream relays these raw JSON bodies to the selected channel and bills a
// request/tool price rather than tokens (relay/alpha_search_handler.go,
// relay/deepseek_tools_handler.go). This Worker has no dedicated tool price
// setting yet, so the quota helper uses the model's configured per-call price
// when present and otherwise falls back to a prompt-token estimate.

import * as pricing from './model_pricing.js';
import { QUOTA_PER_DOLLAR } from './lib.js';

export const TOOL_PROXY_PATHS = Object.freeze([
  '/v1/alpha/search',
  '/v1/tools/search',
  '/v1/tools/fetch',
]);

export function parseToolProxyPath(pathname) {
  const path = String(pathname || '');
  return TOOL_PROXY_PATHS.includes(path) ? path : null;
}

export function toolProxyQuota({ model, body, groupRatio = 1, cfg } = {}) {
  const promptTokens = Math.max(1, Math.ceil(JSON.stringify(body ?? {}).length / 4));
  const p = pricing.resolveModelPricing(model, cfg);
  if (p.use_price && Number(p.model_price) > 0) {
    return {
      quota: Math.max(0, Math.round(Number(p.model_price) * QUOTA_PER_DOLLAR * Number(groupRatio || 1))),
      promptTokens,
      fixed: true,
    };
  }
  const settled = pricing.computeQuota({
    model,
    usage: { prompt_tokens: promptTokens },
    groupRatio,
    cfg,
  });
  return { quota: settled.quota, promptTokens, fixed: false };
}
