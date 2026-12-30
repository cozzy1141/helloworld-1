// NQ-02 · Responses → Anthropic Messages: equivalence proof (tests only).
//
// Upstream (QuantumNous/new-api @ bea3616473) added DIRECT converters between
// the OpenAI Responses wire format and Claude Messages. This build has no such
// direct converter; it reaches the same target by composing two conversions
// through ONE canonical intermediate (OpenAI chat):
//
//   Responses client  --toChatRequest(RESPONSES)-->  canonical chat
//                     --fromChatRequest(ANTHROPIC)-->  Claude request
//
// So "is a direct converter needed?" is answered by comparing the composed
// path against upstream's byte-level golden snapshots, point by point. This
// file is that comparison. It changes no implementation.
//
// ORACLE (vendored verbatim under tests/fixtures/nq02/, git blob sha1 pinned
// below and verified at runtime — the bytes are upstream's, not a transcription):
//   request/openai_responses_to_claude.golden.json   blob c9371fed71242ebfca00305868fe74109e3595bc
//   response/claude_to_openai_responses.golden.json  blob e27e09a7b746718c2f30089c566c8cc1cbb19d98
//   stream/claude_to_openai_responses.golden.json    blob 2fe0ebbd94746cc8d1f2befdc287e0019547e9ad
//   stream/openai_responses_to_claude.golden.json    blob b43ea91e72dae205a3487c7382bb383e331b4116
// Input fixtures are the exact ones upstream's golden_test.go
// (blob 3f1398d1d0f486c8eb7fe8150f45797353ec779f) feeds through ConvertRequest.
//
// Every point is one of:
//   EQUIVALENT — same semantic value on both sides (representation may differ
//                where the wire format allows both spellings; noted inline);
//   DIFF       — a real, reproducible difference. Locked here: the assertion
//                pins THIS build's current value, so fixing src/ makes this
//                file fail loudly instead of silently drifting.
// The DIFF inventory is reported in
// reports/newapi-nq02-responses-anthropic-20261201.md; nothing is fixed here.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  toChatRequest, fromChatRequest, toChatReply, fromChatReply, convertStream,
  WIRE_RESPONSES,
} from '../src/protocol_convert.js';
import { WIRE_ANTHROPIC, hasConverter } from '../src/channel_adapter.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures', 'nq02');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

// ---- fixture provenance ----------------------------------------------------

function gitBlobSha1(buf) {
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

const GOLDEN_BLOBS = {
  'upstream-request-openai_responses_to_claude.golden.json': 'c9371fed71242ebfca00305868fe74109e3595bc',
  'upstream-response-claude_to_openai_responses.golden.json': 'e27e09a7b746718c2f30089c566c8cc1cbb19d98',
  'upstream-stream-claude_to_openai_responses.golden.json': '2fe0ebbd94746cc8d1f2befdc287e0019547e9ad',
  'upstream-stream-openai_responses_to_claude.golden.json': 'b43ea91e72dae205a3487c7382bb383e331b4116',
};

function golden(name) {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
}

// ---- upstream fixtures (verbatim from golden_test.go fixtureRequests() /
// fixtureResponses() / fixtureStreamChunks()) -------------------------------

const RESPONSES_REQUEST = {
  model: 'gpt-test',
  stream: true,
  max_output_tokens: 1024,
  instructions: 'You are a helpful assistant.',
  input: [
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'What is in this image?' },
        { type: 'input_image', image_url: 'https://example.com/cat.png' },
      ],
    },
    { type: 'function_call', call_id: 'call_abc', name: 'get_weather', arguments: '{"city":"Paris"}' },
    { type: 'function_call_output', call_id: 'call_abc', output: '15 degrees' },
  ],
  tools: [{
    type: 'function',
    name: 'get_weather',
    description: 'Get weather by city',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  }],
};

const CLAUDE_RESPONSE = {
  id: 'msg_fixed',
  type: 'message',
  role: 'assistant',
  model: 'claude-test',
  content: [
    { type: 'text', text: 'The answer is 42.' },
    { type: 'tool_use', id: 'toolu_abc', name: 'get_weather', input: { city: 'Paris' } },
  ],
  stop_reason: 'tool_use',
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
};

