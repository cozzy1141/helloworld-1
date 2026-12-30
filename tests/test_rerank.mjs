// Unit tests for src/rerank.js (iteration 31).
// Pure logic only; `node tests/test_rerank.mjs`.
import assert from 'node:assert/strict';
import {
  normalizeRerankRequest, buildLocalRerankResponse, usageFromUpstream,
  rerankResponseError, estimateTextTokens, requestPromptTokens,
  MAX_RERANK_DOCUMENTS, MAX_LOCAL_ECHO_DOCUMENTS, MAX_QUERY_CHARS, MAX_DOC_CHARS,
} from '../src/rerank.js';
import { computeQuota } from '../src/model_pricing.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const base = { model: 'jina-reranker-v2-base-multilingual', query: '什么是云服务器' };

console.log('== request normalisation ==');
t('accepts string documents', () => {
  const r = normalizeRerankRequest({ ...base, documents: ['云服务器介绍', '云数据库'] });
  assert.equal(r.ok, true);
  assert.equal(r.model, base.model);
  assert.equal(r.query, base.query);
  assert.deepEqual(r.documents, [{ text: '云服务器介绍' }, { text: '云数据库' }]);
  assert.equal(r.topN, 2);
  assert.equal(r.returnDocuments, false);
  assert.ok(r.promptTokens > 0);
});

