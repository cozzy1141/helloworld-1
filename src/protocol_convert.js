// protocol_convert.js — cross-protocol relay conversion.
//
// Upstream new-api resolves an Adaptor by channel type and converts the relay
// request/response into that provider's wire format. This build used to fail
// closed: an OpenAI client could only use an OpenAI-speaking channel, an
// Anthropic client only a type-14 channel, and /v1beta only a type-24 channel.
// This module supplies the missing conversion matrix:
//
//   OpenAI chat  ⇄  Anthropic Messages
//   OpenAI chat  ⇄  Gemini generateContent
//   Anthropic    ⇄  Gemini            (composed through chat)
//   Responses    →  Anthropic / Gemini / chat
//
// All conversions share ONE canonical intermediate — an OpenAI
// chat-completions request/reply (and, for streaming, a sequence of
// chat.completion.chunk deltas). Requests are parsed into that shape and then
// rendered into the channel protocol; replies take the reverse path. That keeps
// the matrix linear in protocols instead of quadratic.
//
// Streaming is implemented as a pump that reads the upstream SSE stream,
// feeds each `data:` payload to a protocol reader, and writes canonical chunks
// through the client protocol's writer. Billing usage is accumulated from the
// real upstream frames (not estimated) whenever the provider reports it, and
// `finalize` runs exactly once — on normal end, upstream error and client
// cancellation — so a quota reservation is never stranded.
//
// Registration: `installProtocolConverters()` wires every direction into
// channel_adapter's registry. It is called from src/index.js (NOT from
// channel_adapter.js) so the pure registry stays side-effect free and its
// unit test can observe the "no converter registered" behaviour.

import { registerConverter, WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI } from './channel_types.js';
import { usageFromGeminiMetadata, mergeGeminiUsageMetadata, hasGeminiUsage } from './gemini.js';

const RESPONSES = 'responses';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const part of content) {
    if (typeof part === 'string') out += part;
    else if (part && typeof part.text === 'string') out += part.text;
  }
  return out;
}

function dataUrlToInline(url) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(url || ''));
  if (!m) return null;
  return { mimeType: m[1], data: m[2] };
}

function inlineToDataUrl(mediaType, data) {
  return `data:${mediaType || 'application/octet-stream'};base64,${data || ''}`;
}

function base64ToUtf8Text(b64) {
  try {
    const bin = atob(String(b64));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch { return null; }
}

// File extensions we can still identify when a `file_data` payload carries no
// MIME type (raw base64 rather than a data: URL).
const FILE_EXTENSION_MEDIA = {
  pdf: 'application/pdf',
  txt: 'text/plain', log: 'text/plain', md: 'text/markdown',
  csv: 'text/csv', json: 'application/json',
  xml: 'text/xml', html: 'text/html',
};

function isTextMediaType(mediaType) {
  const mt = String(mediaType || '').toLowerCase();
  return mt.startsWith('text/') || mt === 'application/json' || mt === 'application/xml';
}

// NQ-02 FAIL ④: Responses `input_file` carries an inline file (`file_data`, a
// data: URL or bare base64) or a pointer (`file_id` / `file_url`). Upstream
// (relaykit/.../oai_responses/to_oai_chat_req.go:504 `responsesFilePartToChat`,
// pinned 185e1e5) maps the inline form onto the chat-completions `file` part
// (`{filename, file_data}` = dto.ContentTypeFile) and needs a media resolver for
// the pointer forms. This lane implements the base64 spelling only; `file_id`
// and `file_url` are still dropped (see
// reports/nq02-input-file-20261201.md §6).
function responsesFilePartToChat(part) {
  const fields = isObj(part.file) ? part.file : part;
  const raw = typeof fields.file_data === 'string' ? fields.file_data.trim() : '';
  if (!raw) return null;
  const inline = dataUrlToInline(raw);
  const declared = (typeof fields.mime_type === 'string' && fields.mime_type)
    || (typeof part.mime_type === 'string' && part.mime_type) || '';
  let mediaType = inline ? String(inline.mimeType).toLowerCase().trim() : String(declared).toLowerCase().trim();
  if (!mediaType) {
    const filename = typeof fields.filename === 'string' ? fields.filename : '';
    mediaType = FILE_EXTENSION_MEDIA[(filename.split('.').pop() || '').toLowerCase()] || '';
  }
  if (mediaType === 'image/jpg') mediaType = 'image/jpeg';
  const data = inline ? inline.data : raw;
  if (!mediaType || !data) return null;
  let filename = typeof fields.filename === 'string' ? fields.filename.trim() : '';
  if (!filename) filename = mediaType === 'application/pdf' ? 'document.pdf' : 'file';
  return { type: 'file', file: { filename, file_data: inlineToDataUrl(mediaType, data) } };
}

// Canonical chat `file` part -> Claude content block, mirroring upstream
// shared/claude/media.go `MediaBlock` (pinned 185e1e5): PDF becomes a
// base64-sourced `document`; a UTF-8 text file becomes a `document` whose
// source holds the decoded text; anything else has no Claude block and is
// omitted.
function chatFilePartToAnthropicBlock(part) {
  const file = isObj(part.file) ? part.file : part;
  const raw = typeof file.file_data === 'string' ? file.file_data.trim() : '';
  if (!raw) return null;
  const inline = dataUrlToInline(raw);
  if (!inline) return null;
  let mediaType = String(inline.mimeType).toLowerCase().trim();
  if (mediaType === 'image/jpg') mediaType = 'image/jpeg';
  const data = inline.data;
  if (!data) return null;
  if (mediaType === 'application/pdf') {
    return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
  }
  if (isTextMediaType(mediaType)) {
    const text = base64ToUtf8Text(data);
    if (text === null) return null;
    return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: text } };
  }
  return null;
}

// Claude `document` block -> canonical chat part, mirroring upstream
// relaykit/.../claude_messages/to_oai_chat_req.go:210: a text-sourced document
// keeps its text, a base64 PDF becomes the chat `file` part.
function anthropicDocumentBlockToChat(block) {
  const src = isObj(block.source) ? block.source : null;
  if (!src || typeof src.data !== 'string') return null;
  if (src.type === 'text') return { type: 'text', text: src.data };
  if (src.type !== 'base64') return null;
  const mediaType = String(src.media_type || '').toLowerCase().trim();
  if (mediaType !== 'application/pdf') return null;
  const filename = typeof block.title === 'string' && block.title ? block.title : 'document.pdf';
  return { type: 'file', file: { filename, file_data: inlineToDataUrl(mediaType, src.data) } };
}

// ---- stop / finish reason mapping -----------------------------------------

const OPENAI_TO_ANTHROPIC_STOP = {
  stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use',
  function_call: 'tool_use', content_filter: 'end_turn',
};
const ANTHROPIC_TO_OPENAI_STOP = {
  end_turn: 'stop', max_tokens: 'length', tool_use: 'tool_calls',
  stop_sequence: 'stop', refusal: 'content_filter',
};
const OPENAI_TO_GEMINI_FINISH = {
  stop: 'STOP', length: 'MAX_TOKENS', tool_calls: 'STOP',
  function_call: 'STOP', content_filter: 'SAFETY',
};
const GEMINI_TO_OPENAI_FINISH = {
  STOP: 'stop', MAX_TOKENS: 'length', SAFETY: 'content_filter',
  RECITATION: 'content_filter', BLOCKLIST: 'content_filter',
  PROHIBITED_CONTENT: 'content_filter', SPII: 'content_filter',
  MALFORMED_FUNCTION_CALL: 'stop', OTHER: 'stop', LANGUAGE: 'stop',
  IMAGE_SAFETY: 'content_filter',
};

// ---- usage -----------------------------------------------------------------
//
// Canonical usage is OpenAI-shaped: prompt_tokens INCLUDES cached tokens
// (billing.extractUsage subtracts them), completion_tokens includes reasoning,
// with prompt_tokens_details.cached_tokens / completion_tokens_details
// .reasoning_tokens carrying the split.

export function emptyChatUsage() {
  return {
    prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
    prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 0 },
  };
}

export function usageToChat(protocol, usage) {
  const u = isObj(usage) ? usage : {};
  if (protocol === WIRE_ANTHROPIC) {
    const cached = num(u.cache_read_input_tokens);
    const creation = num(u.cache_creation_input_tokens);
    const prompt = num(u.input_tokens ?? u.prompt_tokens) + cached + creation;
    const completion = num(u.output_tokens ?? u.completion_tokens);
    return {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      prompt_tokens_details: { cached_tokens: cached, cache_creation_input_tokens: creation },
      completion_tokens_details: { reasoning_tokens: 0 },
    };
  }
  if (protocol === WIRE_GEMINI) {
    if (hasGeminiUsage(u.usageMetadata)) return usageFromGeminiMetadata(u.usageMetadata);
    if (hasGeminiUsage(u)) return usageFromGeminiMetadata(u);
    // A Gemini payload may already be canonical (usageMetadata absent).
    return usageFromGeminiMetadata({});
  }
  if (protocol === RESPONSES) {
    const details = isObj(u.input_tokens_details) ? u.input_tokens_details : {};
    const outDetails = isObj(u.output_tokens_details) ? u.output_tokens_details : {};
    const prompt = num(u.input_tokens ?? u.prompt_tokens);
    const completion = num(u.output_tokens ?? u.completion_tokens);
    return {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: num(u.total_tokens, prompt + completion),
      prompt_tokens_details: { cached_tokens: num(details.cached_tokens) },
      completion_tokens_details: { reasoning_tokens: num(outDetails.reasoning_tokens) },
    };
  }
  // OpenAI
  const details = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
  const outDetails = isObj(u.completion_tokens_details) ? u.completion_tokens_details : {};
  const prompt = num(u.prompt_tokens ?? u.input_tokens);
  const completion = num(u.completion_tokens ?? u.output_tokens);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: num(u.total_tokens, prompt + completion),
    prompt_tokens_details: {
      cached_tokens: num(details.cached_tokens),
      cache_creation_input_tokens: num(details.cache_creation_input_tokens),
    },
    completion_tokens_details: { reasoning_tokens: num(outDetails.reasoning_tokens) },
  };
}

// Render canonical usage into the protocol the CLIENT speaks. The relay bills
// from this object, so the semantics must match the client's wire protocol
// (pricing.computeQuota('anthropic') treats input_tokens as excluding cache).
export function usageFromChat(protocol, usage) {
  const u = isObj(usage) ? usage : emptyChatUsage();
  const details = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
  const cached = num(details.cached_tokens);
  const creation = num(details.cache_creation_input_tokens);
  const prompt = num(u.prompt_tokens, cached + creation);
  const completion = num(u.completion_tokens);
  const reasoning = num(isObj(u.completion_tokens_details) ? u.completion_tokens_details.reasoning_tokens : 0);
  if (protocol === WIRE_ANTHROPIC) {
    return {
      input_tokens: Math.max(0, prompt - cached - creation),
      output_tokens: completion,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: creation,
    };
  }
  if (protocol === WIRE_GEMINI) {
    return {
      promptTokenCount: prompt,
      candidatesTokenCount: Math.max(0, completion - reasoning),
      thoughtsTokenCount: reasoning,
      cachedContentTokenCount: cached,
      totalTokenCount: num(u.total_tokens, prompt + completion),
    };
  }
  if (protocol === RESPONSES) {
    return {
      input_tokens: prompt,
      input_tokens_details: { cached_tokens: cached },
      output_tokens: completion,
      output_tokens_details: { reasoning_tokens: reasoning },
      total_tokens: num(u.total_tokens, prompt + completion),
    };
  }
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: num(u.total_tokens, prompt + completion),
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: reasoning },
  };
}

