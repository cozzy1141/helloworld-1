// GAP-005/006 · production entry adapter resolution (offline).
// Proves the *module* channel_adapter.js resolves registered channel types on
// its own — no loader hook, no install() call, no index.js import required.
//   node tests/test_gap005_entry_adapter.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { suite } from './helpers_gap005.mjs';
import {
  adapterForChannelType, adapterForRelay,
  adapterForChannelTypeBase, adapterForRelayBase,
} from '../src/channel_adapter.js';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, '..', rel), 'utf8');
const { t, ta, done } = suite('GAP-005/006 · entry adapter resolution');

const adapterCode = read('src/channel_adapter.js');

t('channel_adapter.js statically imports the GAP-005 and Vertex registries', () => {
  assert.match(adapterCode, /from '\.\/channel_registry_gap005\.js'/);
  assert.match(adapterCode, /from '\.\/channel_registry_vertex\.js'/);
  // Registered types must not depend on a Node loader hook.
  assert.doesNotMatch(adapterCode, /register\s*\(\s*['"]loader/);
});

t('type → adapter resolution is correct at the production module boundary', () => {
  for (const [type, id] of [[3, 'azure'], [4, 'ollama'], [33, 'bedrock'], [34, 'cohere'], [41, 'vertex']]) {
    const adapter = adapterForChannelType(type);
    assert.equal(adapter?.id, id, `type ${type}`);
    assert.equal(Number(adapter.channelType), type);
  }
  assert.equal(adapterForChannelType(1).id, 'openai');
  assert.equal(adapterForChannelType(14).id, 'anthropic');
  assert.equal(adapterForChannelType(24).id, 'gemini');
  assert.equal(adapterForChannelType(58), null, 'GAP-008 is resolved by its own entry wrapper');
});

t('relay resolution keeps the OpenAI wire only for registered providers', () => {
  for (const [type, id] of [[3, 'azure'], [4, 'ollama'], [33, 'bedrock'], [34, 'cohere'], [41, 'vertex']]) {
    assert.equal(adapterForRelay('openai', type)?.id, id, `type ${type}`);
    assert.equal(adapterForRelay('anthropic', type), null, `type ${type} anthropic`);
    assert.equal(adapterForRelay('gemini', type), null, `type ${type} gemini`);
  }
  // The plain wire matrix is still reachable for legacy conversions.
  assert.equal(adapterForRelayBase('anthropic', 14).id, 'anthropic');
  assert.equal(adapterForChannelTypeBase(3), null, 'base matrix stays registry-free');
});

await ta('a fresh process importing only channel_adapter.js resolves type 3/41', async () => {
  const script = `import * as ca from './src/channel_adapter.js';
    console.log(JSON.stringify([ca.adapterForChannelType(3).id, ca.adapterForChannelType(41).id]));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: join(here, '..'), encoding: 'utf8', timeout: 30000,
  });
  assert.deepEqual(JSON.parse(out.trim()), ['azure', 'vertex']);
});

done();
