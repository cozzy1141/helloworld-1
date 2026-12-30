// NQ-02 ⑤ — Responses → Claude: prepend a `user` turn when the conversation
// would otherwise open with `assistant`.
//
// Claude rejects a Messages request whose first message is not `user`
// ("messages: first message must use the user role"), so a Responses client
// that opens with an assistant item (prefill, or a `function_call` item) used
// to get a guaranteed 400. The 1495 triage (row ⑤) measured roles
// ["assistant","user"] for input [assistant/prefill, user/go].
//
// The fix mirrors upstream exactly: `relaykit/relayconvert/internal/oai_responses/
// to_claude_messages_req.go:345 ensureClaudeMessagesStartWithUser` (pinned
// bea3616473, blob 6e5d0a36fe6cb3b5108f941cd60b5ea574fe1ea6) prepends
//   {role:"user", content:[{type:"text", text:"..."}]}
// and nothing else. This suite pins that shape, the "no other message is
// reordered/rewritten" guarantee, and the negative case (no assistant first
// item → byte-identical output, no placeholder).
//
// usage: node tests/test_responses_claude_first_user.mjs
//        node --test tests/test_responses_claude_first_user.mjs

import assert from 'node:assert/strict';
import { toChatRequest, fromChatRequest, WIRE_RESPONSES } from '../src/protocol_convert.js';
import { WIRE_ANTHROPIC } from '../src/channel_types.js';

let pass = 0, fail = 0;
const failures = [];
function t(name, fn) {
  try { fn(); pass++; console.log(`ok ${pass + fail} - ${name}`); }
  catch (e) { fail++; failures.push([name, e]); console.log(`not ok ${pass + fail} - ${name}\n  ${e?.message || e}`); }
}

// The exact path /v1/responses takes for an Anthropic-model channel:
// Responses body → canonical chat → Claude body.
function responsesToClaude(body) {
  const chat = toChatRequest(WIRE_RESPONSES, body, { model: 'claude-test' });
  return fromChatRequest(WIRE_ANTHROPIC, chat, { model: 'claude-test' });
}

const PLACEHOLDER = [{ type: 'text', text: '...' }];

// ---- 1. the reported FAIL case: first item is assistant --------------------

t('⑤ assistant first → rendered roles start with user', () => {
  const claude = responsesToClaude({
    model: 'claude-test',
    input: [
      { role: 'assistant', content: [{ type: 'output_text', text: 'prefill' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'go' }] },
    ],
  });
  assert.deepEqual(claude.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal(claude.messages[0].role, 'user', 'first message must be user');
});

t('⑤ placeholder is the upstream minimal text block "..."', () => {
  const claude = responsesToClaude({
    model: 'claude-test',
    input: [{ role: 'assistant', content: [{ type: 'output_text', text: 'prefill' }] }],
  });
  assert.deepEqual(claude.messages[0], { role: 'user', content: PLACEHOLDER });
  // one block, text only — no image/tool_result smuggled into the placeholder
  assert.equal(claude.messages[0].content.length, 1);
  assert.equal(claude.messages[0].content[0].type, 'text');
});

t('⑤ existing messages keep order and content (only shifted by one)', () => {
  const claude = responsesToClaude({
    model: 'claude-test',
    input: [
      { role: 'assistant', content: [{ type: 'output_text', text: 'prefill' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'go' }] },
    ],
  });
  assert.deepEqual(claude.messages.slice(1), [
    { role: 'assistant', content: [{ type: 'text', text: 'prefill' }] },
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
  ]);
});

t('⑤ later assistant turns are never given a placeholder', () => {
  const claude = responsesToClaude({
    model: 'claude-test',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'again' }] },
    ],
  });
  assert.deepEqual(claude.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal(claude.messages.filter((m) => m.content.some((b) => b.text === '...')).length, 0);
});

// ---- 2. other shapes that would also open with assistant -------------------

