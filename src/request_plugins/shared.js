// request_plugins/shared.js — helpers shared by the six built-in request
// plugins. Pure functions only: no network, no D1, no clock, no globals.

export function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

/** Config values arrive as JSON; tolerate a single scalar as a one-item list. */
export function asArrayOf(v) {
  if (Array.isArray(v)) return v.map((x) => String(x)).filter((x) => x !== '');
  if (v === undefined || v === null || v === '') return [];
  return [String(v)];
}

export function clone(value) {
  if (value === undefined || value === null) return value;
  if (typeof globalThis.structuredClone === 'function') return globalThis.structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

/** Reject face shared by the plugins; the handler renders it as-is. */
export function reject(status, message, code = '') {
  return { status, message, ...(code ? { code } : {}) };
}

/** `model` entries support a trailing `*` wildcard, like channel model lists. */
export function modelMatches(pattern, model) {
  const p = String(pattern || '').trim();
  const m = String(model || '').trim();
  if (!p) return false;
  if (p === m) return true;
  if (p.endsWith('*')) return m.startsWith(p.slice(0, -1));
  return false;
}

// --- request-body text walking -------------------------------------------------
//
// The six plugins inspect the same protocol shapes:
//   OpenAI     messages[].content (string | [{type,text}])
//   legacy     prompt (string | string[])
//   Responses  input (string | items), instructions
//   Gemini     contents[].parts[].text
const TEXT_KEYS = new Set(['content', 'text', 'prompt', 'input', 'instructions', 'system']);

function walk(node, depth, onText) {
  if (depth > 12 || node === null || node === undefined) return;
  if (typeof node === 'string') return;
  if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1, onText); return; }
  if (!isObj(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === 'string') {
      if (TEXT_KEYS.has(key) && value) onText(value);
    } else {
      walk(value, depth + 1, onText);
    }
  }
}

export function collectTexts(body) {
  const out = [];
  walk(body, 0, (s) => out.push(s));
  return out;
}

/** Apply `fn(text) -> text` to every text slot; returns a new body + count. */
export function mapTexts(body, fn) {
  let changed = 0;
  const next = mutate(clone(body), 0, (text) => {
    const value = fn(text);
    if (value !== text) changed++;
    return value;
  });
  return { body: next, changed };
}

function mutate(node, depth, fn) {
  if (depth > 12 || node === null || node === undefined) return node;
  if (Array.isArray(node)) return node.map((item) => mutate(item, depth + 1, fn));
  if (!isObj(node)) return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === 'string' && TEXT_KEYS.has(key) && value) out[key] = fn(value);
    else out[key] = mutate(value, depth + 1, fn);
  }
  return out;
}

/**
 * Image parts across the OpenAI (`image_url`), OpenAI Responses
 * (`input_image`) and Gemini (`inline_data`) shapes.
 */
export function imageParts(node, depth = 0) {
  const out = [];
  if (depth > 6 || node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const item of node) out.push(...imageParts(item, depth + 1));
    return out;
  }
  if (!isObj(node)) return out;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'image_url' || key === 'input_image') {
      out.push({ holder: node, key, value });
      continue;
    }
    if (key === 'inline_data' || key === 'inlineData') {
      out.push({ holder: node, key, value });
      continue;
    }
    if (Array.isArray(value) || isObj(value)) out.push(...imageParts(value, depth + 1));
  }
  return out;
}

/** Byte length of a data-URL (`data:image/png;base64,...`) payload or plain base64. */
export function base64Bytes(text) {
  const s = String(text || '');
  const marker = ';base64,';
  const at = s.indexOf(marker);
  const payload = at >= 0 ? s.slice(at + marker.length) : s;
  if (!payload) return 0;
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

/** True when an image part's payload is inline base64 rather than a remote URL. */
export function isInlineImage(value) {
  const s = String(value || '');
  return s.startsWith('data:') || /^[A-Za-z0-9+/=\s]+$/.test(s);
}
