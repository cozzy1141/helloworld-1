// GAP-011 · /pg/chat/completions (Playground).
//
// Upstream (QuantumNous/new-api @185e1e5, router/relay-router.go) mounts this
// path under UserAuth + Distribute (no ModelRequestRateLimit) and controller.
// Playground builds a temporary in-memory token from the signed-in user's
// group, then hands the request to the ordinary OpenAI relay. This module
// mirrors that shape on the Worker: session authentication + request/group
// validation live here, while channel selection, model_mapping, multi-key
// pools, quota reservation/settlement, consume logs, retries and SSE all stay
// in the existing /v1/chat/completions pipeline (index.js::handleV1).
//
// The virtual token has id 0: it is intentionally not a D1 row (no API key is
// ever created for a Playground call). Billing therefore skips the token-wallet
// UPDATEs and holds/settles the *user's* quota atomically — the same wallet
// that /api/user/self reports and that every ordinary token debits.

import { json } from './lib.js';
import * as pricing from './model_pricing.js';
import * as groups from './groups.js';
import { PAT_PREFIX } from './auth/access_token.js';

export const PLAYGROUND_PATH = '/pg/chat/completions';
export const PLAYGROUND_TOKEN_ID = 0;
export const PLAYGROUND_TOKEN_NAME = 'playground';
export const PLAYGROUND_ROLES = new Set(['user', 'assistant', 'system']);

export function playgroundError(message, status = 400, type = 'invalid_request_error', code, headers = {}) {
  const error = { message, type };
  if (code) error.code = code;
  return json({ error }, status, headers);
}

// Upstream refuses access-token credentials on this route even when the
// session cookie is also present (controller/playground.go: useAccessToken).
export function isAccessTokenCredential(request) {
  const raw = request?.headers?.get?.('authorization') || '';
  return raw.trim().toLowerCase().startsWith(`bearer ${PAT_PREFIX}`);
}

export function buildPlaygroundToken(user, group) {
  const name = `${PLAYGROUND_TOKEN_NAME}-${String(group || 'default')}`;
  return {
    id: PLAYGROUND_TOKEN_ID,
    user_id: Number(user?.id) || 0,
    name,
    key: '',
    key_prefix: '',
    group_name: String(group || 'default'),
    model_limits: '',
    allow_ips: '',
    expired_time: -1,
    unlimited_quota: 1, // virtual: billing must never try to reserve token id 0
    remain_quota: -1,
    used_quota: 0,
    virtual: true,
  };
}

// Validate the fields the Playground contributes beyond a normal chat call.
// Everything else (tools, temperature, stream, ...) is validated by the relay
// exactly as it is for /v1/chat/completions.
export function validatePlaygroundBody(body, cfg, maps, user) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: 'invalid request body', status: 400 };
  }
  const model = String(body.model || '').trim();
  if (!model) return { ok: false, message: 'missing model', status: 400 };
  if (!pricing.isKnownModel(model, cfg)) {
    return { ok: false, message: `unknown model: ${model}`, status: 400 };
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { ok: false, message: 'messages must be a non-empty array', status: 400 };
  }
  for (const message of body.messages) {
    if (!message || typeof message !== 'object' || Array.isArray(message)
      || !PLAYGROUND_ROLES.has(String(message.role || ''))
      || (typeof message.content !== 'string' && !Array.isArray(message.content))) {
      return { ok: false, message: 'invalid message: role and content are required', status: 400 };
    }
  }
  const requestedGroup = typeof body.group === 'string' ? body.group.trim() : '';
  const userGroup = String(user?.group_name || 'default');
  const checked = groups.validateTokenGroup(requestedGroup, userGroup, maps);
  if (!checked.ok) return { ok: false, message: checked.error, status: 403 };
  return { ok: true, model, group: checked.group || userGroup };
}

/**
 * Handle POST /pg/chat/completions.
 *
 * deps (injected so unit tests need neither D1 nor an upstream):
 *   currentUser(request, env)       -> user row or null (index.js session auth)
 *   relayChat(request, {token, user, body, virtual}) -> Response
 *   corsHeaders(request)            -> header bag
 *   loadPricing(DB) / loadRatioMaps(DB)  -> optional pricing/group overrides
 */
export async function handlePlaygroundRequest(request, env, deps) {
  const cors = deps.corsHeaders || (() => ({}));
  const headers = cors(request);
  if (String(request.method || 'GET').toUpperCase() !== 'POST') {
    return playgroundError('method not allowed', 405, 'invalid_request_error', 'METHOD_NOT_ALLOWED', headers);
  }
  if (isAccessTokenCredential(request)) {
    return playgroundError(
      'Access tokens are not supported by the playground', 403, 'access_denied', 'ACCESS_DENIED', headers
    );
  }
  const user = await deps.currentUser(request, env);
  if (!user || Number(user.status) !== 1) {
    return playgroundError('Unauthorized', 401, 'authentication_error', 'ACCESS_DENIED', headers);
  }
  const body = await request.json().catch(() => null);
  const cfg = await (deps.loadPricing || pricing.loadModelPricing)(env.DB);
  const maps = await (deps.loadRatioMaps || groups.getRatioMaps)(env.DB);
  const checked = validatePlaygroundBody(body, cfg, maps, user);
  if (!checked.ok) {
    return playgroundError(checked.message, checked.status, 'invalid_request_error', undefined, headers);
  }
  const token = buildPlaygroundToken(user, checked.group);
  return deps.relayChat(request, { token, user, body, virtual: true });
}