t('accepts {text} object documents', () => {
  const r = normalizeRerankRequest({
    ...base, documents: [{ text: 'a doc' }, { text: 'b doc', extra: 1 }],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.documents, [{ text: 'a doc' }, { text: 'b doc' }]);
});

t('top_n positive integer accepted and clamped to document count', () => {
  const r = normalizeRerankRequest({ ...base, documents: ['a', 'b', 'c'], top_n: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.topN, 2);
  const clamp = normalizeRerankRequest({ ...base, documents: ['a'], top_n: 99 });
  assert.equal(clamp.topN, 1);
  const numeric = normalizeRerankRequest({ ...base, documents: ['a', 'b'], top_n: '2' });
  assert.equal(numeric.topN, 2);
});

t('return_documents toggle', () => {
  assert.equal(normalizeRerankRequest({ ...base, documents: ['a'], return_documents: true }).returnDocuments, true);
  assert.equal(normalizeRerankRequest({ ...base, documents: ['a'], return_documents: false }).returnDocuments, false);
});

t('rejects missing/invalid model', () => {
  assert.equal(normalizeRerankRequest({ query: 'q', documents: ['a'] }).ok, false);
  assert.equal(normalizeRerankRequest({ model: '', query: 'q', documents: ['a'] }).ok, false);
});

t('rejects missing/empty/non-string query', () => {
  assert.equal(normalizeRerankRequest({ model: 'm', documents: ['a'] }).ok, false);
  assert.equal(normalizeRerankRequest({ model: 'm', query: '', documents: ['a'] }).ok, false);
  assert.equal(normalizeRerankRequest({ model: 'm', query: 42, documents: ['a'] }).ok, false);
});

t('rejects over-long query', () => {
  const q = 'x'.repeat(MAX_QUERY_CHARS + 1);
  assert.equal(normalizeRerankRequest({ model: 'm', query: q, documents: ['a'] }).ok, false);
});

t('rejects missing/empty/over-count documents', () => {
  assert.equal(normalizeRerankRequest({ model: 'm', query: 'q' }).ok, false);
  assert.equal(normalizeRerankRequest({ model: 'm', query: 'q', documents: [] }).ok, false);
  const many = Array.from({ length: MAX_RERANK_DOCUMENTS + 1 }, (_, i) => 'd' + i);
  assert.equal(normalizeRerankRequest({ model: 'm', query: 'q', documents: many }).ok, false);
});

t('rejects invalid document elements', () => {
  assert.equal(normalizeRerankRequest({ model: 'm', query: 'q', documents: [''] }).ok, false);
  assert.equal(normalizeRerankRequest({ model: 'm', query: 'q', documents: [42] }).ok, false);
  assert.equal(normalizeRerankRequest({ model: 'm', query: 'q', documents: [null] }).ok, false);
  assert.equal(normalizeRerankRequest({ model: 'm', query: 'q', documents: [['a']] }).ok, false);
  assert.equal(normalizeRerankRequest({ model: 'm', query: 'q', documents: [{}] }).ok, false);
  const long = 'x'.repeat(MAX_DOC_CHARS + 1);
  assert.equal(normalizeRerankRequest({ model: 'm', query: 'q', documents: [long] }).ok, false);
});

t('rejects invalid top_n / return_documents', () => {
  for (const bad of [0, -1, 1.5, true, [], 'abc']) {
    assert.equal(normalizeRerankRequest({ model: 'm', query: 'q', documents: ['a'], top_n: bad }).ok, false, `top_n=${bad}`);
  }
  assert.equal(normalizeRerankRequest({ model: 'm', query: 'q', documents: ['a'], return_documents: 'yes' }).ok, false);
});

console.log('== token estimation ==');
t('estimateTextTokens is never zero', () => {
  assert.equal(estimateTextTokens(''), 1);
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.equal(estimateTextTokens('abcde'), 2);
});

t('requestPromptTokens sums query + each document', () => {
  const docs = [{ text: 'aaaa' }, { text: 'bbbbbbbb' }];
  assert.equal(requestPromptTokens('abcd', docs), estimateTextTokens('abcd') + 1 + 2);
});

console.log('== offline ranking ==');
t('result envelope matches upstream RerankResponse', () => {
  const norm = normalizeRerankRequest({
    ...base, query: '云服务器', documents: ['云服务器弹性计算', '无关内容'], top_n: 2,
  });
  const r = buildLocalRerankResponse({ model: norm.model, ...norm });
  assert.equal(r.ok, true);
  assert.ok(Array.isArray(r.body.results));
  assert.equal(typeof r.body.model, 'string');
  assert.equal(typeof r.body.usage.prompt_tokens, 'number');
  assert.equal(r.body.usage.completion_tokens, 0);
  assert.equal(r.body.usage.total_tokens, r.body.usage.prompt_tokens);
});

t('relevant document ranks above irrelevant one', () => {
  const r = buildLocalRerankResponse(build({
    query: '云服务器', documents: ['今天天气很好', '云服务器弹性计算服务'],
  }));
  assert.equal(r.body.results[0].index, 1);
  assert.ok(r.body.results[0].relevance_score > r.body.results[1].relevance_score);
});

t('scores are deterministic and within [0,1]', () => {
  const args = build({ query: '数据库', documents: ['云数据库服务', 'mysql 数据库', '无关'] });
  const a = buildLocalRerankResponse(args);
  const b = buildLocalRerankResponse(args);
  assert.deepEqual(a.body.results, b.body.results);
  for (const row of a.body.results) {
    assert.ok(row.relevance_score >= 0 && row.relevance_score <= 1);
  }
});

t('top_n truncates results', () => {
  const r = buildLocalRerankResponse(build({
    documents: ['a x', 'b x', 'c x'], top_n: 2,
  }));
  assert.equal(r.body.results.length, 2);
});

t('return_documents includes original document text', () => {
  const off = buildLocalRerankResponse(build({ documents: ['abc'], return_documents: false }));
  assert.equal(off.body.results[0].document, undefined);
  const on = buildLocalRerankResponse(build({ documents: ['abc'], return_documents: true }));
  assert.deepEqual(on.body.results[0].document, { text: 'abc' });
});

t('offline rejects oversized batches', () => {
  const docs = Array.from({ length: MAX_LOCAL_ECHO_DOCUMENTS + 1 }, (_, i) => 'doc ' + i);
  const r = buildLocalRerankResponse(build({ documents: docs }));
  assert.equal(r.ok, false);
});

t('index refers to original document position', () => {
  const r = buildLocalRerankResponse(build({
    query: 'z', documents: ['z z z', 'unrelated', 'z'], top_n: 3,
  }));
  const indices = r.body.results.map((x) => x.index).sort();
  assert.deepEqual(indices, [0, 1, 2]);
});

console.log('== upstream usage + soft errors ==');
t('usageFromUpstream prefers prompt_tokens then total then fallback', () => {
  assert.equal(usageFromUpstream({ usage: { prompt_tokens: 7, total_tokens: 9 } }, 3).prompt_tokens, 7);
  assert.equal(usageFromUpstream({ usage: { total_tokens: 9 } }, 3).prompt_tokens, 9);
  assert.equal(usageFromUpstream({}, 3).prompt_tokens, 3);
  assert.equal(usageFromUpstream({ usage: { prompt_tokens: 0 } }, 5).prompt_tokens, 5);
});

t('rerankResponseError detects soft errors', () => {
  assert.equal(rerankResponseError({ error: { message: 'bad' } }), 'bad');
  assert.equal(rerankResponseError({ code: 'invalid', message: 'oops' }), 'oops');
  assert.equal(rerankResponseError({ results: [] }), null);
  assert.equal(rerankResponseError(null), null);
});

console.log('== billing oracle (prompt-only, mirrors embeddings) ==');
t('computeQuota uses prompt tokens x model_ratio x group', () => {
  const model = 'jina-reranker-v2-base-multilingual';
  const cfg = { maps: {
    ModelRatio: { [model]: 10 }, CompletionRatio: {}, CacheRatio: {},
    CreateCacheRatio: {}, ModelPrice: {},
  } };
  const usage = { prompt_tokens: 20, completion_tokens: 0, total_tokens: 20 };
  const r = computeQuota({ model, usage, groupRatio: 2, cfg });
  assert.equal(r.quota, 20 * 10 * 2);
});

function build(overrides) {
  return normalizeRerankRequest({
    model: 'jina-reranker-v2-base-multilingual', query: 'q', documents: ['a'], ...overrides,
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
