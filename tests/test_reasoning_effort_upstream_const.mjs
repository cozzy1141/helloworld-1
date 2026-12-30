// NQ-02 ⑥ · reasoning.effort → Anthropic thinking.budget_tokens — upstream
// constant/boundary suite (M1 percentage derivation, M2 1280 raise, empty-effort
// 80% fallback).
//
// Every expected number below is the verbatim upstream formula from
// QuantumNous/new-api @185e1e51a011 `relaykit/relayconvert/reasoning/claude.go`:
//   effortPercentage()          claude.go:476-495
//     minimal 5 / low 20 / medium 50 / high 80 / xhigh|max 95
//     empty effort → round(adapterBudgetPercentage*100), adapter default 0.8 →
//     80 (setting/model_setting/claude.go:33); <=0 → 80 (claude.go:490-492)
//   manual budget branch        claude.go:345-349
//     budget = max(max_tokens*pct/100, 1024); if budget >= max_tokens →
//     budget = max_tokens-1
//   max_tokens raise            claude.go:303-306
//     max_tokens nil or <= 1024 → 1280
// Reference: reports/newapi-nq02-effort-upstream-const-20261202.md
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
const level = (value, extra = {}) => anthropic({ reasoning: { effort: value }, ...extra });
const P = Object.freeze({ minimal: 5, low: 20, medium: 50, high: 80, xhigh: 95, max: 95 });
const DEFAULT_PCT = 80;
const raised = (n) => (n <= 1024 ? 1280 : n);
const budget = (maxTokens, pct) => {
  const cap = raised(maxTokens);
  const b = Math.max(Math.trunc((cap * pct) / 100), 1024);
  return b >= cap ? cap - 1 : b;
};

// ---- M1: percentage derivation (every upstream level, two caps) ----------

t('M1 table @4096: minimal 1024 / low 1024 / medium 2048 / high 3276 / xhigh 3891 / max 3891', () => {
  const got = {};
  for (const effort of Object.keys(P)) got[effort] = level(effort).thinking.budget_tokens;
  assert.deepEqual(got, { minimal: 1024, low: 1024, medium: 2048, high: 3276, xhigh: 3891, max: 3891 });
});

t('M1 table @8192 matches trunc(cap*pct/100) per level', () => {
  for (const [effort, pct] of Object.entries(P)) {
    assert.equal(level(effort, { max_tokens: 8192 }).thinking.budget_tokens, budget(8192, pct), effort);
  }
});

t('M1 truncation is Math.trunc, not rounding: high@4097 → 3277, medium@4001 → 2000', () => {
  assert.equal(level('high', { max_tokens: 4097 }).thinking.budget_tokens, 3277);   // 3277.6
  assert.equal(level('medium', { max_tokens: 4001 }).thinking.budget_tokens, 2000); // 2000.5
  assert.equal(level('xhigh', { max_tokens: 3001 }).thinking.budget_tokens, 2850);  // 2850.95
});

t('M1 budget is a percentage of max_tokens, never a fixed token table', () => {
  // Same effort, three caps → three different budgets (a fixed table would not move).
  const at = (n) => level('high', { max_tokens: n }).thinking.budget_tokens;
  assert.deepEqual([at(2000), at(4096), at(8192)], [1600, 3276, 6553]);
});

// ---- M2: max_tokens raised to 1280 when nil/<=1024 ----------------------

t('M2 max_tokens 1024/500/1 → raised to 1280 exactly', () => {
  for (const n of [1024, 500, 1]) {
    const out = level('high', { max_tokens: n });
    assert.equal(out.max_tokens, 1280, `max_tokens=${n}`);
  }
});

t('M2 max_tokens 1025 is above the raise threshold and is kept', () => {
  assert.equal(level('high', { max_tokens: 1025 }).max_tokens, 1025);
});

t('M2 the raise feeds the derivation: high@500 → cap 1280 → budget 1024', () => {
  const out = level('high', { max_tokens: 500 });
  assert.equal(out.max_tokens, 1280);
  assert.equal(out.thinking.budget_tokens, 1024);
});

