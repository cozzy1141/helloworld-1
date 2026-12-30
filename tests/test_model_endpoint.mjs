import assert from 'node:assert/strict';
import {
  parseModelId, modelOwner, buildModelObject, buildAnthropicModelObject,
  buildModelNotFound, MODEL_CREATED, MODEL_CREATED_ISO,
} from '../src/model_endpoint.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

t('exact single model', () => assert.equal(parseModelId('/v1/models/gpt-4o'), 'gpt-4o'));
t('percent-encoded model', () => assert.equal(parseModelId('/v1/models/org%2Fmodel'), 'org/model'));
t('list path is not a model', () => assert.equal(parseModelId('/v1/models'), null));
t('trailing slash is not a model', () => assert.equal(parseModelId('/v1/models/'), null));
t('nested path is rejected', () => assert.equal(parseModelId('/v1/models/a/b'), null));
t('control chars are rejected', () => assert.equal(parseModelId('/v1/models/a%0Ab'), null));
t('whitespace is rejected', () => assert.equal(parseModelId('/v1/models/a%20b'), null));
t('oversized is rejected', () => assert.equal(parseModelId('/v1/models/' + 'x'.repeat(201)), null));
t('malformed percent-encoding is rejected', () => assert.equal(parseModelId('/v1/models/%E0%A4%A'), null));
t('other paths are ignored', () => assert.equal(parseModelId('/v1/chat/completions'), null));

t('known model owner comes from catalog vendor', () => {
  assert.equal(modelOwner('gpt-4o'), 'OpenAI');
  assert.equal(modelOwner('claude-sonnet-4-20250514'), 'Anthropic');
  assert.equal(modelOwner('gemini-2.5-pro'), 'Google');
});
t('unknown model owner is newapi', () => assert.equal(modelOwner('some-private-model'), 'newapi'));
t('OpenAI shape matches upstream', () => {
  assert.deepEqual(buildModelObject('gpt-4o-mini'), {
    id: 'gpt-4o-mini', object: 'model', created: MODEL_CREATED, owned_by: 'OpenAI',
  });
  assert.equal(MODEL_CREATED, 1626777600);
});
t('Anthropic shape matches upstream RFC3339 timestamp', () => {
  assert.deepEqual(buildAnthropicModelObject('claude-sonnet-4-20250514'), {
    id: 'claude-sonnet-4-20250514',
    created_at: MODEL_CREATED_ISO,
    display_name: 'claude-sonnet-4-20250514',
    type: 'model',
  });
});
t('not-found envelope is OpenAI-shaped and typed', () => {
  assert.deepEqual(buildModelNotFound('nope'), {
    error: {
      message: "The model 'nope' does not exist",
      type: 'invalid_request_error', param: 'model', code: 'model_not_found',
    },
  });
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
