import test from 'node:test';
import assert from 'node:assert/strict';
import { isEmailLike } from './solution.mjs';
test('isEmailLike 合法', async () => { assert.equal(isEmailLike('a@b.co'), true); });
test('isEmailLike 非法', async () => { assert.equal(isEmailLike('nope'), false); });
