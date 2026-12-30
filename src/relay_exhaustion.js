// Q7 · distributor channel exhaustion (F1) + exhausted key pool (F2).
// Q7b · retry re-selection exhaustion (F3) terminal face.
//
// Upstream QuantumNous/new-api @ 185e1e5:
//   service/channel_select.go:374-393  selection failures are 503; no usable
//     channel / filter rejection carries ErrorCodeModelNotFound and is marked
//     NoAvailableChannel.
//   middleware/distributor.go:118-131  the selection error is rendered through
//     the unified error shell; middleware/utils.go:14-36 builds the OpenAI
//     shell as error.message/type/code (no `param`).
//   i18n/locales/en.yaml:25-27         the no-candidate copy names the model,
//     the group and "(distributor)".
//   middleware/distributor_test.go:386-392 pinned 503 + type:new_api_error +
//     code:model_not_found — the Q7 OpenAI contract.
//   controller/relay.go:346-352       on a retry, re-selection failure is
//     ErrorCodeGetChannelFailed (SkipRetry): the error branch renders
//     i18n/locales/en.yaml:40 "Failed to get available channel for model
//     {{.Model}} under group {{.Group}} (retry): {{.Error}}", the nil-channel
//     branch :41 "No available channel … (retry)".
//   relaykit/types/error.go:54         ErrorCodeGetChannelFailed =
//     "get_channel_failed" (distinct from model_not_found above).
//
// Local parity boundary (implprep 535a0b9): only the observable exhaustion
// contract is adopted. The three protocol shells stay the existing local ones
// (OpenAI relayErrorEnvelope, Anthropic anthropicError without a `code` field,
// Gemini geminiError 503/UNAVAILABLE); GAP-035=A protected 400/404/502 faces
// are not part of this knife. A deployment with zero configured channels
// (and no UPSTREAM_BASE_URL, which the callers' selection already falls back
// to) keeps the legacy offline echo.
//
// Q7b extends the same boundary to the retry-terminal face (F3): when at
// least one attempt already ran and re-selection then finds no remaining
// channel, the terminal face is get_channel_failed/(retry) instead of the
// last upstream reply. Status stays at the local exhaustion value 503
// (F1/F2 parity; upstream NewError defaults to 500 — the local 503 is the
// deliberate, documented deviation).

// F1 — distributor exhaustion: channels are configured, but none is usable
// for this model/group, so selection returned no channel.
export const RELAY_EXHAUSTION_STATUS = 503;
export const RELAY_EXHAUSTION_OPENAI_TYPE = 'new_api_error';
export const RELAY_EXHAUSTION_OPENAI_CODE = 'model_not_found';
// Anthropic drops `code` (ToClaudeError keeps message/type only); the local
// 503 pool face already uses api_error, so F1 reuses that value.
export const RELAY_EXHAUSTION_ANTHROPIC_TYPE = 'api_error';
export const RELAY_EXHAUSTION_GEMINI_STATUS = 'UNAVAILABLE';

// F2 — the selected channel's whole key pool is disabled. Status/type keep
// the existing local values; only the machine code is added (upstream
// channel:no_available_key).
export const CHANNEL_NO_AVAILABLE_KEY_STATUS = 503;
export const CHANNEL_NO_AVAILABLE_KEY_TYPE = 'service_unavailable';
export const CHANNEL_NO_AVAILABLE_KEY_CODE = 'channel:no_available_key';

export function distributorMessage(model, group) {
  return `No available channel for model ${model} under group ${group || 'default'} (distributor)`;
}

// Per-protocol rendering parameters for the F1 face. Callers render through
// their existing local shell (relayErrorEnvelope / anthropicError /
// geminiError / pipeline relayJsonError) so request-id handling and envelope
// shape stay byte-identical to the neighbouring error faces.
export function distributorExhaustion({ model, group } = {}) {
  return {
    status: RELAY_EXHAUSTION_STATUS,
    message: distributorMessage(model, group),
    type: RELAY_EXHAUSTION_OPENAI_TYPE,
    code: RELAY_EXHAUSTION_OPENAI_CODE,
    anthropicType: RELAY_EXHAUSTION_ANTHROPIC_TYPE,
    geminiStatus: RELAY_EXHAUSTION_GEMINI_STATUS,
  };
}

