// tests/test_endpoint_types.mjs — NQ-05 / G9
//
// Upstream `common/endpoint_type.go` (GetEndpointTypesByChannelType) declares,
// per channel type, the endpoint set that channel may speak. Commit
// `51a1ceeaec` added the DeepSeek case (first released in upstream `04dfcbb`;
// absent from the pinned `185e1e5`):
//
//   case constant.ChannelTypeDeepSeek:            // = 43
//       endpointTypes = []constant.EndpointType{
//           EndpointTypeOpenAI, EndpointTypeOpenAIResponse, EndpointTypeAnthropic,
//       }
//
// This suite locks the Cloudflare-side metadata table (src/channel_types.js)
// and the probe-selection contract: an explicit ?endpoint_type= wins, an absent
// one falls back to the first declared endpoint, and unknown types declare
// nothing (so the legacy probe default is kept).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHANNEL_TYPE_DEEPSEEK,
  ENDPOINT_TYPES_BY_CHANNEL_TYPE,
  endpointTypesForChannelType,
  defaultEndpointTypeForChannelType,
} from '../src/channel_types.js';
import { resolveTestEndpoint } from '../src/channel_health.js';

test('DeepSeek channel type id matches upstream constant/channel.go', () => {
  assert.equal(CHANNEL_TYPE_DEEPSEEK, 43);
});

test('DeepSeek declares {openai, responses, anthropic} in upstream order', () => {
  assert.deepEqual(
    endpointTypesForChannelType(CHANNEL_TYPE_DEEPSEEK),
    ['openai', 'responses', 'anthropic'],
  );
  assert.deepEqual(
    endpointTypesForChannelType(43),
    ['openai', 'responses', 'anthropic'],
  );
  // Numeric strings are accepted the same way isOpenAICompatibleChannelType
  // accepts them (D1 rows / query params are strings).
  assert.deepEqual(
    endpointTypesForChannelType('43'),
    ['openai', 'responses', 'anthropic'],
  );
});

test('no endpoints are invented for undeclared or malformed types', () => {
  for (const type of [1, 14, 24, 41, 999, null, undefined, '', 1.5, 'abc', NaN]) {
    assert.deepEqual(endpointTypesForChannelType(type), [], `type ${String(type)}`);
  }
});

test('the table is the only declaration source (no wildcard default)', () => {
  assert.deepEqual(Object.keys(ENDPOINT_TYPES_BY_CHANNEL_TYPE), ['43']);
});

test('the returned array is a copy (callers cannot corrupt the table)', () => {
  const first = endpointTypesForChannelType(CHANNEL_TYPE_DEEPSEEK);
  first.push('gemini');
  first[0] = 'anthropic';
  assert.deepEqual(
    endpointTypesForChannelType(CHANNEL_TYPE_DEEPSEEK),
    ['openai', 'responses', 'anthropic'],
  );
});

test('probe default is the first declared endpoint', () => {
  assert.equal(defaultEndpointTypeForChannelType(CHANNEL_TYPE_DEEPSEEK), 'openai');
  assert.equal(defaultEndpointTypeForChannelType('43'), 'openai');
  // Undeclared types return '' so the caller keeps its legacy default.
  assert.equal(defaultEndpointTypeForChannelType(14), '');
  assert.equal(defaultEndpointTypeForChannelType(999), '');
  assert.equal(defaultEndpointTypeForChannelType(null), '');
});

test('deepseek: absent endpoint_type resolves to the declared default', () => {
  const ch = { type: CHANNEL_TYPE_DEEPSEEK };
  const inferred = defaultEndpointTypeForChannelType(ch.type);
  assert.equal(resolveTestEndpoint(ch, '').endpoint, inferred);
  assert.equal(resolveTestEndpoint(ch, undefined).endpoint, inferred);
  assert.equal(resolveTestEndpoint(ch, null).endpoint, inferred);
});

test('deepseek: explicit endpoint_type always wins over inference', () => {
  const ch = { type: CHANNEL_TYPE_DEEPSEEK };
  assert.equal(resolveTestEndpoint(ch, 'openai').endpoint, 'openai');
  assert.equal(resolveTestEndpoint(ch, 'responses').endpoint, 'responses');
  assert.equal(resolveTestEndpoint(ch, 'anthropic').endpoint, 'anthropic');
  // Documented aliases still apply before the channel type is considered.
  assert.equal(resolveTestEndpoint(ch, 'claude').endpoint, 'anthropic');
});

test('every declared deepseek endpoint is probeable (no local rejection)', () => {
  for (const ep of endpointTypesForChannelType(CHANNEL_TYPE_DEEPSEEK)) {
    const res = resolveTestEndpoint({ type: CHANNEL_TYPE_DEEPSEEK }, ep);
    assert.equal(res.error, undefined, `endpoint ${ep}`);
    assert.equal(res.endpoint, ep);
  }
});

test('undeclared types keep the pre-G9 probe behaviour', () => {
  // Anthropic / Gemini channels still resolve from their native wire format,
  // even though they declare no endpoint set in the G9 table.
  assert.equal(resolveTestEndpoint({ type: 14 }, '').endpoint, 'anthropic');
  assert.equal(resolveTestEndpoint({ type: 24 }, '').endpoint, 'gemini');
  assert.equal(resolveTestEndpoint({ type: 1 }, '').endpoint, 'openai');
  assert.equal(resolveTestEndpoint({}, '').endpoint, 'openai');
});
