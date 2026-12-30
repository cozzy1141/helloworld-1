// newapi · OpenAI-compatible legacy Completions relay (iteration 33)
//
// Mirrors upstream new-api's text-completion relay format:
//   router/relay-router.go            -> POST /v1/completions (RelayFormatOpenAI)
//   relay/constant/relay_mode.go      -> RelayModeCompletions / Path2RelayMode
//   setting/ratio_setting/model_ratio.go -> legacy model ratios
//
// The Cloudflare build served chat / messages / responses / embeddings /
// rerank / images / audio, but *not* the original /v1/completions endpoint.
// Legacy SDKs, code-completion plugins and CLIs that still call
// `client.completions.create()` received a 404 into the static-asset fallback.
// This module owns request normalisation, the deterministic offline echo and
// the upstream usage helper. It is deliberately free of Worker/DB bindings so
// it can be unit-tested with plain Node and imported by the Worker.

// Edge limits: one Worker invocation must stay bounded. Upstream accepts an
// arbitrary prompt list; we cap the batch and string sizes like embeddings.
export const MAX_PROMPT_ITEMS = 128;
export const MAX_PROMPT_CHARS = 32768;
export const MAX_N = 128;
export const MAX_MAX_TOKENS = 32768;

function isPlainObject(o) {
  return !!o && typeof o === 'object' && !Array.isArray(o);
}

function isTokenArray(value) {
  return Array.isArray(value) && value.length > 0 && value.every((x) => Number.isInteger(x) && x >= 0);
}

// Same 4-UTF-16-code-unit-per-token estimator used by chat/embeddings/rerank/
// audio, so billing stays consistent across every relay format.
export function estimateTextTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 4));
}

function promptTokens(prompt) {
  if (prompt.kind === 'tokens') return Math.max(1, prompt.tokens.length);
  return estimateTextTokens(prompt.text);
}

// ---------- request validation ----------

// Normalise the OpenAI CompletionsRequest into:
//   { ok:true, model, prompts:[{kind,text|tokens}], n, maxTokens, stream,
//     suffix, echo, stop, includeUsage, promptTokens }
// or { ok:false, message }.
//
// `prompt` accepts a string, a string array, a token-id array, or an array of
// token-id arrays (OpenAI's `prompt` union). Mixed / nested types are rejected
// so a malformed body can never reach upstream or cost the user quota.
export function normalizeCompletionRequest(body) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };

  const model = String(body.model || '');
  if (!model) return { ok: false, message: '缺少必填参数 model' };

  const rawPrompt = body.prompt;
  if (rawPrompt === undefined || rawPrompt === null) {
    return { ok: false, message: '缺少必填参数 prompt' };
  }

  let prompts = [];
  if (typeof rawPrompt === 'string' || isTokenArray(rawPrompt)) {
    prompts = [toPrompt(rawPrompt)];
  } else if (Array.isArray(rawPrompt)) {
    if (rawPrompt.length === 0) return { ok: false, message: 'prompt 数组不能为空' };
    if (rawPrompt.length > MAX_PROMPT_ITEMS) {
      return { ok: false, message: `prompt 条数不能超过 ${MAX_PROMPT_ITEMS}` };
    }
    // An all-integer array is a single token sequence; an array of strings or
    // an array of token arrays is a batch. Mixing the two is invalid.
    const allStrings = rawPrompt.every((x) => typeof x === 'string');
    const allTokenArrays = rawPrompt.every((x) => isTokenArray(x));
    if (allStrings) prompts = rawPrompt.map((x) => ({ kind: 'text', text: x }));
    else if (allTokenArrays) prompts = rawPrompt.map((x) => ({ kind: 'tokens', tokens: x }));
    else return { ok: false, message: 'prompt 数组类型必须一致（字符串或 token 数组）' };
  } else {
    return { ok: false, message: 'prompt 必须是字符串、token 数组或它们的数组' };
  }

  for (const p of prompts) {
    if (p.kind === 'text') {
      if (!p.text.trim()) return { ok: false, message: 'prompt 不能为空字符串' };
      if (p.text.length > MAX_PROMPT_CHARS) {
        return { ok: false, message: `单条 prompt 不能超过 ${MAX_PROMPT_CHARS} 字符` };
      }
    }
  }

  const nRaw = body.n === undefined ? 1 : Number(body.n);
  if (!Number.isInteger(nRaw) || nRaw < 1 || nRaw > MAX_N) {
    return { ok: false, message: `n 必须是 1..${MAX_N} 的整数` };
  }

  let maxTokens = 16; // upstream/SDK default for text completions
  if (body.max_tokens !== undefined && body.max_tokens !== null) {
    const mt = Number(body.max_tokens);
    if (!Number.isInteger(mt) || mt < 0 || mt > MAX_MAX_TOKENS) {
      return { ok: false, message: `max_tokens 必须是 0..${MAX_MAX_TOKENS} 的整数` };
    }
    maxTokens = mt;
  }

  if (body.temperature !== undefined && body.temperature !== null) {
    const t = Number(body.temperature);
    if (!Number.isFinite(t) || t < 0 || t > 2) {
      return { ok: false, message: 'temperature 必须在 0..2 之间' };
    }
  }
  if (body.top_p !== undefined && body.top_p !== null) {
    const tp = Number(body.top_p);
    if (!Number.isFinite(tp) || tp < 0 || tp > 1) {
      return { ok: false, message: 'top_p 必须在 0..1 之间' };
    }
  }

  let stop = null;
  if (typeof body.stop === 'string' && body.stop.length) stop = [body.stop];
  else if (Array.isArray(body.stop)) {
    if (!body.stop.every((x) => typeof x === 'string')) {
      return { ok: false, message: 'stop 必须是字符串或字符串数组' };
    }
    stop = body.stop.filter((x) => x.length).slice(0, 4);
    if (!stop.length) stop = null;
  } else if (body.stop !== undefined && body.stop !== null) {
    return { ok: false, message: 'stop 必须是字符串或字符串数组' };
  }

  const promptTotal = prompts.reduce((sum, p) => sum + promptTokens(p), 0);
  return {
    ok: true,
    model,
    prompts,
    n: nRaw,
    maxTokens,
    stream: body.stream === true,
    suffix: typeof body.suffix === 'string' ? body.suffix : '',
    echo: body.echo === true,
    stop,
    includeUsage: !!(body.stream_options && body.stream_options.include_usage),
    promptTokens: Math.max(1, promptTotal),
  };
}