const RESPONSES_STREAM_CHUNKS = [
  { type: 'response.output_text.delta', delta: 'Hello' },
  { type: 'response.output_text.delta', delta: ' world' },
  {
    type: 'response.completed',
    response: {
      id: 'resp_fixed', object: 'response', status: 'completed', model: 'gpt-test',
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
    },
  },
];

const CLAUDE_STREAM_CHUNKS = [
  { type: 'message_start', message: { id: 'msg_fixed', type: 'message', role: 'assistant', model: 'claude-test', content: [], usage: { input_tokens: 4, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello world' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
];

// ---- helpers ---------------------------------------------------------------

const sseResponse = (chunks) => new Response(
  chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(''),
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
);

// The composed path: Responses body → canonical chat → Claude body.
const responsesToClaude = (body) => fromChatRequest(
  WIRE_ANTHROPIC,
  toChatRequest(WIRE_RESPONSES, body, { model: body.model }),
  { model: body.model },
);

// The composed path: Claude reply → canonical chat → Responses object.
const claudeToResponses = (reply, model = reply.model) => fromChatReply(
  WIRE_RESPONSES,
  toChatReply(WIRE_ANTHROPIC, reply, { model }),
  { model },
);

async function frames(resp) {
  const text = await new Response(resp.body).text();
  const out = [];
  for (const raw of text.split('\n\n')) {
    const block = raw.trim();
    if (!block) continue;
    const ev = /^event: (.*)$/m.exec(block);
    const dt = /^data: (.*)$/m.exec(block);
    out.push({ event: ev ? ev[1] : null, data: dt ? JSON.parse(dt[1]) : null });
  }
  return out;
}

// Claude request/reply normalisation shared by "ours" and the golden snapshot.
function systemText(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
  return undefined;
}
function blocksOf(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}
function imageForm(source) {
  if (!source) return 'absent';
  if (source.type === 'url') return 'url';
  if (source.type === 'base64') return 'base64';
  return String(source.type);
}
// Everything except the image `source` payload, so the one representation
// difference can be asserted on its own instead of poisoning the whole diff.
function requestPoints(req) {
  const messages = (req.messages || []).map((m) => ({
    role: m.role,
    blocks: blocksOf(m.content).map((b) => (b.type === 'image' ? { type: 'image' } : b)),
  }));
  const firstImage = blocksOf((req.messages || [])[0]?.content).find((b) => b.type === 'image');
  return {
    model: req.model,
    'system.text': systemText(req.system),
    max_tokens: req.max_tokens ?? null,
    stream: req.stream ?? null,
    temperature: req.temperature ?? null,
    top_p: req.top_p ?? null,
    stop_sequences: req.stop_sequences ?? null,
    'messages[]': messages,
    'tools[]': (req.tools || []).map((tool) => ({
      name: tool.name, description: tool.description ?? null, input_schema: tool.input_schema,
    })),
    'messages[0].image.source.form': imageForm(firstImage && firstImage.source),
  };
}

const REQUEST_EQUIVALENT_POINTS = [
  'model', 'system.text', 'max_tokens', 'stream', 'temperature', 'top_p',
  'stop_sequences', 'messages[]', 'tools[]',
];

console.log('\n== NQ-02 responses -> anthropic equivalence ==');

// ---- 0. oracle provenance --------------------------------------------------

t('0.1 vendored upstream goldens are byte-identical to their git blobs', () => {
  for (const [name, sha] of Object.entries(GOLDEN_BLOBS)) {
    const buf = readFileSync(join(FIXTURES, name));
    assert.equal(gitBlobSha1(buf), sha, `${name} does not match upstream blob ${sha}`);
  }
});

t('0.2 upstream request golden is the Claude body for the Responses fixture', () => {
  const g = golden('upstream-request-openai_responses_to_claude.golden.json');
  assert.equal(g.model, 'gpt-test');
  assert.equal(g.max_tokens, 1024);
  assert.equal(g.stream, true);
  assert.deepEqual(g.messages.map((m) => m.role), ['user', 'assistant', 'user']);
});

// ---- 1. request: Responses body -> Claude body ----------------------------
// Oracle: request/openai_responses_to_claude.golden.json (upstream direct
// converter oai_responses/to_claude_messages_req.go, blob 6e5d0a36).

const upstreamRequest = golden('upstream-request-openai_responses_to_claude.golden.json');
const ourRequest = responsesToClaude(RESPONSES_REQUEST);
const ourPoints = requestPoints(ourRequest);
const upPoints = requestPoints(upstreamRequest);

for (const point of REQUEST_EQUIVALENT_POINTS) {
  t(`1.${point} == upstream golden`, () => {
    assert.deepEqual(ourPoints[point], upPoints[point]);
  });
}

// The spec's named points, spelled out (same values, sharper evidence).
t('1.tools[0].input_schema is the caller schema, verbatim', () => {
  assert.deepEqual(ourPoints['tools[]'][0].input_schema, {
    type: 'object', properties: { city: { type: 'string' } }, required: ['city'],
  });
  assert.deepEqual(ourPoints['tools[]'], upPoints['tools[]']);
});

t('1.max_tokens comes from max_output_tokens (1024, not the 4096 default)', () => {
  assert.equal(ourRequest.max_tokens, 1024);
});

t('1.system is the same text (ours: string, upstream: one text block)', () => {
  assert.equal(ourRequest.system, 'You are a helpful assistant.');
  assert.deepEqual(upstreamRequest.system, [{ type: 'text', text: 'You are a helpful assistant.' }]);
  assert.equal(ourPoints['system.text'], upPoints['system.text']);
});

t('1.DIFF image source: ours passes the URL through, upstream inlines base64', () => {
  // Upstream resolves every image source through the host media resolver
  // (relaymedia.ResolveBase64Data + sharedclaude.MediaBlock); the golden was
  // recorded with a stub resolver returning "aGVsbG8="/"image/png".
  assert.equal(ourPoints['messages[0].image.source.form'], 'url');
  assert.equal(upPoints['messages[0].image.source.form'], 'base64');
  const ourImage = ourRequest.messages[0].content.find((b) => b.type === 'image');
  const upImage = upstreamRequest.messages[0].content.find((b) => b.type === 'image');
  assert.deepEqual(ourImage, { type: 'image', source: { type: 'url', url: 'https://example.com/cat.png' } });
  assert.deepEqual(upImage, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } });
});

t('1.stop_sequences: neither side maps a Responses stop field (equivalent omission)', () => {
  // to_claude_messages_req.go never assigns ClaudeRequest.StopSequences, and
  // the canonical-chat bridge drops `stop` for a Responses source as well.
  const withStop = responsesToClaude({ ...RESPONSES_REQUEST, stop: ['END'], stop_sequences: ['END'] });
  assert.equal(withStop.stop_sequences, undefined);
  assert.equal(upstreamRequest.stop_sequences, undefined);
});

// ---- 2. request: known differences (locked: current value pinned) ----------
//
// Each entry records what THIS build does today. "upstream" quotes the
// upstream behaviour with its file:line; where no golden covers the input the
// note says SOURCE (read from bea3616473, not executed here).

t('2.DIFF max_tokens default: ours 4096, upstream ErrMissingMaxTokens', () => {
  // SOURCE to_claude_messages_req.go:70-95 — MaxTokens is set only from
  // max_output_tokens or a configured convmeta default, else the converter
  // returns sharedclaude.ErrMissingMaxTokens.
  const out = responsesToClaude({ model: 'm', input: 'hi' });
  assert.equal(out.max_tokens, 4096);
});

t('2.EQUIV assistant-first input: both prepend a user turn carrying "..."', () => {
  // SOURCE ensureClaudeMessagesStartWithUser() (to_claude_messages_req.go:159-162,
  // helper :345-361). Upstream inserts {role:"user",content:[{type:"text",
  // text:"..."}]} when the conversation starts with a non-user turn; verified
  // byte-for-byte against QuantumNous/new-api @ 185e1e5 (see §1.4 ① of
  // reports/newapi-q1-mergeprep-relay-20261203.md). This build now matches.
  const out = responsesToClaude({
    model: 'm',
    input: [
      { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    ],
  });
  assert.deepEqual(out.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(out.messages[0].content, [{ type: 'text', text: '...' }]);
});

t('2.DIFF empty conversation: ours sends no messages, upstream sends "..."', () => {
  // SOURCE to_claude_messages_req.go:167-173 fills empty parts with a text
  // block whose value is "...".
  const out = responsesToClaude({ model: 'm', input: [{ type: 'message', role: 'user', content: [] }] });
  assert.deepEqual(out.messages, []);
});

t('2.DIFF input_file: ours drops the part, upstream emits a document block', () => {
  // SOURCE responsesInputContentToClaudeMediaMessages(): input_image/input_file
  // are resolved to base64 and mapped through sharedclaude.MediaBlock
  // (document block for input_file). Our Responses reader only knows
  // input_text and input_image.
  const out = responsesToClaude({
    model: 'm',
    input: [{
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'see' }, { type: 'input_file', file_id: 'file_1' }],
    }],
  });
  assert.deepEqual(out.messages[0].content, [{ type: 'text', text: 'see' }]);
});

t('2.EQUIV reasoning: both render claude thinking with the 80% budget cap', () => {
  // SOURCE to_claude_messages_req.go:62-68 calls reasoning.FromOpenAIResponses
  // then sharedclaude.ApplyReasoning(..., crossProtocol=true) → RenderClaude(),
  // which sets req.Thinking. effort:high over max_tokens 4096 ⇒
  // {type:"enabled",budget_tokens:3276} (80% × 4096 = 3276.8, truncated).
  // Verified against QuantumNous/new-api @ 185e1e5 (§1.4 ②); the mapping detail
  // lives in reports/nq02-reasoning-effort-20261201.md §3, and seg149
  // test_reasoning_effort.mjs already holds the line in the chain.
  const out = responsesToClaude({ model: 'm', input: 'hi', reasoning: { effort: 'high' } });
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 3276 });
});

