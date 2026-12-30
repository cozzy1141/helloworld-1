// newapi · Gemini native protocol (iteration 30)
//
// Upstream new-api exposes a native Gemini surface (router/relay-router.go):
//   GET  /v1beta/models
//   GET  /v1beta/openai/models
//   POST /v1beta/models/{model}:generateContent
//   POST /v1beta/models/{model}:streamGenerateContent?alt=sse
//   POST /v1beta/models/{model}:countTokens   (upstream returns 404)
//
// The Cloudflare build only spoke OpenAI / Anthropic / Responses wire formats,
// so Gemini SDKs (`@google/genai`, google-generativeai, Gemini CLI) could not
// use it even though the pricing catalogue already contained Gemini models.
//
// This module is pure (no fetch/D1) except for the SSE builders. It owns:
//   * path parsing + model resource-name normalisation (models/ prefix),
//   * strict request validation (bounded contents/parts/text/tools),
//   * the Gemini -> canonical usage mapping used by settlement:
//       prompt     = promptTokenCount + toolUsePromptTokenCount
//       completion = candidatesTokenCount + thoughtsTokenCount
//       cached     = cachedContentTokenCount
//       total      = totalTokenCount (or prompt+completion)
//     which mirrors upstream relaykit/dto/billing_usage.go canonicalGeminiUsage,
//   * local echo response / SSE construction,
//   * upstream URL/header rules (`x-goog-api-key`, `:action`, `alt=sse`).

import { json } from './lib.js';
import { messageWithRequestId, relayRequestId } from './request_id.js';
import { sseHeaders, frame, passthroughSSE } from './sse.js';
import {
  GEMINI_AUDIO_MAX_TOKENS, base64ByteLength, geminiAudioCompletionTokens,
  geminiAudioTokensForBytes, parseGeminiAudioMime,
} from './gemini_audio.js';

// Upstream constant.ChannelTypeGemini. Channel type 24 is the only type that
// speaks this wire format; type 1 (OpenAI-compatible) is not silently sent a
// Gemini body.
export const GEMINI_CHANNEL_TYPE = 24;

export const MAX_GEMINI_CONTENTS = 1000;
export const MAX_GEMINI_PARTS = 1000;
export const MAX_GEMINI_TEXT = 1000000;
export const MAX_GEMINI_TOOLS = 128;
export const MAX_GEMINI_UPSTREAM_BUFFER = 8 * 1024 * 1024;
export const MAX_GEMINI_CANDIDATES = 8;
export const MAX_GEMINI_OUTPUT_TOKENS = 1000000;

const GEMINI_ACTIONS = new Set([
  'generateContent',
  'streamGenerateContent',
  'countTokens',
  'embedContent',
  'batchEmbedContents',
  'predict',
  'predictLongRunning',
]);

const isPlainObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

function toInt(value, max = 1e12) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), max);
}

function estimateTokens(text) {
  const s = String(text ?? '');
  return s ? Math.max(1, Math.ceil(s.length / 4)) : 0;
}

export function geminiStatusName(status) {
  const code = Number(status) || 500;
  switch (code) {
    case 400: return 'INVALID_ARGUMENT';
    case 401: return 'UNAUTHENTICATED';
    case 403: return 'PERMISSION_DENIED';
    case 404: return 'NOT_FOUND';
    case 409: return 'ABORTED';
    case 429: return 'RESOURCE_EXHAUSTED';
    case 499: return 'CANCELLED';
    case 500: return 'INTERNAL';
    case 501: return 'UNIMPLEMENTED';
    case 503: return 'UNAVAILABLE';
    case 504: return 'DEADLINE_EXCEEDED';
    default: return code >= 500 ? 'INTERNAL' : 'INVALID_ARGUMENT';
  }
}

// Gemini model-catalogue envelope (upstream controller.ListModels with
// constant.ChannelTypeGemini): {models:[{name,displayName}], nextPageToken:null}.
// Both `/v1beta/models` and a Gemini-credentialed `/v1/models` use this shape.
export function geminiModelList(names) {
  const list = Array.isArray(names) ? names : [];
  return {
    models: list.map((name) => ({ name, displayName: name })),
    nextPageToken: null,
  };
}