// ---------------------------------------------------------------------------
// Requests → canonical chat request
// ---------------------------------------------------------------------------

function openAIMessagesToAnthropic(messages) {
  const system = [];
  const out = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!isObj(m)) continue;
    const role = String(m.role || 'user');
    if (role === 'system' || role === 'developer') {
      const text = textOfContent(m.content);
      if (text) system.push({ type: 'text', text });
      continue;
    }
    if (role === 'tool') {
      push('user', [{
        type: 'tool_result',
        tool_use_id: String(m.tool_call_id || m.tool_use_id || ''),
        content: typeof m.content === 'string' ? m.content : textOfContent(m.content),
      }]);
      continue;
    }
    if (role === 'assistant') {
      const blocks = [];
      const text = textOfContent(m.content);
      if (text) blocks.push({ type: 'text', text });
      for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        if (!call || !call.function) continue;
        let input = {};
        try { input = JSON.parse(call.function.arguments || '{}') || {}; } catch { input = {}; }
        blocks.push({
          type: 'tool_use', id: String(call.id || `toolu_${crypto.randomUUID()}`),
          name: String(call.function.name || ''), input,
        });
      }
      push('assistant', blocks);
      continue;
    }
    // user
    const blocks = [];
    if (typeof m.content === 'string') {
      if (m.content) blocks.push({ type: 'text', text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (typeof part === 'string') { blocks.push({ type: 'text', text: part }); continue; }
        if (!isObj(part)) continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          blocks.push({ type: 'text', text: part.text });
        } else if (part.type === 'file') {
          const doc = chatFilePartToAnthropicBlock(part);
          if (doc) blocks.push(doc);
        } else if (part.type === 'image_url') {
          const raw = isObj(part.image_url) ? part.image_url.url : part.image_url;
          const inline = dataUrlToInline(raw);
          if (inline) {
            blocks.push({
              type: 'image',
              source: { type: 'base64', media_type: inline.mimeType, data: inline.data },
            });
          } else if (raw) {
            blocks.push({ type: 'image', source: { type: 'url', url: String(raw) } });
          }
        }
      }
    }
    push('user', blocks);
  }
  // Claude REQUIRES messages[0].role === "user" ("messages: first message must
  // use the user role"). A Responses/chat client may legitimately open the
  // conversation with an assistant turn (prefill); rows ⑤ of the NQ-02 triage
  // measured roles ["assistant","user"] and Claude 400s on it. Upstream
  // (relaykit/.../oai_responses/to_claude_messages_req.go:345
  // `ensureClaudeMessagesStartWithUser`, pinned bea3616473) prepends a user turn
  // carrying the single minimal text block "..."; mirror exactly that shape so
  // the placeholder stays one token-ish block and no other message is
  // reordered, merged or rewritten. Only when the rendered list is non-empty and
  // does not already start with user — an empty conversation keeps the 1445
  // §3.2-2.8 DIFF-OK behaviour (messages: []).
  if (out.length > 0 && out[0].role !== 'user') {
    out.unshift({ role: 'user', content: [{ type: 'text', text: '...' }] });
  }
  return { system, messages: out };
}

// Claude rejects a tool `input_schema` whose TOP LEVEL is oneOf/anyOf/allOf
// ("input_schema does not support oneOf, allOf, or anyOf at the top level").
// Upstream (relaykit/.../shared/claude/schema.go, commit 5ff8157dd2) flattens
// such a schema before rendering it into a Claude request; this mirrors that
// pure transformation.
const SCHEMA_UNION_KEYS = ['oneOf', 'anyOf', 'allOf'];

function schemaDeepEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

function stableStringify(v) {
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort()
      .map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
  }
  const s = JSON.stringify(v);
  return s === undefined ? 'null' : s;
}

function schemaStringArray(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item === 'string' && !out.includes(item)) out.push(item);
  }
  return out;
}

function schemaAppendMissing(values, items) {
  for (const item of items) if (!values.includes(item)) values.push(item);
  return values;
}

// flattenTopLevelSchema turns OpenAI function `parameters` into a Claude
// `input_schema`: a top-level oneOf/anyOf/allOf is merged into one object
// schema, `type`/`properties` are filled in when missing or null, and every
// other top-level keyword (description, additionalProperties, ...) is kept.
// The argument is never mutated (the result is a deep copy). Non-object input
// yields the empty object schema, mirroring upstream's ok=false path.
//
// Flattening rules (upstream parity):
//   - properties merge in document order: top level first, then each branch of
//     oneOf/anyOf/allOf in the order those keywords are handled below; a name
//     seen with different schemas becomes `{ anyOf: [<distinct schemas>] }`;
//   - required = top level's required, plus per keyword the intersection of the
//     branches' required for oneOf/anyOf and the union for allOf;
//   - the union keywords are removed, `type` is set to "object", and `required`
//     is dropped when it ends up empty.
// Nesting is untouched: only the top level is rewritten.
export function flattenTopLevelSchema(parameters) {
  const emptySchema = () => ({ type: 'object', properties: {} });
  if (!isObj(parameters)) return emptySchema();
  // Deep copy up front: callers hand us request-scoped objects and the
  // conversion must never write back into them.
  let schema;
  try { schema = JSON.parse(JSON.stringify(parameters)); } catch { return emptySchema(); }
  if (!isObj(schema)) return emptySchema();

  const flattened = SCHEMA_UNION_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(schema, k));
  if (!flattened.length) {
    if (schema.type === undefined || schema.type === null) schema.type = 'object';
    if (schema.properties === undefined || schema.properties === null) schema.properties = {};
    return schema;
  }

  const names = [];
  const variants = new Map();
  const addProperties = (object) => {
    if (!isObj(object) || !isObj(object.properties)) return;
    for (const [name, value] of Object.entries(object.properties)) {
      if (!variants.has(name)) { variants.set(name, []); names.push(name); }
      const list = variants.get(name);
      if (!list.some((other) => schemaDeepEqual(other, value))) list.push(value);
    }
  };

  const required = schemaStringArray(schema.required);
  addProperties(schema);
  for (const key of flattened) {
    const branches = Array.isArray(schema[key]) ? schema[key] : [];
    let branchRequired = [];
    let first = true;
    for (const branch of branches) {
      addProperties(branch);
      const branchNames = schemaStringArray(isObj(branch) ? branch.required : undefined);
      if (key === 'allOf') {
        schemaAppendMissing(branchRequired, branchNames);
      } else if (first) {
        branchRequired = branchNames.slice();
      } else {
        branchRequired = branchRequired.filter((name) => branchNames.includes(name));
      }
      first = false;
    }
    schemaAppendMissing(required, branchRequired);
  }

  for (const key of flattened) delete schema[key];
  schema.type = 'object';
  const properties = {};
  for (const name of names) {
    const list = variants.get(name);
    properties[name] = list.length === 1 ? list[0] : { anyOf: list };
  }
  schema.properties = properties;
  if (required.length) schema.required = required;
  else delete schema.required;
  return schema;
}

function chatToolsToAnthropic(tools) {
  if (!Array.isArray(tools)) return undefined;
  const out = [];
  for (const t of tools) {
    if (!isObj(t)) continue;
    const fn = isObj(t.function) ? t.function : t;
    if (!fn.name) continue;
    out.push({
      name: String(fn.name),
      description: fn.description ? String(fn.description) : undefined,
      input_schema: flattenTopLevelSchema(fn.parameters),
    });
  }
  return out.length ? out : undefined;
}

// Claude tool_choice rendering. Mirrors upstream
// relaykit/relayconvert/internal/shared/claude/tool_choice.go:38-46
// (`MapOpenAIToolChoice(toolChoice, parallelToolCalls)`):
//   - `parallel_tool_calls` absent (upstream nil `*bool`) → no synthesis at all;
//   - `parallel_tool_calls` present and `tool_choice` absent/unmappable → the
//     choice is materialised as `{type:"auto"}`;
//   - `parallel_tool_calls` present and the resolved type is not `none` →
//     `disable_parallel_tool_use = !parallel_tool_calls`.
// Upstream's Go field is `bool` tagged `json:"disable_parallel_tool_use,omitempty"`
// (relaykit/dto/claude.go:225), so the `parallel_tool_calls:true` case is
// omitted from the wire body instead of being sent as an explicit `false`.
function chatToolChoiceToAnthropic(choice, parallelToolCalls) {
  let out;
  if (choice === 'auto') out = { type: 'auto' };
  else if (choice === 'none') out = { type: 'none' };
  else if (choice === 'required') out = { type: 'any' };
  else if (isObj(choice)) {
    const fn = isObj(choice.function) ? choice.function : choice;
    if (fn.name) out = { type: 'tool', name: String(fn.name) };
  }
  if (parallelToolCalls !== undefined && parallelToolCalls !== null) {
    if (!out) out = { type: 'auto' };
    if (out.type !== 'none' && !parallelToolCalls) out.disable_parallel_tool_use = true;
  }
  return out;
}

function anthropicToolsToChat(tools) {
  if (!Array.isArray(tools)) return undefined;
  const out = [];
  for (const t of tools) {
    if (!isObj(t) || !t.name) continue;
    out.push({
      type: 'function',
      function: {
        name: String(t.name),
        description: t.description ? String(t.description) : undefined,
        parameters: isObj(t.input_schema) ? t.input_schema : { type: 'object', properties: {} },
      },
    });
  }
  return out.length ? out : undefined;
}

function anthropicToolChoiceToChat(choice) {
  if (!isObj(choice)) return undefined;
  if (choice.type === 'auto') return 'auto';
  if (choice.type === 'none') return 'none';
  if (choice.type === 'any') return 'required';
  if (choice.type === 'tool' && choice.name) {
    return { type: 'function', function: { name: String(choice.name) } };
  }
  return undefined;
}

