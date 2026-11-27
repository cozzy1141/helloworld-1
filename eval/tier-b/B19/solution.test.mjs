import test from 'node:test';
import assert from 'node:assert/strict';
import { product } from './solution.mjs';
test('product case 1', async () => { assert.equal(product([2,3,4]), 24); });
test('product case 2', async () => { assert.equal(product([]), 1); });
