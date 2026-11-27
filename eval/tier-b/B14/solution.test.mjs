import test from 'node:test';
import assert from 'node:assert/strict';
import { wordCount } from './solution.mjs';
test('wordCount case 1', async () => { assert.deepEqual(wordCount('a b a'), {a:2,b:1}); });