// Google-style error envelope. `headers` already contains CORS/request-id.
// Iteration 38: `headers` is the shared relay header bag, which always carries
// the per-request correlation id. Upstream controller/relay.go appends
// `common.MessageWithRequestId` to relay errors regardless of wire format; the
// Google envelope therefore carries the id both as a message suffix and as a
// machine-readable `error.request_id`.
export function geminiError(message, status = 400, gStatus = '', headers = {}) {
  const requestId = relayRequestId(headers);
  const error = {
    code: Number(status) || 400,
    message: messageWithRequestId(message || 'error', requestId),
    status: gStatus || geminiStatusName(status),
  };
  if (requestId) error.request_id = requestId;
  return json({ error }, status, headers);
}

// Parse `/v1beta/models[/...]` without ever trusting the path. Returns
// {ok:true, kind:'list'|'chat'|'count_tokens'|'unimplemented', model, action,
// stream} or {ok:false,status,message}.
export function parseGeminiPath(pathname) {
  const path = String(pathname || '');
  if (path === '/v1beta/models' || path === '/v1beta/models/') {
    return { ok: true, kind: 'list', model: '', action: '', stream: false };
  }
  if (!path.startsWith('/v1beta/models/')) {
    return { ok: false, status: 404, message: `not found: ${path}` };
  }
  let rest = path.slice('/v1beta/models/'.length);
  if (!rest || rest.endsWith('/')) {
    return { ok: false, status: 404, message: 'not found' };
  }
  const colon = rest.lastIndexOf(':');
  if (colon <= 0 || colon === rest.length - 1) {
    return { ok: false, status: 404, message: 'not found' };
  }
  let rawModel = rest.slice(0, colon);
  const action = rest.slice(colon + 1);
  try {
    rawModel = decodeURIComponent(rawModel);
  } catch {
    return { ok: false, status: 400, message: 'invalid model path encoding' };
  }
  // Accept both `gemini-2.5-pro` and `models/gemini-2.5-pro` (Gemini SDKs and
  // OpenAI-compatible clients use both spellings).
  while (rawModel.startsWith('models/')) rawModel = rawModel.slice('models/'.length);
  if (!rawModel) return { ok: false, status: 404, message: 'model is required' };
  if (rawModel.length > 200) {
    return { ok: false, status: 400, message: 'model name is too long' };
  }
  if (/[\u0000-\u001f\u007f\s]/.test(rawModel)) {
    return { ok: false, status: 400, message: 'invalid model name' };
  }
  if (!GEMINI_ACTIONS.has(action)) {
    return { ok: false, status: 404, message: `unsupported action: ${action}` };
  }
  if (action === 'countTokens') {
    return { ok: true, kind: 'count_tokens', model: rawModel, action, stream: false };
  }
  if (action === 'generateContent' || action === 'streamGenerateContent') {
    return {
      ok: true, kind: 'chat', model: rawModel, action,
      stream: action === 'streamGenerateContent',
    };
  }
  return { ok: true, kind: 'unimplemented', model: rawModel, action, stream: false };
}

