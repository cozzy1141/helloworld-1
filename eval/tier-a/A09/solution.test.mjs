import test from 'node:test';
import assert from 'node:assert/strict';
import { total } from './solution.mjs';
test('total(2,3)=5', () => { assert.equal(total(2, 3), 5); });
