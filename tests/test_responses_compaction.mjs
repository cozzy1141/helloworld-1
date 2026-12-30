import assert from 'node:assert/strict';
import {
  RESPONSES_COMPACTION_FIELDS, normalizeResponsesCompactionRequest,
} from '../src/responses.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

t('all documented compaction fields are kept', () => {
  const input = {
    model: 'gpt-5.1', input: 'hello', instructions: 'be concise',
    previous_response_id: 'resp_1', parallel_tool_calls: true,
    prompt_cache_key: 'k', prompt_cache_options: { mode: 'explicit' },
    prompt_cache_retention: '24h', service_tier: 'auto',
  };
  assert.deepEqual(normalizeResponsesCompactionRequest(input), input);
});
t('field list matches upstream', () => {
  assert.deepEqual([...RESPONSES_COMPACTION_FIELDS], [
    'model', 'input', 'instructions', 'previous_response_id',
    'parallel_tool_calls', 'prompt_cache_key', 'prompt_cache_options',
    'prompt_cache_retention', 'service_tier',
  ]);
});
t('undocumented fields do not reach upstream', () => {
  const out = normalizeResponsesCompactionRequest({
    model: 'gpt-5.1', input: 'x', tools: [], reasoning: {}, text: {},
    temperature: 0.2, stream: true, store: true,
  });
  assert.deepEqual(out, { model: 'gpt-5.1', input: 'x' });
});
t('undefined fields are not materialised', () => {
  assert.deepEqual(normalizeResponsesCompactionRequest({ model: 'm', input: undefined }), { model: 'm' });
});
t('null values are preserved', () => {
  assert.deepEqual(normalizeResponsesCompactionRequest({ previous_response_id: null }), { previous_response_id: null });
});
t('non-object body becomes {}', () => {
  for (const v of [null, undefined, 'x', 42, true, []]) assert.deepEqual(normalizeResponsesCompactionRequest(v), {});
});
t('source is not mutated', () => {
  const src = { model: 'm', tools: [], input: 'x' };
  const out = normalizeResponsesCompactionRequest(src);
  assert.deepEqual(src, { model: 'm', tools: [], input: 'x' });
  assert.notEqual(out, src);
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
