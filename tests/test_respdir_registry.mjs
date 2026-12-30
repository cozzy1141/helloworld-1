// Registry-path coverage for non-streaming cross-protocol replies.
//
// D1 (reports/api-verify-nq02-6-20261201.md §6): converterFor(from, to) keys
// `from` = client wire and `to` = channel wire (see channel_adapter.js
// CONVERTERS `${source}->${adapter.protocol}`). A non-streaming upstream reply
// is in the CHANNEL wire, so converter.response() must call
// convertReply(channelWire, clientWire, reply) — i.e. (to, from). Before the
// fix it called (from, to), handing OpenAI clients an Anthropic-shaped body
// with empty text (and vice versa). These tests exercise only the registry
// path; tests/test_protocol_convert.mjs covers convertReply() directly.

import assert from 'node:assert/strict';
import { installProtocolConverters } from '../src/protocol_convert.js';
import {
  conversionFor, WIRE_OPENAI, WIRE_ANTHROPIC,
} from '../src/channel_adapter.js';
import { CHANNEL_TYPE_OPENAI, CHANNEL_TYPE_ANTHROPIC } from '../src/channel_types.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

installProtocolConverters();

const anthropicReply = {
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-x',
  content: [{ type: 'text', text: 'hello' }],
  stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 11, output_tokens: 7 },
};

const openaiReply = {
  id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'gpt-x',
  choices: [{
    index: 0,
    message: { role: 'assistant', content: 'hello' },
    finish_reason: 'stop',
  }],
  usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
};

t('registry response(): OpenAI client <- Anthropic channel keeps text and OpenAI shape', () => {
  const conv = conversionFor(WIRE_OPENAI, CHANNEL_TYPE_ANTHROPIC);
  assert.ok(conv && !conv.identity, 'expected a cross-wire converter');
  const out = conv.converter.response(anthropicReply, { model: 'claude-x' });

  // Client wire is OpenAI: chat.completion, not an Anthropic message envelope.
  assert.equal(out.object, 'chat.completion');
  assert.equal(out.type, undefined);
  assert.equal(out.choices[0].message.role, 'assistant');
  assert.equal(out.choices[0].message.content, 'hello', 'text must not be dropped');
  assert.equal(out.choices[0].finish_reason, 'stop');
  assert.equal(out.usage.prompt_tokens, 11);
  assert.equal(out.usage.completion_tokens, 7);
});

t('registry response(): Anthropic client <- OpenAI channel keeps text and Anthropic shape', () => {
  const conv = conversionFor(WIRE_ANTHROPIC, CHANNEL_TYPE_OPENAI);
  assert.ok(conv && !conv.identity, 'expected a cross-wire converter');
  const out = conv.converter.response(openaiReply, { model: 'gpt-x' });

  // Client wire is Anthropic: message envelope with text blocks, not choices.
  assert.equal(out.type, 'message');
  assert.equal(out.role, 'assistant');
  assert.equal(out.choices, undefined);
  assert.equal(out.content[0].type, 'text');
  assert.equal(out.content[0].text, 'hello', 'text must not be dropped');
  assert.equal(out.stop_reason, 'end_turn');
  assert.equal(out.usage.input_tokens, 11);
  assert.equal(out.usage.output_tokens, 7);
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
