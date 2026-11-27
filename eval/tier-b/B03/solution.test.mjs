import test from 'node:test';
import assert from 'node:assert/strict';
import { countVowels } from './solution.mjs';
test('countVowels case 1', async () => { assert.equal(countVowels('hello'), 2); });
test('countVowels case 2', async () => { assert.equal(countVowels('xyz'), 0); });
