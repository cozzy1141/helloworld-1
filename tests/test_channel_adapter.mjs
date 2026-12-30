import assert from 'node:assert/strict';
import {
  WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI,
  OPENAI_ADAPTER, ANTHROPIC_ADAPTER, GEMINI_ADAPTER,
  adapterForProtocol, adapterForChannelType, adapterForRelay,
  isIdentityRelay, conversionFor, registerConverter, supportedConversions,
  nativeChannelTypesForProtocol,
} from '../src/channel_adapter.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

// ---- registry / resolution -------------------------------------------------

t('protocol lookup returns the native adapter', () => {
  assert.equal(adapterForProtocol('openai'), OPENAI_ADAPTER);
  assert.equal(adapterForProtocol('anthropic'), ANTHROPIC_ADAPTER);
  assert.equal(adapterForProtocol('gemini'), GEMINI_ADAPTER);
  assert.equal(adapterForProtocol('x'), null);
});

t('OpenAI-compatible channel types resolve to the OpenAI adapter', () => {
  for (const type of [1, 16, 17, 25, 26, 27, 31, 35, 40, 42, 43, 44, 45, 48, 53, 59, 60, 62, 63]) {
    assert.equal(adapterForChannelType(type), OPENAI_ADAPTER, `type ${type}`);
  }
});

t('native channel types resolve to their own adapter', () => {
  assert.equal(adapterForChannelType(14), ANTHROPIC_ADAPTER);
  assert.equal(adapterForChannelType(24), GEMINI_ADAPTER);
});

t('GAP-005 / GAP-006 registered types resolve to their native adapters', () => {
  // Static registry wiring: no loader hook or install() call is required.
  for (const [type, id] of [[3, 'azure'], [4, 'ollama'], [33, 'bedrock'], [34, 'cohere'], [41, 'vertex']]) {
    assert.equal(adapterForChannelType(type)?.id, id, `type ${type}`);
  }
});

t('unsupported / malformed channel types resolve to null', () => {
  for (const type of [58, 61, 1.5, -1, 'abc']) {
    assert.equal(adapterForChannelType(type), null, `type ${type}`);
  }
});

t('direct upstream speaks the source protocol', () => {
  assert.equal(adapterForChannelType(null), OPENAI_ADAPTER);
  assert.equal(adapterForChannelType('direct'), OPENAI_ADAPTER);
  assert.equal(adapterForChannelType(null, 'anthropic'), ANTHROPIC_ADAPTER);
  assert.equal(adapterForChannelType(undefined, 'gemini'), GEMINI_ADAPTER);
});

t('identity relays resolve for matching protocols', () => {
  assert.equal(adapterForRelay('openai', 1), OPENAI_ADAPTER);
  assert.equal(adapterForRelay('openai', 16), OPENAI_ADAPTER);
  assert.equal(adapterForRelay('anthropic', 14), ANTHROPIC_ADAPTER);
  assert.equal(adapterForRelay('gemini', 24), GEMINI_ADAPTER);
  assert.equal(adapterForRelay('openai', null), OPENAI_ADAPTER);
  assert.equal(adapterForRelay('anthropic', null), ANTHROPIC_ADAPTER);
});

t('cross-protocol relays fail closed before a converter exists', () => {
  assert.equal(adapterForRelay('openai', 14), null);
  assert.equal(adapterForRelay('anthropic', 1), null);
  assert.equal(adapterForRelay('openai', 24), null);
  assert.equal(adapterForRelay('gemini', 1), null);
  assert.equal(adapterForRelay('bogus', 1), null);
  assert.equal(adapterForRelay('openai', 1.5), null);
});

t('isIdentityRelay recognises same-protocol adapters', () => {
  assert.equal(isIdentityRelay('openai', OPENAI_ADAPTER), true);
  assert.equal(isIdentityRelay('anthropic', ANTHROPIC_ADAPTER), true);
  assert.equal(isIdentityRelay('openai', ANTHROPIC_ADAPTER), false);
  assert.equal(isIdentityRelay('openai', null), false);
});

// ---- adapter contract ------------------------------------------------------

