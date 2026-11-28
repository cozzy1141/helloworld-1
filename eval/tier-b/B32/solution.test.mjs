import test from 'node:test';
import assert from 'node:assert/strict';
import { matchWords } from './solution.mjs';
test('matchWords 提取单词', async () => { assert.deepEqual(matchWords('One two THREE'), ['one', 'two', 'three']); });
test('matchWords 无单词', async () => { assert.deepEqual(matchWords('123'), []); });