function validatePart(part, label) {
  if (!isPlainObject(part)) return `${label} must be an object`;
  const keys = Object.keys(part);
  if (keys.length === 0) return `${label} cannot be empty`;
  if (part.text !== undefined) {
    if (typeof part.text !== 'string') return `${label}.text must be a string`;
    if (part.text.length > MAX_GEMINI_TEXT) return `${label}.text is too long`;
  }
  if (part.inlineData !== undefined) {
    if (!isPlainObject(part.inlineData)) return `${label}.inlineData must be an object`;
    if (typeof part.inlineData.mimeType !== 'string' || !part.inlineData.mimeType) {
      return `${label}.inlineData.mimeType is required`;
    }
    if (typeof part.inlineData.data !== 'string' || !part.inlineData.data) {
      return `${label}.inlineData.data is required`;
    }
  }
  if (part.fileData !== undefined) {
    if (!isPlainObject(part.fileData)) return `${label}.fileData must be an object`;
    if (part.fileData.fileUri !== undefined && typeof part.fileData.fileUri !== 'string') {
      return `${label}.fileData.fileUri must be a string`;
    }
  }
  if (part.functionCall !== undefined) {
    if (!isPlainObject(part.functionCall)) return `${label}.functionCall must be an object`;
    if (typeof part.functionCall.name !== 'string' || !part.functionCall.name) {
      return `${label}.functionCall.name is required`;
    }
    if (part.functionCall.args !== undefined && !isPlainObject(part.functionCall.args)) {
      return `${label}.functionCall.args must be an object`;
    }
  }
  if (part.functionResponse !== undefined) {
    if (!isPlainObject(part.functionResponse)) return `${label}.functionResponse must be an object`;
    if (typeof part.functionResponse.name !== 'string' || !part.functionResponse.name) {
      return `${label}.functionResponse.name is required`;
    }
  }
  return '';
}

function validateContent(content, label, { allowRole = true } = {}) {
  if (!isPlainObject(content)) return `${label} must be an object`;
  if (allowRole && content.role !== undefined && content.role !== '') {
    if (content.role !== 'user' && content.role !== 'model') {
      return `${label}.role must be user or model`;
    }
  }
  if (!Array.isArray(content.parts)) return `${label}.parts must be an array`;
  if (content.parts.length === 0) return `${label}.parts cannot be empty`;
  if (content.parts.length > MAX_GEMINI_PARTS) return `${label}.parts has too many entries`;
  for (let i = 0; i < content.parts.length; i++) {
    const err = validatePart(content.parts[i], `${label}.parts[${i}]`);
    if (err) return err;
  }
  return '';
}

function validateGenerationConfig(cfg) {
  if (cfg === undefined) return '';
  if (!isPlainObject(cfg)) return 'generationConfig must be an object';
  const intInRange = (key, min, max) => {
    const v = cfg[key];
    if (v === undefined) return '';
    if (!Number.isInteger(v) || v < min || v > max) {
      return `generationConfig.${key} must be an integer in [${min}, ${max}]`;
    }
    return '';
  };
  const numInRange = (key, min, max) => {
    const v = cfg[key];
    if (v === undefined) return '';
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
      return `generationConfig.${key} must be a number in [${min}, ${max}]`;
    }
    return '';
  };
  const errors = [
    intInRange('maxOutputTokens', 1, MAX_GEMINI_OUTPUT_TOKENS),
    intInRange('candidateCount', 1, MAX_GEMINI_CANDIDATES),
    intInRange('topK', 1, MAX_GEMINI_OUTPUT_TOKENS),
    intInRange('seed', 0, 2147483647),
    numInRange('temperature', 0, 2),
    numInRange('topP', 0, 1),
    numInRange('presencePenalty', -2, 2),
    numInRange('frequencyPenalty', -2, 2),
  ].filter(Boolean);
  if (errors.length) return errors[0];
  if (cfg.stopSequences !== undefined) {
    if (!Array.isArray(cfg.stopSequences) || cfg.stopSequences.length > 20) {
      return 'generationConfig.stopSequences must be an array of at most 20 strings';
    }
    if (cfg.stopSequences.some((s) => typeof s !== 'string' || s.length > 1000)) {
      return 'generationConfig.stopSequences must contain strings of at most 1000 chars';
    }
  }
  if (cfg.responseMimeType !== undefined && typeof cfg.responseMimeType !== 'string') {
    return 'generationConfig.responseMimeType must be a string';
  }
  if (cfg.responseSchema !== undefined && !isPlainObject(cfg.responseSchema)) {
    return 'generationConfig.responseSchema must be an object';
  }
  if (cfg.responseModalities !== undefined) {
    if (!Array.isArray(cfg.responseModalities)
      || cfg.responseModalities.length > 10
      || cfg.responseModalities.some((m) => typeof m !== 'string')) {
      return 'generationConfig.responseModalities must be an array of strings';
    }
  }
  if (cfg.thinkingConfig !== undefined) {
    if (!isPlainObject(cfg.thinkingConfig)) return 'generationConfig.thinkingConfig must be an object';
    const budget = cfg.thinkingConfig.thinkingBudget;
    if (budget !== undefined
      && (!Number.isInteger(budget) || budget < -1 || budget > MAX_GEMINI_OUTPUT_TOKENS)) {
      return 'generationConfig.thinkingConfig.thinkingBudget is invalid';
    }
    if (cfg.thinkingConfig.thinkingLevel !== undefined
      && typeof cfg.thinkingConfig.thinkingLevel !== 'string') {
      return 'generationConfig.thinkingConfig.thinkingLevel must be a string';
    }
    if (cfg.thinkingConfig.includeThoughts !== undefined
      && typeof cfg.thinkingConfig.includeThoughts !== 'boolean') {
      return 'generationConfig.thinkingConfig.includeThoughts must be a boolean';
    }
  }
  return '';
}

