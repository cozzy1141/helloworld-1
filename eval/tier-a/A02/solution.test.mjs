import test from 'node:test';
import assert from 'node:assert/strict';
import { takeFirst } from './solution.mjs';
test('takeFirst 取前 2 个', () => { assert.deepEqual(takeFirst(['a','b','c'], 2), ['a','b']); });
test('takeFirst 返回长度等于 n', () => { assert.equal(takeFirst([1,2,3,4], 3).length, 3); });