t('2.DIFF trailing assistant text: ours keeps it, upstream omits it', () => {
  // SOURCE omitTrailingAssistantText(...) (to_claude_messages_req.go:180-190)
  // drops a trailing assistant turn that carries no tool_use.
  const out = responsesToClaude({
    model: 'm',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a' }] },
    ],
  });
  assert.deepEqual(out.messages.map((m) => m.role), ['user', 'assistant']);
});

t('2.EQUIV parallel_tool_calls: both nest disable_parallel_tool_use inside tool_choice', () => {
  // SOURCE shared/claude/tool_choice.go:5-51 — MapOpenAIToolChoice(tc, ptr)
  // defaults tool_choice to {type:auto} and sets DisableParallelToolUse;
  // the flag is nested, never top-level. Verified @ 185e1e5 (§1.4 ③).
  const out = responsesToClaude({
    model: 'm',
    input: 'hi',
    parallel_tool_calls: false,
    tools: [{ type: 'function', name: 'f' }],
  });
  assert.deepEqual(out.tool_choice, { type: 'auto', disable_parallel_tool_use: true });
  assert.equal(out.disable_parallel_tool_use, undefined); // nested, not top-level
});

t('2.EQUIV empty tool parameters: both normalize to {type:object,properties:{}}', () => {
  // SOURCE shared/claude/schema.go:13-47 FunctionParametersToInputSchema():
  // a parameters map lacking type/properties is completed to
  // {"type":"object","properties":{}}. Verified @ 185e1e5 (§1.4 ④).
  const empty = responsesToClaude({ model: 'm', input: 'hi', tools: [{ type: 'function', name: 'f', parameters: {} }] });
  assert.deepEqual(empty.tools[0].input_schema, { type: 'object', properties: {} });
  const absent = responsesToClaude({ model: 'm', input: 'hi', tools: [{ type: 'function', name: 'f' }] });
  assert.deepEqual(absent.tools[0].input_schema, { type: 'object', properties: {} }); // EQUIVALENT branch
});

