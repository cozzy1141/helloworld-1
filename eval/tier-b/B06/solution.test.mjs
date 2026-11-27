import test from 'node:test';
import assert from 'node:assert/strict';
import { factorial } from './solution.mjs';
test('factorial case 1', async () => { assert.equal(factorial(5), 120); });
test('factorial case 2', async () => { assert.equal(factorial(0), 1); });