function anthropicBlocksToChatContent(blocks) {
  // PXRFIX: Anthropic clients may send `content` as a plain string. Upstream's
  // ClaudeMessagesRequestToOpenAIChat calls IsStringContent()/GetStringContent()
  // and forwards it; without this branch the converter emitted an empty
  // messages array and the upstream saw a content-less request.
  if (typeof blocks === 'string') return { content: textOfContent(blocks), tool_calls: undefined, tool_messages: [] };
  const content = [];
  const toolCalls = [];
  const toolMessages = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!isObj(b)) continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      content.push({ type: 'text', text: b.text });
    } else if (b.type === 'document') {
      const partFromDoc = anthropicDocumentBlockToChat(b);
      if (partFromDoc) content.push(partFromDoc);
    } else if (b.type === 'image' && isObj(b.source)) {
      const src = b.source;
      if (src.type === 'base64') {
        content.push({
          type: 'image_url',
          image_url: { url: inlineToDataUrl(src.media_type, src.data) },
        });
      } else if (src.type === 'url') {
        content.push({ type: 'image_url', image_url: { url: String(src.url) } });
      }
    } else if (b.type === 'tool_use') {
      toolCalls.push({
        id: String(b.id || `call_${crypto.randomUUID()}`),
        type: 'function',
        function: { name: String(b.name || ''), arguments: JSON.stringify(b.input || {}) },
      });
    } else if (b.type === 'tool_result') {
      toolMessages.push({
        role: 'tool',
        tool_call_id: String(b.tool_use_id || ''),
        content: typeof b.content === 'string' ? b.content : textOfContent(b.content),
      });
    }
  }
  const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('');
  const hasMedia = content.some((c) => c.type === 'image_url' || c.type === 'file');
  return {
    content: hasMedia ? content : text,
    tool_calls: toolCalls.length ? toolCalls : undefined,
    tool_messages: toolMessages,
  };
}

function geminiPartsToChatContent(parts) {
  const content = [];
  const toolCalls = [];
  const toolMessages = [];
  for (const p of Array.isArray(parts) ? parts : []) {
    if (!isObj(p)) continue;
    if (typeof p.text === 'string' && p.thought !== true) {
      content.push({ type: 'text', text: p.text });
    } else if (p.inlineData && typeof p.inlineData.data === 'string') {
      content.push({
        type: 'image_url',
        image_url: { url: inlineToDataUrl(p.inlineData.mimeType, p.inlineData.data) },
      });
    } else if (p.fileData && p.fileData.fileUri) {
      content.push({ type: 'image_url', image_url: { url: String(p.fileData.fileUri) } });
    } else if (p.functionCall && p.functionCall.name) {
      toolCalls.push({
        id: `call_${crypto.randomUUID()}`,
        type: 'function',
        function: {
          name: String(p.functionCall.name),
          arguments: JSON.stringify(p.functionCall.args || {}),
        },
      });
    } else if (p.functionResponse && p.functionResponse.name) {
      toolMessages.push({
        role: 'tool',
        tool_call_id: `call_${p.functionResponse.name}`,
        content: JSON.stringify(p.functionResponse.response || {}),
      });
    }
  }
  const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('');
  const hasImage = content.some((c) => c.type === 'image_url');
  return {
    content: hasImage ? content : text,
    tool_calls: toolCalls.length ? toolCalls : undefined,
    tool_messages: toolMessages,
  };
}

// ---------------------------------------------------------------------------
// reasoning.effort → Anthropic thinking budget (NQ-02 ⑥)
// ---------------------------------------------------------------------------
//
// Upstream QuantumNous/new-api @185e1e51a011 (`relaykit/relayconvert/reasoning/
// claude.go`) carries NO fixed effort→budget table: when a request asks for an
// effort and no explicit budget, it derives the manual thinking budget from
// max_tokens through a per-effort percentage (`effortPercentage`, claude.go:
// 476-495):
//   minimal 5% / low 20% / medium 50% / high 80% / xhigh|max 95%
//   no level → round(adapterBudgetPercentage*100), adapter default 0.8 → 80%
//     (claude.go:489-492; default in setting/model_setting/claude.go:33)
// and then, in the manual branch of `RenderClaude`:
//   budget = max(trunc(max_tokens * pct / 100), 1024)   // 1024 = Anthropic min
//   if budget >= max_tokens → budget = max_tokens - 1   // must stay below it
//   if max_tokens is missing or <= 1024 → raise it to 1280 (or budget+1) first
//     (claude.go:303-306)
// Every number below is copied from that function; nothing here is invented
// locally. The three previously-flagged choices (M1 percentage derivation,
// M2 the 1280 raise, empty-effort 80% fallback) are now user-adjudicated
// (2026-12-02 13:51 #15) and recorded in reports/
// newapi-nq02-effort-upstream-const-20261202.md.
const THINKING_EFFORT_PERCENT = Object.freeze({ minimal: 5, low: 20, medium: 50, high: 80, xhigh: 95, max: 95 });
// effortPercentage()'s fallback bucket: an empty effort level uses the
// adapter budget percentage, whose upstream default is 0.8 (80%).
const THINKING_DEFAULT_EFFORT_PERCENT = 80;
const THINKING_MIN_BUDGET_TOKENS = 1024;
const THINKING_RAISED_MAX_TOKENS = 1280;

// Reads the canonical chat `reasoning` object and returns the thinking request:
//   { requested: false, effort: '' } → no thinking at all
//   { requested: true,  effort: '' } → empty effort → upstream 80% fallback
//   { requested: true,  effort: X  } → upstream per-effort percentage
// A request with no `reasoning` object keeps the byte-identical body it had
// before this change (upstream `!intent.HasStrength()`, claude.go:135-137).
// `enabled:false` and the explicit `none` are opt-outs; a non-empty but
// unrecognised level (and a non-string, non-null value) is still ignored
// rather than guessed — same conservative behaviour as before.
function reasoningRequestOf(chat) {
  const r = isObj(chat) && isObj(chat.reasoning) ? chat.reasoning : undefined;
  if (!r || r.enabled === false) return { requested: false, effort: '' };
  const raw = r.effort;
  if (raw !== undefined && raw !== null && typeof raw !== 'string') return { requested: false, effort: '' };
  const effort = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!effort) return { requested: true, effort: '' }; // empty effort → 80% fallback
  if (effort === 'none') return { requested: false, effort: '' };
  const known = Object.prototype.hasOwnProperty.call(THINKING_EFFORT_PERCENT, effort);
  return known ? { requested: true, effort } : { requested: false, effort: '' };
}

// Returns { maxTokens, budgetTokens } or null when no thinking is wanted.
function anthropicThinkingForEffort(request, maxTokens) {
  if (!request.requested) return null;
  const pct = request.effort ? THINKING_EFFORT_PERCENT[request.effort] : THINKING_DEFAULT_EFFORT_PERCENT;
  let cap = num(maxTokens, 0);
  if (cap <= THINKING_MIN_BUDGET_TOKENS) cap = THINKING_RAISED_MAX_TOKENS;
  let budget = Math.max(Math.trunc((cap * pct) / 100), THINKING_MIN_BUDGET_TOKENS);
  if (budget >= cap) budget = cap - 1;
  return { maxTokens: cap, budgetTokens: budget };
}

// Parse a client request (any supported protocol) into the canonical chat
// request. Unknown/extra fields are dropped deliberately: the provider would
// reject fields from another protocol.
export function toChatRequest(protocol, body, { model } = {}) {
  const b = isObj(body) ? body : {};
  if (protocol === WIRE_ANTHROPIC) {
    const out = { model, messages: [] };
    // A system prompt may be a string or an array of text blocks.
    const sysText = typeof b.system === 'string' ? b.system : textOfContent(b.system);
    if (sysText) out.messages.push({ role: 'system', content: sysText });
    for (const m of Array.isArray(b.messages) ? b.messages : []) {
      if (!isObj(m)) continue;
      if (m.role === 'assistant') {
        const conv = anthropicBlocksToChatContent(m.content);
        out.messages.push({
          role: 'assistant',
          content: conv.content,
          ...(conv.tool_calls ? { tool_calls: conv.tool_calls } : {}),
        });
        continue;
      }
      const conv = anthropicBlocksToChatContent(m.content);
      // Tool results must directly follow the assistant tool_calls message, so
      // emit them before any remaining user text in the same turn.
      out.messages.push(...conv.tool_messages);
      const hasText = typeof conv.content === 'string' ? conv.content : conv.content.length > 0;
      if (hasText) out.messages.push({ role: 'user', content: conv.content });
    }
    if (b.max_tokens !== undefined) out.max_tokens = num(b.max_tokens, 4096);
    if (b.temperature !== undefined) out.temperature = b.temperature;
    if (b.top_p !== undefined) out.top_p = b.top_p;
    if (Array.isArray(b.stop_sequences) && b.stop_sequences.length) out.stop = b.stop_sequences;
    if (b.stream !== undefined) out.stream = !!b.stream;
    const tools = anthropicToolsToChat(b.tools);
    if (tools) out.tools = tools;
    const tc = anthropicToolChoiceToChat(b.tool_choice);
    if (tc !== undefined) out.tool_choice = tc;
    return out;
  }

  if (protocol === WIRE_GEMINI) {
    const out = { model, messages: [] };
    const sys = b.systemInstruction;
    if (isObj(sys) && Array.isArray(sys.parts)) {
      const text = sys.parts.map((p) => (isObj(p) ? p.text : '')).filter(Boolean).join('\n');
      if (text) out.messages.push({ role: 'system', content: text });
    }
    for (const c of Array.isArray(b.contents) ? b.contents : []) {
      if (!isObj(c)) continue;
      const conv = geminiPartsToChatContent(c.parts);
      const role = c.role === 'model' ? 'assistant' : 'user';
      out.messages.push(...conv.tool_messages);
      const hasText = typeof conv.content === 'string' ? conv.content : conv.content.length > 0;
      if (hasText) out.messages.push({ role, content: conv.content });
      if (conv.tool_calls) {
        // Gemini emits functionCall on a model turn; attach to a preceding
        // assistant message when possible.
        const last = out.messages[out.messages.length - 1];
        if (last && last.role === 'assistant') last.tool_calls = conv.tool_calls;
        else out.messages.push({ role: 'assistant', content: '', tool_calls: conv.tool_calls });
      }
    }
    const cfg = isObj(b.generationConfig) ? b.generationConfig : {};
    if (cfg.maxOutputTokens !== undefined) out.max_tokens = num(cfg.maxOutputTokens, 4096);
    if (cfg.temperature !== undefined) out.temperature = cfg.temperature;
    if (cfg.topP !== undefined) out.top_p = cfg.topP;
    if (Array.isArray(cfg.stopSequences) && cfg.stopSequences.length) out.stop = cfg.stopSequences;
    if (cfg.candidateCount !== undefined) out.n = num(cfg.candidateCount, 1);
    if (b.stream !== undefined) out.stream = !!b.stream;
    const tools = [];
    for (const t of Array.isArray(b.tools) ? b.tools : []) {
      if (!isObj(t)) continue;
      for (const fn of Array.isArray(t.functionDeclarations) ? t.functionDeclarations : []) {
        if (!fn || !fn.name) continue;
        tools.push({
          type: 'function',
          function: {
            name: String(fn.name),
            description: fn.description ? String(fn.description) : undefined,
            parameters: isObj(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
          },
        });
      }
    }
    if (tools.length) out.tools = tools;
    const tc = b.toolConfig?.functionCallingConfig;
    if (isObj(tc)) {
      if (tc.mode === 'ANY') {
        const name = Array.isArray(tc.allowedFunctionNames) ? tc.allowedFunctionNames[0] : '';
        out.tool_choice = name
          ? { type: 'function', function: { name: String(name) } }
          : 'required';
      } else if (tc.mode === 'NONE') out.tool_choice = 'none';
      else if (tc.mode === 'AUTO') out.tool_choice = 'auto';
    }
    return out;
  }

  if (protocol === RESPONSES) {
    const out = { model, messages: [] };
    // Conversation chaining is provider state: it survives only on an OpenAI
    // Responses upstream (the native relay forwards it unchanged).
    if (typeof b.previous_response_id === 'string' && b.previous_response_id) {
      out.previous_response_id = b.previous_response_id;
    }
    if (typeof b.instructions === 'string' && b.instructions) {
      out.messages.push({ role: 'system', content: b.instructions });
    }
    const input = b.input;
    if (typeof input === 'string') {
      out.messages.push({ role: 'user', content: input });
    } else if (Array.isArray(input)) {
      for (const item of input) {
        if (typeof item === 'string') {
          out.messages.push({ role: 'user', content: item });
          continue;
        }
        if (!isObj(item)) continue;
        if (item.type === 'function_call') {
          out.messages.push({
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: String(item.call_id || item.id || `call_${crypto.randomUUID()}`),
              type: 'function',
              function: {
                name: String(item.name || ''),
                arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}),
              },
            }],
          });
          continue;
        }
        if (item.type === 'function_call_output') {
          out.messages.push({
            role: 'tool',
            tool_call_id: String(item.call_id || ''),
            content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
          });
          continue;
        }
        const role = String(item.role || 'user');
        if (role === 'system' || role === 'developer') {
          const text = textOfContent(item.content);
          if (text) out.messages.push({ role: 'system', content: text });
          continue;
        }
        const parts = Array.isArray(item.content) ? item.content : null;
        if (parts) {
          const chatParts = [];
          for (const p of parts) {
            if (!isObj(p)) continue;
            if (typeof p.text === 'string') chatParts.push({ type: 'text', text: p.text });
            else if (p.type === 'input_image' && p.image_url) {
              chatParts.push({ type: 'image_url', image_url: { url: String(p.image_url) } });
            } else if (p.type === 'input_file') {
              const filePart = responsesFilePartToChat(p);
              if (filePart) chatParts.push(filePart);
            }
          }
          const hasMedia = chatParts.some((p) => p.type === 'image_url' || p.type === 'file');
          const text = chatParts.filter((p) => p.type === 'text').map((p) => p.text).join('');
          out.messages.push({ role, content: hasMedia ? chatParts : text });
        } else {
          out.messages.push({ role, content: textOfContent(item.content) });
        }
      }
    }
    // reasoning.effort is the only reasoning control the canonical chat keeps;
    // it is what the Anthropic renderer turns into thinking.budget_tokens. A
    // reasoning object that carries no effort level is kept as `{}` so the
    // renderer can apply the upstream empty-effort 80% fallback.
    if (isObj(b.reasoning) && b.reasoning.enabled !== false) {
      const rawEffort = b.reasoning.effort;
      if (rawEffort === undefined || rawEffort === null) out.reasoning = {};
      else if (typeof rawEffort === 'string') {
        const effort = rawEffort.trim();
        out.reasoning = effort ? { effort } : {};
      }
      // A non-string, non-null effort is ignored, exactly like the direct chat
      // path above: the renderer never guesses a level.
    }
    if (b.max_output_tokens !== undefined) out.max_tokens = num(b.max_output_tokens, 4096);
    if (b.temperature !== undefined) out.temperature = b.temperature;
    if (b.top_p !== undefined) out.top_p = b.top_p;
    if (b.stream !== undefined) out.stream = !!b.stream;
    if (b.parallel_tool_calls !== undefined) out.parallel_tool_calls = !!b.parallel_tool_calls;
    const tools = [];
    for (const t of Array.isArray(b.tools) ? b.tools : []) {
      if (!isObj(t) || t.type !== 'function') continue;
      tools.push({
        type: 'function',
        function: {
          name: String(t.name || ''),
          description: t.description ? String(t.description) : undefined,
          parameters: isObj(t.parameters) ? t.parameters : { type: 'object', properties: {} },
        },
      });
    }
    if (tools.length) out.tools = tools;
    if (b.tool_choice !== undefined) {
      out.tool_choice = isObj(b.tool_choice) && b.tool_choice.name
        ? { type: 'function', function: { name: String(b.tool_choice.name) } }
        : b.tool_choice;
    }
    return out;
  }

  // OpenAI chat → canonical chat (copy, never mutate the caller's body).
  return { ...b, model };
}