t('M2 max_completion_tokens goes through the same raise', () => {
  const out = level('medium', { max_completion_tokens: 1000 });
  assert.equal(out.max_tokens, 1280);
  assert.equal(out.thinking.budget_tokens, 1024);
});

t('M2 budget strictly below max_tokens for every cap/effort pair', () => {
  for (const cap of [1, 500, 1024, 1025, 1280, 1281, 2000, 4096, 8192, 20000]) {
    for (const [effort, pct] of [['', DEFAULT_PCT], ...Object.entries(P)]) {
      const out = anthropic({ reasoning: { effort }, max_tokens: cap });
      const want = budget(cap, pct);
      assert.equal(out.thinking.budget_tokens, want, `cap=${cap} effort=${JSON.stringify(effort)}`);
      assert.ok(out.thinking.budget_tokens >= 1024, `floor cap=${cap}`);
      assert.ok(out.thinking.budget_tokens < out.max_tokens, `budget<max_tokens cap=${cap}`);
      assert.equal(out.max_tokens, raised(cap), `cap=${cap}`);
    }
  }
});

// ---- empty effort: upstream 80% fallback (user ruling 2026-12-02 #15) ----

t('empty effort fallback: {} / effort:"" / effort:"  " / effort:null all → 80% of 4096', () => {
  for (const reasoning of [{}, { effort: '' }, { effort: '   ' }, { effort: null }]) {
    const out = anthropic({ reasoning });
    assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 3276 }, JSON.stringify(reasoning));
    assert.equal(out.max_tokens, 4096);
  }
});

t('empty effort fallback: summary-only and enabled:true are the same 80% request', () => {
  for (const reasoning of [{ summary: 'auto' }, { enabled: true }]) {
    assert.equal(anthropic({ reasoning }).thinking.budget_tokens, 3276, JSON.stringify(reasoning));
  }
});

t('empty effort fallback: 80% is derived, not a fixed 3276 (2000 → 1600, 8192 → 6553)', () => {
  assert.equal(anthropic({ reasoning: {}, max_tokens: 2000 }).thinking.budget_tokens, 1600);
  assert.equal(anthropic({ reasoning: {}, max_tokens: 8192 }).thinking.budget_tokens, 6553);
});

t('empty effort fallback: the 1280 raise and the 1024 floor still apply (500 → 1280/1024)', () => {
  const out = anthropic({ reasoning: { effort: '' }, max_tokens: 500 });
  assert.equal(out.max_tokens, 1280);
  assert.equal(out.thinking.budget_tokens, 1024);
});

t('empty effort fallback: 1025 → budget 1024 (80% = 820 floored) and stays below max_tokens', () => {
  const out = anthropic({ reasoning: {}, max_tokens: 1025 });
  assert.equal(out.thinking.budget_tokens, 1024);
});

// ---- opt-outs keep the pre-change body -----------------------------------

t('opt-out: no reasoning object → byte-identical body (no thinking key)', () => {
  const out = anthropic();
  assert.deepEqual(out, {
    model: 'claude-x',
    max_tokens: 4096,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  });
});

t('opt-out: effort none / enabled:false / unknown level / non-string → no thinking', () => {
  for (const reasoning of [
    { effort: 'none' }, { effort: 'NONE' }, { enabled: false }, { effort: 'extreme' },
    { effort: 3 }, { effort: { level: 'high' } },
  ]) {
    const out = anthropic({ reasoning });
    assert.equal(out.thinking, undefined, JSON.stringify(reasoning));
    assert.deepEqual(Object.keys(out).sort(), ['max_tokens', 'messages', 'model'], JSON.stringify(reasoning));
  }
});

t('opt-out: caller body is never mutated by the fallback', () => {
  const body = chat({ reasoning: { summary: 'auto' }, max_tokens: 500 });
  const snapshot = JSON.parse(JSON.stringify(body));
  fromChatRequest(WIRE_ANTHROPIC, body, { model: 'claude-x' });
  assert.deepEqual(body, snapshot);
});

// ---- both relay chains reach the same constants --------------------------