t('2.EQUIV top-level oneOf: both flatten the union into one object schema', () => {
  // SOURCE shared/claude/schema.go flattenTopLevelUnion() — semantics of the
  // union-to-properties merge are the same on both sides (cf. NQ-03/G5).
  // EVIDENCE TIER: weaker than ①-④ — 185e1e5 has no oneOf/flatten symbol left
  // in shared/claude/ (grep empty; logic predates that commit). Authorization
  // therefore comes from the in-chain gate test_schema_flatten.mjs (seg139)
  // plus src/protocol_convert.js:387-392 (citing 5ff8157dd2), NOT from a
  // byte-level match at 185e1e5. Recorded as an accepted risk in the merge
  // task book (§3.3 ⑤).
  const schema = {
    oneOf: [
      { type: 'object', properties: { a: { type: 'string' } } },
      { type: 'object', properties: { b: { type: 'number' } } },
    ],
  };
  const out = responsesToClaude({ model: 'm', input: 'hi', tools: [{ type: 'function', name: 'f', parameters: schema }] });
  assert.deepEqual(out.tools[0].input_schema, { type: 'object', properties: { a: { type: 'string' }, b: { type: 'number' } } });
});

// ---- 2b. request: points that ARE equivalent on the edge cases ------------

t('2b.EQUIV tool_choice {type:function,name} -> {type:tool,name} on both sides', () => {
  const out = responsesToClaude({
    model: 'm',
    input: 'hi',
    tool_choice: { type: 'function', name: 'f' },
    tools: [{ type: 'function', name: 'f' }],
  });
  assert.deepEqual(out.tool_choice, { type: 'tool', name: 'f' });
});