function validateTools(tools) {
  if (tools === undefined) return '';
  if (!Array.isArray(tools) && !isPlainObject(tools)) {
    return 'tools must be an array or object';
  }
  const list = Array.isArray(tools) ? tools : [tools];
  if (list.length > MAX_GEMINI_TOOLS) return 'tools has too many entries';
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (!isPlainObject(t)) return `tools[${i}] must be an object`;
    if (t.functionDeclarations !== undefined) {
      if (!Array.isArray(t.functionDeclarations) || t.functionDeclarations.length > MAX_GEMINI_TOOLS) {
        return `tools[${i}].functionDeclarations must be an array`;
      }
      for (let j = 0; j < t.functionDeclarations.length; j++) {
        const d = t.functionDeclarations[j];
        if (!isPlainObject(d)) return `tools[${i}].functionDeclarations[${j}] must be an object`;
        if (typeof d.name !== 'string' || !d.name || d.name.length > 128) {
          return `tools[${i}].functionDeclarations[${j}].name is required`;
        }
        if (d.parameters !== undefined && !isPlainObject(d.parameters)) {
          return `tools[${i}].functionDeclarations[${j}].parameters must be an object`;
        }
      }
    }
  }
  return '';
}

function partPromptTokens(part) {
  if (!isPlainObject(part)) return 0;
  if (typeof part.text === 'string') return estimateTokens(part.text);
  if (part.inlineData || part.fileData) return 1024; // conservative media estimate
  for (const key of ['functionCall', 'functionResponse', 'executableCode', 'codeExecutionResult']) {
    if (part[key] !== undefined) return estimateTokens(JSON.stringify(part[key]));
  }
  return 0;
}

// Conservative prompt estimate used for pre-consume reservations and as a
// fallback when an upstream omits usageMetadata. Text is 4 chars/token;
// inline/file media gets a fixed 1024-token allowance (upstream image/video
// tokenizers are provider-specific and cannot be reproduced at the edge).
export function geminiPromptTokens(body) {
  let total = 0;
  const addContent = (content) => {
    if (!isPlainObject(content) || !Array.isArray(content.parts)) return;
    for (const part of content.parts) total += partPromptTokens(part);
  };
  addContent(body?.systemInstruction);
  if (Array.isArray(body?.contents)) {
    for (const content of body.contents) addContent(content);
  }
  return Math.max(1, total);
}

export function geminiMaxOutputTokens(body) {
  const n = body?.generationConfig?.maxOutputTokens;
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_GEMINI_OUTPUT_TOKENS) : 0;
}

export function geminiCandidateCount(body) {
  const n = body?.generationConfig?.candidateCount;
  return Number.isInteger(n) && n >= 1 && n <= MAX_GEMINI_CANDIDATES ? n : 1;
}

