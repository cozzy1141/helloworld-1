import test from 'node:test';
import assert from 'node:assert/strict';
import { gcd } from './solution.mjs';
test('gcd case 1', async () => { assert.equal(gcd(12,18), 6); });
test('gcd case 2', async () => { assert.equal(gcd(7,13), 1); });
