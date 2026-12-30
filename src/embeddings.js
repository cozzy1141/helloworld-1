// newapi · OpenAI-compatible embeddings (iteration 24)
//
// Mirrors upstream new-api's embedding relay:
//   relay/embedding_handler.go          -> POST /v1/embeddings admission
//   relay/channel/openai/adaptor.go     -> /v1/embeddings passthrough
//   service/text_quota.go               -> prompt-only settlement
//
// The Cloudflare build previously only proxied chat-shaped protocols
// (chat/completions, Anthropic messages, Responses). Any RAG / semantic-search
// client calling /v1/embeddings got a 404. This module owns the request
// normalisation, the deterministic offline echo vector generator (local dev /
// no-upstream fallback, matching the chat echo behaviour) and the usage helper
// used for billing. Keep it dependency-free and side-effect-free so it can be
// unit tested outside the Worker runtime.

// OpenAI's documented batch ceiling and per-input token ceiling. Enforcing
// them at the edge keeps a single Worker invocation bounded in CPU/memory.
export const MAX_EMBEDDING_INPUTS = 2048;
export const MAX_TOKENS_PER_INPUT = 8192;
// The offline echo path materialises every vector in memory, so it accepts a
// much smaller batch than a real upstream passthrough.
export const MAX_LOCAL_ECHO_INPUTS = 64;
export const MAX_DIMENSIONS = 3072;

// Default output size per upstream / OpenAI. `dimensions` may only reduce the
// size of the text-embedding-3 family (same rule as OpenAI).
export const EMBEDDING_DIMENSIONS = Object.freeze({
  'text-embedding-3-small': 1536,
  'text-embedding-3-large': 3072,
  'text-embedding-ada-002': 1536,
  'text-embedding-004': 768,
  'gemini-embedding-001': 3072,
  'text-embedding-v1': 1536,
});

const DIMENSION_CAPABLE = Object.freeze(['text-embedding-3-small', 'text-embedding-3-large']);
const ENCODING_FORMATS = Object.freeze(['float', 'base64']);
const MAX_TOKEN_ID = 2 ** 31 - 1;

function isPlainObject(o) {
  return !!o && typeof o === 'object' && !Array.isArray(o);
}

function isTokenArray(value) {
  return Array.isArray(value) && value.every((x) => Number.isInteger(x));
}

// Mirrors the local chat token estimator (4 UTF-16 code units per token).
export function estimateTextTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 4));
}

export function estimateItemTokens(item) {
  if (!item) return 0;
  if (item.kind === 'tokens') return Math.max(1, item.tokens.length);
  return estimateTextTokens(item.text);
}

// ---------- request validation ----------

