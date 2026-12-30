import assert from 'node:assert/strict';
import {
  parseEnginesEmbeddingPath, buildGeminiEmbeddingRequest, geminiEmbeddingToChat,
} from '../src/embeddings.js';
import { channelSelectOptions } from '../src/channel_types.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

t('parses a plain model', () => assert.equal(parseEnginesEmbeddingPath('/v1/engines/text-embedding-004/embeddings'), 'text-embedding-004'));
t('decodes an encoded model', () => assert.equal(parseEnginesEmbeddingPath('/v1/engines/org%2Fmodel/embeddings'), 'org/model'));
t('rejects missing/extra segments', () => {
  assert.equal(parseEnginesEmbeddingPath('/v1/engines//embeddings'), null);
  assert.equal(parseEnginesEmbeddingPath('/v1/engines/a/b/embeddings'), null);
  assert.equal(parseEnginesEmbeddingPath('/v1/engines/a/embeddings/'), null);
});
t('rejects control/whitespace/bad encoding/oversize', () => {
  assert.equal(parseEnginesEmbeddingPath('/v1/engines/a%0Ab/embeddings'), null);
  assert.equal(parseEnginesEmbeddingPath('/v1/engines/a%20b/embeddings'), null);
  assert.equal(parseEnginesEmbeddingPath('/v1/engines/%E0%A4%A/embeddings'), null);
  assert.equal(parseEnginesEmbeddingPath('/v1/engines/' + 'x'.repeat(201) + '/embeddings'), null);
});
t('single text -> embedContent', () => {
  const r = buildGeminiEmbeddingRequest('m', [{ kind: 'text', text: 'hi' }]);
  assert.equal(r.action, 'embedContent');
  assert.deepEqual(r.body, { model: 'models/m', content: { parts: [{ text: 'hi' }] } });
});
t('batch -> batchEmbedContents', () => {
  const r = buildGeminiEmbeddingRequest('m', [{ kind: 'text', text: 'a' }, { kind: 'text', text: 'b' }]);
  assert.equal(r.action, 'batchEmbedContents');
  assert.equal(r.body.requests.length, 2);
});
t('dimensions -> outputDimensionality', () => {
  const r = buildGeminiEmbeddingRequest('m', [{ kind: 'text', text: 'x' }], { dimensions: 256 });
  assert.equal(r.body.outputDimensionality, 256);
});
t('token arrays -> text ids', () => {
  const r = buildGeminiEmbeddingRequest('m', [{ kind: 'tokens', tokens: [1, 2] }]);
  assert.equal(r.body.content.parts[0].text, '1 2');
});
t('single embedding response', () => {
  const out = geminiEmbeddingToChat({ embedding: { values: [0.1, 0.2] } }, { model: 'm', promptTokens: 3 });
  assert.deepEqual(out.data, [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }]);
  assert.deepEqual(out.usage, { prompt_tokens: 3, total_tokens: 3 });
});
t('batch embedding response', () => {
  const out = geminiEmbeddingToChat({ embeddings: [{ values: [1] }, { values: [2] }] }, { model: 'm' });
  assert.equal(out.data.length, 2);
  assert.deepEqual(out.data[1].embedding, [2]);
});
t('missing vectors -> null', () => {
  assert.equal(geminiEmbeddingToChat({}, { model: 'm' }), null);
  assert.equal(geminiEmbeddingToChat(null, { model: 'm' }), null);
});
t('engines selection allows Gemini + OpenAI-compatible', () => {
  const opts = channelSelectOptions('engines');
  assert.ok(!opts.excludeTypes.includes(24));
  assert.ok(!opts.excludeTypes.includes(1));
  assert.ok(opts.excludeTypes.includes(14));
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