function toPrompt(value) {
  if (typeof value === 'string') return { kind: 'text', text: value };
  return { kind: 'tokens', tokens: value };
}

// ---------- deterministic offline echo ----------

// FNV-1a + xorshift32: same family as embeddings' offline vectors, giving a
// stable, reproducible echo for a given (prompt, model) with no upstream.
function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function pseudoWords(seed, count) {
  let s = seed || 0x9e3779b9;
  const words = ['the', 'answer', 'is', 'a', 'clear', 'result', 'of', 'this', 'request', 'text',
    'completion', 'echo', 'local', 'worker', 'token', 'value', 'can', 'be', 'used', 'here'];
  const out = [];
  for (let i = 0; i < count; i++) {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;  s >>>= 0;
    out.push(words[s % words.length]);
  }
  return out;
}

function promptDisplay(prompt) {
  return prompt.kind === 'text' ? prompt.text : `[${prompt.tokens.length} tokens]`;
}

// Build an OpenAI `text_completion` response. One choice per prompt × n, in the
// order OpenAI clients expect (prompt-major, then n). `usage` counts prompt
// tokens (echo included, like upstream) plus the generated completion tokens.
export function buildLocalCompletionResponse({ model, prompts, n, maxTokens, suffix = '', echo = false, promptTokens, created }) {
  if (!Array.isArray(prompts) || prompts.length === 0) return { ok: false, message: 'prompts 不能为空' };
  const count = Math.max(1, Math.min(MAX_N, Math.trunc(Number(n)) || 1));
  const cap = Math.max(0, Math.min(MAX_MAX_TOKENS, Math.trunc(Number(maxTokens)) || 0));
  const now = Number(created) || Math.floor(Date.now() / 1000);
  const choices = [];
  let completionTokens = 0;

  for (const prompt of prompts) {
    const base = promptDisplay(prompt);
    for (let i = 0; i < count; i++) {
      const seed = hash32(`${model}|${i}|${base}`);
      const wordCount = Math.max(4, Math.min(48, Math.ceil(cap / 4) + 4));
      let text = pseudoWords(seed, wordCount).join(' ');
      if (suffix) text += ' ' + suffix;
      if (echo) text = base + text;
      const ct = estimateTextTokens(text);
      completionTokens += ct;
      choices.push({ text, index: choices.length, logprobs: null, finish_reason: cap === 0 ? 'stop' : 'length' });
    }
  }

  const pt = Math.max(1, Math.trunc(Number(promptTokens)) || prompts.reduce((s, p) => s + promptTokens(p), 0));
  return {
    ok: true,
    body: {
      id: 'cmpl-' + hash32(`${model}|${now}|${base64of(prompts)}`).toString(16).padStart(8, '0'),
      object: 'text_completion',
      created: now,
      model,
      choices,
      usage: { prompt_tokens: pt, completion_tokens: completionTokens, total_tokens: pt + completionTokens },
    },
  };
}

