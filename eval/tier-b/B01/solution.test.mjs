import test from 'node:test';
import assert from 'node:assert/strict';
import { sumDigits } from './solution.mjs';
test('sumDigits case 1', async () => { assert.equal(sumDigits(123), 6); });
test('sumDigits case 2', async () => { assert.equal(sumDigits(9009), 18); });
