// NQ-02 ⑥ · reasoning.effort → Anthropic thinking.budget_tokens
//
// Upstream mapping (QuantumNous/new-api @185e1e5, relaykit/relayconvert/
// reasoning/claude.go `effortPercentage` + manual branch of `RenderClaude`):
//   minimal 5% / low 20% / medium 50% / high 80% / xhigh|max 95% of max_tokens,
//   floored at 1024, strictly below max_tokens, and max_tokens raised to 1280
//   when the caller's value is missing or <= 1024.
// See reports/nq02-reasoning-effort-20261201.md for the table + provenance.
import assert from 'node:assert/strict';
import {
  installProtocolConverters, toChatRequest, fromChatRequest, WIRE_RESPONSES,
} from '../src/protocol_convert.js';
import { WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI, conversionFor } from '../src/channel_adapter.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

installProtocolConverters();

const chat = (extra = {}) => ({ model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], ...extra });
const anthropic = (extra = {}) => fromChatRequest(WIRE_ANTHROPIC, chat(extra), { model: 'claude-x' });
const effort = (value, extra = {}) => anthropic({ reasoning: { effort: value }, ...extra });

// ---- the three in-scope tiers (upstream percentages, max_tokens 4096) ------

t('effort:low → budget_tokens 1024 (20% of 4096 = 819, raised to the 1024 floor)', () => {
  const out = effort('low');
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 1024 });
  assert.equal(out.max_tokens, 4096);
});

t('effort:medium → budget_tokens 2048 (50% of 4096)', () => {
  assert.deepEqual(effort('medium').thinking, { type: 'enabled', budget_tokens: 2048 });
});

t('effort:high → budget_tokens 3276 (80% of 4096, truncated)', () => {
  const out = effort('high');
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 3276 });
  assert.ok(out.thinking.budget_tokens < out.max_tokens);
});

// ---- no thinking: none / absent / unrecognised ----------------------------

t('effort:none → no thinking at all (explicit opt-out)', () => {
  const out = effort('none');
  assert.equal(out.thinking, undefined);
  assert.deepEqual(Object.keys(out).sort(), ['max_tokens', 'messages', 'model']);
});

t('no reasoning field → body byte-identical to the pre-change render', () => {
  assert.deepEqual(anthropic(), {
    model: 'claude-x',
    max_tokens: 4096,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  });
});

t('reasoning without effort (e.g. summary only) → 80% fallback (upstream adapter default)', () => {
  const out = anthropic({ reasoning: { summary: 'auto' } });
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 3276 });
  assert.equal(out.max_tokens, 4096);
});

t('unknown effort value → no thinking (never invents a budget, never 4xxs)', () => {
  for (const value of ['extreme', 'ultra']) {
    assert.equal(effort(value).thinking, undefined, `effort=${JSON.stringify(value)}`);
  }
});

t('empty effort string → 80% fallback (not treated as an unknown level)', () => {
  for (const value of ['', '   ']) {
    assert.deepEqual(effort(value).thinking, { type: 'enabled', budget_tokens: 3276 },
      `effort=${JSON.stringify(value)}`);
  }
});

t('non-string effort: null is "empty" → 80% fallback; number/object stay ignored', () => {
  assert.deepEqual(effort(null).thinking, { type: 'enabled', budget_tokens: 3276 });
  for (const value of [3, { level: 'high' }]) {
    assert.equal(effort(value).thinking, undefined, `effort=${JSON.stringify(value)}`);
  }
});

// ---- effort spelling normalisation ---------------------------------------

t('effort is case/whitespace insensitive (HIGH, " high ")', () => {
  assert.deepEqual(effort('HIGH').thinking, { type: 'enabled', budget_tokens: 3276 });
  assert.deepEqual(effort(' high ').thinking, { type: 'enabled', budget_tokens: 3276 });
});

// ---- the upstream percentage table in full -------------------------------

t('upstream table: minimal 5% / xhigh|max 95% of 4096', () => {
  assert.equal(effort('minimal').thinking.budget_tokens, 1024); // 204 → floor 1024
  assert.equal(effort('xhigh').thinking.budget_tokens, 3891);   // 3891.2 → 3891
  assert.equal(effort('max').thinking.budget_tokens, 3891);     // same 95% bucket
});

// ---- max_tokens interplay (upstream floor / cap / raise) -----------------

t('budget never reaches max_tokens: max_tokens 2000 + high → 1600', () => {
  const out = effort('high', { max_tokens: 2000 });
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 1600 });
});

