import test from 'node:test';
import assert from 'node:assert/strict';
import { padLeft } from './solution.mjs';
test('padLeft 补零', async () => { assert.equal(padLeft('7', 3, '0'), '007'); });
test('padLeft 不缩短原串', async () => { assert.equal(padLeft('abcdef', 3, '-'), 'abcdef'); });
