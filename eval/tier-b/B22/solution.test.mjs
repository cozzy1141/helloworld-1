import test from 'node:test';
import assert from 'node:assert/strict';
import { countChars } from './solution.mjs';
test('countChars 统计 a', async () => { assert.equal(countChars('banana', 'a'), 3); });
test('countChars 未出现返回 0', async () => { assert.equal(countChars('abc', 'z'), 0); });