// Validate plus derive the fields the relay/billing path needs. The original
// body is forwarded verbatim to a native Gemini upstream (unknown fields stay
// future-compatible); this object is only a checked view of it.
export function normalizeGeminiRequest(body, { model, action, stream } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: 'request body must be a JSON object' };
  if (!Array.isArray(body.contents)) return { ok: false, message: 'contents must be an array' };
  if (body.contents.length === 0) return { ok: false, message: 'contents cannot be empty' };
  if (body.contents.length > MAX_GEMINI_CONTENTS) {
    return { ok: false, message: `contents has too many entries (max ${MAX_GEMINI_CONTENTS})` };
  }
  for (let i = 0; i < body.contents.length; i++) {
    const err = validateContent(body.contents[i], `contents[${i}]`);
    if (err) return { ok: false, message: err };
  }
  if (body.systemInstruction !== undefined) {
    const err = validateContent(body.systemInstruction, 'systemInstruction', { allowRole: false });
    if (err) return { ok: false, message: err };
  }
  const cfgErr = validateGenerationConfig(body.generationConfig);
  if (cfgErr) return { ok: false, message: cfgErr };
  const toolErr = validateTools(body.tools);
  if (toolErr) return { ok: false, message: toolErr };
  if (body.toolConfig !== undefined && !isPlainObject(body.toolConfig)) {
    return { ok: false, message: 'toolConfig must be an object' };
  }
  if (body.safetySettings !== undefined) {
    if (!Array.isArray(body.safetySettings) || body.safetySettings.length > 20
      || body.safetySettings.some((s) => !isPlainObject(s))) {
      return { ok: false, message: 'safetySettings must be an array of objects' };
    }
  }
  if (body.cachedContent !== undefined
    && (typeof body.cachedContent !== 'string' || body.cachedContent.length > 500)) {
    return { ok: false, message: 'cachedContent must be a string of at most 500 chars' };
  }
  if (!model) return { ok: false, message: 'model is required' };
  return {
    ok: true,
    model,
    action: action || (stream ? 'streamGenerateContent' : 'generateContent'),
    stream: !!stream,
    promptTokens: geminiPromptTokens(body),
    maxOutputTokens: geminiMaxOutputTokens(body),
    candidateCount: geminiCandidateCount(body),
  };
}

// Scalar fields the gateway bills from. Modality detail arrays are not needed
// for settlement (cached tokens are billed as one class), so they are dropped.
const GEMINI_USAGE_FIELDS = [
  'promptTokenCount', 'toolUsePromptTokenCount', 'candidatesTokenCount',
  'thoughtsTokenCount', 'cachedContentTokenCount', 'totalTokenCount',
];

function scalarUsage(source) {
  const out = {};
  for (const key of GEMINI_USAGE_FIELDS) out[key] = toInt(source?.[key]);
  return out;
}

// Overlay two GeminiUsageMetadata snapshots exactly like upstream
// relaykit/dto/usage_merge.go MergeGeminiUsageMetadataNonZero.
//
// Gemini streams send *cumulative* snapshots, but a later frame may omit fields
// an earlier frame carried (some providers only emit promptTokenCount on the
// first frame and candidatesTokenCount on the last). Keeping the last frame
// verbatim would then settle prompt tokens as zero and underbill the request.
// Every non-zero incoming field wins; zero/missing fields keep the current
// value. A candidates frame also carries thoughts for that frame, so it
// overwrites thoughtsTokenCount even when that value is zero (upstream does the
// same).
export function mergeGeminiUsageMetadata(current, incoming) {
  const cur = isPlainObject(current) ? current : null;
  const inc = isPlainObject(incoming) ? incoming : null;
  if (!cur && !inc) return null;
  if (!cur) return scalarUsage(inc);
  const out = scalarUsage(cur);
  if (!inc) return out;
  if (toInt(inc.promptTokenCount) > 0) out.promptTokenCount = toInt(inc.promptTokenCount);
  if (toInt(inc.toolUsePromptTokenCount) > 0) {
    out.toolUsePromptTokenCount = toInt(inc.toolUsePromptTokenCount);
  }
  const incomingCandidates = toInt(inc.candidatesTokenCount);
  if (incomingCandidates > 0) {
    out.candidatesTokenCount = incomingCandidates;
    out.thoughtsTokenCount = toInt(inc.thoughtsTokenCount);
  } else if (toInt(inc.thoughtsTokenCount) > 0) {
    out.thoughtsTokenCount = toInt(inc.thoughtsTokenCount);
  }
  if (toInt(inc.totalTokenCount) > 0) out.totalTokenCount = toInt(inc.totalTokenCount);
  if (toInt(inc.cachedContentTokenCount) > 0) {
    out.cachedContentTokenCount = toInt(inc.cachedContentTokenCount);
  }
  // Upstream guard: a merged total can never be smaller than its components.
  const componentSum = out.promptTokenCount + out.toolUsePromptTokenCount
    + out.candidatesTokenCount + out.thoughtsTokenCount;
  if (componentSum > out.totalTokenCount) out.totalTokenCount = componentSum;
  return out;
}

