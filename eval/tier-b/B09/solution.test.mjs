import test from 'node:test';
import assert from 'node:assert/strict';
import { maxOf } from './solution.mjs';
test('maxOf case 1', async () => { assert.equal(maxOf([1,9,3]), 9); });
test('maxOf case 2', async () => { assert.equal(maxOf([-5,-1]), -1); });
