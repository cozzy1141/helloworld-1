// NQ-02 FAIL ④ — Responses `input_file` (base64 spelling) survives the
// Responses -> canonical chat -> Claude Messages conversion.
//
// Not wired into package.json:11 (`test:unit` chain) on purpose: chain
// admission is a separate lane. Run explicitly:
//   node tests/test_responses_input_file.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toChatRequest, fromChatRequest } from '../src/protocol_convert.js';

const MODEL = 'claude-sonnet-4';
const PDF_B64 = 'JVBERi0xLjQK'; // "%PDF-1.4\n"
const PDF_URL = `data:application/pdf;base64,${PDF_B64}`;
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

function chatFor(input) {
  return toChatRequest('responses', { model: MODEL, input }, { model: MODEL });
}

function claudeFor(input) {
  return fromChatRequest('anthropic', chatFor(input), { model: MODEL });
}

// ---- 1. the 1495 measured case: sibling text kept, file no longer dropped ----

test('input_file (base64 PDF) reaches the canonical chat layer as a file part', () => {
  const chat = chatFor([{
    role: 'user',
    content: [
      { type: 'input_text', text: 'read' },
      { type: 'input_file', filename: 'a.pdf', file_data: PDF_URL },
    ],
  }]);
  assert.deepEqual(chat.messages, [{
    role: 'user',
    content: [
      { type: 'text', text: 'read' },
      { type: 'file', file: { filename: 'a.pdf', file_data: PDF_URL } },
    ],
  }]);
});

test('input_file renders as a Claude base64 document block (1495 ④ no longer empty)', () => {
  const anth = claudeFor([{
    role: 'user',
    content: [
      { type: 'input_text', text: 'read' },
      { type: 'input_file', filename: 'a.pdf', file_data: PDF_URL },
    ],
  }]);
  assert.deepEqual(anth.messages, [{
    role: 'user',
    content: [
      { type: 'text', text: 'read' },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: PDF_B64 } },
    ],
  }]);
});

test('pre-fix behaviour is gone: the file part is not silently omitted', () => {
  const anth = claudeFor([{
    role: 'user',
    content: [{ type: 'input_file', filename: 'a.pdf', file_data: PDF_URL }],
  }]);
  const blocks = anth.messages[0].content;
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'document');
  assert.ok(!blocks.some((b) => b.type === 'text'), 'no text fallback replaced the file');
});

// ---- 2. text files follow upstream MediaBlock: decoded text document ----

test('input_file (base64 text/plain) renders as a text-sourced document', () => {
  const anth = claudeFor([{
    role: 'user',
    content: [{
      type: 'input_file',
      filename: 'notes.txt',
      file_data: `data:text/plain;base64,${b64('hello 世界')}`,
    }],
  }]);
  assert.deepEqual(anth.messages[0].content, [{
    type: 'document',
    source: { type: 'text', media_type: 'text/plain', data: 'hello 世界' },
  }]);
});

test('input_file (base64 application/json) is text, not a binary document', () => {
  const anth = claudeFor([{
    role: 'user',
    content: [{
      type: 'input_file',
      filename: 'data.json',
      file_data: `data:application/json;base64,${b64('{"a":1}')}`,
    }],
  }]);
  assert.deepEqual(anth.messages[0].content, [{
    type: 'document',
    source: { type: 'text', media_type: 'text/plain', data: '{"a":1}' },
  }]);
});

// ---- 3. bare base64 (no data: URL) still normalises to a data: URL ----

test('bare base64 + mime_type normalises to a data: URL file part', () => {
  const chat = chatFor([{
    role: 'user',
    content: [{ type: 'input_file', filename: 'a.pdf', mime_type: 'application/pdf', file_data: PDF_B64 }],
  }]);
  assert.deepEqual(chat.messages[0].content, [{
    type: 'file', file: { filename: 'a.pdf', file_data: PDF_URL },
  }]);
});

test('bare base64 with only a .pdf filename derives application/pdf', () => {
  const chat = chatFor([{
    role: 'user',
    content: [{ type: 'input_file', filename: 'report.pdf', file_data: PDF_B64 }],
  }]);
  assert.deepEqual(chat.messages[0].content, [{
    type: 'file', file: { filename: 'report.pdf', file_data: PDF_URL },
  }]);
});