export function hasGeminiUsage(metadata) {
  if (!isPlainObject(metadata)) return false;
  for (const key of [
    'promptTokenCount', 'toolUsePromptTokenCount', 'candidatesTokenCount',
    'thoughtsTokenCount', 'cachedContentTokenCount', 'totalTokenCount',
  ]) {
    if (Number(metadata[key]) > 0) return true;
  }
  return false;
}

// Mirror upstream canonicalGeminiUsage + the guard in
// canonicalGeminiUsage(): if total is present but completion is zero, derive
// completion from total-prompt.
export function usageFromGeminiMetadata(metadata) {
  const m = isPlainObject(metadata) ? metadata : {};
  const prompt = toInt(m.promptTokenCount) + toInt(m.toolUsePromptTokenCount);
  let completion = toInt(m.candidatesTokenCount) + toInt(m.thoughtsTokenCount);
  const cached = toInt(m.cachedContentTokenCount);
  const thoughts = toInt(m.thoughtsTokenCount);
  let total = toInt(m.totalTokenCount);
  if (!total) total = prompt + completion;
  else if (completion <= 0) completion = Math.max(total - prompt, 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: thoughts },
  };
}

// Text/function output across all candidates. Thought parts are excluded so a
// usage-less stream is not over-billed on hidden reasoning text.
export function geminiCandidateText(payload, { includeThoughts = false } = {}) {
  let text = '';
  const candidates = Array.isArray(payload?.candidates) ? payload.candidates : [];
  for (const c of candidates) {
    const parts = Array.isArray(c?.content?.parts) ? c.content.parts : [];
    for (const p of parts) {
      if (!isPlainObject(p)) continue;
      if (!includeThoughts && p.thought === true) continue;
      if (typeof p.text === 'string') text += p.text;
      else if (p.functionCall) text += JSON.stringify(p.functionCall);
    }
  }
  return text;
}

export function lastGeminiUserText(body) {
  const contents = Array.isArray(body?.contents) ? body.contents : [];
  for (let i = contents.length - 1; i >= 0; i--) {
    const c = contents[i];
    if (!isPlainObject(c) || (c.role && c.role !== 'user')) continue;
    const parts = Array.isArray(c.parts) ? c.parts : [];
    for (const p of parts) {
      if (typeof p?.text === 'string' && p.text.trim()) return p.text.slice(0, 200);
    }
  }
  return '';
}

// Final usage for a buffered upstream response. Uses usageMetadata when the
// provider supplied it, otherwise falls back to the request estimate + output
// text (upstream's "estimated Gemini billing usage" behaviour). Audio output
// (Gemini TTS) is approximated from the inlineData length by gemini_audio.js
// — upstream marks the same gap in gemini/relay-gemini.go patchGeminiZero-
// CompletionUsage, but charges a flat 1400 tokens per inline part there.
export function usageFromGeminiResponse(payload, { fallbackPrompt = 1, text = '' } = {}) {
  const audioTokens = geminiAudioCompletionTokens(payload);
  const outputText = text || geminiCandidateText(payload);
  if (hasGeminiUsage(payload?.usageMetadata)) {
    return withGeminiEstimatedCompletion(usageFromGeminiMetadata(payload.usageMetadata), {
      text: outputText, audioTokens,
    });
  }
  const prompt = Math.max(1, toInt(fallbackPrompt, 1e9) || 1);
  const completion = estimateTokens(outputText) + audioTokens;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: {
      reasoning_tokens: 0,
      ...(audioTokens > 0 ? { audio_tokens: audioTokens } : {}),
    },
  };
}

