import test from 'node:test';
import assert from 'node:assert/strict';
import { containsIgnoreCase } from './solution.mjs';
test('containsIgnoreCase 命中', async () => { assert.equal(containsIgnoreCase('Hello World', 'world'), true); });
test('containsIgnoreCase 未命中', async () => { assert.equal(containsIgnoreCase('abc', 'z'), false); });
