import test from 'node:test';
import assert from 'node:assert/strict';
import { sumEven } from './solution.mjs';
test('sumEven 求和', async () => { assert.equal(sumEven([1, 2, 3, 4]), 6); });
test('sumEven 空数组', async () => { assert.equal(sumEven([]), 0); });
