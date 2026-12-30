// NQ-02 FAIL ③ — `parallel_tool_calls` must survive the Claude rendering hop.
//
//   node --test tests/test_parallel_tool_calls.mjs
//   node tests/test_parallel_tool_calls.mjs
//
// Upstream parity target: `relaykit/relayconvert/internal/shared/claude/
// tool_choice.go:38-46` (`MapOpenAIToolChoice(toolChoice, parallelToolCalls)`),
// reached from both the chat and the Responses readers (oai_chat/
// to_claude_messages_req.go:93-96, oai_responses/to_claude_messages_req.go:59-60).
// The Go field is `DisableParallelToolUse bool` tagged
// `json:"disable_parallel_tool_use,omitempty"` (relaykit/dto/claude.go:225), so
// "not disabled" is encoded by OMITTING the key, not by sending `false`.
//
// Before the fix the canonical chat layer kept `parallel_tool_calls` (the
// Responses reader already wrote it) but `fromChatRequest(WIRE_ANTHROPIC)` never
// read it, and `chatToolChoiceToAnthropic` had no `disable_parallel_tool_use`
// output at all: `false` was silently dropped and Claude was free to call tools
// in parallel.
//
// The file is intentionally standalone: it is NOT wired into package.json's
// `test:unit` chain (that single-line `&&` chain is owned by the chain lane),
// and it only exercises src/protocol_convert.js (pure logic, no Worker/D1/net).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  fromChatRequest,
  toChatRequest,
  WIRE_RESPONSES,
} from '../src/protocol_convert.js';
import { WIRE_ANTHROPIC, WIRE_OPENAI } from '../src/channel_types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = {
  model: 'claude-x',
  max_tokens: 64,
  messages: [{ role: 'user', content: 'hi' }],
  tools: [
    {
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'w',
        parameters: { type: 'object', properties: { city: { type: 'string' } } },
      },
    },
  ],
};

const anth = (body) => fromChatRequest(WIRE_ANTHROPIC, { ...BASE, ...body });

// ---------- 1. the reported defect: false / no tool_choice ----------
test('parallel_tool_calls:false with no tool_choice -> {type:auto, disable_parallel_tool_use:true}', () => {
  const out = anth({ parallel_tool_calls: false });
  assert.deepEqual(out.tool_choice, {
    type: 'auto',
    disable_parallel_tool_use: true,
  });
});

// ---------- 2. true must not disable, and must not fake a false flag ----------
test('parallel_tool_calls:true with no tool_choice -> {type:auto} and the flag key is absent (Go omitempty parity)', () => {
  const out = anth({ parallel_tool_calls: true });
  assert.deepEqual(out.tool_choice, { type: 'auto' });
  assert.equal('disable_parallel_tool_use' in out.tool_choice, false);
});

// ---------- 3. field absent: nothing is synthesised ----------
test('no parallel_tool_calls and no tool_choice -> no tool_choice on the wire (unchanged behaviour)', () => {
  const out = anth({});
  assert.equal('tool_choice' in out, false);
  assert.equal(out.tool_choice, undefined);
});

// ---------- 4. explicit tool_choice combinations ----------
test('tool_choice:"auto" + false -> auto carries disable_parallel_tool_use:true', () => {
  assert.deepEqual(anth({ tool_choice: 'auto', parallel_tool_calls: false }).tool_choice, {
    type: 'auto',
    disable_parallel_tool_use: true,
  });
});

test('tool_choice:"required" + false -> any carries disable_parallel_tool_use:true', () => {
  assert.deepEqual(anth({ tool_choice: 'required', parallel_tool_calls: false }).tool_choice, {
    type: 'any',
    disable_parallel_tool_use: true,
  });
});

test('tool_choice:{function} + false -> tool carries the name and disable_parallel_tool_use:true', () => {
  const out = anth({
    tool_choice: { type: 'function', function: { name: 'get_weather' } },
    parallel_tool_calls: false,
  });
  assert.deepEqual(out.tool_choice, {
    type: 'tool',
    name: 'get_weather',
    disable_parallel_tool_use: true,
  });
});

test('tool_choice:"none" + false -> none stays none and is never disabled (upstream type != "none" guard)', () => {
  const out = anth({ tool_choice: 'none', parallel_tool_calls: false });
  assert.deepEqual(out.tool_choice, { type: 'none' });
  assert.equal('disable_parallel_tool_use' in out.tool_choice, false);
});

test('explicit tool_choice without parallel_tool_calls keeps its old shape', () => {
  assert.deepEqual(anth({ tool_choice: 'auto' }).tool_choice, { type: 'auto' });
  assert.deepEqual(
    anth({ tool_choice: { type: 'function', function: { name: 'get_weather' } } }).tool_choice,
    { type: 'tool', name: 'get_weather' },
  );
});

test('unmappable tool_choice object + false still falls back to auto + disable (nil-choice path)', () => {
  const out = anth({ tool_choice: {}, parallel_tool_calls: false });
  assert.deepEqual(out.tool_choice, { type: 'auto', disable_parallel_tool_use: true });
});

// ---------- 5. both canonical entry hops keep the field ----------
test('canonical chat from an OpenAI chat body keeps parallel_tool_calls:false', () => {
  const chat = toChatRequest(WIRE_OPENAI, {
    ...BASE,
    parallel_tool_calls: false,
  });
  assert.equal(chat.parallel_tool_calls, false);
  assert.deepEqual(fromChatRequest(WIRE_ANTHROPIC, chat).tool_choice, {
    type: 'auto',
    disable_parallel_tool_use: true,
  });
});

test('Responses client -> chat -> Claude carries parallel_tool_calls:false end to end', () => {
  const chat = toChatRequest(WIRE_RESPONSES, {
    model: 'gpt-x',
    input: 'hi',
    parallel_tool_calls: false,
    tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object', properties: {} } }],
  });
  assert.equal(chat.parallel_tool_calls, false);
  const out = fromChatRequest(WIRE_ANTHROPIC, chat);
  assert.deepEqual(out.tool_choice, { type: 'auto', disable_parallel_tool_use: true });
  // same body with parallel enabled must stay unflagged
  const outTrue = fromChatRequest(WIRE_ANTHROPIC, { ...chat, parallel_tool_calls: true });
  assert.deepEqual(outTrue.tool_choice, { type: 'auto' });
});

// ---------- 6. purity ----------
test('the canonical chat object is not mutated by the Claude hop', () => {
  const chat = { ...BASE, parallel_tool_calls: false, tool_choice: 'auto' };
  const snapshot = JSON.stringify(chat);
  const out = fromChatRequest(WIRE_ANTHROPIC, chat);
  assert.notEqual(out, chat);
  assert.equal(JSON.stringify(chat), snapshot);
  assert.deepEqual(out.tool_choice, { type: 'auto', disable_parallel_tool_use: true });
});

// ---------- 7. static evidence ----------
test('static evidence: the Claude renderer now reads parallel_tool_calls', () => {
  const src = readFileSync(join(HERE, '..', 'src', 'protocol_convert.js'), 'utf8');
  assert.match(src, /disable_parallel_tool_use/);
  assert.match(src, /function chatToolChoiceToAnthropic\(choice, parallelToolCalls\)/);
  assert.match(src, /chatToolChoiceToAnthropic\(c\.tool_choice, c\.parallel_tool_calls\)/);
});
