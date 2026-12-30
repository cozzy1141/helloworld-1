// plugin_management_gap008.js — GAP-008 second batch: plugin packages, icons,
// versions, marketplace sources and request_plugin instance writes.
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   controller/task_plugin.go, controller/request_plugin.go,
//   setting/task_plugin.go, pkg/jsplugin/icon.go, router/api-router.go.
//
// Two deliberate Workers-shaped differences:
//   * Upstream bundles are Goja JavaScript. There is no Goja/WASM evaluator in
//     a Worker, so only declarative JSON/YAML bundles (the part-1 template
//     language) are accepted. A JavaScript source is rejected at upload time
//     rather than silently stored.
//   * Upstream icons are data URIs in a MySQL LONGTEXT. Here the canonical
//     metadata stays in D1 and the raw artifact (package bytes / icon bytes)
//     goes to KV, the Workers-native file store. D1 still carries a data URI
//     fallback so a missing KV binding degrades to upstream's read behaviour.
//
// Nothing here executes plugin code, fetches a marketplace by default, or
// charges quota: management operations are root-only and free.

import {
  applyAdvancedCustomTemplate, readJsonPath,
} from './channels/advancedcustom.js';
import {
  ensurePluginSchema, getTaskPlugin, parsePluginSource, pluginRow, pluginRows,
  refreshEnabledPluginRoutes, PLUGIN_TABLE,
} from './plugin_registry_gap008.js';
import { sha256Bytes } from './sha256.js';
import { logExtraFields } from './log_fields.js';
import { addLog } from './db.js';

export const PLUGIN_SOURCES_TABLE = 'plugin_marketplace_sources';
export const INSTANCES_OPTION = 'request_plugin_setting.instances';
export const LOCAL_SOURCE_URL = 'local://plugins';
export const DEFAULT_ICON_MEDIA_TYPE = 'image/svg+xml';

export const MAX_PACKAGE_BYTES = 8 << 20;      // upstream maxTaskPluginSourceBytes
export const MAX_ICON_BYTES = 512 << 10;       // upstream MaxIconDataURIBytes
export const MAX_ZIP_ENTRIES = 64;
export const MAX_ZIP_UNCOMPRESSED = 16 << 20;
export const MAX_CONFIG_BYTES = 16 << 10;
export const MAX_INSTANCES_BYTES = 3 << 20;    // upstream maxRequestPluginOptionBytes
export const MAX_PLUGIN_KEY_LEN = 30;
export const MAX_INSTANCE_NAME_LEN = 64;
export const MAX_MODELS = 100;
export const MAX_MODEL_LEN = 128;

const KEY_RE = /^[a-z0-9][a-z0-9_-]*$/;
const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const RESERVED_KEYS = new Set(['api', 'runtime', 'marketplace', 'sources', 'task', 'icon', 'versions']);
const OFFICIAL_INDEXES = new Set([
  'https://www.newapi.ai/api/v1/plugins/index.json',
  'https://raw.githubusercontent.com/QuantumNous/new-api-plugins/main/index.json',
]);
const COMMUNITY_INDEX = 'https://www.newapi.ai/api/v1/community/index.json';
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// Placeholder is served as an image, never as an HTML document.
export const DEFAULT_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#e8ecf3"/><path d="M20 44V20h24v6H27v5h14v6H27v7z" fill="#8a94a6"/></svg>';

function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function asArray(v) { return Array.isArray(v) ? v : []; }

/**
 * Bounded YAML flow collection reader. YAML allows unquoted plain scalars in
 * `[...]` / `{...}`, which JSON.parse alone cannot read. Only scalars and one
 * nesting level of collections are accepted; tags/anchors stay forbidden.
 */
function parseFlow(value, depth = 0) {
  const text = String(value).trim();
  const flow = (body) => {
    const out = [];
    let token = '', quoted = null, escaped = false, nested = 0;
    const finish = () => {
      const raw = token.trim();
      token = '';
      if (raw) out.push(raw);
    };
    for (const ch of body) {
      if (escaped) { token += ch; escaped = false; continue; }
      if (ch === '\\') { token += ch; escaped = true; continue; }
      if (quoted) { token += ch; if (ch === quoted) quoted = null; continue; }
      if (ch === '"' || ch === "'") { token += ch; quoted = ch; continue; }
      if (ch === '[' || ch === '{') { nested++; token += ch; continue; }
      if (ch === ']' || ch === '}') { nested--; token += ch; continue; }
      if (ch === ',' && nested === 0) { finish(); continue; }
      token += ch;
    }
    finish();
    return out;
  };
  if (depth > 4) throw httpError('YAML flow value is too deeply nested', 400);
  if (text.startsWith('[') && text.endsWith(']')) {
    return flow(text.slice(1, -1)).map((v) => parseFlow(v, depth + 1));
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const out = {};
    for (const pair of flow(text.slice(1, -1))) {
      const m = /^([^:]+):(.*)$/.exec(pair);
      if (!m) throw httpError('invalid YAML flow mapping', 400);
      out[m[1].trim().replace(/^['"]|['"]$/g, '')] = parseFlow(m[2], depth + 1);
    }
    return out;
  }
  return scalarValue(text);
}

function scalarValue(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if (/^"(?:[^"\\]|\\.)*"$/.test(value)) {
    try { return JSON.parse(value); } catch { throw httpError('invalid YAML quoted scalar', 400); }
  }
  if (/^'(?:[^']|'')*'$/.test(value)) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}
function nowSec() { return Math.floor(Date.now() / 1000); }
function httpError(message, status = 400, code = null) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  return e;
}
function bytesOf(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value);
  throw httpError('binary upload is required', 400);
}
function encodeBase64(bytes) {
  const b = bytesOf(bytes);
  if (typeof btoa === 'function') {
    let out = '';
    for (let i = 0; i < b.length; i += 0x8000) out += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(out);
  }
  return Buffer.from(b).toString('base64'); // test runtime fallback
}
function decodeBase64(value) {
  const text = String(value || '').trim();
  if (typeof atob === 'function') {
    const raw = atob(text);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(text, 'base64'));
}
function u16(view, at) { return view.getUint16(at, true); }
function u32(view, at) { return view.getUint32(at, true); }

// ---------------------------------------------------------------------------
// D1 schema additions (lazy, additive; part-1 rows keep working)
// ---------------------------------------------------------------------------

