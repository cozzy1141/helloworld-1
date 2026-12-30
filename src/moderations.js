// newapi · OpenAI-compatible content moderation (iteration 35)
//
// Mirrors upstream new-api's moderation relay:
//   router/relay-router.go:164      -> POST /v1/moderations, RelayFormatOpenAI
//   middleware/distributor.go:519   -> empty model defaults to text-moderation-stable
//   relay/request_billing.go        -> prompt-token billing (completion_tokens = 0)
//   setting/ratio_setting/model_ratio.go:128 -> text-moderation-{stable,latest} = 0.1
//
// The Cloudflare build previously had no /v1/moderations branch in handleV1 at
// all, so any OpenAI SDK calling `client.moderations.create(...)` got a 404.
// This module owns request normalisation, the deterministic offline echo and
// the usage helper. It is dependency-free and side-effect-free so it can be
// unit tested outside the Worker runtime (same contract as embeddings.js).

// OpenAI caps a single moderation request at 128 inputs. Enforcing it at the
// edge keeps a Worker invocation bounded in CPU/memory.
export const MAX_MODERATION_INPUTS = 128;
export const MAX_TOKENS_PER_INPUT = 8192;
// The offline echo materialises every result in memory; accept a smaller batch
// than a real upstream passthrough.
export const MAX_LOCAL_ECHO_INPUTS = 64;

// Upstream distributor.go:519-523 (path-specific default) takes precedence
// over the generic text-request default (text-moderation-latest).
export const DEFAULT_MODERATION_MODEL = 'text-moderation-stable';
export const MODERATION_MODELS = Object.freeze([
  'text-moderation-stable',
  'text-moderation-latest',
  'omni-moderation-latest',
  'omni-moderation-2024-09-26',
]);

// OpenAI moderation categories. `omni-*` adds three more categories plus the
// category_applied_action map. Keep two ordered lists so the offline echo is
// byte-stable and matches the official result shape.
const TEXT_CATEGORIES = Object.freeze([
  'hate', 'hate/threatening', 'harassment', 'harassment/threatening',
  'self-harm', 'self-harm/intent', 'self-harm/instructions',
  'sexual', 'sexual/minors', 'violence', 'violence/graphic',
]);
const OMNI_EXTRA_CATEGORIES = Object.freeze([
  'illicit_behavior', 'illicit_violation', 'benign',
]);

export function isModerationModel(model) {
  return MODERATION_MODELS.includes(String(model || ''));
}

export function categoriesForModel(model) {
  return String(model || '').startsWith('omni-')
    ? [...TEXT_CATEGORIES, ...OMNI_EXTRA_CATEGORIES]
    : [...TEXT_CATEGORIES];
}

function isPlainObject(o) {
  return !!o && typeof o === 'object' && !Array.isArray(o);
}

// Mirrors the local chat/embedding token estimator (4 UTF-16 code units per
// token) so prompt-token billing is consistent across every relay protocol.
export function estimateTextTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 4));
}

// ---------- request validation ----------

// Normalise the OpenAI `input` field (string or string[]) into a list of
// strings and resolve the effective model. Returns
//   { ok:true, inputTexts, model, promptTokens, isOmni }
// or { ok:false, message }. Deliberately strict: a malformed request never
// reaches an upstream and never reserves/charges quota.
export function normalizeModerationRequest(body) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };
  const raw = body.input;
  if (raw === undefined || raw === null) return { ok: false, message: '缺少必填参数 input' };

  let inputTexts = [];
  if (typeof raw === 'string') {
    if (raw.length === 0) return { ok: false, message: 'input 不能为空字符串' };
    inputTexts = [raw];
  } else if (Array.isArray(raw)) {
    if (raw.length === 0) return { ok: false, message: 'input 不能为空数组' };
    if (!raw.every((x) => typeof x === 'string')) {
      return { ok: false, message: 'input 数组只能包含字符串' };
    }
    if (raw.some((x) => x.length === 0)) {
      return { ok: false, message: 'input 数组不能包含空字符串' };
    }
    inputTexts = raw.slice();
  } else {
    return { ok: false, message: 'input 必须是字符串或字符串数组' };
  }

  if (inputTexts.length > MAX_MODERATION_INPUTS) {
    return { ok: false, message: `input 数量过多（单次最多 ${MAX_MODERATION_INPUTS} 条）` };
  }

  let promptTokens = 0;
  for (const text of inputTexts) {
    const n = estimateTextTokens(text);
    if (n > MAX_TOKENS_PER_INPUT) {
      return { ok: false, message: `单条 input 超过 ${MAX_TOKENS_PER_INPUT} tokens 上限` };
    }
    promptTokens += n;
  }

  // Upstream distributor.go:519: an omitted/empty model defaults to
  // text-moderation-stable. An explicit but unknown model is rejected by the
  // caller via pricing.isKnownModel, so we only carry the value through here.
  const model = (typeof body.model === 'string' && body.model.trim())
    ? body.model.trim()
    : DEFAULT_MODERATION_MODEL;

  return {
    ok: true,
    inputTexts,
    model,
    promptTokens,
    isOmni: model.startsWith('omni-'),
  };
}