// Fill a zero completion count from local output evidence, mirroring upstream
// relay/channel/gemini/relay-gemini.go:44-72 patchGeminiZeroCompletionUsage:
// a provider may send usageMetadata (prompt only) or abort before the final
// chunk that carries candidatesTokenCount, and the output must not settle at
// zero when bytes/text were actually delivered. `audioTokens` comes from the
// length approximation (gemini_audio.js) for audio output.
export function withGeminiEstimatedCompletion(usage, { text = '', audioTokens = 0 } = {}) {
  const src = isPlainObject(usage) ? usage : {};
  const out = { ...src };
  out.prompt_tokens = toInt(src.prompt_tokens);
  out.completion_tokens = toInt(src.completion_tokens);
  const audio = toInt(audioTokens, GEMINI_AUDIO_MAX_TOKENS);
  if (out.completion_tokens <= 0) {
    const estimated = estimateTokens(text) + audio;
    if (estimated > 0) {
      out.completion_tokens = estimated;
      out.total_tokens = out.prompt_tokens + estimated;
      if (audio > 0) {
        out.completion_tokens_details = {
          ...(isPlainObject(src.completion_tokens_details) ? src.completion_tokens_details : {}),
          audio_tokens: audio,
        };
      }
    }
  }
  if (!toInt(out.total_tokens)) out.total_tokens = out.prompt_tokens + out.completion_tokens;
  return out;
}

export function buildLocalGeminiResponse({ model, text, promptTokens = 1, candidateCount = 1, maxOutputTokens = 0 }) {
  const n = Math.max(1, Math.min(Number(candidateCount) || 1, MAX_GEMINI_CANDIDATES));
  const content = String(text ?? '');
  const candidates = Array.from({ length: n }, (_, index) => ({
    content: { role: 'model', parts: [{ text: content }] },
    finishReason: 'STOP',
    index,
  }));
  const completion = Math.max(1, estimateTokens(content)) * n;
  const prompt = Math.max(1, Number(promptTokens) || 1);
  const out = {
    candidates,
    usageMetadata: {
      promptTokenCount: prompt,
      candidatesTokenCount: completion,
      totalTokenCount: prompt + completion,
    },
    modelVersion: model,
  };
  // Keep the parsed bound visible in the response shape without truncating the
  // deterministic echo; clients use it only as metadata.
  if (maxOutputTokens > 0) out.usageMetadata.maxOutputTokens = maxOutputTokens;
  return out;
}

// Build a Gemini SSE stream for a locally generated reply. Gemini clients read
// `data: {candidates:[...]}` frames and take usage from usageMetadata (usually
// on the final frame); there is no `[DONE]` sentinel in this protocol.
export function buildGeminiStream({
  model, text, promptTokens = 1, candidateCount = 1, usageMetadata, chunkSize = 8,
}) {
  const content = String(text ?? '');
  const n = Math.max(1, Math.min(Number(candidateCount) || 1, MAX_GEMINI_CANDIDATES));
  const pieces = [];
  for (let i = 0; i < content.length; i += chunkSize) pieces.push(content.slice(i, i + chunkSize));
  if (pieces.length === 0) pieces.push('');

  return new ReadableStream({
    start(controller) {
      controller.enqueue(frame({
        candidates: Array.from({ length: n }, (_, index) => ({
          content: { role: 'model', parts: [] },
          index,
        })),
        modelVersion: model,
      }));
      for (let index = 0; index < n; index++) {
        for (const piece of pieces) {
          controller.enqueue(frame({
            candidates: [{
              content: { role: 'model', parts: [{ text: piece }] },
              index,
            }],
            modelVersion: model,
          }));
        }
      }
      controller.enqueue(frame({
        candidates: Array.from({ length: n }, (_, index) => ({
          content: { role: 'model', parts: [] },
          finishReason: 'STOP',
          index,
        })),
        usageMetadata: usageMetadata || {
          promptTokenCount: Math.max(1, Number(promptTokens) || 1),
          candidatesTokenCount: Math.max(1, estimateTokens(content)) * n,
          totalTokenCount: Math.max(1, Number(promptTokens) || 1)
            + Math.max(1, estimateTokens(content)) * n,
        },
        modelVersion: model,
      }));
      controller.close();
    },
  }).pipeThrough(new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(new TextEncoder().encode(chunk));
    },
  }));
}