t('max_tokens 1025 + high → 1024 (floor wins, still below max_tokens)', () => {
  const out = effort('high', { max_tokens: 1025 });
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 1024 });
  assert.ok(out.thinking.budget_tokens < out.max_tokens);
});

t('max_tokens <= 1024 is raised to 1280 (upstream), budget 1024', () => {
  const out = effort('high', { max_tokens: 500 });
  assert.equal(out.max_tokens, 1280);
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 1024 });
});

t('max_tokens exactly 1280 → budget 1024, max_tokens kept', () => {
  const out = effort('high', { max_tokens: 1280 });
  assert.equal(out.max_tokens, 1280);
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 1024 });
});

t('max_completion_tokens is the same cap as max_tokens', () => {
  const out = effort('medium', { max_completion_tokens: 8192 });
  assert.equal(out.max_tokens, 8192);
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 4096 });
});

// ---- no caller-visible mutation -----------------------------------------

t('the caller body is not mutated (thinking only lands in the rendered copy)', () => {
  const body = chat({ reasoning: { effort: 'high' }, max_tokens: 500 });
  const snapshot = JSON.parse(JSON.stringify(body));
  fromChatRequest(WIRE_ANTHROPIC, body, { model: 'claude-x' });
  assert.deepEqual(body, snapshot);
});

// ---- canonical chat layer: Responses → chat keeps reasoning.effort -------

t('toChatRequest(RESPONSES) carries reasoning.effort into canonical chat', () => {
  const c = toChatRequest(WIRE_RESPONSES, {
    model: 'claude-x', input: 'hi', reasoning: { effort: 'high' },
  }, { model: 'claude-x' });
  assert.deepEqual(c.reasoning, { effort: 'high' });
});

t('toChatRequest(RESPONSES) keeps a no-effort reasoning object as the empty marker', () => {
  const c = toChatRequest(WIRE_RESPONSES, { model: 'claude-x', input: 'hi', reasoning: { summary: 'auto' } },
    { model: 'claude-x' });
  assert.deepEqual(c.reasoning, {});
});

t('full Responses → Anthropic chain renders thinking', () => {
  const canonical = toChatRequest(WIRE_RESPONSES, {
    model: 'claude-x', input: 'hi', max_output_tokens: 4096, reasoning: { effort: 'medium' },
  }, { model: 'claude-x' });
  const out = fromChatRequest(WIRE_ANTHROPIC, canonical, { model: 'claude-x' });
  assert.equal(out.thinking.type, 'enabled');
  assert.equal(out.thinking.budget_tokens, 2048);
  assert.equal(out.max_tokens, 4096);
});

t('OpenAI chat → Anthropic chain renders thinking (identity copy keeps reasoning)', () => {
  const canonical = toChatRequest(WIRE_OPENAI, {
    model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], reasoning: { effort: 'low' },
  }, { model: 'claude-x' });
  const out = fromChatRequest(WIRE_ANTHROPIC, canonical, { model: 'claude-x' });
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 1024 });
});

// ---- other targets keep their current body (no thinking field) ----------

t('Gemini render is untouched by reasoning.effort (no thinking field)', () => {
  const out = fromChatRequest(WIRE_GEMINI, chat({ reasoning: { effort: 'high' } }), { model: 'g' });
  assert.equal(out.thinking, undefined);
  assert.equal(JSON.stringify(out).includes('budget_tokens'), false);
});

t('OpenAI render passes reasoning through unchanged and adds no thinking', () => {
  const out = fromChatRequest(WIRE_OPENAI, chat({ reasoning: { effort: 'high' } }), { model: 'm' });
  assert.deepEqual(out.reasoning, { effort: 'high' });
  assert.equal(out.thinking, undefined);
});

// ---- the registered converter index.js actually relays through -----------

t('registered OpenAI→Anthropic converter (relay path, channel type 14) adds thinking', () => {
  const conv = conversionFor(WIRE_OPENAI, 14); // 14 = CHANNEL_TYPE_ANTHROPIC
  assert.equal(conv.identity, false);
  const out = conv.converter.request({
    model: 'claude-x',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 4096,
    reasoning: { effort: 'high' },
  }, { model: 'up-claude', stream: true });
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 3276 });
  assert.equal(out.stream, true);
  assert.equal(out.model, 'up-claude');
});

t('registered OpenAI→Anthropic converter keeps a no-effort request unchanged', () => {
  const conv = conversionFor(WIRE_OPENAI, 14);
  const out = conv.converter.request({
    model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 4096,
  }, { model: 'up-claude', stream: false });
  assert.deepEqual(Object.keys(out).sort(), ['max_tokens', 'messages', 'model']);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
