// Unit tests for src/model_limit.js (token model-limit matching).
// Ported semantics from upstream new-api `TokenModelLimitAllows` + helpers.
// Pure logic only — no Worker runtime, no network. `node tests/test_model_limit.mjs`.
import assert from 'node:assert/strict';
import {
  parseModelLimits, stripModifiers, stripLegacyThinkingAlias,
  formatMatchingName, tokenModelAllowsModel,
} from '../src/model_limit.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

console.log('== parseModelLimits ==');
t('empty / null / non-string -> []', () => {
  assert.deepEqual(parseModelLimits(''), []);
  assert.deepEqual(parseModelLimits(null), []);
  assert.deepEqual(parseModelLimits(undefined), []);
  assert.deepEqual(parseModelLimits(['a']), []);
});
t('trims each segment, drops blanks, de-duplicates keeping order', () =>
  assert.deepEqual(parseModelLimits(' gpt-4o , , gpt-4o-mini ,gpt-4o '), ['gpt-4o', 'gpt-4o-mini']));

console.log('== stripModifiers (upstream ParseModelModifiers) ==');
t('strips single recognised @ modifier', () =>
  assert.equal(stripModifiers('qwen3-max@thinking:on'), 'qwen3-max'));
t('strips a chain of @ modifiers', () =>
  assert.equal(stripModifiers('qwen3-max@thinking:on@temperature:0.2'), 'qwen3-max'));
t('preserves unrecognised @ tail (opaque@sha256:...)', () =>
  assert.equal(stripModifiers('opaque@sha256:deadbeef'), 'opaque@sha256:deadbeef'));
t('no @ -> unchanged', () => assert.equal(stripModifiers('claude-3-7-sonnet'), 'claude-3-7-sonnet'));

console.log('== stripLegacyThinkingAlias (upstream ParseLegacyModelSuffix) ==');
t('claude -thinking alias folds to base', () =>
  assert.equal(stripLegacyThinkingAlias('claude-3-7-sonnet-thinking'), 'claude-3-7-sonnet'));
t('gemini -thinking alias folds to base', () =>
  assert.equal(stripLegacyThinkingAlias('gemini-2.5-pro-thinking'), 'gemini-2.5-pro'));
t('non-thinking name unchanged', () =>
  assert.equal(stripLegacyThinkingAlias('gpt-4o'), 'gpt-4o'));
t('other families are not folded (upstream scopes the alias)', () =>
  assert.equal(stripLegacyThinkingAlias('deepseek-reasoner-thinking'), 'deepseek-reasoner-thinking'));

console.log('== formatMatchingName (upstream FormatMatchingModelName) ==');
t('gemini thinking-budget -> wildcard', () =>
  assert.equal(formatMatchingName('gemini-2.5-flash-thinking-8192'), 'gemini-2.5-flash-thinking-*'));
t('gemini flash-lite keeps its own prefix', () =>
  assert.equal(formatMatchingName('gemini-2.5-flash-lite-thinking-1024'), 'gemini-2.5-flash-lite-thinking-*'));
t('gemini -thinking- with a non-numeric budget still folds (upstream contains)', () =>
  assert.equal(formatMatchingName('gemini-2.5-pro-thinking-auto'), 'gemini-2.5-pro-thinking-*'));
t('gpt-4 gizmo -> wildcard', () =>
  assert.equal(formatMatchingName('gpt-4-gizmo-abc'), 'gpt-4-gizmo-*'));
t('gpt-4o gizmo -> wildcard', () =>
  assert.equal(formatMatchingName('gpt-4o-gizmo-xyz'), 'gpt-4o-gizmo-*'));
t('bare gizmo prefix folds too', () =>
  assert.equal(formatMatchingName('gpt-4-gizmo'), 'gpt-4-gizmo-*'));
t('base thinking alias unchanged', () =>
  assert.equal(formatMatchingName('claude-3-7-sonnet-thinking'), 'claude-3-7-sonnet-thinking'));

console.log('== tokenModelAllowsModel: no configuration -> unrestricted ==');
t('empty / null / undefined -> allow any', () => {
  assert.equal(tokenModelAllowsModel('', 'gpt-4o'), true);
  assert.equal(tokenModelAllowsModel(null, 'gpt-4o'), true);
  assert.equal(tokenModelAllowsModel(undefined, 'gpt-4o'), true);
});
t('SECURITY: non-empty config with no parsable entry fails closed', () => {
  assert.equal(tokenModelAllowsModel('  ', 'gpt-4o'), false);
  assert.equal(tokenModelAllowsModel(',', 'gpt-4o'), false);
  assert.equal(tokenModelAllowsModel(' , , ', 'gpt-4o'), false);
  assert.equal(tokenModelAllowsModel(' , gpt-4o , ', 'gpt-4o'), true);
});

