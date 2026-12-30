// Unit tests for src/edits.js + src/relay/edits.js wiring (NEXT-2).
// Pure logic plus static wiring assertions; `node tests/test_edits.mjs`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  normalizeEditRequest, buildLocalEditResponse, localEditedText,
  editUsageFromUpstream, editResponseError, buildEditStreamChunks,
  MAX_EDIT_N, MAX_EDIT_CHARS,
} from '../src/edits.js';
import { computeQuota } from '../src/model_pricing.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const base = { model: 'text-davinci-edit-001', input: 'Fix the grammer.', instruction: 'Fix grammar' };

console.log('== request normalisation ==');
t('accepts the OpenAI legacy edits shape', () => {
  const r = normalizeEditRequest(base);
  assert.equal(r.ok, true);
  assert.equal(r.model, base.model);
  assert.equal(r.instruction, 'Fix grammar');
  assert.deepEqual(r.input, { kind: 'text', text: 'Fix the grammer.' });
  assert.equal(r.n, 1);
  assert.equal(r.stream, false);
  assert.ok(r.promptTokens > 0);
});
t('input defaults to empty string', () => {
  const r = normalizeEditRequest({ model: 'm', instruction: 'do it' });
  assert.equal(r.ok, true);
  assert.equal(r.inputText, '');
});
t('accepts prompt as instruction alias (upstream image face)', () => {
  const r = normalizeEditRequest({ model: 'm', prompt: 'make it shorter' });
  assert.equal(r.ok, true);
  assert.equal(r.instruction, 'make it shorter');
});
t('accepts a token-array input', () => {
  const r = normalizeEditRequest({ model: 'm', instruction: 'fix', input: [1, 2, 3] });
  assert.equal(r.ok, true);
  assert.equal(r.inputText, '[3 tokens]');
  assert.ok(r.promptTokens >= 3);
});
t('rejects missing model', () => {
  assert.equal(normalizeEditRequest({ instruction: 'x' }).ok, false);
});
t('rejects missing instruction (upstream RelayModeEdits rule)', () => {
  assert.equal(normalizeEditRequest({ model: 'm', input: 'x' }).ok, false);
});
t('rejects empty instruction', () => {
  assert.equal(normalizeEditRequest({ model: 'm', instruction: '   ' }).ok, false);
});
t('rejects non-string instruction', () => {
  assert.equal(normalizeEditRequest({ model: 'm', instruction: 42 }).ok, false);
});
t('rejects overlong instruction', () => {
  assert.equal(normalizeEditRequest({ model: 'm', instruction: 'x'.repeat(MAX_EDIT_CHARS + 1) }).ok, false);
});
t('rejects bad input types', () => {
  assert.equal(normalizeEditRequest({ ...base, input: { a: 1 } }).ok, false);
  assert.equal(normalizeEditRequest({ ...base, input: [] }).ok, false);
});
t('n=0 keeps the legacy default of one', () => {
  assert.equal(normalizeEditRequest({ ...base, n: 0 }).n, 1);
});
t('accepts n at the 128 bound, rejects above and non-integers', () => {
  assert.equal(normalizeEditRequest({ ...base, n: MAX_EDIT_N }).ok, true);
  assert.equal(normalizeEditRequest({ ...base, n: MAX_EDIT_N + 1 }).ok, false);
  assert.equal(normalizeEditRequest({ ...base, n: 1.5 }).ok, false);
  assert.equal(normalizeEditRequest({ ...base, n: -1 }).ok, false);
  assert.equal(normalizeEditRequest({ ...base, n: true }).ok, false);
});
t('rejects temperature / top_p out of range', () => {
  assert.equal(normalizeEditRequest({ ...base, temperature: 3 }).ok, false);
  assert.equal(normalizeEditRequest({ ...base, temperature: -1 }).ok, false);
  assert.equal(normalizeEditRequest({ ...base, top_p: 1.5 }).ok, false);
  assert.equal(normalizeEditRequest({ ...base, temperature: 0.7, top_p: 1 }).ok, true);
});
t('rejects the multiplication-sign size with the upstream hint', () => {
  const r = normalizeEditRequest({ ...base, size: '1024×1024' });
  assert.equal(r.ok, false);
  assert.match(r.message, /multiplication sign/);
});
t('rejects non-boolean stream, reads include_usage', () => {
  assert.equal(normalizeEditRequest({ ...base, stream: 'yes' }).ok, false);
  const r = normalizeEditRequest({ ...base, stream: true, stream_options: { include_usage: true } });
  assert.equal(r.stream, true);
  assert.equal(r.includeUsage, true);
});
t('rejects non-object bodies', () => {
  assert.equal(normalizeEditRequest(null).ok, false);
  assert.equal(normalizeEditRequest([]).ok, false);
});

