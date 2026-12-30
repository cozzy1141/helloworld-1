// model_endpoint.js — pure helpers for GET /v1/models and /v1/models/{model}.
//
// Upstream references:
//   controller/model.go ListModels / RetrieveModel
//   relaykit/dto/pricing.go OpenAIModels / AnthropicModel
//
// Wire shapes:
//   OpenAI:    {id, object:"model", created:1626777600, owned_by:"<vendor>"}
//   Anthropic: {id, created_at:"2021-07-20T08:00:00Z", display_name:id, type:"model"}
//   Missing:   HTTP 200 {error:{message,type:"invalid_request_error",param:"model",
//                                  code:"model_not_found"}}
//
// `created` is the same fixed timestamp upstream uses for every catalogue model.

import { PRICING, VENDORS } from './catalog.js';

export const MODEL_CREATED = 1626777600;
export const MODEL_CREATED_ISO = '2021-07-20T08:00:00Z';
export const MAX_MODEL_ID_LENGTH = 200;

// Parse the single-model path. Returns null for anything that is not exactly
// `/v1/models/<one segment>` so the list route and fallbacks keep working.
export function parseModelId(pathname) {
  const path = String(pathname || '');
  if (!path.startsWith('/v1/models/')) return null;
  let raw = path.slice('/v1/models/'.length);
  if (!raw || raw.endsWith('/') || raw.includes('/')) return null;
  try { raw = decodeURIComponent(raw); } catch { return null; }
  // A percent-encoded slash belongs to a model id (e.g. `org%2Fmodel`), so it
  // is accepted after decoding; a literal extra path segment was rejected above.
  if (!raw) return null;
  if (raw.length > MAX_MODEL_ID_LENGTH) return null;
  if (/[\u0000-\u001f\u007f\s]/.test(raw)) return null;
  return raw;
}

export function modelOwner(modelName) {
  const hit = PRICING.find((p) => p.model_name === modelName);
  if (!hit) return 'newapi';
  const vendor = VENDORS.find((v) => v.id === hit.vendor_id);
  return vendor?.name || 'newapi';
}

export function buildModelObject(modelName) {
  return {
    id: modelName,
    object: 'model',
    created: MODEL_CREATED,
    owned_by: modelOwner(modelName),
  };
}

export function buildAnthropicModelObject(modelName) {
  return {
    id: modelName,
    created_at: MODEL_CREATED_ISO,
    display_name: modelName,
    type: 'model',
  };
}

// Upstream returns HTTP 200 (not 404) so OpenAI SDKs surface a typed
// model_not_found error instead of a transport error.
export function buildModelNotFound(modelName) {
  return {
    error: {
      message: `The model '${modelName}' does not exist`,
      type: 'invalid_request_error',
      param: 'model',
      code: 'model_not_found',
    },
  };
}