t('OpenAI adapter builds endpoint, headers and body', () => {
  const a = OPENAI_ADAPTER;
  assert.equal(a.endpoint('https://api.openai.com/'), 'https://api.openai.com/v1/chat/completions');
  assert.deepEqual(a.authHeaders({ apiKey: 'sk-1' }), {
    'content-type': 'application/json', authorization: 'Bearer sk-1',
  });
  const body = { messages: [{ role: 'user', content: 'hi' }] };
  assert.deepEqual(a.buildChatRequest(body, { model: 'gpt-4o-mini', stream: true }), {
    messages: body.messages, model: 'gpt-4o-mini', stream: true,
  });
  assert.equal(body.model, undefined, 'input body must not be mutated');
  assert.equal(a.parseChatResponse({ id: 'x' }).id, 'x');
});

t('Anthropic adapter builds endpoint, auth and body', () => {
  const a = ANTHROPIC_ADAPTER;
  assert.equal(a.endpoint('https://api.anthropic.com/'), 'https://api.anthropic.com/v1/messages');
  assert.deepEqual(a.authHeaders({ apiKey: 'sk-ant', anthropicVersion: '2024-01-01' }), {
    'content-type': 'application/json',
    'anthropic-version': '2024-01-01',
    'x-api-key': 'sk-ant',
  });
  assert.equal(a.authHeaders({ apiKey: 'k' })['anthropic-version'], '2023-06-01');
  assert.equal(a.buildChatRequest({ max_tokens: 8 }, { model: 'claude-3', stream: true }).stream, true);
});

t('Gemini adapter puts model and action in the path', () => {
  const a = GEMINI_ADAPTER;
  assert.equal(
    a.endpoint('https://g/',
      { model: 'gemini-2.0-flash', stream: false }),
    'https://g/v1beta/models/gemini-2.0-flash:generateContent',
  );
  assert.equal(
    a.endpoint('https://g', { model: 'gemini-2.0-flash', stream: true }),
    'https://g/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse',
  );
  assert.equal(
    a.endpoint('https://g', { model: 'text-embedding-004', action: 'embedContent' }),
    'https://g/v1beta/models/text-embedding-004:embedContent',
  );
  assert.equal(
    a.endpoint('https://g', { model: 'models/gemini 2', stream: false }),
    'https://g/v1beta/models/models%2Fgemini%202:generateContent',
  );
  assert.deepEqual(a.authHeaders({ apiKey: 'g-key' }), {
    'content-type': 'application/json',
    'x-goog-api-key': 'g-key',
    authorization: 'Bearer g-key',
  });
  assert.deepEqual(a.authHeaders({}), { 'content-type': 'application/json' });
});

// ---- conversions -----------------------------------------------------------

t('identity conversion is reported without a converter', () => {
  const c = conversionFor('openai', 1);
  assert.deepEqual(c, { identity: true, from: 'openai', to: 'openai', converter: null });
  assert.equal(conversionFor('openai', 14), null);
});

t('registering a converter unlocks the cross-protocol adapter', () => {
  assert.equal(supportedConversions().length, 0);
  const converter = { request: () => ({}), response: () => ({}) };
  registerConverter('openai', 'anthropic', converter);
  assert.deepEqual(supportedConversions(), ['openai->anthropic']);
  assert.equal(adapterForRelay('openai', 14), ANTHROPIC_ADAPTER);
  const c = conversionFor('openai', 14);
  assert.equal(c.identity, false);
  assert.equal(c.from, 'openai');
  assert.equal(c.to, 'anthropic');
  assert.equal(c.converter, converter);
});

t('registerConverter rejects bad arguments', () => {
  assert.throws(() => registerConverter('openai', 'bogus', {}), /unknown protocol/);
  assert.throws(() => registerConverter('openai', 'openai', {}), /identity conversion/);
  assert.throws(() => registerConverter('anthropic', 'gemini', null), /converter must be an object/);
});

// ---- protocol ↔ channel-type matrix ---------------------------------------

t('native channel types per protocol', () => {
  assert.deepEqual(nativeChannelTypesForProtocol('openai'), [1]);
  assert.deepEqual(nativeChannelTypesForProtocol('anthropic'), [14]);
  assert.deepEqual(nativeChannelTypesForProtocol('gemini'), [24]);
  assert.deepEqual(nativeChannelTypesForProtocol('x'), []);
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);