export const PLUGIN_MANAGEMENT_COLUMNS = Object.freeze([
  ['icon_data', "TEXT NOT NULL DEFAULT ''"],
  ['icon_media_type', "TEXT NOT NULL DEFAULT ''"],
  ['source_sha256', "TEXT NOT NULL DEFAULT ''"],
  ['package_key', "TEXT NOT NULL DEFAULT ''"],
  ['origin', "TEXT NOT NULL DEFAULT 'local'"],
  ['marketplace_index_url', "TEXT NOT NULL DEFAULT ''"],
  ['remark', "TEXT NOT NULL DEFAULT ''"],
  ['api_version', 'INTEGER NOT NULL DEFAULT 1'],
]);

export async function ensurePluginManagementSchema(DB) {
  if (!DB || typeof DB.prepare !== 'function') return;
  await ensurePluginSchema(DB);
  const info = await DB.prepare(`PRAGMA table_info(${PLUGIN_TABLE})`).all();
  const have = new Set(asArray(info.results).map((r) => String(r.name)));
  for (const [name, ddl] of PLUGIN_MANAGEMENT_COLUMNS) {
    if (have.has(name)) continue;
    await DB.prepare(`ALTER TABLE ${PLUGIN_TABLE} ADD COLUMN ${name} ${ddl}`).run();
  }
  await DB.prepare(
    `CREATE TABLE IF NOT EXISTS ${PLUGIN_SOURCES_TABLE} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      index_url TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL DEFAULT 'third_party',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    )`
  ).run();
  // The local source is a registry of what is actually stored here; it is
  // never a stand-in for a remote marketplace response.
  await DB.prepare(
    `INSERT OR IGNORE INTO ${PLUGIN_SOURCES_TABLE} (name, index_url, kind, enabled, created_at, updated_at)
     VALUES (?, ?, 'local', 1, ?, ?)`
  ).bind('Local', LOCAL_SOURCE_URL, nowSec(), nowSec()).run();
}

// ---------------------------------------------------------------------------
// Package parsing: JSON / bounded YAML / ZIP(store + deflate), no JS
// ---------------------------------------------------------------------------