t('⑤ leading function_call item also gets the user prefix', () => {
  const claude = responsesToClaude({
    model: 'claude-test',
    input: [
      { type: 'function_call', call_id: 'call_a', name: 'f', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'ok' },
    ],
  });
  assert.equal(claude.messages[0].role, 'user');
  assert.deepEqual(claude.messages[0].content, PLACEHOLDER);
  assert.equal(claude.messages[1].role, 'assistant');
  assert.equal(claude.messages[1].content[0].type, 'tool_use');
  assert.equal(claude.messages[2].content[0].type, 'tool_result');
});

t('⑤ system/developer items do not count as the first turn', () => {
  const claude = responsesToClaude({
    model: 'claude-test',
    instructions: 'be terse',
    input: [{ role: 'assistant', content: [{ type: 'output_text', text: 'prefill' }] }],
  });
  assert.equal(claude.system, 'be terse');
  assert.deepEqual(claude.messages.map((m) => m.role), ['user', 'assistant']);
});

// ---- 3. regressions: nothing changes when the list already starts user ----

t('regression: user-first conversation is untouched (no placeholder)', () => {
  const claude = responsesToClaude({
    model: 'claude-test',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] },
    ],
  });
  assert.deepEqual(claude.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
  ]);
  assert.ok(!JSON.stringify(claude.messages).includes('"..."'), 'no injected placeholder');
});

t('regression: plain string input / tool-result-first conversation unchanged', () => {
  const plain = responsesToClaude({ model: 'claude-test', input: 'just text' });
  assert.deepEqual(plain.messages, [{ role: 'user', content: [{ type: 'text', text: 'just text' }] }]);

  const toolFirst = responsesToClaude({
    model: 'claude-test',
    input: [{ type: 'function_call_output', call_id: 'call_a', output: 'ok' }],
  });
  // a tool result is rendered as a user turn → already starts with user
  assert.deepEqual(toolFirst.messages.map((m) => m.role), ['user']);
  assert.equal(toolFirst.messages[0].content[0].type, 'tool_result');
});

t('regression: empty conversation keeps messages [] (1445 §3.2-2.8 DIFF-OK)', () => {
  const claude = responsesToClaude({ model: 'claude-test', input: [] });
  assert.deepEqual(claude.messages, [], 'no placeholder for an empty conversation');
});

t('regression: chat-wire assistant-first request takes the same fix', () => {
  // fromChatRequest(ANTHROPIC) is also reached from the plain OpenAI chat wire.
  const claude = fromChatRequest(WIRE_ANTHROPIC, {
    model: 'claude-test',
    messages: [{ role: 'assistant', content: 'prefill' }, { role: 'user', content: 'go' }],
  }, { model: 'claude-test' });
  assert.deepEqual(claude.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(claude.messages[0].content, PLACEHOLDER);
});

// ---- 4. no collateral damage on the rest of the Claude request -------------

t('⑤ model / max_tokens / tools / tool_choice are unaffected', () => {
  const claude = responsesToClaude({
    model: 'claude-test',
    max_output_tokens: 256,
    tools: [{ type: 'function', name: 'f', parameters: { type: 'object', properties: { a: { type: 'string' } } } }],
    tool_choice: 'auto',
    input: [{ role: 'assistant', content: [{ type: 'output_text', text: 'prefill' }] }],
  });
  assert.equal(claude.model, 'claude-test');
  assert.equal(claude.max_tokens, 256);
  assert.equal(claude.tools.length, 1);
  assert.deepEqual(claude.tool_choice, { type: 'auto' });
  assert.deepEqual(claude.messages.map((m) => m.role), ['user', 'assistant']);
});

t('⑤ injected prefix is a fresh object per request (no shared mutable state)', () => {
  const body = () => ({
    model: 'claude-test',
    input: [{ role: 'assistant', content: [{ type: 'output_text', text: 'prefill' }] }],
  });
  const a = responsesToClaude(body());
  const b = responsesToClaude(body());
  assert.notEqual(a.messages[0], b.messages[0]);
  assert.notEqual(a.messages[0].content[0], b.messages[0].content[0]);
  a.messages[0].content[0].text = 'mutated';
  assert.equal(b.messages[0].content[0].text, '...');
});

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) {
  for (const [name, e] of failures) console.error(`\n${name}\n${e?.stack || e}`);
  process.exit(1);
}