// Normalise the OpenAI `input` field into a list of items:
//   {kind:'text', text} | {kind:'tokens', tokens:[int,...]}
// Returns {ok:true, items, promptTokens, dimensions, encodingFormat} or
// {ok:false, message}. Deliberately strict: malformed input must not reach an
// upstream and must not reserve/charge quota.
export function normalizeEmbeddingRequest(body, { maxInputs = MAX_EMBEDDING_INPUTS } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };
  const raw = body.input;
  if (raw === undefined || raw === null) return { ok: false, message: '缺少必填参数 input' };

  let items = [];
  if (typeof raw === 'string') {
    if (raw.length === 0) return { ok: false, message: 'input 不能为空字符串' };
    items = [{ kind: 'text', text: raw }];
  } else if (Array.isArray(raw)) {
    if (raw.length === 0) return { ok: false, message: 'input 不能为空数组' };
    if (isTokenArray(raw)) {
      const bad = raw.find((x) => x < 0 || x > MAX_TOKEN_ID);
      if (bad !== undefined) return { ok: false, message: 'input token id 必须是 0..2^31-1 的整数' };
      items = [{ kind: 'tokens', tokens: raw.slice() }];
    } else if (raw.every((x) => typeof x === 'string')) {
      for (const text of raw) {
        if (text.length === 0) return { ok: false, message: 'input 数组不能包含空字符串' };
      }
      items = raw.map((text) => ({ kind: 'text', text }));
    } else if (raw.every((x) => isTokenArray(x))) {
      for (const tokens of raw) {
        const bad = tokens.find((x) => x < 0 || x > MAX_TOKEN_ID);
        if (bad !== undefined) return { ok: false, message: 'input token id 必须是 0..2^31-1 的整数' };
      }
      items = raw.map((tokens) => ({ kind: 'tokens', tokens: tokens.slice() }));
    } else {
      return { ok: false, message: 'input 必须是字符串、字符串数组、token 数组或 token 数组的数组' };
    }
  } else {
    return { ok: false, message: 'input 类型不受支持' };
  }

  if (items.length > maxInputs) {
    return { ok: false, message: `input 数量过多（单次最多 ${maxInputs} 条）` };
  }
  let promptTokens = 0;
  for (const item of items) {
    const n = estimateItemTokens(item);
    if (n > MAX_TOKENS_PER_INPUT) {
      return { ok: false, message: `单条 input 超过 ${MAX_TOKENS_PER_INPUT} tokens 上限` };
    }
    promptTokens += n;
  }

  // encoding_format (OpenAI: float | base64). Validated for every path so an
  // unsupported value never reaches a provider with surprising semantics.
  let encodingFormat = 'float';
  if (body.encoding_format !== undefined && body.encoding_format !== null) {
    if (typeof body.encoding_format !== 'string' || !ENCODING_FORMATS.includes(body.encoding_format)) {
      return { ok: false, message: 'encoding_format 仅支持 float 或 base64' };
    }
    encodingFormat = body.encoding_format;
  }

  let dimensions;
  if (body.dimensions !== undefined && body.dimensions !== null) {
    // Accept a JSON number (or a dashboard numeric string), but never booleans
    // or arrays: Number(true) === 1 and Number([]) === 0 would slip through.
    if (typeof body.dimensions !== 'number' && typeof body.dimensions !== 'string') {
      return { ok: false, message: `dimensions 必须是 1..${MAX_DIMENSIONS} 的整数` };
    }
    const d = Number(body.dimensions);
    if (!Number.isInteger(d) || d < 1 || d > MAX_DIMENSIONS) {
      return { ok: false, message: `dimensions 必须是 1..${MAX_DIMENSIONS} 的整数` };
    }
    dimensions = d;
  }

  return { ok: true, items, promptTokens, dimensions, encodingFormat };
}

// The text-embedding-3 family supports `dimensions`; other models do not.
export function localDimensionsFor(model, dimensions) {
  if (dimensions !== undefined) {
    if (!DIMENSION_CAPABLE.includes(model)) {
      return { ok: false, message: `模型 ${model} 不支持 dimensions 参数（仅 text-embedding-3-* 支持）` };
    }
    return { ok: true, dimensions };
  }
  const fallback = EMBEDDING_DIMENSIONS[model] || 1536;
  return { ok: true, dimensions: fallback };
}

// ---------- deterministic offline vectors ----------

