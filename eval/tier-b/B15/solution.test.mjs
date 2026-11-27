import test from 'node:test';
import assert from 'node:assert/strict';
import { capitalizeWords } from './solution.mjs';
test('capitalizeWords case 1', async () => { assert.equal(capitalizeWords('hello world'), 'Hello World'); });
