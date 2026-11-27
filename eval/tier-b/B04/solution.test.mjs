import test from 'node:test';
import assert from 'node:assert/strict';
import { isPalindrome } from './solution.mjs';
test('isPalindrome case 1', async () => { assert.equal(isPalindrome('abba'), true); });
test('isPalindrome case 2', async () => { assert.equal(isPalindrome('ab'), false); });