export function channelNoAvailableKeyFace() {
  return {
    status: CHANNEL_NO_AVAILABLE_KEY_STATUS,
    type: CHANNEL_NO_AVAILABLE_KEY_TYPE,
    code: CHANNEL_NO_AVAILABLE_KEY_CODE,
  };
}

// F3 — retry re-selection exhaustion: at least one attempt already ran and
// the failover loop then found no remaining channel (e.g. every candidate is
// in KV cooldown after a disable-worthy fault, or an auto-group retry lands
// on a group without a channel). Upstream renders this inside the retry loop
// as get_channel_failed/(retry) (controller/relay.go getChannel), distinct
// from the first-pick distributor face (model_not_found/(distributor)). The
// message does not reuse distributorMessage: the "(retry)" segment differs.
// Status deliberately matches the local F1/F2 exhaustion status (503); see
// the header note on upstream's NewError default.
export const RETRY_EXHAUSTED_STATUS = 503;
export const RETRY_EXHAUSTED_OPENAI_TYPE = 'new_api_error';
export const RETRY_EXHAUSTED_CODE = 'get_channel_failed';
export const RETRY_EXHAUSTED_ANTHROPIC_TYPE = 'api_error';
export const RETRY_EXHAUSTED_GEMINI_STATUS = 'UNAVAILABLE';

export function retryExhaustedMessage(model, group, errText) {
  return `Failed to get available channel for model ${model} under group ${group || 'default'} (retry): ${errText || 'no remaining channel'}`;
}

export function retryExhaustedFace({ model, group, errorText } = {}) {
  return {
    status: RETRY_EXHAUSTED_STATUS,
    message: retryExhaustedMessage(model, group, errorText || 'no remaining channel'),
    type: RETRY_EXHAUSTED_OPENAI_TYPE,
    code: RETRY_EXHAUSTED_CODE,
    anthropicType: RETRY_EXHAUSTED_ANTHROPIC_TYPE,
    geminiStatus: RETRY_EXHAUSTED_GEMINI_STATUS,
  };
}

// The single F3 trigger predicate over a failover decision: the loop stopped
// because re-selection found no remaining channel. First-pick exhaustion
// (noChannel, decision null) and budget exhaustion
// (attempt_budget_exhausted — upstream then keeps the last upstream error)
// are deliberately excluded; callers additionally require !noChannel.
export function isRetryExhaustedNoChannel(decision) {
  return decision?.retry === false && decision?.reason === 'no_remaining_channel';
}

// The single Q7 trigger predicate: selection found no channel although the
// deployment has channels configured. Both sides must be exactly `true` so
// legacy `undefined` outcomes (direct/echo fallbacks) never flip to 503.
export function isDistributorExhausted(noChannel, configured) {
  return noChannel === true && configured === true;
}

// Whether any channel row exists at all (enabled or disabled). This is the
// "configured but exhausted" half of the predicate: zero channels preserves
// the offline echo / UPSTREAM_BASE_URL direct fallback, while a disabled or
// ineligible-only channel set must surface the distributor 503 instead of
// silently echoing. Best-effort: a lookup failure fails open to the legacy
// behaviour rather than breaking relay selection.
export async function channelsConfigured(env) {
  const DB = env?.DB || env?.db || (typeof env?.prepare === 'function' ? env : null);
  if (!DB || typeof DB.prepare !== 'function') return false;
  try {
    const row = await DB.prepare('SELECT 1 AS one FROM channels LIMIT 1').first();
    return !!row;
  } catch {
    return false;
  }
}