console.log('== exact & whitespace (core defect + backward compat) ==');
t('exact allow / deny', () => {
  assert.equal(tokenModelAllowsModel('gpt-4o,gpt-4o-mini', 'gpt-4o-mini'), true);
  assert.equal(tokenModelAllowsModel('gpt-4o,gpt-4o-mini', 'gpt-4'), false);
});
t('REGRESSION: whitespace-padded config matches second model (old impl 403)', () => {
  assert.equal(tokenModelAllowsModel('gpt-4o, gpt-4o-mini', 'gpt-4o-mini'), true);
  assert.equal(tokenModelAllowsModel(' gpt-4o , gpt-4o-mini ', 'gpt-4o'), true);
});
t('query/enforcement agreement: usage map has the model we allow', () => {
  const cfg = 'gpt-4o, gpt-4o-mini';
  const allowed = tokenModelAllowsModel(cfg, 'gpt-4o-mini');
  const seen = parseModelLimits(cfg).includes('gpt-4o-mini');
  assert.equal(allowed, seen);
});

console.log('== upstream TokenModelLimitAllows semantics ==');
t('legacy alias: alias-only denies base', () => {
  assert.equal(tokenModelAllowsModel('claude-3-7-sonnet-thinking', 'claude-3-7-sonnet-thinking'), true);
  assert.equal(tokenModelAllowsModel('claude-3-7-sonnet-thinking', 'claude-3-7-sonnet'), false);
});
t('base-only admits @ modifier and -thinking variants', () => {
  assert.equal(tokenModelAllowsModel('claude-3-7-sonnet', 'claude-3-7-sonnet@thinking:on'), true);
  assert.equal(tokenModelAllowsModel('claude-3-7-sonnet', 'claude-3-7-sonnet-thinking'), true);
});
t('chained @ modifiers fold to base', () =>
  assert.equal(tokenModelAllowsModel('qwen3-max', 'qwen3-max@thinking:on@temperature:0.2'), true));
t('wildcard whitelist matches concrete model', () =>
  assert.equal(tokenModelAllowsModel('gemini-2.5-flash-thinking-*', 'gemini-2.5-flash-thinking-8192'), true));
t('gizmo wildcard', () =>
  assert.equal(tokenModelAllowsModel('gpt-4-gizmo-*', 'gpt-4-gizmo-abc'), true));
t('@sha256 exempt: full name matches, bare base does NOT', () => {
  assert.equal(tokenModelAllowsModel('opaque@sha256:deadbeef', 'opaque@sha256:deadbeef'), true);
  assert.equal(tokenModelAllowsModel('opaque', 'opaque@sha256:deadbeef'), false);
});

console.log('== edge cases ==');
t('non-string / empty model -> deny when restricted', () => {
  assert.equal(tokenModelAllowsModel('gpt-4o', ''), false);
  assert.equal(tokenModelAllowsModel('gpt-4o', null), false);
  assert.equal(tokenModelAllowsModel('gpt-4o', 42), false);
});
t('model is trimmed before matching', () =>
  assert.equal(tokenModelAllowsModel('gpt-4o', '  gpt-4o  '), true));
t('case-sensitive like upstream map lookup', () => {
  assert.equal(tokenModelAllowsModel('gpt-4o', 'GPT-4O'), false);
});
t('wildcard entries are literal (upstream map lookup, no glob)', () => {
  assert.equal(tokenModelAllowsModel('gpt-*', 'gpt-4o'), false);
  assert.equal(tokenModelAllowsModel('*', 'gpt-4o'), false);
  assert.equal(tokenModelAllowsModel('gpt-4.*', 'gpt-4.1'), false);
});
t('literal wildcard entry still matches its own formatted name', () => {
  assert.equal(tokenModelAllowsModel('gemini-2.5-flash-thinking-*', 'gemini-2.5-flash-thinking-auto'), true);
  assert.equal(tokenModelAllowsModel('gpt-4o-gizmo-*', 'gpt-4o-gizmo-xyz'), true);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
