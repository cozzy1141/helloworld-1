// newapi · OpenAI-compatible legacy Edits relay (NEXT-2)
//
// Mirrors upstream new-api @185e1e5 for POST /v1/edits:
//   router/relay-router.go:130-132   -> POST /edits (RelayFormatOpenAIImage)
//   relay/constant/relay_mode.go     -> RelayModeEdits / Path2RelayMode
//   relay/helper/valid_request.go    -> RelayModeEdits requires `instruction`
//                                       (text branch, :391-394); the image
//                                       branch bounds N (MaxImageN=128) and
//                                       rejects a `×` size sign
//   relay/channel/openai/adaptor.go  -> DoResponse has no Edits branch, so
//                                       the default token-usage handler runs
//
// Upstream is a hybrid (image validation, token response, and a default
// ImageRequest marshal that drops unknown fields such as instruction/input).
// This build implements the OpenAI legacy text-edit contract instead:
//   request  { model, instruction, input?, n?, temperature?, top_p? }
//   response { object:"edit", choices:[{text,index}], usage }
// and forwards the client body in full (model rewritten), exactly like the
// legacy completions relay (src/relay/completions.js). Dependency-free so it
// can be unit-tested with plain Node outside the Worker runtime.
import {
  estimateTextTokens, buildLocalCompletionResponse,
  completionUsageFromUpstream, completionResponseError,
} from './completions.js';

export const MAX_EDIT_N = 128; // upstream dto.MaxImageN
export const MAX_EDIT_CHARS = 32768;
export const MAX_MAX_TOKENS = 32768;

function isPlainObject(o) {
  return !!o && typeof o === 'object' && !Array.isArray(o);
}

function isTokenArray(value) {
  return Array.isArray(value) && value.length > 0 && value.every((x) => Number.isInteger(x) && x >= 0);
}

// ---------- request validation ----------

// Normalise an OpenAI legacy Edits request into:
//   { ok:true, model, instruction, input:{kind,text|tokens}, inputText,
//     inputChars, n, stream, includeUsage, promptTokens, maxTokens }
// or { ok:false, message }.
export function normalizeEditRequest(body) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };

  const model = typeof body.model === 'string' ? body.model.trim() : String(body.model || '');
  if (!model) return { ok: false, message: '缺少必填参数 model' };

  // Upstream text branch requires `instruction`; the image branch forwards
  // `prompt`, so accept prompt as an alias when instruction is absent.
  const rawInstruction = body.instruction !== undefined && body.instruction !== null
    ? body.instruction : body.prompt;
  if (typeof rawInstruction !== 'string' || !rawInstruction.trim()) {
    return { ok: false, message: '缺少必填参数 instruction' };
  }
  if (rawInstruction.length > MAX_EDIT_CHARS) {
    return { ok: false, message: `instruction 过长（最多 ${MAX_EDIT_CHARS} 字符）` };
  }
  const instruction = rawInstruction;

  let input = { kind: 'text', text: '' };
  if (body.input !== undefined && body.input !== null) {
    if (typeof body.input === 'string') {
      if (body.input.length > MAX_EDIT_CHARS) {
        return { ok: false, message: `input 过长（最多 ${MAX_EDIT_CHARS} 字符）` };
      }
      input = { kind: 'text', text: body.input };
    } else if (isTokenArray(body.input)) {
      input = { kind: 'tokens', tokens: body.input };
    } else {
      return { ok: false, message: 'input 必须是字符串或 token 数组' };
    }
  }
  const inputText = input.kind === 'text' ? input.text : `[${input.tokens.length} tokens]`;

  let n = 1;
  if (body.n !== undefined && body.n !== null) {
    if (typeof body.n === 'boolean') return { ok: false, message: `n 必须是 0..${MAX_EDIT_N} 的整数` };
    const nRaw = Number(body.n);
    if (!Number.isInteger(nRaw)) return { ok: false, message: `n 必须是 0..${MAX_EDIT_N} 的整数` };
    if (nRaw === 0) n = 1; // legacy default (upstream ImageCount treats 0 as 1)
    else if (nRaw < 1 || nRaw > MAX_EDIT_N) return { ok: false, message: `n 必须是 0..${MAX_EDIT_N} 的整数` };
    else n = nRaw;
  }

  if (body.temperature !== undefined && body.temperature !== null) {
    if (typeof body.temperature === 'boolean') return { ok: false, message: 'temperature 必须在 0..2 之间' };
    const t = Number(body.temperature);
    if (!Number.isFinite(t) || t < 0 || t > 2) return { ok: false, message: 'temperature 必须在 0..2 之间' };
  }
  if (body.top_p !== undefined && body.top_p !== null) {
    if (typeof body.top_p === 'boolean') return { ok: false, message: 'top_p 必须在 0..1 之间' };
    const tp = Number(body.top_p);
    if (!Number.isFinite(tp) || tp < 0 || tp > 1) return { ok: false, message: 'top_p 必须在 0..1 之间' };
  }

  // Image-shaped clients may send size; upstream rejects the multiplication
  // sign with this exact hint, every other size handling is upstream-owned.
  if (body.size !== undefined && body.size !== null) {
    if (typeof body.size !== 'string') return { ok: false, message: 'size 必须是字符串' };
    if (body.size.includes('×')) {
      return { ok: false, message: "size an unexpected error occurred in the parameter, please use 'x' instead of the multiplication sign '×'" };
    }
  }

  let stream = false;
  if (body.stream !== undefined && body.stream !== null) {
    if (typeof body.stream !== 'boolean') return { ok: false, message: 'stream 必须是布尔值' };
    stream = body.stream;
  }

  let maxTokens = 16; // billing fallback only; edits has no max-output field
  if (body.max_tokens !== undefined && body.max_tokens !== null) {
    if (typeof body.max_tokens === 'boolean') return { ok: false, message: `max_tokens 必须是 0..${MAX_MAX_TOKENS} 的整数` };
    const mt = Number(body.max_tokens);
    if (!Number.isInteger(mt) || mt < 0 || mt > MAX_MAX_TOKENS) {
      return { ok: false, message: `max_tokens 必须是 0..${MAX_MAX_TOKENS} 的整数` };
    }
    maxTokens = mt;
  }

  const inputTokens = input.kind === 'tokens' ? input.tokens.length : estimateTextTokens(input.text);
  return {
    ok: true,
    model,
    instruction,
    input,
    inputText,
    inputChars: input.kind === 'text' ? input.text.length : input.tokens.length,
    n,
    stream,
    includeUsage: !!(body.stream_options && body.stream_options.include_usage),
    promptTokens: Math.max(1, inputTokens + estimateTextTokens(instruction)),
    maxTokens,
  };
}

