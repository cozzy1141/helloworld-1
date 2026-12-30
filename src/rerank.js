// newapi · OpenAI-compatible rerank relay (iteration 31)
//
// Mirrors upstream new-api's rerank relay format (RelayFormatRerank):
//   router/relay-router.go          -> POST /v1/rerank
//   relay/rerank_handler.go         -> RerankHelper admission + settlement
//   relay/common_handler/rerank.go  -> Jina-compatible response conversion
//   relaykit/dto/rerank.go          -> RerankRequest / RerankResponse
//
// The Cloudflare build previously only proxied chat-shaped protocols plus
// embeddings/images/audio. A RAG client calling /v1/rerank (Cohere / Jina /
// Dify / RAGFlow / LlamaIndex) got a 404 into the static-asset fallback.
// Together with iteration 24's /v1/embeddings this completes the two-step
// "recall (embed) + rerank" pipeline that upstream exposes.
//
// This module owns request normalisation, the deterministic offline ranking
// echo (local dev / no-upstream fallback) and the upstream usage helper. Keep
// it free of Worker/DB dependencies so it can be unit tested with plain Node.

// Hard limits at the edge keep a single Worker invocation bounded. Upstream
// accepts an arbitrary []any documents list; we cap to avoid CPU/memory blowups
// and mirror OpenAI/Cohere style batch ceilings.
export const MAX_RERANK_DOCUMENTS = 1024;
export const MAX_LOCAL_ECHO_DOCUMENTS = 64;
export const MAX_QUERY_CHARS = 8192;
export const MAX_DOC_CHARS = 32768;

function isPlainObject(o) {
  return !!o && typeof o === 'object' && !Array.isArray(o);
}

// Same 4-UTF-16-code-unit-per-token estimator used by chat/embeddings/audio;
// Workers have no BPE tokenizer, and billing stays consistent across relays.
export function estimateTextTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 4));
}

// Upstream RerankRequest.GetTokenCountMeta joins every document (fmt.Sprintf
// "%v") plus a non-empty query with "\n" and counts the combined text. We sum
// per-item estimates (each >= 1) so empty objects still contribute a token,
// matching the "never free" billing rule in computeQuota.
export function requestPromptTokens(query, documents) {
  let total = estimateTextTokens(query); // query is validated non-empty
  for (const d of documents) total += estimateTextTokens(d.text);
  return Math.max(1, total);
}

// ---------- request validation ----------

// Normalise the Cohere/Jina-compatible rerank request into:
//   { ok:true, model, query, documents:[{text}], topN, returnDocuments,
//     promptTokens }
// or { ok:false, message }. Strict on malformed input: a bad request must
// never reach an upstream, reserve quota, or be billed.
export function normalizeRerankRequest(body, { maxDocuments = MAX_RERANK_DOCUMENTS } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };

  const model = body.model === undefined || body.model === null ? '' : String(body.model).trim();
  if (!model) return { ok: false, message: '缺少必填参数 model' };

  if (typeof body.query !== 'string' || body.query.length === 0) {
    return { ok: false, message: '缺少必填参数 query（非空字符串）' };
  }
  if (body.query.length > MAX_QUERY_CHARS) {
    return { ok: false, message: `query 超过 ${MAX_QUERY_CHARS} 字符上限` };
  }

  if (!Array.isArray(body.documents) || body.documents.length === 0) {
    return { ok: false, message: '缺少必填参数 documents（非空数组）' };
  }
  if (body.documents.length > maxDocuments) {
    return { ok: false, message: `documents 数量过多（单次最多 ${maxDocuments} 条）` };
  }

  // Upstream `documents []any` accepts strings or objects; the Jina/Cohere
  // wire contract is a string or {"text": string}. Normalise both to {text}.
  const documents = [];
  for (let i = 0; i < body.documents.length; i++) {
    const raw = body.documents[i];
    let text;
    if (typeof raw === 'string') text = raw;
    else if (isPlainObject(raw) && typeof raw.text === 'string') text = raw.text;
    else return { ok: false, message: `documents[${i}] 必须是字符串或含 text 字段的对象` };
    if (text.length === 0) return { ok: false, message: `documents[${i}] 不能为空字符串` };
    if (text.length > MAX_DOC_CHARS) {
      return { ok: false, message: `documents[${i}] 超过 ${MAX_DOC_CHARS} 字符上限` };
    }
    documents.push({ text });
  }

  // top_n: optional positive integer; clamped to document count (upstream /
  // Cohere return at most the number of documents supplied).
  let topN = documents.length;
  if (body.top_n !== undefined && body.top_n !== null) {
    const n = typeof body.top_n === 'string' && /^\d+$/.test(body.top_n)
      ? Number(body.top_n) : body.top_n;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
      return { ok: false, message: 'top_n 必须是正整数' };
    }
    topN = Math.min(n, documents.length);
  }

  // return_documents: optional bool, default false (upstream
  // RerankRequest.GetReturnDocuments returns false when nil).
  let returnDocuments = false;
  if (body.return_documents !== undefined && body.return_documents !== null) {
    if (typeof body.return_documents !== 'boolean') {
      return { ok: false, message: 'return_documents 必须是布尔值' };
    }
    returnDocuments = body.return_documents;
  }

  return {
    ok: true,
    model,
    query: body.query,
    documents,
    topN,
    returnDocuments,
    promptTokens: requestPromptTokens(body.query, documents),
  };
}

