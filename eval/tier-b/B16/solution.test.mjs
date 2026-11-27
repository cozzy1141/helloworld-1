import test from 'node:test';
import assert from 'node:assert/strict';
import { isAnagram } from './solution.mjs';
test('isAnagram case 1', async () => { assert.equal(isAnagram('listen','silent'), true); });
test('isAnagram case 2', async () => { assert.equal(isAnagram('a','b'), false); });