t('Responses chain: empty-effort reasoning survives to the Anthropic renderer as 80%', () => {
  const canonical = toChatRequest(WIRE_RESPONSES, {
    model: 'claude-x', input: 'hi', max_output_tokens: 4096, reasoning: { summary: 'auto' },
  }, { model: 'claude-x' });
  assert.deepEqual(canonical.reasoning, {});
  const out = fromChatRequest(WIRE_ANTHROPIC, canonical, { model: 'claude-x' });
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 3276 });
});

t('Responses chain: explicit level still wins over the fallback', () => {
  const canonical = toChatRequest(WIRE_RESPONSES, {
    model: 'claude-x', input: 'hi', max_output_tokens: 4096, reasoning: { effort: 'high' },
  }, { model: 'claude-x' });
  assert.deepEqual(canonical.reasoning, { effort: 'high' });
  assert.equal(fromChatRequest(WIRE_ANTHROPIC, canonical, { model: 'claude-x' }).thinking.budget_tokens, 3276);
});

t('Responses chain: a non-string effort is ignored, never guessed as 80%', () => {
  for (const bad of [3, true, {}, []]) {
    const canonical = toChatRequest(WIRE_RESPONSES, {
      model: 'claude-x', input: 'hi', max_output_tokens: 4096, reasoning: { effort: bad },
    }, { model: 'claude-x' });
    assert.equal(canonical.reasoning, undefined, `effort=${JSON.stringify(bad)}`);
    const out = fromChatRequest(WIRE_ANTHROPIC, canonical, { model: 'claude-x' });
    assert.equal(out.thinking, undefined, `effort=${JSON.stringify(bad)}`);
    assert.equal(out.max_tokens, 4096);
  }
  // `enabled:false` is an opt-out on this path too.
  const off = toChatRequest(WIRE_RESPONSES, {
    model: 'claude-x', input: 'hi', reasoning: { effort: 'high', enabled: false },
  }, { model: 'claude-x' });
  assert.equal(fromChatRequest(WIRE_ANTHROPIC, off, { model: 'claude-x' }).thinking, undefined);
});

t('OpenAI chat chain: reasoning:{} reaches the Anthropic renderer as 80%', () => {
  const canonical = toChatRequest(WIRE_OPENAI, chat({ reasoning: {} }), { model: 'claude-x' });
  assert.deepEqual(canonical.reasoning, {});
  assert.equal(fromChatRequest(WIRE_ANTHROPIC, canonical, { model: 'claude-x' }).thinking.budget_tokens, 3276);
});

t('registered converter (OpenAI→Anthropic, channel 14): empty effort → 3276, max_tokens 500 → 1280', () => {
  const conv = conversionFor(WIRE_OPENAI, 14);
  const out = conv.converter.request({ ...chat({ reasoning: {}, max_tokens: 500 }) }, { model: 'up-claude' });
  assert.equal(out.max_tokens, 1280);
  assert.deepEqual(out.thinking, { type: 'enabled', budget_tokens: 1024 });
});

// ---- other targets are untouched ----------------------------------------

t('OpenAI target: no thinking key and no empty reasoning marker is emitted', () => {
  const canonical = toChatRequest(WIRE_RESPONSES, {
    model: 'gpt-5', input: 'hi', reasoning: { summary: 'auto' },
  }, { model: 'gpt-5' });
  const out = fromChatRequest(WIRE_OPENAI, canonical, { model: 'gpt-5' });
  assert.equal(out.thinking, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'reasoning'), false);
});

t('OpenAI target: an explicit level is still passed through unchanged', () => {
  const out = fromChatRequest(WIRE_OPENAI, chat({ reasoning: { effort: 'high' } }), { model: 'm' });
  assert.deepEqual(out.reasoning, { effort: 'high' });
  assert.equal(out.thinking, undefined);
});

t('Gemini target: no thinking/budget field even with the empty-effort fallback', () => {
  const out = fromChatRequest(WIRE_GEMINI, chat({ reasoning: {} }), { model: 'g' });
  assert.equal(JSON.stringify(out).includes('budget_tokens'), false);
  assert.equal(JSON.stringify(out).includes('thinking'), false);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