function base64of(prompts) {
  const s = prompts.map(promptDisplay).join('|');
  // btoa is available in Workers and Node 16+.
  if (typeof btoa === 'function') return btoa(unescape(encodeURIComponent(s))).slice(0, 48);
  return Buffer.from(s, 'utf8').toString('base64').slice(0, 48);
}

// Prefer provider-reported usage; fall back to request-side estimates when a
// provider omits/zeroes fields. Never let a dirty field make the call free.
export function completionUsageFromUpstream(parsed, fallbackPrompt, fallbackCompletion) {
  const fp = Math.max(1, Math.trunc(Number(fallbackPrompt)) || 0);
  const fc = Math.max(0, Math.trunc(Number(fallbackCompletion)) || 0);
  const raw = parsed && typeof parsed.usage === 'object' && !Array.isArray(parsed.usage) ? parsed.usage : null;
  if (!raw) return { prompt_tokens: fp, completion_tokens: fc, total_tokens: fp + fc };
  const p = Number(raw.prompt_tokens);
  const c = Number(raw.completion_tokens);
  const prompt = Number.isFinite(p) && p > 0 ? Math.trunc(p) : fp;
  const completion = Number.isFinite(c) && c >= 0 ? Math.trunc(c) : fc;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

// Upstream sometimes returns HTTP 200 with a provider error envelope (quota
// exhausted, overloaded). Treat those as failures so the reservation is freed.
export function completionResponseError(parsed, status) {
  if (Number(status) >= 400) return true;
  if (!parsed || typeof parsed !== 'object') return false;
  const err = parsed.error;
  if (err && (typeof err.message === 'string' || typeof err.type === 'string')) return true;
  return false;
}

// Deterministic count of generated tokens for a local echo (used for streamed
// completion billing where the body is produced incrementally).
export function localCompletionTokens(prompts, n, maxTokens, suffix = '', echo = false) {
  const r = buildLocalCompletionResponse({ model: 'local', prompts, n, maxTokens, suffix, echo, promptTokens: 1 });
  return r.ok ? r.body.usage.completion_tokens : 0;
}

// ---------- streaming (text_completion chunks) ----------

// OpenAI's legacy completions stream uses `object:"text_completion"` frames
// with `choices[].text` (NOT `delta` like chat.completion.chunk). Build the
// list of frames for a local echo so index.js can enqueue them as SSE.
export function buildCompletionStreamChunks({ id, created, model, choices, includeUsage = false, usage }) {
  const frames = [];
  const now = Number(created) || Math.floor(Date.now() / 1000);
  for (const choice of choices) {
    // First frame carries the whole text (kept simple & deterministic); the
    // final frame for each index closes it with finish_reason.
    frames.push({
      id, object: 'text_completion', created: now, model,
      choices: [{ text: String(choice.text || ''), index: choice.index, logprobs: null, finish_reason: null }],
    });
    frames.push({
      id, object: 'text_completion', created: now, model,
      choices: [{ text: '', index: choice.index, logprobs: null, finish_reason: choice.finish_reason || 'stop' }],
    });
  }
  if (includeUsage && usage) {
    frames.push({ id, object: 'text_completion', created: now, model, choices: [], usage });
  }
  return frames;
}
