import test from 'node:test';
import assert from 'node:assert/strict';
import { fizzbuzz } from './solution.mjs';
test('fizzbuzz case 1', async () => { assert.equal(fizzbuzz(15), 'FizzBuzz'); });
test('fizzbuzz case 2', async () => { assert.equal(fizzbuzz(3), 'Fizz'); });
test('fizzbuzz case 3', async () => { assert.equal(fizzbuzz(5), 'Buzz'); });
test('fizzbuzz case 4', async () => { assert.equal(fizzbuzz(7), '7'); });