t('2b.EQUIV tool_choice "required"/"none"/"auto" string mapping', () => {
  const mk = (choice) => responsesToClaude({
    model: 'm', input: 'hi', tool_choice: choice, tools: [{ type: 'function', name: 'f' }],
  }).tool_choice;
  assert.deepEqual(mk('auto'), { type: 'auto' });
  assert.deepEqual(mk('none'), { type: 'none' });
  assert.deepEqual(mk('required'), { type: 'any' });
});

t('2b.EQUIV developer role becomes a system prompt on both sides', () => {
  // SOURCE responsesClaudeRole(): system/developer -> "system"; ours routes the
  // same via openAIMessagesToAnthropic.
  const out = responsesToClaude({
    model: 'm',
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'sys2' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q' }] },
    ],
  });
  assert.equal(out.system, 'sys2');
  assert.deepEqual(out.messages.map((m) => m.role), ['user']);
});

// ---- 3. non-stream reply: Claude message -> Responses object --------------
// Oracle: response/claude_to_openai_responses.golden.json.

const upstreamReply = golden('upstream-response-claude_to_openai_responses.golden.json');
const ourReply = claudeToResponses(CLAUDE_RESPONSE);

t('3.1 output_text content matches the golden text item', () => {
  const ours = ourReply.output.find((o) => o.type === 'message');
  const theirs = upstreamReply.output.find((o) => o.type === 'message');
  assert.deepEqual(ours.content, theirs.content);           // [{type:'output_text',text,annotations:[]}]
  assert.equal(ours.status, theirs.status);                 // completed
  assert.equal(ours.role, theirs.role);                     // assistant
});

t('3.2 function_call item matches (call_id/name/arguments)', () => {
  const ours = ourReply.output.find((o) => o.type === 'function_call');
  const theirs = upstreamReply.output.find((o) => o.type === 'function_call');
  assert.equal(ours.call_id, theirs.call_id);               // toolu_abc
  assert.equal(ours.name, theirs.name);                     // get_weather
  assert.equal(ours.arguments, theirs.arguments);           // {"city":"Paris"}
  assert.equal(ours.status, theirs.status);                 // completed
});

t('3.3 output item order is message then function_call', () => {
  assert.deepEqual(ourReply.output.map((o) => o.type), upstreamReply.output.map((o) => o.type));
});