export function sourceKindOf(text) {
  const t = String(text || '').trim();
  if (t.startsWith('data:') || /\bfunction\s*\(|\bfunction\s+[A-Za-z_$]|=>|\beval\s*\(|\bnew\s+Function\s*\(/.test(t)) {
    throw httpError('JavaScript plugin sources are not supported; use declarative JSON or YAML', 400, 'plugin_js_rejected');
  }
  if (t.startsWith('{') || t.startsWith('[')) return 'json';
  return 'yaml';
}

/** A bounded indentation YAML reader: maps, sequences and JSON flow values. */
export function parseYaml(text) {
  const lines = String(text || '').split(/\r?\n/);
  const tokens = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (/^\s*(#.*)?$/.test(raw) || /^\s*---\s*$/.test(raw)) continue;
    if (/^\s*%|\b&\w+|\b\*\w+/.test(raw)) throw httpError('YAML anchors, tags and directives are not supported', 400);
    const indent = raw.match(/^ */)[0].length;
    if (indent > 64) throw httpError('YAML indentation is too deep', 400);
    tokens.push({ indent, text: raw.slice(indent).replace(/\s+#.*$/, '').trim(), line: i + 1 });
    if (tokens.length > 4096) throw httpError('YAML document is too large', 400);
  }
  let at = 0;
  function scalar(value) {
    if ((value.startsWith('{') && value.endsWith('}')) || (value.startsWith('[') && value.endsWith(']'))) {
      return parseFlow(value);
    }
    return scalarValue(value);
  }
  function block(indent) {
    if (at >= tokens.length) return null;
    const isList = tokens[at].text.startsWith('- ');
    const out = isList ? [] : {};
    while (at < tokens.length && tokens[at].indent === indent) {
      const token = tokens[at];
      if (isList !== token.text.startsWith('- ')) break;
      if (isList) {
        const rest = token.text.slice(2).trim();
        at++;
        if (!rest) {
          out.push(at < tokens.length && tokens[at].indent > indent ? block(tokens[at].indent) : null);
        } else if (/^[^:]+:\s*/.test(rest)) {
          // `- key: value` with optional deeper keys.
          const item = {};
          const m = /^([^:]+):\s*(.*)$/.exec(rest);
          at = at; // after at++ above
          const value = m[2] ? scalar(m[2]) : (at < tokens.length && tokens[at].indent > indent ? block(tokens[at].indent) : null);
          item[m[1].trim()] = value;
          if (at < tokens.length && tokens[at].indent > indent) Object.assign(item, block(tokens[at].indent));
          out.push(item);
        } else out.push(scalar(rest));
      } else {
        const m = /^([^:]+):\s*(.*)$/.exec(token.text);
        if (!m) throw httpError(`invalid YAML line ${token.line}`, 400);
        const key = m[1].trim();
        if (!key || key.startsWith('$') === false && /\s/.test(key)) throw httpError(`invalid YAML key on line ${token.line}`, 400);
        at++;
        out[key] = m[2] ? scalar(m[2]) : (at < tokens.length && tokens[at].indent > indent ? block(tokens[at].indent) : null);
      }
    }
    return out;
  }
  const parsed = block(tokens.length ? tokens[0].indent : 0);
  if (at < tokens.length) throw httpError(`inconsistent YAML indentation on line ${tokens[at].line}`, 400);
  return parsed;
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw httpError('compressed plugin packages are unsupported in this runtime', 400);
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Read a bounded subset of ZIP (stored + raw deflate; no encryption/ZIP64). */
export async function unzipPluginPackage(input) {
  const bytes = bytesOf(input);
  if (bytes.length > MAX_PACKAGE_BYTES) throw httpError('plugin package exceeds 8 MiB', 400);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw httpError('invalid ZIP package: central directory not found', 400);
  const count = u16(view, eocd + 10);
  let at = u32(view, eocd + 16);
  if (count > MAX_ZIP_ENTRIES) throw httpError('plugin ZIP has too many files', 400);
  const files = Object.create(null);
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) {
      throw httpError('invalid ZIP package: bad central directory entry', 400);
    }
    const flags = u16(view, at + 8);
    const method = u16(view, at + 10);
    const compressed = u32(view, at + 20);
    const size = u32(view, at + 24);
    const nameLen = u16(view, at + 28);
    const extraLen = u16(view, at + 30);
    const commentLen = u16(view, at + 32);
    const local = u32(view, at + 42);
    total += size;
    if (total > MAX_ZIP_UNCOMPRESSED) throw httpError('uncompressed ZIP payload is too large', 400);
    if (flags & 1) throw httpError('encrypted plugin ZIP entries are not supported', 400);
    if (method !== 0 && method !== 8) throw httpError(`unsupported ZIP compression method ${method}`, 400);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLen));
    if (name.includes('..') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
      throw httpError('ZIP entry paths must stay inside the package', 400);
    }
    if (!name.endsWith('/')) {
      if (/\.(js|mjs|cjs|ts|tsx|wasm|go)$/i.test(name)) {
        throw httpError('JavaScript/WASM source files are not supported in plugin packages', 400, 'plugin_js_rejected');
      }
      if (local + 30 > bytes.length || view.getUint32(local, true) !== 0x04034b50) {
        throw httpError('invalid ZIP package: bad local file header', 400);
      }
      const dataAt = local + 30 + u16(view, local + 26) + u16(view, local + 28);
      const compressedBytes = bytes.subarray(dataAt, dataAt + compressed);
      files[name] = method === 0 ? compressedBytes.slice() : await inflateRaw(compressedBytes);
    }
    at += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

function pickPackageFile(files, names) {
  for (const name of names) if (files[name] !== undefined) return files[name];
  return null;
}

export async function decodePluginPackage({ source, package_bytes, filename = '', content_type = '' } = {}) {
  if (!package_bytes && isObj(source)) return { bundle: source, format: 'object', files: [], icon: null };
  const hasBytes = package_bytes !== undefined && package_bytes !== null;
  if (!hasBytes && isObj(source)) return { bundle: source, format: 'object', files: [], icon: null };
  if (hasBytes) {
    const bytes = bytesOf(package_bytes);
    const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
    if (!isZip && /\.zip$/i.test(String(filename)) && !/json|yaml|yml/i.test(String(content_type))) {
      throw httpError('plugin package has a .zip name but no ZIP signature', 400);
    }
    if (isZip) return decodeZip(bytes);
    const text = new TextDecoder().decode(bytes);
    if (text.trim().startsWith('data:')) throw httpError('binary package is not a declarative plugin source', 400);
    return decodeText(text, filename);
  }
  return decodeText(source, filename);
}

async function decodeZip(bytes) {
  const files = await unzipPluginPackage(bytes);
  const manifestBytes = pickPackageFile(files, ['plugin.json', 'manifest.json', 'template.json', 'package.json']);
  const yamlBytes = pickPackageFile(files, ['plugin.yaml', 'plugin.yml', 'manifest.yaml', 'manifest.yml', 'template.yaml', 'template.yml']);
  if (!manifestBytes && !yamlBytes) throw httpError('ZIP package needs plugin.json or plugin.yaml', 400);
  const text = new TextDecoder().decode(manifestBytes || yamlBytes);
  const bundle = typeof text === 'string' && text.trim().startsWith('{') ? JSON.parse(text) : parseYaml(text);
  // A second file may carry routes/templates for a manifest-only package.
  for (const name of ['routes.json', 'templates.json', 'advancedcustom.json']) {
    if (!files[name] || bundle.routes || bundle.advanced_routes || bundle.templates) continue;
    const extra = JSON.parse(new TextDecoder().decode(files[name]));
    if (extra.routes) bundle.routes = extra.routes;
    if (extra.templates) bundle.templates = extra.templates;
  }
  const pngIcon = files['icon.png'] !== undefined;
  const iconName = pngIcon ? 'icon.png' : 'icon.svg';
  const iconBytes = pickPackageFile(files, [iconName]);
  let icon = null;
  if (iconBytes) icon = { bytes: iconBytes, mediaType: pngIcon ? 'image/png' : 'image/svg+xml' };
  return { bundle, format: 'zip', files: Object.keys(files), icon };
}

function decodeText(text, filename) {
  const kind = sourceKindOf(text);
  if (kind === 'json') {
    let bundle;
    try { bundle = JSON.parse(text); } catch (e) { throw httpError(`invalid plugin source JSON: ${e.message}`, 400); }
    if (!isObj(bundle)) throw httpError('plugin source must be a JSON object', 400);
    return { bundle, format: 'json', files: [], icon: null };
  }
  const bundle = parseYaml(text);
  if (!isObj(bundle)) throw httpError(`plugin YAML from ${filename || 'source'} must describe an object`, 400);
  return { bundle, format: 'yaml', files: [], icon: null };
}

// ---------------------------------------------------------------------------
// Manifest + declarative template validation
// ---------------------------------------------------------------------------

export function validateTemplateSyntax(template, path = '$', depth = 0) {
  if (depth > 32) throw httpError(`template is too deeply nested at ${path}`, 400);
  if (template === null || template === undefined) return;
  if (typeof template === 'string') {
    const text = template.trim();
    if (/\bfunction\s*\(|\bfunction\s+[A-Za-z_$]|=>|\beval\s*\(|\bnew\s+Function\s*\(|\?\(|@length/.test(text)) {
      throw httpError(`script expressions are not supported in template ${path}`, 400, 'plugin_js_rejected');
    }
    try {
      if (text.startsWith('$')) readJsonPath({}, text);
      const exprs = [...text.matchAll(/\{\{\s*(\$[^}]+?)\s*\}\}|\$\{([^}]+)\}/g)];
      for (const [, a, b] of exprs) readJsonPath({}, String(a || b).trim().startsWith('$') ? String(a || b) : `$.${b}`);
    } catch (e) {
      throw httpError(`invalid template expression at ${path}: ${e.message}`, 400);
    }
    return;
  }
  if (Array.isArray(template)) {
    if (template.length > 1024) throw httpError(`template array is too large at ${path}`, 400);
    template.forEach((v, i) => validateTemplateSyntax(v, `${path}[${i}]`, depth + 1));
    return;
  }
  if (!isObj(template)) return;
  const keys = Object.keys(template);
  if (keys.length > 256) throw httpError(`template object is too large at ${path}`, 400);
  for (const [key, value] of Object.entries(template)) {
    if (key === '$source' || key === '$first') {
      if (typeof value !== 'string') throw httpError(`${key} must be a JSONPath string at ${path}`, 400);
      try { readJsonPath({}, value); } catch (e) { throw httpError(`invalid ${key} at ${path}: ${e.message}`, 400); }
      continue;
    }
    if (key === '$each') { validateTemplateSyntax(value, `${path}.$each`, depth + 1); continue; }
    validateTemplateSyntax(value, `${path}.${key}`, depth + 1);
  }
  // Apply once to a bounded sample so budgets and unseen branches fail at
  // upload instead of inside a relay request.
  if (depth === 0) {
    try {
      applyAdvancedCustomTemplate(template, { messages: [{ content: 'sample' }], data: [], items: [] }, { model: 'sample', upstreamModel: 'sample' });
    } catch (e) {
      throw httpError(`template cannot be evaluated: ${e.message}`, 400);
    }
  }
}

export function marketplaceSourceKind(indexUrl) {
  const url = String(indexUrl || '').trim();
  if (url === LOCAL_SOURCE_URL) return 'local';
  if (OFFICIAL_INDEXES.has(url)) return 'official';
  if (url === COMMUNITY_INDEX) return 'community';
  return 'third_party';
}

export function validatePluginBundle(bundle, overrides = {}) {
  if (!isObj(bundle)) throw httpError('plugin bundle must be an object', 400);
  const manifest = isObj(bundle.manifest) ? bundle.manifest : bundle;
  const key = String(overrides.key ?? manifest.key ?? manifest.plugin_key ?? bundle.key ?? '').trim();
  const version = String(overrides.version ?? manifest.version ?? bundle.version ?? '').trim();
  const name = String(overrides.name ?? manifest.name ?? bundle.name ?? '').trim();
  if (!key || key.length > MAX_PLUGIN_KEY_LEN || !KEY_RE.test(key) || RESERVED_KEYS.has(key)) {
    throw httpError(`plugin key must match ${KEY_RE} (<=30 chars) and not be reserved`, 400);
  }
  if (!SEMVER_RE.test(version)) throw httpError('plugin version must be semantic version (MAJOR.MINOR.PATCH)', 400);
  if (!name || name.length > 128) throw httpError('plugin manifest name is required (<=128 chars)', 400);
  const apiVersion = Number(manifest.api_version ?? manifest.apiVersion ?? 1);
  if (apiVersion !== 1) throw httpError(`unsupported plugin api_version ${apiVersion}`, 400);
  const description = String(manifest.description ?? bundle.description ?? '').slice(0, 2000);
  const website = String(manifest.website ?? '').trim();
  if (website && !/^https:\/\/[^\s/]+/i.test(website)) {
    throw httpError('plugin manifest website must be an absolute HTTPS URL', 400);
  }
  const routes = [...asArray(bundle.advanced_routes), ...asArray(bundle.routes)];
  if (!routes.length && !isObj(bundle.templates) && !Object.keys(bundle).some((k) => /_template$/.test(k))) {
    throw httpError('plugin bundle needs routes or declarative templates', 400);
  }
  for (const [i, route] of routes.entries()) {
    if (!isObj(route)) throw httpError(`route ${i} must be an object`, 400);
    if (!route.incoming_path || typeof route.incoming_path !== 'string') {
      throw httpError(`route ${i} needs incoming_path`, 400);
    }
    if (route.models !== undefined && (!Array.isArray(route.models) || route.models.some((m) => typeof m !== 'string'))) {
      throw httpError(`route ${i} models must be a string array`, 400);
    }
    for (const model of asArray(route.models)) {
      if (String(model).startsWith('re:')) {
        try { new RegExp(String(model).slice(3)); } catch { throw httpError(`route ${i} has an invalid model regex`, 400); }
      }
    }
    const authType = route.auth?.type ?? 'none';
    if (!['none', 'header', 'query'].includes(authType)) throw httpError(`route ${i} has unsupported auth type`, 400);
    for (const field of ['request_template', 'body_template', 'response_template', 'rerank_template', 'headers_template']) {
      if (route[field] !== undefined) validateTemplateSyntax(route[field], `routes[${i}].${field}`);
    }
  }
  if (bundle.templates !== undefined) {
    if (!isObj(bundle.templates)) throw httpError('plugin templates must be an object', 400);
    validateTemplateSyntax(bundle.templates, 'templates');
  }
  const canonical = { ...bundle, manifest: { ...manifest, key, version, name, description, api_version: 1 } };
  return {
    key, version, name, description, apiVersion: 1,
    manifest: canonical.manifest, bundle: canonical,
    source: JSON.stringify(canonical), routes,
    configSchema: isObj(manifest.config_schema) ? manifest.config_schema : {},
  };
}

// ---------------------------------------------------------------------------
// Icons
// ---------------------------------------------------------------------------

export function validateIcon(input = {}) {
  let mediaType = String(input.mediaType || '').trim().toLowerCase();
  let bytes;
  if (typeof input.icon === 'string' && input.icon.trim()) {
    const m = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(input.icon.trim());
    if (!m) throw httpError('icon must be a data:image/png;base64 or data:image/svg+xml;base64 URI', 400);
    mediaType = m[1].toLowerCase();
    bytes = decodeBase64(m[2]);
  } else if (input.bytes !== undefined) {
    bytes = bytesOf(input.bytes);
  } else if (typeof input.base64 === 'string') {
    bytes = decodeBase64(input.base64);
  } else {
    throw httpError('icon payload is required', 400);
  }
  if (!['image/png', 'image/svg+xml'].includes(mediaType)) {
    throw httpError('icon must be image/png or image/svg+xml', 400);
  }
  if (!bytes.length || bytes.length > MAX_ICON_BYTES) throw httpError(`icon must be 1..${MAX_ICON_BYTES} bytes`, 400);
  if (mediaType === 'image/png') {
    if (!PNG_SIGNATURE.every((b, i) => bytes[i] === b)) throw httpError('icon PNG payload is not a PNG image', 400);
  } else {
    const svg = new TextDecoder().decode(bytes);
    if (!/<svg[\s>]/i.test(svg)) throw httpError('icon SVG root element must be svg', 400);
    if (/<!DOCTYPE|<\?|<script|foreignObject|javascript:|\son[a-z]+\s*=|<image[^>]*\b(?:href|xlink:href)\s*=\s*["']https?:/i.test(svg)) {
      throw httpError('icon SVG contains scripts, external references or directives', 400);
    }
  }
  return { mediaType, bytes, dataUri: `data:${mediaType};base64,${encodeBase64(bytes)}` };
}

function assetKey(kind, key, version) {
  return `plugin:${kind}:${encodeURIComponent(String(key))}:${encodeURIComponent(String(version || ''))}`;
}

async function putAsset(KV, key, value, metadata) {
  if (KV && typeof KV.put === 'function') await KV.put(key, value, { metadata });
}

async function getAsset(KV, key) {
  if (!KV || typeof KV.get !== 'function') return null;
  const value = await KV.get(key, 'text');
  if (value === null || value === undefined) return null;
  return { text: String(value) };
}

// ---------------------------------------------------------------------------
// Upload / versions / rollback / deletion
// ---------------------------------------------------------------------------

export async function uploadPlugin(DB, KV, payload = {}, options = {}) {
  await ensurePluginManagementSchema(DB);
  if (!DB) throw httpError('D1 binding is required', 503);
  const decoded = await decodePluginPackage(
    payload.source === undefined && payload.package_bytes === undefined && isObj(payload)
      ? { ...payload, source: payload }
      : payload
  );
  const validated = validatePluginBundle(decoded.bundle, {
    key: payload.key, version: payload.version, name: payload.name,
  });
  if (payload.source_sha256 && String(payload.source_sha256).toLowerCase() !== sha256Bytes(validated.source)) {
    throw httpError('plugin source sha256 mismatch', 400);
  }
  const dup = await pluginRow(DB, validated.key, validated.version);
  if (dup) throw httpError(`plugin version ${validated.key}@${validated.version} already exists`, 409);
  const iconInput = payload.icon || decoded.icon;
  const icon = iconInput ? validateIcon(iconInput) : null;
  const hash = sha256Bytes(validated.source);
  const ts = nowSec();
  const indexUrl = String(payload.marketplace_index_url || options.marketplaceIndexUrl || '');
  const origin = String(payload.origin || options.origin
    || (indexUrl && indexUrl !== LOCAL_SOURCE_URL ? 'marketplace' : 'local'));
  if (indexUrl && indexUrl !== LOCAL_SOURCE_URL && !marketplaceSourceExistsCache.has(indexUrl)) {
    const registered = await DB.prepare(
      `SELECT id FROM ${PLUGIN_SOURCES_TABLE} WHERE index_url = ? AND enabled = 1`
    ).bind(indexUrl).first();
    if (!registered) throw httpError(`marketplace source ${indexUrl} is not registered`, 400, 'marketplace_source_unregistered');
  }
  const packageKey = assetKey('package', validated.key, validated.version);
  await putAsset(KV, packageKey, encodeBase64(new TextEncoder().encode(validated.source)), {
    key: validated.key, version: validated.version, sha256: hash, format: decoded.format,
  });
  await DB.prepare(
    `INSERT INTO ${PLUGIN_TABLE}
      (plugin_key, version, name, description, source, source_sha256, package_key, icon_data, icon_media_type,
       origin, marketplace_index_url, remark, api_version, enabled, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  ).bind(validated.key, validated.version, validated.name, validated.description, validated.source, hash,
    packageKey, icon ? icon.dataUri : '', icon ? icon.mediaType : '', origin, indexUrl,
    String(payload.remark || '').slice(0, 2000), 1, payload.enabled === false ? 0 : 1, ts, ts).run();
  if (icon) await putAsset(KV, assetKey('icon', validated.key, validated.version), encodeBase64(icon.bytes), { mediaType: icon.mediaType });
  // A single active version per key; the first upload activates itself so the
  // declarative routes become usable without an extra call (upstream's
  // SaveTaskPlugin + SyncTaskPluginsOnce).
  const activeRow = await DB.prepare(
    `SELECT id FROM ${PLUGIN_TABLE} WHERE plugin_key = ? AND active = 1 AND enabled = 1 LIMIT 1`
  ).bind(validated.key).first();
  if (!activeRow && payload.enabled !== false) {
    await DB.prepare(`UPDATE ${PLUGIN_TABLE} SET active = 1 WHERE plugin_key = ? AND version = ?`)
      .bind(validated.key, validated.version).run();
  }
  await refreshEnabledPluginRoutes(DB);
  const view = await getTaskPlugin(DB, validated.key, validated.version);
  return {
    ...view,
    format: decoded.format,
    package_key: packageKey,
    source_hash: hash,
    hasIcon: !!icon,
    icon: `/api/plugin/task/${encodeURIComponent(validated.key)}/icon?version=${encodeURIComponent(validated.version)}${icon ? '' : '&default=1'}`,
    origin,
    marketplace_index_url: indexUrl,
    uploaded: true,
  };
}

// Sources registered between uploads are cached only inside one upload call.
// Keeping a process-wide cache would hide a source deletion from a later
// upload in the same isolate; the flag is reset by registerSource/removeSource.
const marketplaceSourceExistsCache = new Set();

export async function listPluginVersions(DB, key) {
  await ensurePluginManagementSchema(DB);
  const rows = await pluginRows(DB, String(key || ''));
  return rows.map((row) => ({
    key: row.plugin_key,
    version: row.version,
    name: row.name,
    active: !!row.active,
    enabled: !!row.enabled,
    hasIcon: !!row.icon_data,
    icon: `/api/plugin/task/${encodeURIComponent(row.plugin_key)}/icon?version=${encodeURIComponent(row.version)}${row.icon_data ? '' : '&default=1'}`,
    source_hash: String(row.source_sha256 || row.source || ''),
    origin: row.origin || 'local',
    marketplace_index_url: row.marketplace_index_url || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  }));
}

export async function rollbackPluginVersion(DB, key, version) {
  if (!SEMVER_RE.test(String(version || ''))) throw httpError('version must be semantic version', 400);
  return activateVersion(DB, key, version, 'rollback');
}

async function activateVersion(DB, key, version, action) {
  await ensurePluginManagementSchema(DB);
  const row = await pluginRow(DB, String(key || ''), String(version || ''));
  if (!row) throw httpError(`plugin version ${key}@${version} not found`, 404);
  validatePluginBundle(parsePluginSource(row.source), { key: row.plugin_key, version: row.version });
  await DB.prepare(`UPDATE ${PLUGIN_TABLE} SET active = 0, updated_at = ? WHERE plugin_key = ?`)
    .bind(nowSec(), row.plugin_key).run();
  await DB.prepare(`UPDATE ${PLUGIN_TABLE} SET active = 1, enabled = 1, updated_at = ? WHERE id = ?`)
    .bind(nowSec(), row.id).run();
  await refreshEnabledPluginRoutes(DB);
  const view = await getTaskPlugin(DB, row.plugin_key, row.version);
  return { ...view, [action === 'rollback' ? 'rolled_back' : 'activated']: true };
}

export async function deletePluginVersion(DB, key, version, { force = false } = {}) {
  await ensurePluginManagementSchema(DB);
  const row = await pluginRow(DB, String(key || ''), String(version || ''));
  if (!row) throw httpError('override plugin version not found; factory plugins cannot be deleted', 404);
  const versions = await listPluginVersions(DB, key);
  if (row.active && versions.filter((v) => v.version !== version && v.enabled).length === 0 && !force) {
    throw httpError('cannot delete the only active version; use force=true', 409, 'plugin_version_in_use');
  }
  await DB.prepare(`DELETE FROM ${PLUGIN_TABLE} WHERE id = ?`).bind(row.id).run();
  if (row.active) {
    const promoted = versions.find((v) => v.version !== version);
    if (promoted) await activateVersion(DB, key, promoted.version, 'activate');
    else await refreshEnabledPluginRoutes(DB);
  } else await refreshEnabledPluginRoutes(DB);
  return { key: row.plugin_key, version: row.version, deleted: true };
}

export async function setPluginIcon(DB, KV, key, payload = {}) {
  await ensurePluginManagementSchema(DB);
  const name = String(key || '').trim();
  if (!name) throw httpError('plugin key is required', 400);
  const icon = validateIcon(payload);
  let row = await pluginRow(DB, name, String(payload.version || ''));
  if (!row) {
    // Factory plugins have no source row; create the same tiny override row
    // the part-1 status endpoint uses, so an icon has somewhere to live.
    await DB.prepare(
      `INSERT INTO ${PLUGIN_TABLE} (plugin_key, version, name, source, enabled, active, created_at, updated_at)
       VALUES (?, 'builtin', ?, '{}', 1, 0, ?, ?)`
    ).bind(name, name, nowSec(), nowSec()).run();
    row = await pluginRow(DB, name, 'builtin');
  }
  await DB.prepare(`UPDATE ${PLUGIN_TABLE} SET icon_data = ?, icon_media_type = ?, updated_at = ? WHERE id = ?`)
    .bind(icon.dataUri, icon.mediaType, nowSec(), row.id).run();
  await putAsset(KV, assetKey('icon', name, row.version), encodeBase64(icon.bytes), { mediaType: icon.mediaType });
  const view = await getTaskPlugin(DB, name, row.version);
  return { ...view, hasIcon: true, icon: `/api/plugin/task/${encodeURIComponent(name)}/icon?version=${encodeURIComponent(row.version)}` };
}

export async function getPluginIcon(DB, KV, key, version = '') {
  await ensurePluginManagementSchema(DB);
  const row = await pluginRow(DB, String(key || ''), String(version || ''));
  const asset = row ? await getAsset(KV, assetKey('icon', row.plugin_key, row.version)) : null;
  if (asset) {
    const mediaType = String(row.icon_media_type || DEFAULT_ICON_MEDIA_TYPE);
    return { mediaType, bytes: decodeBase64(asset.text), default: false };
  }
  if (row?.icon_data) {
    const parsed = validateIcon({ icon: row.icon_data });
    return { mediaType: parsed.mediaType, bytes: parsed.bytes, default: false };
  }
  // Factory/default placeholder: an actual image, not a redirect to an HTML
  // dashboard page, and never executable content.
  return {
    mediaType: DEFAULT_ICON_MEDIA_TYPE,
    bytes: new TextEncoder().encode(DEFAULT_ICON_SVG),
    default: true,
  };
}

// ---------------------------------------------------------------------------
// Marketplace sources and local index
// ---------------------------------------------------------------------------

function sourceView(row) {
  return {
    id: String(row.id),
    name: row.name,
    index_url: row.index_url,
    kind: row.kind,
    enabled: !!row.enabled,
    local: row.kind === 'local',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function listPluginSources(DB) {
  await ensurePluginManagementSchema(DB);
  const rows = await DB.prepare(`SELECT * FROM ${PLUGIN_SOURCES_TABLE} ORDER BY id ASC`).all();
  return asArray(rows.results).map(sourceView);
}

export function validatePluginSource(input = {}) {
  const name = String(input.name || '').trim();
  const indexUrl = String(input.index_url || input.indexUrl || '').trim();
  if (!name || name.length > 64) throw httpError('marketplace source name is required (<=64 chars)', 400);
  if (indexUrl !== LOCAL_SOURCE_URL) {
    let parsed;
    try { parsed = new URL(indexUrl); } catch { throw httpError('index_url must be an absolute http(s) URL', 400); }
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.host) {
      throw httpError('index_url must be an absolute http(s) URL', 400);
    }
  }
  return { name, index_url: indexUrl, kind: marketplaceSourceKind(indexUrl), enabled: input.enabled !== false };
}

export async function registerPluginSource(DB, input = {}) {
  await ensurePluginManagementSchema(DB);
  const source = validatePluginSource(input);
  if (source.kind === 'local' && source.index_url !== LOCAL_SOURCE_URL) {
    throw httpError('local source must use local://plugins', 400);
  }
  const existing = await DB.prepare(`SELECT * FROM ${PLUGIN_SOURCES_TABLE} WHERE index_url = ?`).bind(source.index_url).first();
  const ts = nowSec();
  if (existing) {
    await DB.prepare(`UPDATE ${PLUGIN_SOURCES_TABLE} SET name = ?, kind = ?, enabled = ?, updated_at = ? WHERE id = ?`)
      .bind(source.name, source.kind, source.enabled ? 1 : 0, ts, existing.id).run();
  } else {
    await DB.prepare(
      `INSERT INTO ${PLUGIN_SOURCES_TABLE} (name, index_url, kind, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(source.name, source.index_url, source.kind, source.enabled ? 1 : 0, ts, ts).run();
  }
  const saved = await DB.prepare(`SELECT * FROM ${PLUGIN_SOURCES_TABLE} WHERE index_url = ?`).bind(source.index_url).first();
  marketplaceSourceExistsCache.add(source.index_url);
  return sourceView(saved);
}

export async function removePluginSource(DB, id) {
  await ensurePluginManagementSchema(DB);
  const row = await DB.prepare(`SELECT * FROM ${PLUGIN_SOURCES_TABLE} WHERE id = ?`).bind(String(id)).first();
  if (!row) throw httpError('marketplace source not found', 404);
  if (row.kind === 'local') throw httpError('the local marketplace source cannot be removed', 400);
  await DB.prepare(`DELETE FROM ${PLUGIN_SOURCES_TABLE} WHERE id = ?`).bind(row.id).run();
  marketplaceSourceExistsCache.delete(row.index_url);
  return { id: String(row.id), deleted: true };
}

/** Local marketplace index: only plugins actually stored in this D1. */
export async function localMarketplaceIndex(DB) {
  await ensurePluginManagementSchema(DB);
  const versions = [];
  for (const row of await pluginRows(DB)) {
    if (!row.origin || row.origin === 'local' || row.origin === 'marketplace') {
      versions.push({
        key: row.plugin_key,
        version: row.version,
        name: row.name,
        description: row.description,
        icon: `/api/plugin/task/${encodeURIComponent(row.plugin_key)}/icon?version=${encodeURIComponent(row.version)}${row.icon_data ? '' : '&default=1'}`,
        hasIcon: !!row.icon_data,
        source: row.origin || 'local',
        marketplace_index_url: row.marketplace_index_url || '',
      });
    }
  }
  return {
    source: LOCAL_SOURCE_URL,
    sources: await listPluginSources(DB),
    plugins: versions,
    generated_at: nowSec(),
    upstream_data: false,
  };
}

async function fetchBounded(fetchImpl, url, timeoutMs = 10000) {
  let response;
  try {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    response = await fetchImpl(url, controller ? { signal: controller.signal } : {});
    if (timer) clearTimeout(timer);
  } catch (e) {
    throw httpError(`marketplace source ${url} is unavailable: ${e.message}`, 502, 'marketplace_source_unavailable');
  }
  if (!response.ok) throw httpError(`marketplace source ${url} returned HTTP ${response.status}`, 502, 'marketplace_source_unavailable');
  return response;
}

async function fetchJson(fetchImpl, url, timeoutMs = 10000) {
  const response = await fetchBounded(fetchImpl, url, timeoutMs);
  try { return await response.json(); } catch (e) {
    throw httpError(`marketplace source ${url} returned invalid JSON: ${e.message}`, 502, 'marketplace_source_unavailable');
  }
}

/**
 * Import a published index from a *registered* source. Failures are surfaced
 * (502) instead of pretending the marketplace has no plugins. No remote data
 * is synthesised: entries must carry an inline declarative source or a
 * package_url that is fetched verbatim.
 */
export async function importPluginSource(DB, KV, sourceId, { fetchImpl, limit = 25 } = {}) {
  await ensurePluginManagementSchema(DB);
  const row = await DB.prepare(`SELECT * FROM ${PLUGIN_SOURCES_TABLE} WHERE id = ?`).bind(String(sourceId)).first();
  if (!row) throw httpError('marketplace source not found', 404);
  if (!row.enabled) throw httpError(`marketplace source ${row.index_url} is disabled`, 400);
  if (row.kind === 'local') return localMarketplaceIndex(DB);
  const fetcher = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof fetcher !== 'function') throw httpError('fetch is unavailable in this runtime', 503);
  const index = await fetchJson(fetcher, row.index_url);
  const entries = Array.isArray(index) ? index : asArray(index.plugins);
  if (!entries.length) throw httpError(`marketplace source ${row.index_url} has an empty index`, 502, 'marketplace_source_unavailable');
  const uploaded = [];
  const errors = [];
  for (const entry of entries.slice(0, limit)) {
    try {
      let payload = isObj(entry) && !entry.source && !entry.package_bytes ? { ...entry, source: entry } : entry;
      if (!entry.source && entry.package_url) {
        const response = await fetchBounded(fetcher, entry.package_url);
        const text = await response.text();
        payload = { ...entry, source: text };
      }
      uploaded.push(await uploadPlugin(DB, KV, payload, {
        origin: 'marketplace', marketplaceIndexUrl: row.index_url,
      }));
    } catch (e) {
      errors.push({ key: entry.key || entry.name || '', error: String(e.message || e) });
    }
  }
  if (!uploaded.length) {
    throw httpError(`marketplace source ${row.index_url} could not be imported: ${errors[0]?.error || 'no entries'}`,
      502, 'marketplace_source_unavailable');
  }
  return { source: sourceView(row), imported: uploaded, errors };
}

// ---------------------------------------------------------------------------
// request_plugin instances
// ---------------------------------------------------------------------------

export async function loadInstances(DB) {
  if (!DB) return [];
  const row = await DB.prepare('SELECT value FROM options WHERE key = ?').bind(INSTANCES_OPTION).first();
  if (!row?.value) return [];
  let parsed;
  try { parsed = JSON.parse(row.value); } catch { throw httpError('stored request_plugin instances are corrupt', 500); }
  if (Array.isArray(parsed)) return parsed;
  return asArray(parsed?.instances);
}

export async function saveInstances(DB, instances) {
  const encoded = JSON.stringify(instances);
  if (encoded.length > MAX_INSTANCES_BYTES) throw httpError('request plugin settings must not exceed 3 MiB', 400);
  await DB.prepare('INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(INSTANCES_OPTION, encoded).run();
  return instances;
}

function newInstanceId(existing) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (let tries = 0; tries < 20; tries++) {
    const bytes = new Uint8Array(8);
    if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    const id = `rp_${[...bytes].map((b) => alphabet[b % alphabet.length]).join('')}`;
    if (!existing.has(id)) return id;
  }
  throw httpError('could not allocate a unique request plugin instance id', 500);
}

/** Validate config against the plugin's declared schema and template use. */
export function validateInstanceConfig(config, plugin) {
  const raw = config === null || config === undefined ? {} : config;
  if (!isObj(raw)) throw httpError('request plugin instance config must be an object', 400);
  if (JSON.stringify(raw).length > MAX_CONFIG_BYTES) throw httpError('request plugin instance config is too large', 400);
  const schema = plugin?.config_schema || {};
  const keys = Object.keys(raw);
  const declared = Object.keys(schema);
  if (declared.length) {
    const unknown = keys.filter((k) => !declared.includes(k));
    if (unknown.length) throw httpError(`unknown request plugin config keys: ${unknown.join(',')}`, 400);
    for (const field of declared) {
      const rule = schema[field] || {};
      const value = raw[field];
      if (value === undefined) {
        if (rule.required) throw httpError(`request plugin config ${field} is required`, 400);
        // Clone structured defaults: the schema object is shared across every
        // instance, so handing out its array/object reference would let one
        // instance's config mutate the plugin descriptor.
        if (rule.default !== undefined) {
          raw[field] = rule.default && typeof rule.default === 'object'
            ? JSON.parse(JSON.stringify(rule.default)) : rule.default;
        }
        continue;
      }
      const type = String(rule.type || 'string');
      const ok = type === 'string' ? typeof value === 'string'
        : type === 'number' ? Number.isFinite(Number(value)) && typeof value !== 'boolean'
          : type === 'boolean' ? typeof value === 'boolean'
            : type === 'array' ? Array.isArray(value) : isObj(value);
      if (!ok) throw httpError(`request plugin config ${field} must be ${type}`, 400);
      if (Array.isArray(rule.enum) && !rule.enum.includes(value)) {
        throw httpError(`request plugin config ${field} must be one of ${rule.enum.join(',')}`, 400);
      }
    }
  } else {
    // With no schema, template placeholders define the vocabulary; arbitrary
    // config keys cannot silently claim to be wired to a template.
    const placeholders = new Set();
    const source = JSON.stringify(plugin?.bundle ?? {});
    for (const m of source.matchAll(/\{\s*config\.([\w.-]+)\s*\}/g)) placeholders.add(m[1].split('.')[0]);
    const stray = keys.filter((k) => !placeholders.has(k));
    if (stray.length && placeholders.size) {
      throw httpError(`request plugin config keys are not used by the plugin templates: ${stray.join(',')}`, 400);
    }
  }
  return raw;
}

export function normalizeInstance(instance, { plugins, saved = [], existingIds, patch = false } = {}) {
  if (!isObj(instance)) throw httpError('request plugin instance must be an object', 400);
  const ids = existingIds || new Set(asArray(saved).map((x) => String(x.id)).filter(Boolean));
  const id = String(instance.id || '').trim() || (!patch ? newInstanceId(ids) : '');
  if (patch && !id) throw httpError('request plugin instance id is required', 400);
  if (id && ids.has(id) && !(patch && saved.some((x) => String(x.id) === id))) {
    throw httpError(`request plugin instance id ${id} is used more than once`, 400);
  }
  const name = String(instance.name || '').trim();
  if (!name || name.length > MAX_INSTANCE_NAME_LEN) {
    throw httpError(`request plugin instance name must be 1..${MAX_INSTANCE_NAME_LEN} characters`, 400);
  }
  const pluginKey = String(instance.plugin || '').trim();
  if (!pluginKey) throw httpError('request plugin instance needs a plugin key', 400);
  const plugin = plugins.find((p) => p.key === pluginKey);
  const enabled = instance.enabled !== false;
  if (!plugin || !(plugin.active && plugin.enabled)) {
    if (enabled) throw httpError(`plugin ${pluginKey} is not installed or is not active`, 400, 'plugin_not_active');
  }
  if (plugin && !plugin.task && !plugin.transform) {
    throw httpError(`plugin ${pluginKey} has no request processing configuration`, 400);
  }
  const groups = asArray(instance.groups).map((g) => String(g).trim());
  if (groups.some((g) => !g)) throw httpError('request plugin instance has an empty group', 400);
  const models = [];
  for (const model of asArray(instance.models)) {
    const m = String(model).trim();
    if (!m) throw httpError('request plugin instance has an empty model name', 400);
    if (m.length > MAX_MODEL_LEN) throw httpError(`model name must be <=${MAX_MODEL_LEN} characters`, 400);
    if (!models.includes(m)) models.push(m);
  }
  if (models.length > MAX_MODELS) throw httpError(`request plugin instance lists more than ${MAX_MODELS} models`, 400);
  const config = validateInstanceConfig(instance.config, plugin);
  return {
    id, name, plugin: pluginKey, enabled,
    global: instance.global === true,
    groups, models, config,
    ...(instance.plugin_scope ? { plugin_scope: instance.plugin_scope } : {}),
  };
}

/**
 * Part 1 exposes one view per key (the newest row). An older version can be
 * the active one, so instance validation looks through the version history.
 */
async function pluginsForInstances(DB) {
  // Imported lazily to keep this module's pure helpers importable without D1.
  const { listTaskPlugins, pluginRows, getTaskPlugin } = await import('./plugin_registry_gap008.js');
  const out = [];
  for (const plugin of await listTaskPlugins(DB)) {
    if (plugin.active && plugin.enabled) { out.push(plugin); continue; }
    const rows = await pluginRows(DB, plugin.key);
    const active = rows.find((r) => r.active && r.enabled) || rows.find((r) => r.enabled);
    out.push(active ? await getTaskPlugin(DB, plugin.key, active.version) : plugin);
  }
  return out;
}

export async function writeInstances(DB, instances) {
  const plugins = await pluginsForInstances(DB);
  const saved = await loadInstances(DB);
  const seen = new Set(asArray(saved).map((x) => String(x.id)).filter(Boolean));
  const normalized = instances.map((item) => {
    const value = normalizeInstance(item, { plugins, saved, existingIds: seen });
    if (value.id) seen.add(value.id);
    return value;
  });
  await saveInstances(DB, normalized);
  return normalized;
}

export async function createInstance(DB, body) {
  const instances = Array.isArray(body?.instances) ? body.instances : [body?.instance || body];
  if (instances.length !== 1) throw httpError('create expects one request plugin instance', 400);
  const saved = await writeInstances(DB, instances);
  return { instance: saved[0], instances: await loadInstances(DB) };
}

export async function replaceInstance(DB, id, body, { patch = false } = {}) {
  const plugins = await pluginsForInstances(DB);
  const current = await loadInstances(DB);
  const index = current.findIndex((x) => String(x.id) === String(id));
  if (index < 0) throw httpError('request plugin instance not found', 404);
  const replacement = patch ? { ...current[index], ...body, id: String(id) } : { ...body, id: String(id) };
  const normalized = normalizeInstance(replacement, { plugins, saved: current, patch: true });
  const next = current.slice();
  next[index] = normalized;
  await saveInstances(DB, next);
  return { instance: normalized, instances: next };
}

export async function deleteInstance(DB, id) {
  const current = await loadInstances(DB);
  const next = current.filter((x) => String(x.id) !== String(id));
  if (next.length === current.length) throw httpError('request plugin instance not found', 404);
  await saveInstances(DB, next);
  return { id: String(id), deleted: true, instances: next };
}

export async function setInstanceEnabled(DB, id, enabled) {
  return replaceInstance(DB, id, { enabled: !!enabled }, { patch: true });
}

// ---------------------------------------------------------------------------
// Consumption-log shape (upstream logs.other.request_plugins)
// ---------------------------------------------------------------------------

export function requestPluginLogOther(steps, base = {}) {
  return {
    ...(isObj(base) ? base : {}),
    request_plugins: asArray(steps).map((step) => ({
      instance: String(step.instance || ''),
      plugin: String(step.plugin || ''),
      stage: String(step.stage || 'request'),
      action: String(step.action || 'continue'),
      ...(step.rejected ? { rejected: step.rejected } : {}),
    })),
  };
}

/**
 * Append a zero-cost request-plugin step record to the existing consumption
 * log stream. It deliberately uses db.addLog (the same insert as relay billing)
 * and type=2/quota=0/tokens=0: a plugin step never moves quota twice, so
 * dashboards and settlement see exactly one charge per relay.
 */
export async function recordRequestPluginConsumption(DB, {
  steps = [], user, request, model = '', channelId = 0, other = {}, startedAt, content = '',
} = {}) {
  if (!DB) return null;
  await addLog(DB, {
    user_id: Number(user?.id) || 0,
    token_id: null,
    token_name: '',
    model_name: String(model),
    type: 2,
    content: String(content).slice(0, 1000),
    quota: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    channel_id: Number(channelId) || 0,
    ...logExtraFields({ request, user, startedAt, other: requestPluginLogOther(steps, other) }),
  });
  return { type: 2, quota: 0, steps: asArray(steps).length };
}
