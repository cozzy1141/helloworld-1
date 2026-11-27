import test from 'node:test';
import assert from 'node:assert/strict';
import { reverseString } from './solution.mjs';
test('reverseString case 1', async () => { assert.equal(reverseString('abc'), 'cba'); });
test('reverseString case 2', async () => { assert.equal(reverseString(''), ''); });