t('3.4 usage is identical (cache read/creation folded into prompt tokens)', () => {
  // Claude 10 in + 3 cache read + 2 cache creation = 15 prompt tokens, 5 out.
  assert.deepEqual(ourReply.usage, upstreamReply.usage === null ? null : {
    input_tokens: 15,
    input_tokens_details: { cached_tokens: 3 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 20,
  });
  assert.equal(upstreamReply.usage.prompt_tokens, 15);
  assert.equal(upstreamReply.usage.completion_tokens, 5);
  assert.equal(upstreamReply.usage.total_tokens, 20);
  assert.equal(upstreamReply.usage.input_tokens_details.cached_tokens, 3);
});

t('3.5.DIFF ids are generated here, reused from the Claude reply upstream', () => {
  const ours = ourReply.output;
  assert.match(ourReply.id, /^resp_[0-9a-f-]{36}$/);
  assert.match(ours[0].id, /^msg_[0-9a-f-]{36}$/);
  assert.match(ours[1].id, /^fc_[0-9a-f-]{36}$/);
  assert.equal(upstreamReply.id, 'msg_fixed');
  assert.equal(upstreamReply.output[0].id, 'msg_fixed_msg_0');
  assert.equal(upstreamReply.output[1].id, 'toolu_abc');
});

t('3.6.DIFF top-level optional fields: ours omits, upstream emits zero/null', () => {
  // Upstream serialises the whole dto.OpenAIResponsesResponse (instructions,
  // max_output_tokens, previous_response_id, reasoning, store, temperature,
  // tool_choice, tools, top_p, truncation, user, metadata). Ours emits only
  // the fields it knows.
  for (const key of ['instructions', 'max_output_tokens', 'previous_response_id', 'reasoning', 'store',
    'temperature', 'top_p', 'truncation', 'user', 'metadata']) {
    assert.equal(key in ourReply, false, `ours unexpectedly emits ${key}`);
    assert.equal(key in upstreamReply, true, `upstream golden lost ${key}`);
  }
  assert.equal(upstreamReply.instructions, null);
  assert.equal(upstreamReply.max_output_tokens, 0);
  assert.equal(upstreamReply.store, false);
});

t('3.7.DIFF parallel_tool_calls/tool_choice/tools defaults differ', () => {
  assert.equal(ourReply.parallel_tool_calls, true);
  assert.equal(upstreamReply.parallel_tool_calls, false);
  assert.equal(ourReply.tool_choice, 'auto');
  assert.equal(upstreamReply.tool_choice, null);
  assert.deepEqual(ourReply.tools, []);
  assert.equal(upstreamReply.tools, null);
  // Ours also adds a convenience top-level `output_text` echo.
  assert.equal(ourReply.output_text, 'The answer is 42.');
  assert.equal('output_text' in upstreamReply, false);
});

t('3.8.DIFF message/function_call items carry no upstream `quality`/`size`', () => {
  assert.equal('quality' in ourReply.output[0], false);
  assert.equal('size' in ourReply.output[0], false);
  assert.equal(upstreamReply.output[0].quality, '');
  assert.equal(upstreamReply.output[0].size, '');
});

// ---- 4. stream: Claude SSE -> Responses SSE -------------------------------

// The claude_to_openai_responses snapshot serialises Go structs without json
// tags, so its event type lives in `Type` and the frame in `Payload`; the
// openai_responses_to_claude snapshot is lowercase. Normalise both.
function upstreamEvents(name) {
  return golden(name).events.map((e) => (e.Payload ? { type: e.Type, payload: e.Payload } : { type: e.type, payload: e }));
}

await ta('4.1 upstream event types are emitted in order (superset: ours adds frames)', async () => {
  const ours = (await frames(convertStream(sseResponse(CLAUDE_STREAM_CHUNKS), {
    from: WIRE_ANTHROPIC, to: WIRE_RESPONSES, model: 'stream-model',
  }))).map((f) => f.event);
  const theirs = upstreamReplyStreamTypes();
  let cursor = 0;
  for (const type of theirs) {
    const at = ours.indexOf(type, cursor);
    assert.ok(at >= 0, `missing upstream event ${type} after index ${cursor} in ${JSON.stringify(ours)}`);
    cursor = at + 1;
  }
});

function upstreamReplyStreamTypes() {
  return upstreamEvents('upstream-stream-claude_to_openai_responses.golden.json').map((e) => e.type);
}

await ta('4.2 text delta and terminal status match the golden', async () => {
  const ours = await frames(convertStream(sseResponse(CLAUDE_STREAM_CHUNKS), {
    from: WIRE_ANTHROPIC, to: WIRE_RESPONSES, model: 'stream-model',
  }));
  const theirs = upstreamEvents('upstream-stream-claude_to_openai_responses.golden.json');
  const ourDelta = ours.find((f) => f.event === 'response.output_text.delta').data;
  const theirDelta = theirs.find((e) => e.type === 'response.output_text.delta').payload;
  assert.equal(ourDelta.delta, theirDelta.delta);                       // "Hello world"
  const ourDone = ours.find((f) => f.event === 'response.output_item.done').data;
  const theirDone = theirs.find((e) => e.type === 'response.output_item.done').payload;
  assert.deepEqual(ourDone.item.content, theirDone.item.content);       // [{output_text,"Hello world"}]
  const ourCompleted = ours.find((f) => f.event === 'response.completed').data;
  const theirCompleted = theirs.find((e) => e.type === 'response.completed').payload;
  assert.equal(ourCompleted.response.status, theirCompleted.response.status); // completed
});

await ta('4.3.DIFF stream usage: ours keeps the message_start input tokens, upstream loses them', async () => {
  // Upstream's golden reports input_tokens 0 in response.completed although the
  // Claude stream announced input_tokens 4 in message_start. Ours carries 4/6.
  const ours = await frames(convertStream(sseResponse(CLAUDE_STREAM_CHUNKS), {
    from: WIRE_ANTHROPIC, to: WIRE_RESPONSES, model: 'stream-model',
  }));
  const completed = ours.find((f) => f.event === 'response.completed').data.response.usage;
  assert.deepEqual(completed, {
    input_tokens: 4, input_tokens_details: { cached_tokens: 0 },
    output_tokens: 2, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 6,
  });
  const theirCompleted = upstreamEvents('upstream-stream-claude_to_openai_responses.golden.json')
    .find((e) => e.type === 'response.completed').payload.response.usage;
  assert.equal(theirCompleted.input_tokens, 0);
  assert.equal(theirCompleted.total_tokens, 2);
});

await ta('4.4.DIFF ours emits extra lifecycle frames upstream does not', async () => {
  const ours = (await frames(convertStream(sseResponse(CLAUDE_STREAM_CHUNKS), {
    from: WIRE_ANTHROPIC, to: WIRE_RESPONSES, model: 'stream-model',
  }))).map((f) => f.event);
  assert.deepEqual(ours, [
    'response.created',
    'response.in_progress',        // extra
    'response.output_item.added',
    'response.content_part.added', // extra
    'response.output_text.delta',
    'response.output_text.done',
    'response.content_part.done',  // extra
    'response.output_item.done',
    'response.completed',
  ]);
  assert.deepEqual(upstreamReplyStreamTypes(), [
    'response.created',
    'response.output_item.added',
    'response.output_text.delta',
    'response.output_text.done',
    'response.output_item.done',
    'response.completed',
  ]);
});

// ---- 5. stream: Responses SSE -> Claude SSE -------------------------------
//
// This is the direction where the Claude frames named in the NQ-02 acceptance
// draft (message_start / content_block_delta / message_stop) are produced. The
// production reach for a Responses-speaking client on an Anthropic channel is
// the mirror direction (section 4); this section pins the frame contract of the
// composed writer against upstream's own golden.

await ta('5.1 Claude frame order matches the golden exactly', async () => {
  const ours = await frames(convertStream(sseResponse(RESPONSES_STREAM_CHUNKS), {
    from: WIRE_RESPONSES, to: WIRE_ANTHROPIC, model: 'stream-model',
  }));
  const theirs = golden('upstream-stream-openai_responses_to_claude.golden.json').events;
  assert.deepEqual(ours.map((f) => f.event), theirs.map((e) => e.type));
  assert.deepEqual(ours.map((f) => f.event), [
    'message_start', 'content_block_start',
    'content_block_delta', 'content_block_delta',
    'content_block_stop', 'message_delta', 'message_stop',
  ]);
});

await ta('5.2 text deltas and stop_reason match the golden', async () => {
  const ours = await frames(convertStream(sseResponse(RESPONSES_STREAM_CHUNKS), {
    from: WIRE_RESPONSES, to: WIRE_ANTHROPIC, model: 'stream-model',
  }));
  const theirs = golden('upstream-stream-openai_responses_to_claude.golden.json').events;
  const oursText = ours.filter((f) => f.event === 'content_block_delta').map((f) => f.data.delta.text);
  const theirText = theirs.filter((e) => e.type === 'content_block_delta').map((e) => e.delta.text);
  assert.deepEqual(oursText, theirText);                     // ['Hello',' world']
  const ourStop = ours.find((f) => f.event === 'message_delta').data.delta;
  const theirStop = theirs.find((e) => e.type === 'message_delta').delta;
  assert.equal(ourStop.stop_reason, theirStop.stop_reason);  // end_turn
});

await ta('5.3.DIFF message_start usage placeholder: ours 1/1, upstream 0/0', async () => {
  // convertStream() falls back to "at least one prompt token" when the upstream
  // has not reported usage yet (protocol_convert.js:1985-1993), and the
  // Anthropic writer seeds output_tokens:1 (makeAnthropicWriter).
  const ours = await frames(convertStream(sseResponse(RESPONSES_STREAM_CHUNKS), {
    from: WIRE_RESPONSES, to: WIRE_ANTHROPIC, model: 'stream-model',
  }));
  const ourStart = ours[0].data.message;
  const theirStart = golden('upstream-stream-openai_responses_to_claude.golden.json').events[0].message;
  assert.deepEqual(ourStart.usage, { input_tokens: 1, output_tokens: 1 });
  assert.equal(theirStart.usage.input_tokens, 0);
  assert.equal(theirStart.usage.output_tokens, 0);
  // Ours also spells out two nulls upstream omits.
  assert.equal(ourStart.stop_reason, null);
  assert.equal(ourStart.stop_sequence, null);
  assert.equal('stop_reason' in theirStart, false);
});

await ta('5.4.DIFF message_delta usage: ours sends output_tokens only', async () => {
  const ours = await frames(convertStream(sseResponse(RESPONSES_STREAM_CHUNKS), {
    from: WIRE_RESPONSES, to: WIRE_ANTHROPIC, model: 'stream-model',
  }));
  const ourUsage = ours.find((f) => f.event === 'message_delta').data.usage;
  const theirUsage = golden('upstream-stream-openai_responses_to_claude.golden.json')
    .events.find((e) => e.type === 'message_delta').usage;
  assert.deepEqual(ourUsage, { output_tokens: 2 });
  assert.equal(theirUsage.output_tokens, 2);
  assert.equal(theirUsage.input_tokens, 4);
  assert.equal('input_tokens' in ourUsage, false);
});

// ---- 6. wiring facts this proof depends on --------------------------------

t('6.1 no direct responses<->anthropic converter is registered', () => {
  // 1434 §2 G4 ②: `grep -rn "responses_to_claude" src/` -> 0; the composed path
  // is the only route, so the equivalence above is the whole equivalence.
  assert.equal(hasConverter('responses', 'anthropic'), false);
  assert.equal(hasConverter('anthropic', 'responses'), false);
});

t('6.2 the composed route is the one src/index.js uses for /v1/responses', () => {
  // src/index.js:7326-7332 — convertedChannel means
  //   fromChatRequest(channelWire, toChatRequest(WIRE_RESPONSES, payload)).
  // Re-derive it through the public helpers, not by reading the handler.
  const body = RESPONSES_REQUEST;
  const viaPublic = fromChatRequest(
    WIRE_ANTHROPIC,
    toChatRequest(WIRE_RESPONSES, body, { model: body.model }),
    { model: body.model },
  );
  assert.deepEqual(viaPublic, ourRequest);
});

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail ? 1 : 0);
