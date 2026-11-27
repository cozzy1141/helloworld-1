import test from 'node:test';
import assert from 'node:assert/strict';
import { max } from './solution.mjs';
test('max(2,5)=5', () => { assert.equal(max(2, 5), 5); });
test('max(9,1)=9', () => { assert.equal(max(9, 1), 9); });