// ---------------------------------------------------------------------------
// Canonical chat request → provider request
// ---------------------------------------------------------------------------

export function fromChatRequest(protocol, chat, { model, stream } = {}) {
  const c = isObj(chat) ? chat : {};
  const messages = Array.isArray(c.messages) ? c.messages : [];
  const wantStream = stream !== undefined ? !!stream : c.stream === true;

  if (protocol === WIRE_ANTHROPIC) {
    const { system, messages: anthMessages } = openAIMessagesToAnthropic(messages);
    const out = {
      model,
      // Same-wire chaining (Responses client → Anthropic-model channel): the
      // upstream resolves the reference; a missing id is that upstream's 4xx.
      ...(c.previous_response_id ? { previous_response_id: c.previous_response_id } : {}),
      // Anthropic REQUIRES max_tokens. Use the caller's cap (either OpenAI
      // field), else 4096 so a converted request never fails validation
      // solely because the OpenAI client omitted an optional field.
      max_tokens: num(c.max_tokens ?? c.max_completion_tokens, 4096) || 4096,
      messages: anthMessages,
    };
    if (system.length) out.system = system.map((s) => s.text).join('\n');
    if (c.temperature !== undefined) out.temperature = c.temperature;
    if (c.top_p !== undefined) out.top_p = c.top_p;
    if (typeof c.stop === 'string') out.stop_sequences = [c.stop];
    else if (Array.isArray(c.stop) && c.stop.length) out.stop_sequences = c.stop;
    const tools = chatToolsToAnthropic(c.tools);
    if (tools) out.tools = tools;
    const tc = chatToolChoiceToAnthropic(c.tool_choice, c.parallel_tool_calls);
    if (tc) out.tool_choice = tc;
    if (wantStream) out.stream = true;
    // reasoning.effort → manual (budget_tokens) thinking, per the table above.
    const thinking = anthropicThinkingForEffort(reasoningRequestOf(c), out.max_tokens);
    if (thinking) {
      out.max_tokens = thinking.maxTokens;
      out.thinking = { type: 'enabled', budget_tokens: thinking.budgetTokens };
    }
    return out;
  }

  if (protocol === WIRE_GEMINI) {
    const contents = [];
    let systemText = '';
    // tool_call_id → function name, so role:"tool" messages can be rendered as
    // functionResponse parts (Gemini requires the function name, not the id).
    const callNames = new Map();
    for (const m of messages) {
      if (!isObj(m)) continue;
      const role = String(m.role || 'user');
      if (role === 'system' || role === 'developer') {
        systemText += (systemText ? '\n' : '') + textOfContent(m.content);
        continue;
      }
      if (role === 'tool') {
        const name = callNames.get(String(m.tool_call_id || '')) || String(m.tool_call_id || 'tool');
        let response = {};
        try { response = JSON.parse(typeof m.content === 'string' ? m.content : textOfContent(m.content)); }
        catch { response = { content: typeof m.content === 'string' ? m.content : textOfContent(m.content) }; }
        contents.push({
          role: 'user',
          parts: [{ functionResponse: { name, response: isObj(response) ? response : { content: response } } }],
        });
        continue;
      }
      const parts = [];
      if (typeof m.content === 'string') {
        if (m.content) parts.push({ text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (!isObj(p)) continue;
          if (p.type === 'text' && typeof p.text === 'string') parts.push({ text: p.text });
          else if (p.type === 'image_url') {
            const raw = isObj(p.image_url) ? p.image_url.url : p.image_url;
            const inline = dataUrlToInline(raw);
            if (inline) parts.push({ inlineData: inline });
            else if (raw) parts.push({ fileData: { fileUri: String(raw) } });
          }
        }
      }
      if (role === 'assistant') {
        for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
          if (!call || !call.function) continue;
          callNames.set(String(call.id || ''), String(call.function.name || 'tool'));
          let args = {};
          try { args = JSON.parse(call.function.arguments || '{}'); } catch { args = {}; }
          parts.push({ functionCall: { name: String(call.function.name || ''), args: isObj(args) ? args : {} } });
        }
      }
      if (parts.length) contents.push({ role: role === 'assistant' ? 'model' : 'user', parts });
    }
    const out = { contents };
    if (systemText) out.systemInstruction = { parts: [{ text: systemText }] };
    const cfg = {};
    if (c.max_tokens !== undefined || c.max_completion_tokens !== undefined) {
      cfg.maxOutputTokens = num(c.max_tokens ?? c.max_completion_tokens, 4096);
    }
    if (c.temperature !== undefined) cfg.temperature = c.temperature;
    if (c.top_p !== undefined) cfg.topP = c.top_p;
    if (typeof c.stop === 'string') cfg.stopSequences = [c.stop];
    else if (Array.isArray(c.stop) && c.stop.length) cfg.stopSequences = c.stop;
    if (c.n !== undefined) cfg.candidateCount = num(c.n, 1) || 1;
    if (isObj(c.response_format) && c.response_format.type === 'json_object') {
      cfg.responseMimeType = 'application/json';
    }
    if (Object.keys(cfg).length) out.generationConfig = cfg;
    // Same-wire chaining, mirroring the Anthropic branch.
    if (c.previous_response_id) out.previous_response_id = c.previous_response_id;
    if (Array.isArray(c.tools) && c.tools.length) {
      out.tools = [{
        functionDeclarations: c.tools
          .filter((t) => isObj(t) && isObj(t.function) && t.function.name)
          .map((t) => ({
            name: String(t.function.name),
            description: t.function.description ? String(t.function.description) : undefined,
            parameters: isObj(t.function.parameters) ? t.function.parameters : { type: 'object', properties: {} },
          })),
      }];
      out.tools[0].functionDeclarations = out.tools[0].functionDeclarations.filter(Boolean);
      if (!out.tools[0].functionDeclarations.length) delete out.tools;
    }
    if (c.tool_choice !== undefined) {
      let mode = 'AUTO';
      const allowedFunctionNames = [];
      if (c.tool_choice === 'none') mode = 'NONE';
      else if (c.tool_choice === 'required') mode = 'ANY';
      else if (isObj(c.tool_choice)) {
        mode = 'ANY';
        const name = isObj(c.tool_choice.function) ? c.tool_choice.function.name : c.tool_choice.name;
        if (name) allowedFunctionNames.push(String(name));
      }
      out.toolConfig = {
        functionCallingConfig: {
          mode,
          ...(allowedFunctionNames.length ? { allowedFunctionNames } : {}),
        },
      };
    }
    return out;
  }

  // OpenAI / Responses-shaped upstreams both accept the canonical chat body;
  // Responses is never rendered here (the handler keeps its native path) but
  // the identity branch keeps the converter contract total. An empty reasoning
  // object is only the canonical "thinking requested, no effort" marker; it
  // carries nothing for an OpenAI-shaped upstream, so it is not emitted.
  const identity = { ...c, model };
  if (isObj(identity.reasoning) && Object.keys(identity.reasoning).length === 0) delete identity.reasoning;
  return identity;
}