// ---------- deterministic offline echo ----------

// The minimal real edit a no-upstream echo can honestly claim: strip
// trailing whitespace per line, collapse runs of blank lines, and trim the
// whole text. With no input to edit, fall back to the completions echo
// seeded by the instruction (same pseudo-text family as every other relay).
export function localEditedText(inputText, instruction, model = 'local') {
  const text = String(inputText ?? '');
  if (text.trim()) {
    return text.split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n')
      .replace(/\n{3,}/g, '\n\n').trim();
  }
  const r = buildLocalCompletionResponse({
    model: String(model || 'local'),
    prompts: [{ kind: 'text', text: String(instruction || '') }],
    n: 1, maxTokens: 16, promptTokens: 1, created: 0,
  });
  return r.ok ? r.body.choices[0].text : String(instruction || '');
}

// Build an OpenAI legacy edit response: object:"edit", one {text,index}
// choice per n, usage totals across choices (never a free call).
export function buildLocalEditResponse({ model, inputText = '', instruction = '', n = 1, promptTokens = 1, created } = {}) {
  if (!String(model || '').trim()) return { ok: false, message: 'model 不能为空' };
  const count = Math.max(1, Math.min(MAX_EDIT_N, Math.trunc(Number(n)) || 1));
  const now = Number(created) || Math.floor(Date.now() / 1000);
  const text = localEditedText(inputText, instruction, model);
  const perChoice = estimateTextTokens(text);
  const choices = Array.from({ length: count }, (_, i) => ({ text, index: i }));
  const pt = Math.max(1, Math.trunc(Number(promptTokens)) || estimateTextTokens(instruction));
  return {
    ok: true,
    body: {
      object: 'edit',
      created: now,
      model,
      choices,
      usage: {
        prompt_tokens: pt,
        completion_tokens: perChoice * count,
        total_tokens: pt + perChoice * count,
      },
    },
  };
}

// Prefer provider-reported usage; fall back to request-side estimates (the
// same never-free rule as the completions relay).
export function editUsageFromUpstream(parsed, fallbackPrompt, fallbackCompletion) {
  return completionUsageFromUpstream(parsed, fallbackPrompt, fallbackCompletion);
}

// Upstream sometimes returns HTTP 200 with a provider error envelope; treat
// those as failures so the reservation is freed.
export function editResponseError(parsed, status) {
  return completionResponseError(parsed, status);
}

// ---------- streaming frames (extension passthrough shape) ----------

export function buildEditStreamChunks({ created, model, texts = [], includeUsage = false, usage } = {}) {
  const now = Number(created) || Math.floor(Date.now() / 1000);
  const frames = texts.map((text, i) => ({
    object: 'edit', created: now, model,
    choices: [{ text: String(text ?? ''), index: i }],
  }));
  if (includeUsage && usage) {
    frames.push({ object: 'edit', created: now, model, choices: [], usage });
  }
  return frames;
}
