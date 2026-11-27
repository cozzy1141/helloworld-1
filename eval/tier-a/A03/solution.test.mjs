import test from 'node:test';
import assert from 'node:assert/strict';
import { range } from './solution.mjs';
test('range(1,4) 含右端', () => { assert.deepEqual(range(1, 4), [1,2,3,4]); });
