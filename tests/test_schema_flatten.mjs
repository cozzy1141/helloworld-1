// NQ-03 — Claude tool `input_schema` top-level oneOf/anyOf/allOf flattening.
//
//   node --test tests/test_schema_flatten.mjs
//   node tests/test_schema_flatten.mjs
//
// Upstream parity target: `relaykit/relayconvert/internal/shared/claude/
// schema.go` @ 5ff8157dd2 (`FunctionParametersToInputSchema` /
// `flattenTopLevelUnion`, plus `schema_test.go`). Only the Claude-rendering
// direction (`chatToolsToAnthropic`) is in scope: the reverse direction
// (`anthropicToolsToChat`) keeps passing `input_schema` through untouched.
//
// The file is intentionally standalone: it is NOT wired into package.json's
// `test:unit` chain (that single-line `&&` chain must not be edited by this
// lane), and it does not touch tests owned by the parallel NQ-02 lane.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  flattenTopLevelSchema,
  fromChatRequest,
  toChatRequest,
  WIRE_RESPONSES,
} from '../src/protocol_convert.js';
import { WIRE_ANTHROPIC, WIRE_OPENAI } from '../src/channel_types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EMPTY = { type: 'object', properties: {} };

// The five cases below are the upstream `schema_test.go` table, so a green run
// is a direct parity check against 5ff8157dd2 rather than a self-invented oracle.
test('upstream parity: no union keeps the client schema as-is', () => {
  const input = {
    type: 'object',
    properties: { z: { type: 'string' }, a: { type: 'integer', anyOf: [{ minimum: 1 }] } },
    required: ['z'],
  };
  assert.deepEqual(flattenTopLevelSchema(input), input);
});

test('upstream parity: oneOf with disjoint properties', () => {
  const out = flattenTopLevelSchema({
    description: 'Update an automation',
    oneOf: [
      { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } }, required: ['id', 'name'] },
      { type: 'object', properties: { id: { type: 'string' }, enabled: { type: 'boolean' } }, required: ['id', 'enabled'] },
    ],
    additionalProperties: false,
  });
  assert.deepEqual(out, {
    description: 'Update an automation',
    additionalProperties: false,
    type: 'object',
    properties: { id: { type: 'string' }, name: { type: 'string' }, enabled: { type: 'boolean' } },
    required: ['id'],
  });
});

test('upstream parity: same-name properties with different schemas become anyOf', () => {
  const out = flattenTopLevelSchema({
    anyOf: [
      { properties: { when: { type: 'string' } } },
      { properties: { when: { type: 'integer' } } },
      // Structurally identical to the first branch, spelled differently: must
      // be deduped, not turned into a third anyOf arm.
      { properties: { when: { type: 'string' } } },
    ],
  });
  assert.deepEqual(out, {
    type: 'object',
    properties: { when: { anyOf: [{ type: 'string' }, { type: 'integer' }] } },
  });
});

test('upstream parity: allOf required is the union plus the top level required', () => {
  const out = flattenTopLevelSchema({
    type: 'object',
    required: ['mode'],
    properties: { mode: { type: 'string' } },
    allOf: [
      { properties: { a: { type: 'string' } }, required: ['a'] },
      { properties: { b: { type: 'string' } }, required: ['b', 'a'] },
    ],
  });
  assert.deepEqual(out, {
    type: 'object',
    required: ['mode', 'a', 'b'],
    properties: { mode: { type: 'string' }, a: { type: 'string' }, b: { type: 'string' } },
  });
});

test('upstream parity: branches without properties contribute nothing; empty required is dropped', () => {
  const out = flattenTopLevelSchema({
    oneOf: [
      { properties: { id: { type: 'string' } }, required: ['id'] },
      { required: ['id'] },
      { type: 'object' },
    ],
  });
  assert.deepEqual(out, { type: 'object', properties: { id: { type: 'string' } } });
  assert.equal('required' in out, false);
});

test('anyOf required is the intersection (missing on one branch drops the name)', () => {
  const out = flattenTopLevelSchema({
    anyOf: [
      { properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['a', 'b'] },
      { properties: { a: { type: 'string' } }, required: ['a'] },
    ],
  });
  assert.deepEqual(out.required, ['a']);
  assert.deepEqual(Object.keys(out.properties), ['a', 'b']);
});

test('oneOf + allOf present together: both are flattened and removed', () => {
  const out = flattenTopLevelSchema({
    oneOf: [{ properties: { a: { type: 'string' } }, required: ['a'] }, { properties: { b: { type: 'number' } }, required: ['a', 'b'] }],
    allOf: [{ properties: { c: { type: 'boolean' } }, required: ['c'] }],
  });
  assert.equal('oneOf' in out, false);
  assert.equal('allOf' in out, false);
  assert.deepEqual(Object.keys(out.properties), ['a', 'b', 'c']);
  assert.deepEqual(out.required, ['a', 'c']);
});

