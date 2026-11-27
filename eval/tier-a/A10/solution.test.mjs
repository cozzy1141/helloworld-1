import test from 'node:test';
import assert from 'node:assert/strict';
import { circumference } from './solution.mjs';
test('周长 r=1', () => { assert.ok(Math.abs(circumference(1) - 6.28318) < 1e-3); });
