import test from 'node:test';
import assert from 'node:assert/strict';
import { sumTo } from './solution.mjs';
test('sumTo case 1', async () => { assert.equal(sumTo(5), 15); });
test('sumTo case 2', async () => { assert.equal(sumTo(1), 1); });