// ---------- deterministic offline ranking ----------

function termFrequency(text) {
  const counts = new Map();
  // Latin/digit runs stay whole words; each CJK ideograph becomes its own
  // term. Without splitting Han characters, a query "云服务器" would never
  // overlap a document "云服务器弹性计算" (both become one opaque token) and
  // every score would collapse to 0.
  const terms = String(text).toLowerCase().match(/[a-z0-9]+|[\p{Script=Han}]/gu) || [];
  for (const t of terms) counts.set(t, (counts.get(t) || 0) + 1);
  return counts;
}

function scoreDocument(queryTerms, docText) {
  const docTerms = termFrequency(docText);
  if (queryTerms.size === 0 || docTerms.size === 0) return 0;
  let overlap = 0;
  for (const [term, qCount] of queryTerms) {
    const dCount = docTerms.get(term) || 0;
    overlap += Math.min(qCount, dCount);
  }
  // Normalised overlap in (0,1]; a document sharing no term scores 0.
  const score = overlap / queryTerms.size;
  return Math.min(1, Math.round(score * 1e6) / 1e6);
}

// Stable pseudo-random tie-breaker derived from the document text so equal
// lexical scores still produce a deterministic ordering across calls.
function tieBreak(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) / 4294967296;
}

// Offline echo response used when no upstream/channel is configured. Mirrors
// the upstream RerankResponse shape:
//   { results:[{document?, index, relevance_score}], usage }
// Scores are deterministic (lexical overlap of query vs document) and results
// are sorted by score desc, then original index asc for stable ties.
export function buildLocalRerankResponse({ model, query, documents, topN, returnDocuments, promptTokens }) {
  if (!Array.isArray(documents) || documents.length === 0) {
    return { ok: false, message: 'documents 不能为空' };
  }
  if (documents.length > MAX_LOCAL_ECHO_DOCUMENTS) {
    return {
      ok: false,
      message: `本地回显模式单次最多 ${MAX_LOCAL_ECHO_DOCUMENTS} 条 documents；请配置上游渠道`,
    };
  }
  const queryTerms = termFrequency(query);
  const ranked = documents.map((d, index) => ({
    index,
    text: d.text,
    relevance_score: scoreDocument(queryTerms, d.text),
    tie: tieBreak(d.text),
  }));
  ranked.sort((a, b) => (
    (b.relevance_score - a.relevance_score) || (a.index - b.index) || (a.tie - b.tie)
  ));
  const limit = Math.max(1, Math.min(topN || documents.length, documents.length));
  const results = ranked.slice(0, limit).map((r) => {
    const row = { index: r.index, relevance_score: r.relevance_score };
    if (returnDocuments) row.document = { text: r.text };
    return row;
  });
  const prompt = Math.max(1, Math.trunc(Number(promptTokens)) || 0);
  return {
    ok: true,
    body: {
      results,
      model,
      usage: { prompt_tokens: prompt, completion_tokens: 0, total_tokens: prompt },
    },
  };
}

// ---------- upstream response helpers ----------

// Upstream common_handler sets Usage.PromptTokens = Usage.TotalTokens for
// Jina-style providers; ali sets PromptTokens from TotalTokens too. A provider
// that omits usage must not make the request free, so fall back to the local
// request-side estimate.
export function usageFromUpstream(parsed, fallbackPromptTokens) {
  const total = Number(parsed?.usage?.total_tokens);
  const prompt = Number(parsed?.usage?.prompt_tokens);
  const fallback = Math.max(1, Math.trunc(Number(fallbackPromptTokens)) || 0);
  const chosen = Number.isFinite(prompt) && prompt > 0 ? prompt
    : (Number.isFinite(total) && total > 0 ? total : fallback);
  const p = Math.trunc(chosen);
  return { prompt_tokens: p, completion_tokens: 0, total_tokens: p };
}

// Some providers return HTTP 200 with an error object in the body (upstream
// RelayErrorHandler / ali `code`). Detect that so we never bill a soft error
// as a successful rank.
export function rerankResponseError(parsed) {
  if (!isPlainObject(parsed)) return null;
  const e = parsed.error;
  if (isPlainObject(e) && typeof e.message === 'string') return e.message;
  if (typeof parsed.message === 'string' && (
    parsed.code || parsed.type || parsed.status === 'error'
  )) return parsed.message;
  return null;
}