// ---------- deterministic offline echo ----------

function seedFromString(s) {
  // FNV-1a + avalanche (same family as embeddings.js), so similar inputs do
  // not share a score prefix and results stay stable across calls.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function xorshift32(state) {
  let x = state >>> 0;
  x ^= x << 13; x >>>= 0;
  x ^= x >>> 17;
  x ^= x << 5; x >>>= 0;
  return x >>> 0;
}

// Deterministic category scores in [0, 0.1) — i.e. a "clean" result. The
// offline path is a connectivity/demo fallback, not a real classifier; it
// never claims to have flagged content. Upstream passthrough is the source of
// truth for real moderation decisions.
function offlineCategoryScores(model, text) {
  const categories = categoriesForModel(model);
  let state = seedFromString(`${model}\u0000${text}`) || 0x9e3779b9;
  const scores = {};
  for (const category of categories) {
    state = xorshift32(state);
    // Round to 6 decimals; keep the payload small and reproducible.
    scores[category] = Math.round((state / 4294967296) * 0.1 * 1e6) / 1e6;
  }
  return scores;
}

// OpenAI Moderations response id prefix. Deterministic from input so repeated
// offline calls for the same text are byte-identical (mirrors chat echo).
function offlineModerationId(model, text) {
  return 'modr-' + seedFromString(`${model}\u0000${text}\u0000id`).toString(36);
}

// Build the deterministic offline response used when no upstream/channel is
// configured. `results` has exactly one entry per input, in request order.
export function buildLocalModerationResponse({ model, inputTexts, isOmni = false }) {
  if (!Array.isArray(inputTexts) || inputTexts.length === 0) {
    return { ok: false, message: 'input 不能为空' };
  }
  if (inputTexts.length > MAX_LOCAL_ECHO_INPUTS) {
    return {
      ok: false,
      message: `本地回显模式单次最多 ${MAX_LOCAL_ECHO_INPUTS} 条 input；请配置上游渠道`,
    };
  }
  const results = inputTexts.map((text) => {
    const scores = offlineCategoryScores(model, text);
    const result = {
      flagged: false,
      categories: {},
      category_scores: scores,
    };
    for (const category of Object.keys(scores)) result.categories[category] = false;
    // omni models add an all-null applied-action map (OpenAI shape).
    if (isOmni) {
      result.category_applied_action = {};
      for (const category of Object.keys(scores)) result.category_applied_action[category] = null;
    }
    return result;
  });
  const promptTokens = inputTexts.reduce((sum, text) => sum + estimateTextTokens(text), 0);
  return {
    ok: true,
    body: {
      id: offlineModerationId(model, inputTexts.join('\u0000')),
      model,
      results,
      // Most moderation providers omit usage; including our estimate keeps the
      // echo self-describing and lets the billing path stay uniform.
      usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
    },
  };
}

// Billing usage from an upstream response. Moderation has no completion
// tokens; a missing/zero/malformed upstream usage falls back to the local
// estimate so a provider that omits `usage` cannot make the request free.
export function moderationUsageFromUpstream(parsed, fallbackPromptTokens) {
  const prompt = Number(parsed?.usage?.prompt_tokens);
  const total = Number(parsed?.usage?.total_tokens);
  const fallback = Math.max(1, Math.trunc(Number(fallbackPromptTokens)) || 0);
  if (Number.isFinite(prompt) && prompt > 0) {
    return {
      prompt_tokens: Math.trunc(prompt),
      completion_tokens: 0,
      total_tokens: Number.isFinite(total) && total > 0 ? Math.trunc(total) : Math.trunc(prompt),
    };
  }
  return { prompt_tokens: fallback, completion_tokens: 0, total_tokens: fallback };
}

// Detect OpenAI-style soft errors returned with HTTP 200 (Upstream may wrap a
// provider error as `{error:{...}}` instead of a non-2xx status).
export function moderationResponseError(parsed) {
  if (!isPlainObject(parsed)) return 'upstream 返回了非 JSON 响应';
  const error = parsed.error;
  if (error) {
    const msg = typeof error === 'string' ? error : (error.message || 'upstream error');
    return String(msg);
  }
  if (!Array.isArray(parsed.results) || parsed.results.length === 0) {
    return 'upstream 响应缺少 results';
  }
  return '';
}