test('a data: URL wins over a contradictory mime_type field', () => {
  const chat = chatFor([{
    role: 'user',
    content: [{ type: 'input_file', filename: 'a.pdf', mime_type: 'text/plain', file_data: PDF_URL }],
  }]);
  assert.equal(chat.messages[0].content[0].file.file_data, PDF_URL);
});

test('nested {file:{...}} spelling (Responses also accepts it) is read', () => {
  const chat = chatFor([{
    role: 'user',
    content: [{ type: 'input_file', file: { filename: 'a.pdf', file_data: PDF_URL } }],
  }]);
  assert.deepEqual(chat.messages[0].content, [{
    type: 'file', file: { filename: 'a.pdf', file_data: PDF_URL },
  }]);
});

// ---- 4. declared boundary: file_id / file_url stay dropped this lane ----

test('file_id / file_url pointers are still dropped (no media resolver yet)', () => {
  const chat = chatFor([{
    role: 'user',
    content: [
      { type: 'input_text', text: 'see attach' },
      { type: 'input_file', file_id: 'file_abc', filename: 'a.pdf' },
      { type: 'input_file', file_url: 'https://example.test/a.pdf', filename: 'a.pdf' },
    ],
  }]);
  assert.deepEqual(chat.messages[0], { role: 'user', content: 'see attach' });
});

test('input_file with no inline data and no filename does not fabricate a part', () => {
  const chat = chatFor([{ role: 'user', content: [{ type: 'input_file' }] }]);
  assert.deepEqual(chat.messages[0], { role: 'user', content: '' });
});

// ---- 5. Claude -> chat document direction (upstream to_oai_chat_req.go:210) ----

test('Claude base64 PDF document maps back to a chat file part', () => {
  const chat = toChatRequest('anthropic', {
    model: MODEL,
    max_tokens: 16,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'read' },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: PDF_B64 } },
      ],
    }],
  }, { model: MODEL });
  assert.deepEqual(chat.messages, [{
    role: 'user',
    content: [
      { type: 'text', text: 'read' },
      { type: 'file', file: { filename: 'document.pdf', file_data: PDF_URL } },
    ],
  }]);
});

test('Claude text-sourced document maps back to a chat text part', () => {
  const chat = toChatRequest('anthropic', {
    model: MODEL,
    max_tokens: 16,
    messages: [{
      role: 'user',
      content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'plain' } }],
    }],
  }, { model: MODEL });
  assert.deepEqual(chat.messages, [{ role: 'user', content: 'plain' }]);
});

test('Claude document with an unsupported source type is dropped, not corrupted', () => {
  const chat = toChatRequest('anthropic', {
    model: MODEL,
    max_tokens: 16,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'keep' },
        { type: 'document', source: { type: 'content', media_type: 'application/pdf', data: 'x' } },
      ],
    }],
  }, { model: MODEL });
  assert.deepEqual(chat.messages, [{ role: 'user', content: 'keep' }]);
});

// ---- 6. round trip + no mutation of the caller's body ----

test('Responses -> Claude round trip keeps the PDF payload byte-identical', () => {
  const anth = claudeFor([{
    role: 'user',
    content: [{ type: 'input_file', filename: 'a.pdf', file_data: PDF_URL }],
  }]);
  const back = toChatRequest('anthropic', { model: MODEL, max_tokens: 16, messages: anth.messages }, { model: MODEL });
  assert.deepEqual(back.messages[0].content, [{
    type: 'file', file: { filename: 'document.pdf', file_data: PDF_URL },
  }]);
});

test('conversion does not mutate the incoming Responses body', () => {
  const body = {
    model: MODEL,
    input: [{
      role: 'user',
      content: [{ type: 'input_file', filename: 'a.pdf', file_data: PDF_URL }],
    }],
  };
  const snapshot = JSON.stringify(body);
  toChatRequest('responses', body, { model: MODEL });
  assert.equal(JSON.stringify(body), snapshot);
});

// ---- 7. neighbours unaffected ----

test('input_image behaviour is unchanged', () => {
  const chat = chatFor([{
    role: 'user',
    content: [{ type: 'input_text', text: 'see' }, {
      type: 'input_image', image_url: 'data:image/png;base64,aGVsbG8=',
    }],
  }]);
  assert.deepEqual(chat.messages[0].content, [
    { type: 'text', text: 'see' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
  ]);
});

test('text-only user turn still collapses to a plain string', () => {
  const chat = chatFor([{ role: 'user', content: [{ type: 'input_text', text: 'only' }] }]);
  assert.deepEqual(chat.messages[0], { role: 'user', content: 'only' });
});