// ---------------------------------------------------------------------------
// Provider replies → canonical chat reply
// ---------------------------------------------------------------------------

export function toChatReply(protocol, reply, { model } = {}) {
  const r = isObj(reply) ? reply : {};
  if (protocol === WIRE_ANTHROPIC) {
    const content = Array.isArray(r.content) ? r.content : [];
    let text = '';
    const toolCalls = [];
    for (const b of content) {
      if (!isObj(b)) continue;
      if (b.type === 'text' && typeof b.text === 'string') text += b.text;
      else if (b.type === 'tool_use') {
        toolCalls.push({
          id: String(b.id || `call_${crypto.randomUUID()}`),
          type: 'function',
          function: { name: String(b.name || ''), arguments: JSON.stringify(b.input || {}) },
        });
      }
    }
    return {
      id: r.id || `chatcmpl-${crypto.randomUUID()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: model || r.model || '',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: text,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: ANTHROPIC_TO_OPENAI_STOP[r.stop_reason] || (toolCalls.length ? 'tool_calls' : 'stop'),
      }],
      usage: usageFromChat(WIRE_OPENAI, usageToChat(WIRE_ANTHROPIC, r.usage || {})),
    };
  }
  if (protocol === WIRE_GEMINI) {
    const candidate = (Array.isArray(r.candidates) ? r.candidates[0] : null) || {};
    const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
    let text = '';
    const toolCalls = [];
    for (const p of parts) {
      if (!isObj(p)) continue;
      if (typeof p.text === 'string' && p.thought !== true) text += p.text;
      else if (p.functionCall && p.functionCall.name) {
        toolCalls.push({
          id: `call_${crypto.randomUUID()}`,
          type: 'function',
          function: {
            name: String(p.functionCall.name),
            arguments: JSON.stringify(p.functionCall.args || {}),
          },
        });
      }
    }
    return {
      id: `chatcmpl-${crypto.randomUUID()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: model || r.modelVersion || '',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: text,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: GEMINI_TO_OPENAI_FINISH[candidate.finishReason] || (toolCalls.length ? 'tool_calls' : 'stop'),
      }],
      usage: usageFromChat(WIRE_OPENAI, usageToChat(WIRE_GEMINI, r)),
    };
  }
  if (protocol === RESPONSES) {
    let text = '';
    const toolCalls = [];
    for (const item of Array.isArray(r.output) ? r.output : []) {
      if (!isObj(item)) continue;
      if (item.type === 'function_call') {
        toolCalls.push({
          id: String(item.call_id || item.id || `call_${crypto.randomUUID()}`),
          type: 'function',
          function: {
            name: String(item.name || ''),
            arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}),
          },
        });
        continue;
      }
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (isObj(part) && typeof part.text === 'string') text += part.text;
      }
    }
    if (!text && typeof r.output_text === 'string') text = r.output_text;
    return {
      id: `chatcmpl-${crypto.randomUUID()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: model || r.model || '',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: text,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls.length ? 'tool_calls' : (r.status === 'incomplete' ? 'length' : 'stop'),
      }],
      usage: usageFromChat(WIRE_OPENAI, usageToChat(RESPONSES, r.usage || {})),
    };
  }
  // OpenAI: normalise usage even when the upstream omitted the object.
  const choices = Array.isArray(r.choices) ? r.choices : [];
  return {
    ...r,
    id: r.id || `chatcmpl-${crypto.randomUUID()}`,
    object: 'chat.completion',
    created: r.created || Math.floor(Date.now() / 1000),
    model: model || r.model || '',
    choices: choices.length ? choices : [{
      index: 0,
      message: { role: 'assistant', content: '' },
      finish_reason: 'stop',
    }],
    usage: usageFromChat(WIRE_OPENAI, usageToChat(WIRE_OPENAI, r.usage || {})),
  };
}

// ---------------------------------------------------------------------------
// Canonical chat reply → client reply
// ---------------------------------------------------------------------------

export function fromChatReply(protocol, chatReply, { model, prior = {} } = {}) {
  const c = isObj(chatReply) ? chatReply : {};
  const choice = (Array.isArray(c.choices) ? c.choices[0] : null) || {};
  const message = isObj(choice.message) ? choice.message : {};
  const content = typeof message.content === 'string'
    ? message.content
    : textOfContent(message.content);
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const chatUsage = usageToChat(WIRE_OPENAI, c.usage || {});
  const finish = choice.finish_reason || (toolCalls.length ? 'tool_calls' : 'stop');

  if (protocol === WIRE_ANTHROPIC) {
    const blocks = [];
    if (content) blocks.push({ type: 'text', text: content });
    for (const call of toolCalls) {
      if (!call || !call.function) continue;
      let input = {};
      try { input = JSON.parse(call.function.arguments || '{}'); } catch { input = {}; }
      blocks.push({
        type: 'tool_use',
        id: String(call.id || `toolu_${crypto.randomUUID()}`),
        name: String(call.function.name || ''),
        input: isObj(input) ? input : {},
      });
    }
    if (!blocks.length) blocks.push({ type: 'text', text: '' });
    return {
      id: String(c.id || '').startsWith('msg_') ? c.id : `msg_${crypto.randomUUID()}`,
      type: 'message',
      role: 'assistant',
      model: model || c.model || '',
      content: blocks,
      stop_reason: OPENAI_TO_ANTHROPIC_STOP[finish] || 'end_turn',
      stop_sequence: null,
      usage: usageFromChat(WIRE_ANTHROPIC, chatUsage),
    };
  }

  if (protocol === WIRE_GEMINI) {
    const parts = [];
    if (content) parts.push({ text: content });
    for (const call of toolCalls) {
      if (!call || !call.function) continue;
      let args = {};
      try { args = JSON.parse(call.function.arguments || '{}'); } catch { args = {}; }
      parts.push({ functionCall: { name: String(call.function.name || ''), args: isObj(args) ? args : {} } });
    }
    return {
      candidates: [{
        content: { role: 'model', parts },
        finishReason: OPENAI_TO_GEMINI_FINISH[finish] || 'STOP',
        index: 0,
      }],
      usageMetadata: usageFromChat(WIRE_GEMINI, chatUsage),
      modelVersion: model || c.model || '',
    };
  }

  if (protocol === RESPONSES) {
    const usage = usageFromChat(RESPONSES, chatUsage);
    const output = [];
    const msgId = `msg_${crypto.randomUUID()}`;
    if (content || !toolCalls.length) {
      output.push({
        id: msgId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: content, annotations: [] }],
      });
    }
    for (const call of toolCalls) {
      if (!call || !call.function) continue;
      output.push({
        id: `fc_${crypto.randomUUID()}`,
        type: 'function_call',
        status: 'completed',
        call_id: String(call.id || `call_${crypto.randomUUID()}`),
        name: String(call.function.name || ''),
        arguments: call.function.arguments || '{}',
      });
    }
    return {
      id: `resp_${crypto.randomUUID()}`,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      status: 'completed',
      model: model || c.model || '',
      output,
      output_text: content,
      parallel_tool_calls: true,
      tool_choice: 'auto',
      tools: [],
      ...prior,
      usage,
    };
  }

  // OpenAI
  const outChoice = {
    index: 0,
    message: {
      role: 'assistant',
      content,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    },
    finish_reason: finish,
  };
  return {
    id: c.id || `chatcmpl-${crypto.randomUUID()}`,
    object: 'chat.completion',
    created: c.created || Math.floor(Date.now() / 1000),
    model: model || c.model || '',
    choices: [outChoice],
    usage: usageFromChat(WIRE_OPENAI, chatUsage),
  };
}

// One-shot reply conversion, used by every non-streaming relay.
export function convertReply(from, to, reply, opts = {}) {
  if (from === to) return reply;
  return fromChatReply(to, toChatReply(from, reply, opts), opts);
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function errorMessage(payload) {
  if (!isObj(payload)) return typeof payload === 'string' ? payload : '';
  const err = isObj(payload.error) ? payload.error : payload;
  return String(err.message || err.msg || err.detail || '') || JSON.stringify(payload).slice(0, 500);
}

// Soft error: an HTTP 2xx whose body is actually an error envelope (OpenAI
// `{error:{...}}`, Anthropic `{type:"error",error}`, Gemini `{error:{code}}`,
// or a compat gateway's top-level `{code,msg}`). Upstream returns these with
// the transport status of 200; the relay must not bill them as success and
// must show the real upstream status to the client.
export function upstreamErrorEnvelope(payload) {
  if (!isObj(payload)) return null;
  if (payload.error !== undefined && payload.error !== null && payload.error !== false) {
    const status = num(payload.error?.code ?? payload.error?.status ?? payload.code, 200) || 200;
    return { message: errorMessage(payload) || 'upstream error', status };
  }
  if (payload.type === 'error') {
    return { message: errorMessage(payload.error ? payload : { error: payload }) || 'upstream error', status: 200 };
  }
  if (typeof payload.code === 'number' && payload.code >= 400 && (typeof payload.msg === 'string' || typeof payload.message === 'string')) {
    return { message: errorMessage({ error: payload }), status: payload.code };
  }
  return null;
}

// Errors that identify a gateway conversion (not a native provider error).
export const CONVERSION_ERROR = 'conversion_error';

// The Anthropic/Gemini → Responses bridge is stateless: it cannot resolve a
// `previous_response_id` minted for an upstream that does not store responses.
export function responsesStatefulConversionError(previousResponseId) {
  return {
    error: {
      message: `previous_response_id (${previousResponseId}) cannot be relayed to a non-OpenAI channel: `
        + 'the conversation state lives on the previous channel and this gateway does not store responses',
      type: 'invalid_request_error',
      code: CONVERSION_ERROR,
    },
  };
}

// Render an upstream error in the CLIENT protocol's envelope.
export function convertError(to, upstreamPayload, status = 500) {
  const message = errorMessage(upstreamPayload) || `upstream HTTP ${status}`;
  const type = status === 401 ? 'authentication_error'
    : status === 403 ? 'permission_error'
      : status === 404 ? 'not_found_error'
        : status === 429 ? 'rate_limit_error'
          : status >= 500 ? 'api_error' : 'invalid_request_error';
  if (to === WIRE_ANTHROPIC) {
    const anthType = type === 'not_found_error' ? 'not_found_error'
      : type === 'permission_error' ? 'permission_error'
        : type === 'rate_limit_error' ? 'rate_limit_error'
          : type === 'authentication_error' ? 'authentication_error'
            : type === 'api_error' ? 'api_error' : 'invalid_request_error';
    return { type: 'error', error: { type: anthType, message } };
  }
  if (to === WIRE_GEMINI) {
    const gStatus = status === 400 ? 'INVALID_ARGUMENT'
      : status === 401 ? 'UNAUTHENTICATED'
        : status === 403 ? 'PERMISSION_DENIED'
          : status === 404 ? 'NOT_FOUND'
            : status === 429 ? 'RESOURCE_EXHAUSTED'
              : status >= 500 ? 'UNAVAILABLE' : 'UNKNOWN';
    return { error: { code: status, message, status: gStatus } };
  }
  return { error: { message, type, code: null } };
}

// ---------------------------------------------------------------------------
// SSE helpers
// ---------------------------------------------------------------------------

const enc = new TextEncoder();

function sseDataFrame(obj) {
  return `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`;
}

function sseEventFrame(type, obj) {
  return `event: ${type}\ndata: ${JSON.stringify(obj)}\n\n`;
}

function chatChunk(id, created, model, delta, finishReason = null, usage) {
  const chunk = {
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage !== undefined) chunk.usage = usage;
  return chunk;
}

function toolCallDelta(index, call, { start = false } = {}) {
  const fn = call?.function || {};
  return {
    index,
    ...(start ? { id: call?.id || `call_${crypto.randomUUID()}`, type: 'function' } : {}),
    function: {
      ...(start && fn.name ? { name: String(fn.name) } : {}),
      ...(fn.arguments !== undefined ? { arguments: String(fn.arguments) } : {}),
    },
  };
}

// Generic pump: reads upstream SSE, converts each `data:` payload through
// `onData` (returning client frames) and flushes `finish()` at the end.
// `finalize` is awaited before close so billing settles; on client cancel it
// still runs exactly once.
export function pumpConvertedSse(upstreamResponse, {
  headers, onData, finish, finalize,
} = {}) {
  const decoder = new TextDecoder();
  let buffer = '';
  let reader = null;
  let done = false;
  let closed = false;

  async function settle() {
    if (done) return;
    done = true;
    try { if (finalize) await finalize(); } catch { /* billing must not break the stream */ }
  }

  const body = new ReadableStream({
    start(controller) {
      reader = upstreamResponse.body.getReader();
      void controller;
    },
    async pull(controller) {
      // pull() contract: return only after enqueueing at least one byte, or on
      // EOF/error. An empty return leaves the source parked — two consecutive
      // empty pulls (an openai `finish_reason` chunk that the anthropic writer
      // turns into zero client frames, then `data: [DONE]`) trip workerd's
      // "Worker's code had hung" watchdog and the stream is cut before its
      // terminal frames (E2b). Absorb such chunks and keep reading instead.
      while (!closed) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (e) {
          // Upstream read failure: flush whatever terminal frames the writer can
          // produce, settle the reservation, then surface the stream error.
          try {
            const tail = finish ? finish() : [];
            for (const f of tail || []) controller.enqueue(enc.encode(f));
          } catch { /* ignore */ }
          await settle();
          closed = true;
          try { controller.error(e); } catch { /* already closed */ }
          return;
        }
        if (closed) return;
        if (chunk.done) {
          buffer += decoder.decode();
          // A final `data:` line may arrive without its trailing newline.
          const lastLine = buffer.trim().replace(/\r$/, '');
          if (lastLine.startsWith('data:')) {
            const payload = lastLine.slice(5).trim();
            if (payload) {
              const tail = onData ? onData(payload) : [];
              for (const f of tail || []) controller.enqueue(enc.encode(f));
            }
          }
          buffer = '';
          const tail = finish ? finish() : [];
          for (const f of tail || []) controller.enqueue(enc.encode(f));
          await settle();
          closed = true;
          try { controller.close(); } catch { /* already closed */ }
          return;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
        let enqueued = 0;
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          const frames = onData ? onData(payload) : [];
          for (const f of frames || []) {
            const bytes = enc.encode(f);
            enqueued += bytes.byteLength;
            controller.enqueue(bytes);
          }
        }
        if (enqueued > 0) return;
      }
    },
    async cancel(reason) {
      closed = true;
      try { await reader?.cancel(reason); } catch { /* upstream gone */ }
      await settle();
    },
  });

  return new Response(body, {
    status: upstreamResponse.status || 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...headers,
    },
  });
}

// ---- upstream stream readers (produce canonical chat chunks) --------------

function makeAnthropicReader(ctx) {
  return (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (ev.type === 'message_start') {
      if (ev.message?.id) ctx.id = ev.message.id;
      ctx.usage = usageToChat(WIRE_ANTHROPIC, ev.message?.usage || {});
      return [{ delta: { role: 'assistant', content: '' } }];
    }
    if (ev.type === 'content_block_start' && isObj(ev.content_block)) {
      if (ev.content_block.type === 'tool_use' && ev.content_block.name) {
        ctx.toolIndex += 1;
        const idx = ctx.toolIndex - 1;
        ctx.toolByBlock.set(ev.index, idx);
        return [{
          delta: {
            tool_calls: [toolCallDelta(idx, {
              id: ev.content_block.id,
              function: { name: ev.content_block.name, arguments: '' },
            }, { start: true })],
          },
        }];
      }
      return [];
    }
    if (ev.type === 'content_block_delta' && isObj(ev.delta)) {
      if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') {
        return [{ delta: { content: ev.delta.text } }];
      }
      if (ev.delta.type === 'input_json_delta' && typeof ev.delta.partial_json === 'string') {
        const idx = ctx.toolByBlock.get(ev.index) ?? 0;
        return [{
          delta: {
            tool_calls: [toolCallDelta(idx, {
              function: { arguments: ev.delta.partial_json },
            })],
          },
        }];
      }
      return [];
    }
    if (ev.type === 'message_delta') {
      if (isObj(ev.usage) && typeof ev.usage.output_tokens === 'number') {
        ctx.usage = {
          ...(ctx.usage || emptyChatUsage()),
          completion_tokens: ev.usage.output_tokens,
        };
        ctx.usage.total_tokens = (ctx.usage.prompt_tokens || 0) + ctx.usage.completion_tokens;
      }
      const reason = ANTHROPIC_TO_OPENAI_STOP[ev.delta?.stop_reason] || 'stop';
      return [{ finish_reason: reason }];
    }
    if (ev.type === 'error') {
      ctx.error = errorMessage(ev);
      return [{ finish_reason: 'error' }];
    }
    return [];
  };
}

// ---- Gemini streaming function-call argument reconstruction --------------
// Gemini streams a call in one of three shapes: a complete `functionCall.args`
// per frame, a continuation frame repeating the same `functionCall.name`
// (upstream relayconvert merges these into one call), or fragmentation via
// `partialArgs: [{jsonPath:"$.path", stringValue|numberValue|boolValue|nullValue}]`
// with `willContinue: true` on the non-final frames. Mirroring upstream: pieces
// targeting the same function name are accumulated and emitted once, as a
// single call whose arguments are the merged object.
const MAX_PARTIAL_ARG_INDEX = 10000;

function parsePartialArgPath(jsonPath) {
  const path = String(jsonPath ?? '').trim();
  if (!path.startsWith('$')) throw new Error(`unsupported jsonPath ${JSON.stringify(path)}`);
  const segs = [];
  for (let i = 1; i < path.length;) {
    const ch = path[i];
    if (ch === '.') {
      let j = i + 1;
      while (j < path.length && path[j] !== '.' && path[j] !== '[') j++;
      if (j === i + 1) throw new Error(`empty member in jsonPath ${JSON.stringify(path)}`);
      segs.push({ member: path.slice(i + 1, j) });
      i = j;
    } else if (ch === '[') {
      i++;
      if (path[i] === "'" || path[i] === '"') {
        const quote = path[i];
        let j = i + 1;
        let member = '';
        while (j < path.length && path[j] !== quote) {
          if (path[j] === '\\') { member += path[j + 1] ?? ''; j += 2; } else { member += path[j]; j++; }
        }
        if (j >= path.length || path[j + 1] !== ']') throw new Error(`unterminated member selector in jsonPath ${JSON.stringify(path)}`);
        segs.push({ member });
        i = j + 2;
      } else {
        const m = /^(\d+)\]/.exec(path.slice(i));
        if (!m) throw new Error(`unsupported selector in jsonPath ${JSON.stringify(path)}`);
        const index = Number(m[1]);
        if (index > MAX_PARTIAL_ARG_INDEX) throw new Error(`array index ${index} too large in jsonPath ${JSON.stringify(path)}`);
        segs.push({ index });
        i += m[0].length;
      }
    } else {
      throw new Error(`unsupported selector at ${i} in jsonPath ${JSON.stringify(path)}`);
    }
  }
  if (!segs.length) throw new Error('jsonPath targets the arguments root');
  return segs;
}

function partialArgValue(p) {
  if (p?.stringValue !== undefined) return p.stringValue;
  if (p?.numberValue !== undefined) return p.numberValue;
  if (p?.boolValue !== undefined) return p.boolValue;
  if (p?.nullValue !== undefined) return null;
  return undefined;
}

// Returns the new root; `appendString` concatenates into an existing string.
function setPartialArgValue(current, segs, value, appendString) {
  if (!segs.length) {
    if (appendString && typeof current === 'string') return current + String(value);
    return value;
  }
  const [seg, ...rest] = segs;
  if (seg.index !== undefined) {
    const arr = Array.isArray(current) ? current.slice() : [];
    while (arr.length <= seg.index) arr.push(undefined);
    arr[seg.index] = setPartialArgValue(arr[seg.index], rest, value, appendString);
    return arr;
  }
  const obj = isObj(current) && !Array.isArray(current) ? { ...current } : {};
  obj[seg.member] = setPartialArgValue(obj[seg.member], rest, value, appendString);
  return obj;
}

function mergeArgs(target, src) {
  const out = isObj(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(isObj(src) ? src : {})) {
    out[k] = isObj(v) && isObj(out[k]) ? mergeArgs(out[k], v) : v;
  }
  return out;
}

function accumulateGeminiFunctionCall(ctx, fc) {
  if (!ctx.geminiCallState) ctx.geminiCallState = new Map();
  const name = String(fc.name || '');
  const pending = ctx.geminiCallState.get(name);
  const args = isObj(fc.args) && !Array.isArray(fc.args) ? fc.args : {};
  const fragmented = fc.willContinue !== undefined || Array.isArray(fc.partialArgs);
  let cur;
  if (!pending && !fragmented) {
    // First complete call for this name: emit it now (arguments are usable by
    // clients immediately) and remember it, because gateways commonly repeat
    // the full call on the frame that carries finishReason.
    ctx.geminiCallState.set(name, { name, args, emitted: true });
    return { name, args }; // index assigned by the reader (first emission)
  }
  if (pending?.emitted && !fragmented) {
    // Repeat / continuation of a call already emitted: emit only when the
    // frame adds argument fields (then it is a superset of what was sent).
    const merged = mergeArgs(pending.args, args);
    if (JSON.stringify(merged) === JSON.stringify(pending.args)) return null;
    pending.args = merged;
    return { name, args: merged, index: pending.index };
  }
  // A continuation (e.g. partialArgs finishing) of a call already emitted
  // keeps that call's tool index and resends the merged arguments in full.
  const continued = pending?.emitted ? { ...pending, emitted: false } : null;
  if (continued) ctx.geminiCallState.set(name, continued);
  cur = continued || pending || { name, args: {}, emitted: false };
  cur.args = mergeArgs(cur.args, args);
  for (const p of Array.isArray(fc.partialArgs) ? fc.partialArgs : []) {
    const v = partialArgValue(p);
    if (v === undefined) continue;
    cur.args = setPartialArgValue(cur.args, parsePartialArgPath(p.jsonPath), v, p.stringValue !== undefined);
  }
  if (fc.willContinue === true) {
    ctx.geminiCallState.set(name, cur);
    return null;
  }
  // Fragment complete: drop it so the next call with the same name starts
  // fresh; the index (or `emitted` for a first complete call) survives.
  ctx.geminiCallState.delete(name);
  return cur;
}

function makeGeminiReader(ctx) {
  return (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (ev.error) {
      ctx.error = errorMessage(ev);
      return [{ finish_reason: 'error' }];
    }
    if (ev.usageMetadata) {
      ctx.metadata = mergeGeminiUsageMetadata(ctx.metadata, ev.usageMetadata);
    }
    const out = [];
    const candidate = (Array.isArray(ev.candidates) ? ev.candidates[0] : null) || {};
    const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
    ctx.toolIndex = ctx.toolIndex || 0;
    for (const p of parts) {
      if (!isObj(p)) continue;
      if (typeof p.text === 'string' && p.thought !== true) {
        out.push({ delta: { content: p.text } });
      } else if (p.functionCall && p.functionCall.name) {
        let call;
        try { call = accumulateGeminiFunctionCall(ctx, p.functionCall); } catch (e) {
          ctx.error = `invalid Gemini partialArgs: ${e.message}`;
          out.push({ finish_reason: 'error' });
          continue;
        }
        if (!call) continue; // still streaming argument fragments
        // A continuation of a call already emitted reuses its tool index (one
        // OpenAI tool_call, expanded arguments); a new call claims the next.
        let idx = call.index;
        if (idx === undefined) {
          idx = ctx.toolIndex;
          ctx.toolIndex += 1;
          const state = ctx.geminiCallState?.get(call.name);
          if (state) state.index = idx;
        }
        out.push({
          delta: {
            tool_calls: [toolCallDelta(idx, {
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            }, { start: true })],
          },
        });
      }
    }
    if (candidate.finishReason) {
      out.push({ finish_reason: GEMINI_TO_OPENAI_FINISH[candidate.finishReason] || 'stop' });
    }
    return out;
  };
}

// Flush argument fragments the upstream never completed (stream ended without
// willContinue:false). Better one best-effort call than a silently lost one.
function flushGeminiFunctionCalls(ctx) {
  const out = [];
  for (const call of ctx.geminiCallState?.values?.() || []) {
    if (call.emitted) continue; // complete call already emitted
    // Keep the call's own index if a continuation already claimed one.
    const idx = call.index ?? ctx.toolIndex;
    ctx.toolIndex = Math.max(ctx.toolIndex, idx + 1);
    out.push({
      delta: {
        tool_calls: [toolCallDelta(idx, {
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        }, { start: true })],
      },
    });
  }
  ctx.geminiCallState?.clear?.();
  return out;
}

function makeOpenAIReader(ctx) {
  return (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (ev.usage) ctx.usage = usageToChat(WIRE_OPENAI, ev.usage);
    const out = [];
    const choice = (Array.isArray(ev.choices) ? ev.choices[0] : null) || {};
    const delta = isObj(choice.delta) ? choice.delta : {};
    if (delta.role && !delta.content && !delta.tool_calls) {
      out.push({ delta: { role: delta.role } });
    }
    if (typeof delta.content === 'string' && delta.content) {
      out.push({ delta: { content: delta.content } });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = num(tc.index, 0);
        out.push({
          delta: {
            tool_calls: [toolCallDelta(idx, {
              id: tc.id,
              function: {
                ...(tc.function?.name ? { name: tc.function.name } : {}),
                ...(tc.function?.arguments !== undefined ? { arguments: tc.function.arguments } : {}),
              },
            }, { start: !!tc.id || !!tc.function?.name })],
          },
        });
      }
    }
    if (choice.finish_reason) out.push({ finish_reason: choice.finish_reason });
    if (ev.error) {
      ctx.error = errorMessage(ev);
      out.push({ finish_reason: 'error' });
    }
    return out;
  };
}

function makeResponsesReader(ctx) {
  return (raw) => {
    if (!raw || raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (ev.type === 'response.created' && ev.response?.id) ctx.id = ev.response.id;
    if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
      return [{ delta: { content: ev.delta } }];
    }
    if (ev.type === 'response.output_item.added' && ev.item?.type === 'function_call') {
      ctx.toolIndex = ctx.toolIndex || 0;
      const idx = ctx.toolIndex;
      ctx.toolIndex += 1;
      ctx.toolIndexByItem = ctx.toolIndexByItem || new Map();
      ctx.toolIndexByItem.set(ev.item.id, idx);
      return [{
        delta: {
          tool_calls: [toolCallDelta(idx, {
            id: ev.item.call_id,
            function: { name: ev.item.name, arguments: '' },
          }, { start: true })],
        },
      }];
    }
    if (ev.type === 'response.function_call_arguments.delta' && typeof ev.delta === 'string') {
      const idx = (ctx.toolIndexByItem && ctx.toolIndexByItem.get(ev.item_id)) ?? 0;
      return [{ delta: { tool_calls: [toolCallDelta(idx, { function: { arguments: ev.delta } })] } }];
    }
    if (ev.type === 'response.completed' || ev.type === 'response.done'
      || ev.type === 'response.incomplete' || ev.type === 'response.failed') {
      const usage = ev.response?.usage;
      if (usage) ctx.usage = usageToChat(RESPONSES, usage);
      return [{ finish_reason: ev.type === 'response.incomplete' ? 'length' : 'stop' }];
    }
    if (ev.type === 'error') {
      ctx.error = errorMessage(ev);
      return [{ finish_reason: 'error' }];
    }
    return [];
  };
}

const READERS = {
  [WIRE_ANTHROPIC]: makeAnthropicReader,
  [WIRE_GEMINI]: makeGeminiReader,
  [WIRE_OPENAI]: makeOpenAIReader,
  [RESPONSES]: makeResponsesReader,
};

// ---- client stream writers (consume canonical chunks) ----------------------

function makeOpenAIWriter(ctx) {
  const id = ctx.id || `chatcmpl-${crypto.randomUUID()}`;
  const created = ctx.created || Math.floor(Date.now() / 1000);
  let roleSent = false;
  // PXRFIX: OpenAI's streaming contract ends a tool-using turn with
  // finish_reason=tool_calls. Gemini marks the same turn STOP, so remember
  // that tool deltas were emitted and upgrade the terminal reason.
  let sawToolCall = false;
  return {
    push(ev) {
      const out = [];
      if (ev.delta && !roleSent) {
        roleSent = true;
        out.push(sseDataFrame(chatChunk(id, created, ctx.model, { role: 'assistant', content: '' })));
      }
      if (ev.delta && (ev.delta.content || ev.delta.tool_calls)) {
        if ((ev.delta.tool_calls || []).length) sawToolCall = true;
        out.push(sseDataFrame(chatChunk(id, created, ctx.model, ev.delta)));
      }
      if (ev.finish_reason === 'error') {
        out.push(sseDataFrame({
          id, object: 'chat.completion.chunk', created, model: ctx.model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          error: { message: ctx.lastError || 'upstream stream error', type: 'upstream_error' },
        }));
        out.push(sseDataFrame('[DONE]'));
        ctx.finished = true;
        return out;
      }
      if (ev.finish_reason) {
        const reason = sawToolCall && (ev.finish_reason === 'stop' || ev.finish_reason === 'end_turn')
          ? 'tool_calls' : ev.finish_reason;
        out.push(sseDataFrame(chatChunk(id, created, ctx.model, {}, reason)));
        if (ctx.includeUsage) {
          out.push(sseDataFrame({
            id, object: 'chat.completion.chunk', created, model: ctx.model,
            choices: [], usage: ctx.usageForClient(),
          }));
        }
        out.push(sseDataFrame('[DONE]'));
        ctx.finished = true;
      }
      return out;
    },
    finish() {
      if (ctx.finished) return [];
      ctx.finished = true;
      const out = [sseDataFrame(chatChunk(id, created, ctx.model, {}, sawToolCall ? 'tool_calls' : 'stop'))];
      if (ctx.includeUsage) {
        out.push(sseDataFrame({
          id, object: 'chat.completion.chunk', created, model: ctx.model,
          choices: [], usage: ctx.usageForClient(),
        }));
      }
      out.push(sseDataFrame('[DONE]'));
      return out;
    },
  };
}

function makeAnthropicWriter(ctx) {
  const id = ctx.id || `msg_${crypto.randomUUID()}`;
  let started = false;
  let nextIndex = 0;
  let textIndex = -1;
  const toolIndexes = new Map();
  let stopReason = 'end_turn';
  return {
    push(ev) {
      const out = [];
      if (!started) {
        started = true;
        const u = ctx.usageForClient();
        out.push(sseEventFrame('message_start', {
          type: 'message_start',
          message: {
            id, type: 'message', role: 'assistant', model: ctx.model,
            content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: u.input_tokens || 0, output_tokens: 1 },
          },
        }));
      }
      if (ev.delta?.content) {
        if (textIndex < 0) {
          textIndex = nextIndex;
          nextIndex += 1;
          out.push(sseEventFrame('content_block_start', {
            type: 'content_block_start', index: textIndex,
            content_block: { type: 'text', text: '' },
          }));
        }
        out.push(sseEventFrame('content_block_delta', {
          type: 'content_block_delta', index: textIndex,
          delta: { type: 'text_delta', text: ev.delta.content },
        }));
      }
      for (const call of ev.delta?.tool_calls || []) {
        const key = num(call.index, 0);
        if (!toolIndexes.has(key)) {
          const idx = nextIndex;
          nextIndex += 1;
          toolIndexes.set(key, idx);
          out.push(sseEventFrame('content_block_start', {
            type: 'content_block_start', index: idx,
            content_block: {
              type: 'tool_use',
              id: call.id || `toolu_${crypto.randomUUID()}`,
              name: call.function?.name || 'tool',
              input: {},
            },
          }));
        }
        if (call.function?.arguments) {
          out.push(sseEventFrame('content_block_delta', {
            type: 'content_block_delta', index: toolIndexes.get(key),
            delta: { type: 'input_json_delta', partial_json: call.function.arguments },
          }));
        }
      }
      if (ev.finish_reason) {
        stopReason = OPENAI_TO_ANTHROPIC_STOP[ev.finish_reason]
          || (toolIndexes.size ? 'tool_use' : 'end_turn');
      }
      return out;
    },
    finish() {
      const out = [];
      if (!started) {
        started = true;
        const u = ctx.usageForClient();
        out.push(sseEventFrame('message_start', {
          type: 'message_start',
          message: {
            id, type: 'message', role: 'assistant', model: ctx.model, content: [],
            stop_reason: null, stop_sequence: null,
            usage: { input_tokens: u.input_tokens || 0, output_tokens: 1 },
          },
        }));
      }
      if (textIndex >= 0) {
        out.push(sseEventFrame('content_block_stop', { type: 'content_block_stop', index: textIndex }));
      }
      for (const idx of toolIndexes.values()) {
        out.push(sseEventFrame('content_block_stop', { type: 'content_block_stop', index: idx }));
      }
      const u = ctx.usageForClient();
      out.push(sseEventFrame('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: u.output_tokens || 0 },
      }));
      out.push(sseEventFrame('message_stop', { type: 'message_stop' }));
      return out;
    },
  };
}

function makeGeminiWriter(ctx) {
  let finished = false;
  // OpenAI streams tool arguments incrementally; Gemini wants one complete
  // functionCall part. Accumulate per tool index and emit at the terminal frame.
  const calls = new Map();
  function terminalParts() {
    const parts = [];
    for (const call of calls.values()) {
      let args = {};
      try { args = JSON.parse(call.args || '{}'); } catch { args = {}; }
      parts.push({ functionCall: { name: call.name || 'tool', args: isObj(args) ? args : {} } });
    }
    return parts;
  }
  function terminal(finishReason) {
    return sseDataFrame({
      candidates: [{
        content: { role: 'model', parts: terminalParts() },
        finishReason: OPENAI_TO_GEMINI_FINISH[finishReason] || 'STOP',
        index: 0,
      }],
      usageMetadata: ctx.usageForClient(),
    });
  }
  return {
    push(ev) {
      const out = [];
      if (ev.delta?.content) {
        out.push(sseDataFrame({
          candidates: [{ content: { role: 'model', parts: [{ text: ev.delta.content }] }, index: 0 }],
        }));
      }
      for (const call of ev.delta?.tool_calls || []) {
        const key = num(call.index, 0);
        const cur = calls.get(key) || { name: '', args: '' };
        if (call.function?.name) cur.name = String(call.function.name);
        if (call.function?.arguments !== undefined && call.function.arguments !== "") cur.args += String(call.function.arguments);
        calls.set(key, cur);
      }
      if (ev.finish_reason) {
        finished = true;
        out.push(terminal(ev.finish_reason));
      }
      return out;
    },
    finish() {
      if (finished) return [];
      finished = true;
      return [terminal('stop')];
    },
  };
}

function makeResponsesWriter(ctx) {
  const id = ctx.id && String(ctx.id).startsWith('resp_') ? ctx.id : `resp_${crypto.randomUUID()}`;
  const msgId = `msg_${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const base = { object: 'response', created_at: created, model: ctx.model, ...(ctx.prior || {}) };
  let started = false;
  let text = '';
  let finished = false;
  return {
    push(ev) {
      const out = [];
      if (!started) {
        started = true;
        out.push(sseEventFrame('response.created', {
          type: 'response.created', response: { ...base, id, status: 'in_progress', output: [] },
        }));
        out.push(sseEventFrame('response.in_progress', {
          type: 'response.in_progress', response: { ...base, id, status: 'in_progress', output: [] },
        }));
        out.push(sseEventFrame('response.output_item.added', {
          type: 'response.output_item.added', output_index: 0,
          item: {
            id: msgId, type: 'message', status: 'in_progress', role: 'assistant', content: [],
          },
        }));
        out.push(sseEventFrame('response.content_part.added', {
          type: 'response.content_part.added', item_id: msgId, output_index: 0, content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        }));
      }
      if (ev.delta?.content) {
        text += ev.delta.content;
        out.push(sseEventFrame('response.output_text.delta', {
          type: 'response.output_text.delta', item_id: msgId, output_index: 0,
          content_index: 0, delta: ev.delta.content,
        }));
      }
      if (ev.finish_reason) {
        finished = true;
        out.push(...this._terminal());
      }
      return out;
    },
    _terminal() {
      const usage = ctx.usageForClient();
      if (ctx.streamFailed) {
        // Failed upstream stream: terminate with response.failed (the
        // Responses contract) instead of reporting a completed empty output.
        return [sseEventFrame('response.failed', {
          type: 'response.failed',
          response: {
            ...base,
            id,
            status: 'failed',
            output: [],
            error: { code: 'upstream_error', message: ctx.lastError || 'upstream stream error' },
            usage,
          },
        })];
      }
      const item = {
        id: msgId, type: 'message', status: 'completed', role: 'assistant',
        content: [{ type: 'output_text', text, annotations: [] }],
      };
      return [
        sseEventFrame('response.output_text.done', {
          type: 'response.output_text.done', item_id: msgId, output_index: 0,
          content_index: 0, text,
        }),
        sseEventFrame('response.content_part.done', {
          type: 'response.content_part.done', item_id: msgId, output_index: 0,
          content_index: 0, part: { type: 'output_text', text, annotations: [] },
        }),
        sseEventFrame('response.output_item.done', {
          type: 'response.output_item.done', output_index: 0, item,
        }),
        sseEventFrame('response.completed', {
          type: 'response.completed',
          response: {
            ...base, id, status: 'completed', output: [item], output_text: text, usage,
          },
        }),
      ];
    },
    finish() {
      if (finished) return [];
      finished = true;
      return this._terminal();
    },
  };
}

const WRITERS = {
  [WIRE_OPENAI]: makeOpenAIWriter,
  [WIRE_ANTHROPIC]: makeAnthropicWriter,
  [WIRE_GEMINI]: makeGeminiWriter,
  [RESPONSES]: makeResponsesWriter,
};

// Convert one upstream SSE stream into the client's protocol. `from` is the
// upstream (channel) wire protocol, `to` the client protocol.
//
// opts:
//   model, id, created, prior  response metadata
//   headers                    CORS/extra headers merged into the SSE response
//   includeUsage               OpenAI: emit a usage-only chunk before [DONE]
//   fallbackUsage              {prompt_tokens, completion_tokens} used when the
//                              provider reports no usage at all
//   onUsage(usage)             called once with client-protocol usage for
//                              billing/settlement
export function convertStream(upstreamResponse, {
  from, to, model, id, created, prior, headers,
  includeUsage = false, fallbackUsage = null, onUsage,
} = {}) {
  if (!upstreamResponse || !upstreamResponse.body) {
    throw new Error('convertStream requires an upstream response body');
  }
  if (from === to) {
    throw new Error(`identity stream conversion is not supported (${from})`);
  }
  const readerFactory = READERS[from];
  const writerFactory = WRITERS[to];
  if (!readerFactory || !writerFactory) throw new Error(`unsupported stream conversion ${from}->${to}`);

  const ctx = {
    model: model || '',
    id: id || '',
    created: created || Math.floor(Date.now() / 1000),
    prior: prior || {},
    metadata: null,
    usage: null,
    toolIndex: 0,
    toolByBlock: new Map(),
    finished: false,
    lastError: '',
    includeUsage: !!includeUsage,
    usageForClient() {
      let canonical = ctx.usage;
      if (!canonical && ctx.metadata) canonical = usageToChat(WIRE_GEMINI, ctx.metadata);
      if (!canonical) {
        // No usage in the upstream stream: bill at least one prompt token so a
        // provider that omits usage entirely never produces a zero-cost row.
        canonical = {
          prompt_tokens: num(fallbackUsage?.prompt_tokens ?? fallbackUsage?.input_tokens, 1) || 1,
          completion_tokens: num(fallbackUsage?.completion_tokens ?? fallbackUsage?.output_tokens, 0),
          total_tokens: 0,
        };
        canonical.total_tokens = canonical.prompt_tokens + canonical.completion_tokens;
      }
      return usageFromChat(to, canonical);
    },
  };
  const reader = readerFactory(ctx);
  const writer = writerFactory(ctx);
  // Set when the upstream stream carried an error frame/envelope. The
  // converted stream then terminates like a non-streaming failure: no
  // success terminal frame, and onUsage(usage, false) so the reservation is
  // released instead of settled.
  ctx.streamFailed = false;
  ctx.failed = false;
  const emit = (events) => {
    const out = [];
    for (const ev of events || []) {
      if (ev.finish_reason === 'error') {
        ctx.lastError = ctx.error || 'upstream stream error';
        ctx.streamFailed = true;
        ctx.failed = true;
      }
      if (ev.finish_reason) ctx.finished = true;
      out.push(...writer.push(ev));
    }
    return out;
  };
  // Split restore: `before` = fragments left incomplete by the PREVIOUS frame
  // (their fragments precede this frame in upstream order), `after` = complete
  // calls this frame emitted. Complete calls remembered with `emitted: true`
  // must stay in geminiCallState so a later frame's same-name call is merged
  // as a continuation — they are already emitted, not pending.
  const restoreSplit = (events) => {
    const pending = [];
    const emitted = [];
    if (from === WIRE_GEMINI && !ctx.streamFailed) {
      for (const call of ctx.geminiCallState?.values?.() || []) {
        (call.emitted ? emitted : pending).push(call);
      }
    }
    return [...pending, ...(events || []), ...emitted];
  };

  return pumpConvertedSse(upstreamResponse, {
    headers,
    onData(raw) {
      if (!raw || ctx.streamFailed) return [];
      // Restore events in frame order first, then process the new payload:
      // events accumulate (e.g. "x" + "y"), they do not overwrite.
      return emit(restoreSplit(reader(raw)));
    },
    finish() {
      if (ctx.streamFailed) return [];
      ctx.finished = true;
      // Open frames the upstream never closed become one best-effort call, then
      // the normal terminal frame follows.
      return [...emit(flushGeminiFunctionCalls(ctx)), ...writer.finish()];
    },
    finalize() {
      if (onUsage) onUsage(ctx.usageForClient(), !ctx.streamFailed);
    },
  });
}

// ---------------------------------------------------------------------------
// Registry installation
// ---------------------------------------------------------------------------

function converterFor(from, to) {
  return {
    from,
    to,
    request(body, opts = {}) {
      return fromChatRequest(to, toChatRequest(from, body, opts), opts);
    },
    response(reply, opts = {}) {
      // Registry keys are (from = client wire, to = channel wire), but a
      // non-streaming reply arrives in the *channel* wire and must be
      // converted to the client wire. convertReply's first argument is the
      // wire the body is currently in, so pass (to, from) — the reverse of
      // request(). Passing (from, to) handed clients the upstream wire
      // envelope with the text cleared (D1).
      return convertReply(to, from, reply, opts);
    },
    stream(upstreamResponse, opts = {}) {
      return convertStream(upstreamResponse, { ...opts, from, to });
    },
  };
}

let installed = false;

// Register every cross-protocol direction in channel_adapter's registry.
// Idempotent so a hot-reloaded module (wrangler dev) never double-registers.
export function installProtocolConverters() {
  if (installed) return;
  installed = true;
  const wires = [WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI];
  for (const from of wires) {
    for (const to of wires) {
      if (from === to) continue;
      registerConverter(from, to, converterFor(from, to));
    }
  }
}

// Test hook: allow a fresh module instance (node --test style) to re-install.
export function __resetInstalledForTests() {
  installed = false;
}

export { RESPONSES as WIRE_RESPONSES };