// Wrap an upstream Gemini SSE response, passing frames through verbatim while
// accumulating the last usageMetadata and candidate text. `finalize` receives
// {metadata, text, hadError} exactly once (normal end or client cancel).
export function passthroughGeminiStream(upstreamResponse, cors, finalize, options = {}) {
  const headers = sseHeaders(cors);
  let metadata = null;
  let text = '';
  let hadError = false;
  // Audio chunks are summed per MIME type and estimated once at the end, so a
  // per-frame ceil cannot inflate the token count (TTS streams are rare but a
  // truncated stream must still bill the audio it delivered).
  const audioBytes = new Map();

  const onLine = (raw) => {
    if (!raw || raw === '[DONE]') return;
    try {
      const obj = JSON.parse(raw);
      if (obj?.error) hadError = true;
      if (obj?.usageMetadata && typeof obj.usageMetadata === 'object') {
        metadata = mergeGeminiUsageMetadata(metadata, obj.usageMetadata);
      }
      text += geminiCandidateText(obj);
      for (const candidate of Array.isArray(obj?.candidates) ? obj.candidates : []) {
        for (const part of Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []) {
          const inline = isPlainObject(part?.inlineData) ? part.inlineData : null;
          if (!inline || !parseGeminiAudioMime(inline.mimeType)) continue;
          const mime = String(inline.mimeType).trim();
          audioBytes.set(mime, (audioBytes.get(mime) || 0) + base64ByteLength(inline.data));
        }
      }
    } catch { /* ignore non-JSON data lines */ }
  };

  return passthroughSSE(upstreamResponse, headers, onLine, () => {
    let audioTokens = 0;
    for (const [mime, bytes] of audioBytes) {
      audioTokens += geminiAudioTokensForBytes(mime, bytes);
    }
    return finalize && finalize({
      metadata, text, hadError, audioTokens: Math.min(audioTokens, GEMINI_AUDIO_MAX_TOKENS),
    });
  }, options);
}

// Upstream URL helpers. A channel base_url may be the API root
// (`https://generativelanguage.googleapis.com`) or already include `/v1beta`;
// never duplicate the version segment. `tunedModels/...` resource names keep
// their own collection instead of being prefixed with `models/`.
export function geminiApiRoot(baseUrl) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) return '';
  return /\/v1beta$/i.test(base) ? base : `${base}/v1beta`;
}

export function geminiModelPath(model) {
  return String(model ?? '').split('/').map((s) => encodeURIComponent(s)).join('/');
}

export function geminiUpstreamUrl(baseUrl, model, action, stream = false) {
  const root = geminiApiRoot(baseUrl);
  if (!root || !model || !action) return '';
  let name = String(model);
  // A model_mapping may store the fully-qualified resource name; strip the
  // collection prefix so we never emit `/models/models/...`.
  if (!name.startsWith('tunedModels/')) {
    while (name.startsWith('models/')) name = name.slice('models/'.length);
  }
  const resource = name.startsWith('tunedModels/')
    ? geminiModelPath(name)
    : `models/${geminiModelPath(name)}`;
  return `${root}/${resource}:${action}${stream ? '?alt=sse' : ''}`;
}