function seedFromString(s) {
  // FNV-1a, then a final avalanche so similar prompts do not share a prefix.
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

// Deterministic, unit-normalised pseudo-embedding. The exact values are not
// meaningful; the contract is: stable for the same input/model/dims, length =
// dims, values in [-1, 1], L2 norm ~= 1.
export function embeddingVector(seedText, dimensions) {
  const dims = Math.max(1, Math.trunc(dimensions) || 1);
  let state = seedFromString(`${seedText}\u0000${dims}`);
  const out = new Array(dims);
  let norm = 0;
  for (let i = 0; i < dims; i++) {
    state = xorshift32(state || 0x9e3779b9);
    const v = (state / 4294967296) * 2 - 1;
    out[i] = v;
    norm += v * v;
  }
  const len = Math.sqrt(norm);
  if (len > 0) {
    for (let i = 0; i < dims; i++) {
      // Round to 6 decimals to keep the JSON payload small; avoid -0.
      const r = Math.round((out[i] / len) * 1e6) / 1e6;
      out[i] = r === 0 ? 0 : r;
    }
  }
  return out;
}

function base64FromBytes(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

// OpenAI `encoding_format: base64` = little-endian float32 bytes, base64.
export function encodeEmbeddingBase64(vector) {
  const bytes = new Uint8Array(vector.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < vector.length; i++) view.setFloat32(i * 4, vector[i], true);
  return base64FromBytes(bytes);
}

function itemSeed(item) {
  return item.kind === 'tokens' ? 'tokens:' + item.tokens.join(',') : 'text:' + item.text;
}

// Offline echo response used when no upstream/channel is configured. Keeps the
// local backtest (and `wrangler dev` demos) deterministic without network.
export function buildLocalEmbeddingResponse({ model, items, dimensions, encodingFormat = 'float' }) {
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, message: 'input 不能为空' };
  }
  if (items.length > MAX_LOCAL_ECHO_INPUTS) {
    return {
      ok: false,
      message: `本地回显模式单次最多 ${MAX_LOCAL_ECHO_INPUTS} 条 input；请配置上游渠道`,
    };
  }
  const dims = localDimensionsFor(model, dimensions);
  if (!dims.ok) return dims;
  const data = items.map((item, index) => {
    const vector = embeddingVector(itemSeed(item), dims.dimensions);
    return {
      object: 'embedding',
      index,
      embedding: encodingFormat === 'base64' ? encodeEmbeddingBase64(vector) : vector,
    };
  });
  const promptTokens = items.reduce((sum, item) => sum + estimateItemTokens(item), 0);
  return {
    ok: true,
    dimensions: dims.dimensions,
    body: {
      object: 'list',
      data,
      model,
      usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
    },
  };
}

// Billing usage from an upstream response. Embeddings have no completion
// tokens; a missing/zero/malformed upstream usage falls back to the local
// estimate so a provider that omits `usage` cannot make the request free.
// Parse `/v1/engines/<model>/embeddings` (upstream router/relay-router.go).
export function parseEnginesEmbeddingPath(pathname) {
  const path = String(pathname || '');
  const m = /^\/v1\/engines\/([^/]+)\/embeddings$/.exec(path);
  if (!m) return null;
  let model;
  try { model = decodeURIComponent(m[1]); } catch { return null; }
  if (!model || model.length > 200) return null;
  if (/[\u0000-\u001f\u007f\s]/.test(model)) return null;
  return model;
}

// Convert normalised embedding items into Gemini embedContent /
// batchEmbedContents requests. Gemini has no token-id input, so token arrays
// are rendered as space-separated ids (best-effort upstream behaviour).
export function buildGeminiEmbeddingRequest(model, items, { dimensions } = {}) {
  const list = Array.isArray(items) ? items : [];
  const contents = list.map((item) => ({
    content: {
      parts: [{
        text: item.kind === 'tokens' ? item.tokens.join(' ') : String(item.text ?? ''),
      }],
    },
  }));
  const outputDimensionality = Number(dimensions) > 0 ? { outputDimensionality: Number(dimensions) } : {};
  if (contents.length === 1) {
    return {
      action: 'embedContent',
      body: { model: `models/${model}`, ...contents[0], ...outputDimensionality },
    };
  }
  return {
    action: 'batchEmbedContents',
    body: {
      requests: contents.map((c) => ({
        model: `models/${model}`, ...c, ...outputDimensionality,
      })),
    },
  };
}

// Convert Gemini embedContent / batchEmbedContents responses into the
// OpenAI-compatible embeddings envelope. Returns null when no vector is present.
export function geminiEmbeddingToChat(parsed, { model, promptTokens = 0 } = {}) {
  const vectors = Array.isArray(parsed?.embeddings)
    ? parsed.embeddings.map((e) => e?.values).filter(Array.isArray)
    : (Array.isArray(parsed?.embedding?.values) ? [parsed.embedding.values] : []);
  if (!vectors.length) return null;
  return {
    object: 'list',
    data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })),
    model,
    usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
  };
}

export function usageFromUpstream(parsed, fallbackPromptTokens) {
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

export function embeddingDimensionsFor(model) {
  return EMBEDDING_DIMENSIONS[model] || 1536;
}