test('a union nested below the top level is NOT flattened', () => {
  const nested = { anyOf: [{ type: 'string' }, { type: 'integer' }] };
  const out = flattenTopLevelSchema({
    type: 'object',
    properties: { value: nested, deep: { type: 'array', items: { oneOf: [{ type: 'string' }] } } },
  });
  assert.deepEqual(out.properties.value, nested);
  assert.deepEqual(out.properties.deep.items, { oneOf: [{ type: 'string' }] });
});

test('nested union inside a flattened branch is preserved verbatim', () => {
  const out = flattenTopLevelSchema({
    oneOf: [{ properties: { v: { oneOf: [{ type: 'string' }] } } }],
  });
  assert.deepEqual(out.properties.v, { oneOf: [{ type: 'string' }] });
});

test('missing/null type and properties are filled in (no union case)', () => {
  assert.deepEqual(flattenTopLevelSchema({}), EMPTY);
  assert.deepEqual(flattenTopLevelSchema({ type: null, properties: null }), EMPTY);
  assert.deepEqual(flattenTopLevelSchema({ description: 'd' }), { description: 'd', type: 'object', properties: {} });
  // A non-object `properties` value is kept, only absent/null is replaced.
  assert.deepEqual(flattenTopLevelSchema({ properties: 'weird' }), { properties: 'weird', type: 'object' });
});

test('non-object parameters yield the empty object schema', () => {
  for (const bad of [null, undefined, [], 'x', 7, true]) {
    assert.deepEqual(flattenTopLevelSchema(bad), EMPTY);
  }
});

test('the caller schema is never mutated and the result is a deep copy', () => {
  const input = {
    oneOf: [
      { properties: { id: { type: 'string' } }, required: ['id'] },
      { properties: { n: { type: 'integer' } }, required: ['n'] },
    ],
    description: 'd',
  };
  const before = JSON.parse(JSON.stringify(input));
  const out = flattenTopLevelSchema(input);
  assert.deepEqual(input, before, 'input object was mutated');
  assert.notEqual(out.properties, input.oneOf[0].properties, 'properties aliased branch');
  // Mutating the output must not write back into the source request object.
  out.properties.id.type = 'number';
  assert.deepEqual(input.oneOf[0].properties.id, { type: 'string' });
});

test('bad array/empty union arms are tolerated, not thrown on', () => {
  const out = flattenTopLevelSchema({ oneOf: [], anyOf: 'nope', allOf: [null, 3] });
  assert.deepEqual(out, { type: 'object', properties: {} });
});

test('fromChatRequest renders a flattened input_schema for Claude channels', () => {
  const anth = fromChatRequest(WIRE_ANTHROPIC, {
    model: 'claude-x',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{
      type: 'function',
      function: {
        name: 'update',
        description: 'd',
        parameters: {
          oneOf: [
            { properties: { id: { type: 'string' } }, required: ['id'] },
            { properties: { id: { type: 'string' } }, required: ['id'] },
          ],
        },
      },
    }],
  });
  assert.equal(anth.tools.length, 1);
  assert.deepEqual(anth.tools[0].input_schema, {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
  });
  assert.equal(anth.tools[0].name, 'update');
  assert.equal(anth.tools[0].description, 'd');
});

test('Responses → chat → Claude composition also flattens the tool schema', () => {
  const chat = toChatRequest(WIRE_RESPONSES, {
    model: 'm',
    input: 'hi',
    tools: [{
      type: 'function',
      name: 'f',
      parameters: { allOf: [{ properties: { a: { type: 'string' } }, required: ['a'] }] },
    }],
  });
  const anth = fromChatRequest(WIRE_ANTHROPIC, chat);
  assert.deepEqual(anth.tools[0].input_schema, {
    type: 'object',
    properties: { a: { type: 'string' } },
    required: ['a'],
  });
});

test('reverse direction (Claude → chat) leaves input_schema untouched', () => {
  const schema = { oneOf: [{ type: 'object', properties: { a: { type: 'string' } } }] };
  const chat = toChatRequest(WIRE_ANTHROPIC, {
    model: 'claude-x',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 't', input_schema: schema }],
  });
  assert.deepEqual(chat.tools[0].function.parameters, schema);
  // Chat is the canonical hop; its schema text is out of scope for this lane.
  assert.equal(typeof WIRE_OPENAI, 'string');
});

test('static evidence: the module now contains the flattening path', () => {
  const src = readFileSync(join(HERE, '..', 'src', 'protocol_convert.js'), 'utf8');
  assert.ok((src.match(/oneOf/g) || []).length >= 1);
  assert.match(src, /function flattenTopLevelSchema/);
  assert.match(src, /input_schema: flattenTopLevelSchema\(fn\.parameters\)/);
});