console.log('== deterministic offline echo ==');
t('edited text normalises whitespace and preserves the input', () => {
  assert.equal(localEditedText('  hello   world  \n\n\n\nbye \n', 'fix'), 'hello   world\n\nbye');
});
t('produces an object:"edit" envelope with {text,index} choices', () => {
  const norm = normalizeEditRequest(base);
  const r = buildLocalEditResponse({
    model: norm.model, inputText: norm.inputText, instruction: norm.instruction,
    n: 2, promptTokens: norm.promptTokens, created: 1000,
  });
  assert.equal(r.ok, true);
  assert.equal(r.body.object, 'edit');
  assert.equal(r.body.created, 1000);
  assert.equal(r.body.model, base.model);
  assert.equal(r.body.choices.length, 2);
  assert.deepEqual(r.body.choices[0], { text: 'Fix the grammer.', index: 0 });
  assert.deepEqual(r.body.choices[1], { text: 'Fix the grammer.', index: 1 });
});
t('usage totals agree and are never free', () => {
  const norm = normalizeEditRequest(base);
  const r = buildLocalEditResponse({
    model: norm.model, inputText: norm.inputText, instruction: norm.instruction,
    n: 2, promptTokens: norm.promptTokens,
  }).body;
  assert.equal(r.usage.prompt_tokens, norm.promptTokens);
  assert.ok(r.usage.completion_tokens > 0);
  assert.equal(r.usage.total_tokens, r.usage.prompt_tokens + r.usage.completion_tokens);
});
t('empty input falls back to a deterministic generated text', () => {
  const a = buildLocalEditResponse({ model: 'm', inputText: '', instruction: 'write a greeting', promptTokens: 5, created: 7 }).body;
  const b = buildLocalEditResponse({ model: 'm', inputText: '', instruction: 'write a greeting', promptTokens: 5, created: 7 }).body;
  assert.deepEqual(a, b);
  assert.ok(a.choices[0].text.length > 0);
});
t('same inputs produce identical echo (deterministic)', () => {
  const args = { model: 'm', inputText: 'abc  ', instruction: 'fix', n: 1, promptTokens: 3, created: 42 };
  assert.deepEqual(buildLocalEditResponse(args).body, buildLocalEditResponse(args).body);
});

console.log('== upstream usage / soft errors ==');
t('prefers provider usage fields', () => {
  const u = editUsageFromUpstream({ usage: { prompt_tokens: 7, completion_tokens: 3 } }, 99, 99);
  assert.deepEqual(u, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
});
t('falls back when provider omits usage (never free)', () => {
  const u = editUsageFromUpstream({ choices: [] }, 12, 8);
  assert.deepEqual(u, { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 });
});
t('detects 200 soft error envelopes', () => {
  assert.equal(editResponseError({ error: { message: 'quota' } }, 200), true);
  assert.equal(editResponseError({ object: 'edit', choices: [] }, 200), false);
  assert.equal(editResponseError(null, 500), true);
});

console.log('== streaming frames ==');
t('emits object:"edit" frames plus an optional usage frame', () => {
  const frames = buildEditStreamChunks({ created: 5, model: 'm', texts: ['a', 'b'] });
  assert.equal(frames.length, 2);
  assert.equal(frames[0].object, 'edit');
  assert.deepEqual(frames[1].choices, [{ text: 'b', index: 1 }]);
  const withUsage = buildEditStreamChunks({
    created: 5, model: 'm', texts: ['a'], includeUsage: true,
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  assert.equal(withUsage.length, 2);
  assert.deepEqual(withUsage[1].choices, []);
  assert.equal(withUsage[1].usage.total_tokens, 2);
});

console.log('== billing oracle ==');
t('prompt+completion tokens billed with model ratio and group', () => {
  const model = 'gpt-3.5-turbo-instruct'; // catalogued model, same oracle as test_completions
  const cfg = {
    ModelRatio: { [model]: 0.75 }, CompletionRatio: {}, CacheRatio: {}, CreateCacheRatio: {}, ModelPrice: {},
  };
  const r = computeQuota({ model, usage: { prompt_tokens: 100, completion_tokens: 40 }, groupRatio: 2, cfg });
  assert.equal(r.quota, (100 + 40) * 0.75 * 2);
});

console.log('== wiring (static) ==');
const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const relayEdits = readFileSync(new URL('../src/relay/edits.js', import.meta.url), 'utf8');
t('router flags, rate-limits and dispatches POST /v1/edits', () => {
  assert.match(index, /const isEdits = path === '\/v1\/edits';/);
  assert.match(index, /isEdits \|\| isModerations/);
  assert.match(index, /if \(isEdits && request\.method === 'POST'\)/);
});
t('router wrapper keeps the token whitelist at the boundary', () => {
  assert.match(index, /async function handleEdits[\s\S]*?relayEdits\(request[\s\S]*?deniesModel: \(model\) => !tokenModelAllowsModel/);
});
t('relay forwards the full body to the upstream /v1/edits path', () => {
  assert.match(relayEdits, /`\/v1\/edits`|"\/v1\/edits"|'\/v1\/edits'|\/v1\/edits`/);
  assert.match(relayEdits, /body: JSON\.stringify\(\{ \.\.\.body, model: upstreamModel \}\)/);
  assert.match(relayEdits, /label: 'edit'/);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
