import test from 'node:test';
import assert from 'node:assert/strict';
import { isEven } from './solution.mjs';
test('4 是偶数', () => { assert.equal(isEven(4), true); });
test('3 不是偶数', () => { assert.equal(isEven(3), false); });
