import test from 'node:test';
import assert from 'node:assert/strict';
import { sumRange } from './solution.mjs';
test('sumRange(5) 应为 15', () => { assert.equal(sumRange(5), 15); });
test('sumRange(1) 应为 1', () => { assert.equal(sumRange(1), 1); });
