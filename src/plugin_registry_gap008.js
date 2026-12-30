// plugin_registry_gap008.js — GAP-008 task-plugin management (first batch).
//
// Upstream stores Goja JavaScript bundles in `task_plugins` and executes them
// via pkg/jsplugin. Workers cannot run Goja, so this first batch persists
// *declarative* plugin bundles (JSON route/template definitions) in a D1 table
// and exposes the list / get / activate / status / dry-run subset of
// /api/plugin/task/*, GET /api/task_plugin_options and a read-only preview of
// /api/request_plugin/instances. Uploading JS, icons, versions, marketplace
// sources and instance writes are intentionally out of scope.
//
// The built-in factory layer reuses the already-implemented task plugins
// (src/tasks/plugins.js, veo.js, image_plugin.js, video/video.js) instead of
// inventing a second catalogue.

import { getTaskPlugin as builtinTaskPlugin } from './tasks/plugins.js';
import { VEO_TASK_PLUGIN } from './tasks/veo.js';
import { IMAGE_TASK_PLUGIN } from './tasks/image_plugin.js';
import { applyAdvancedCustomTemplate } from './channels/advancedcustom.js';
// Gap report row #35: the six built-in request-transform plugins live next to
// the task plugins in the same factory layer, so `/api/plugin/task`,
// `/api/task_plugin_options`, request_plugin instance validation and dry-run
// all see them without a second catalogue.
import {
  BUILTIN_REQUEST_PLUGINS, getRequestPlugin, isRequestPlugin,
} from './request_plugins/index.js';

export const PLUGIN_TABLE = 'task_plugins';

export const PLUGIN_SCHEMA_SQL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS ${PLUGIN_TABLE} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plugin_key TEXT NOT NULL,
    version TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    active INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_task_plugins_key ON ${PLUGIN_TABLE}(plugin_key)`,
]);

const FACTORY = [VEO_TASK_PLUGIN, IMAGE_TASK_PLUGIN, builtinTaskPlugin('openai_video')].filter(Boolean);
const FACTORY_META = new Map([
  [VEO_TASK_PLUGIN.key, { name: 'Google Veo', description: 'Gemini Veo video generation', models: Array.isArray(VEO_TASK_PLUGIN.models) ? [...VEO_TASK_PLUGIN.models] : [], kind: 'task' }],
  [IMAGE_TASK_PLUGIN.key, { name: 'OpenAI Image', description: 'Images API generation and edits', models: [], kind: 'task' }],
  ['openai_video', { name: 'OpenAI Video', description: 'Sora video generation', models: [], kind: 'task' }],
  ...BUILTIN_REQUEST_PLUGINS.map((p) => [p.key, {
    name: p.label || p.name, description: p.description, models: [], kind: 'request',
  }]),
]);
const FACTORY_REQUEST_PLUGINS = new Set(BUILTIN_REQUEST_PLUGINS.map((p) => p.key));
const FACTORY_ALL = [...FACTORY, ...BUILTIN_REQUEST_PLUGINS];

function nowSec() { return Math.floor(Date.now() / 1000); }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function asArray(v) { return Array.isArray(v) ? v : []; }
function httpError(message, status = 404, code = null) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  return e;
}

export async function ensurePluginSchema(DB) {
  if (!DB || typeof DB.batch !== 'function') return;
  await DB.batch(PLUGIN_SCHEMA_SQL.map((sql) => DB.prepare(sql)));
}

/**
 * Parse a stored plugin bundle. JavaScript sources are rejected: no evaluator
 * exists in Workers and silently ignoring them would hide a broken plugin.
 */
export function parsePluginSource(source) {
  let raw = source;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { routes: [], templates: {}, raw: {} };
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      throw httpError('JavaScript plugin sources are not supported; use declarative JSON', 400);
    }
    try { raw = JSON.parse(trimmed); } catch (e) {
      throw httpError(`invalid plugin source JSON: ${e.message}`, 400);
    }
  }
  const obj = isObj(raw) ? raw : {};
  const routes = [...asArray(obj.advanced_routes), ...asArray(obj.routes)].filter(isObj);
  return { ...obj, routes, templates: isObj(obj.templates) ? obj.templates : {}, raw: obj };
}

function pluginRoutesFromRow(row) {
  if (!row || !row.active || !row.enabled) return [];
  let parsed;
  try { parsed = parsePluginSource(row.source); } catch { return []; }
  return parsed.routes.map((route) => ({
    ...route,
    // Observability only; JSONPath templates never read this field.
    plugin_key: row.plugin_key,
  }));
}

// --- D1 access ----------------------------------------------------------------

export function pluginIconUrl(key, version = '', hasIcon = false) {
  const q = version ? `?version=${encodeURIComponent(String(version))}` : '';
  return `/api/plugin/task/${encodeURIComponent(String(key))}/icon${q}${hasIcon ? '' : '&default=1'}`;
}

export async function pluginRows(DB, key = '', version = '') {
  if (!DB) return [];
  let sql = `SELECT * FROM ${PLUGIN_TABLE}`;
  const args = [];
  if (key) { sql += ' WHERE plugin_key = ?'; args.push(String(key)); }
  if (version) { sql += `${key ? ' AND' : ' WHERE'} version = ?`; args.push(String(version)); }
  sql += ' ORDER BY id DESC';
  const r = await DB.prepare(sql).bind(...args).all();
  return r.results || [];
}

export async function pluginRow(DB, key, version = '') {
  const rows = await pluginRows(DB, String(key || ''), String(version || ''));
  return rows[0] || null;
}

function factoryView(key) {
  const meta = FACTORY_META.get(key) || { name: key, description: '', models: [] };
  const request = FACTORY_REQUEST_PLUGINS.has(key) ? getRequestPlugin(key) : null;
  return {
    key,
    name: meta.name,
    description: meta.description,
    version: 'builtin',
    source: 'factory',
    layer: 'factory',
    kind: request ? 'request' : 'task',
    stage: request ? request.stage : 'task',
    // Request plugins transform the parsed request; they never own a task
    // protocol route, so `task` stays false for them (instance validation
    // accepts either flag).
    task: !request,
    transform: !!request,
    config_schema: request?.config_schema ? { ...request.config_schema } : {},
    active: true,
    enabled: true,
    hasIcon: false,
    icon: pluginIconUrl(key, 'builtin', false),
    runtime_status: 'registered',
    models: meta.models,
    routes: [],
    source_hash: '',
    remark: '',
  };
}

function rowView(row) {
  let routes = [];
  let name = row.name || row.plugin_key;
  let description = row.description || '';
  let configSchema = {};
  let invalid = false;
  try {
    const parsed = parsePluginSource(row.source);
    routes = parsed.routes;
    const manifest = isObj(parsed.manifest) ? parsed.manifest : parsed;
    configSchema = isObj(manifest.config_schema) ? manifest.config_schema : {};
    name = row.name || parsed.name || row.plugin_key;
    description = row.description || parsed.description || '';
  } catch { invalid = true; }
  const built = FACTORY_META.has(row.plugin_key) ? factoryView(row.plugin_key) : null;
  return {
    key: row.plugin_key,
    name,
    description,
    version: row.version || '',
    source: built ? 'override_over_factory' : 'override',
    layer: 'override',
    active: !!row.active,
    enabled: !!row.enabled,
    hasIcon: !!row.icon_data,
    icon: pluginIconUrl(row.plugin_key, row.version, !!row.icon_data),
    runtime_status: invalid ? 'compile_failed' : row.enabled ? (row.active ? 'registered' : 'not_registered') : 'disabled',
    models: built ? built.models : [],
    routes,
    config_schema: configSchema,
    // An override row on a factory key keeps the factory's capability flags:
    // a declarative override must not be able to hide a built-in request
    // plugin's transform (instances would silently stop validating).
    kind: built?.kind || 'task',
    stage: built?.stage || 'task',
    task: routes.length > 0 || Object.keys(configSchema).length > 0 || built?.task === true,
    transform: routes.some((r) => r.response_template || r.rerank_template) || built?.transform === true,
    source_hash: String(row.source_hash || row.source || ''),
    remark: String(row.remark || ''),
  };
}

export async function listTaskPlugins(DB) {
  const factory = new Set(FACTORY_ALL.map((p) => p.key));
  const items = new Map();
  for (const row of await pluginRows(DB)) {
    const view = rowView(row);
    // One view per key: the newest stored version wins, mirroring upstream's
    // override > factory layering.
    if (!items.has(view.key)) items.set(view.key, view);
  }
  for (const key of factory) if (!items.has(key)) items.set(key, factoryView(key));
  return [...items.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export async function getTaskPlugin(DB, key, version = '') {
  const name = String(key || '').trim();
  if (!name) throw httpError('plugin key is required');
  const row = await pluginRow(DB, name, String(version || ''));
  if (row) return rowView(row);
  if (FACTORY_META.has(name)) return factoryView(name);
  throw httpError('task plugin not found');
}

export async function activateTaskPlugin(DB, key, body = {}) {
  const name = String(key || '').trim();
  if (!name) throw httpError('plugin key is required');
  const rows = await pluginRows(DB, name);
  const version = String(body?.version ?? '');
  const target = version ? rows.find((r) => String(r.version) === version) : rows[0];
  if (!target) throw httpError('plugin version not found; upload is deferred to a later batch');
  // Validate before flipping the active flag: a broken bundle must not poison
  // the relay's route snapshot.
  parsePluginSource(target.source);
  if (!DB) throw httpError('D1 binding is required', 503);
  await DB.prepare(`UPDATE ${PLUGIN_TABLE} SET active = 0, updated_at = ? WHERE plugin_key = ?`)
    .bind(nowSec(), name).run();
  await DB.prepare(`UPDATE ${PLUGIN_TABLE} SET active = 1, enabled = 1, updated_at = ? WHERE id = ?`)
    .bind(nowSec(), target.id).run();
  await refreshEnabledPluginRoutes(DB);
  const view = await getTaskPlugin(DB, name, String(target.version));
  return { ...view, activated: true };
}

export async function setTaskPluginStatus(DB, key, body = {}) {
  const name = String(key || '').trim();
  if (!name) throw httpError('plugin key is required');
  if (typeof body?.enabled !== 'boolean') throw httpError('enabled is required', 400);
  if (!DB) throw httpError('D1 binding is required', 503);
  const row = await pluginRow(DB, name);
  const ts = nowSec();
  if (row) {
    await DB.prepare(`UPDATE ${PLUGIN_TABLE} SET enabled = ?, updated_at = ? WHERE id = ?`)
      .bind(body.enabled ? 1 : 0, ts, row.id).run();
  } else {
    // A factory plugin has no source row; store a small override that flips
    // the factory layer's enabled bit without changing its implementation.
    await DB.prepare(
      `INSERT INTO ${PLUGIN_TABLE} (plugin_key, version, name, source, enabled, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
    ).bind(name, 'builtin', name, '{}', body.enabled ? 1 : 0, ts, ts).run();
  }
  await refreshEnabledPluginRoutes(DB);
  const updated = await getTaskPlugin(DB, name);
  return { ...updated, cascade: !!body.cascade, force: !!body.force };
}

export async function pluginRuntimeStatus(DB) {
  const plugins = await listTaskPlugins(DB);
  const errors = {};
  for (const p of plugins) {
    if (p.runtime_status === 'disabled' || p.runtime_status === 'compile_failed') {
      errors[p.key] = p.runtime_status;
    }
  }
  return {
    registered: plugins.filter((p) => p.enabled && p.active).map((p) => p.key),
    disabled: plugins.filter((p) => !p.enabled).map((p) => p.key),
    errors,
    generation: 'declarative-json-v1',
    last_rebuild: nowSec(),
  };
}

export async function taskPluginOptions(DB) {
  return (await listTaskPlugins(DB)).filter((p) => p.enabled).map((p) => ({
    key: p.key,
    name: p.name,
    description: p.description,
    icon: null,
    hasIcon: false,
    baseUrl: '',
    sortPriority: 0,
    website: '',
    models: p.models || [],
    channelTypes: [],
    task: p.task !== false,
    provider: false,
    transform: !!p.transform,
    configSchema: p.config_schema || {},
    login: false,
    refresh: false,
    relayPaths: [],
    channelConfig: {},
  }));
}

/**
 * Routes from active + enabled declarative plugin bundles, for
 * advancedCustomConfig(). A D1 error never blocks a relay: the last good
 * snapshot is kept by refreshEnabledPluginRoutes().
 */
export async function enabledPluginRoutes(DB) {
  const out = [];
  for (const row of await pluginRows(DB)) {
    for (const route of pluginRoutesFromRow(row)) out.push(route);
  }
  return out;
}

let cachedEnabledPluginRoutes = [];
export function getCachedEnabledPluginRoutes() {
  return cachedEnabledPluginRoutes;
}
export async function refreshEnabledPluginRoutes(DB) {
  cachedEnabledPluginRoutes = await enabledPluginRoutes(DB);
  return cachedEnabledPluginRoutes;
}

/**
 * Dry-run a plugin hook without contacting the upstream. Upstream executes a
 * Goja member; the Workers edition applies the declarative template once to
 * `args[0]` (or `body.input`) and reports the mapped result.
 */
export async function dryRunTaskPlugin(DB, key, body = {}) {
  // Gap report row #35: the six built-in request-transform plugins dry-run
  // their real (pure) transform, not a declarative template. The caller passes
  // the same view a relay handler builds: `args[0]` is the request body and
  // `config` is the instance config that would be saved.
  const builtinRequest = getRequestPlugin(key);
  if (builtinRequest) {
    const input = asArray(body?.args).length ? body.args[0] : (body?.input ?? {});
    const requestCtx = {
      body: isObj(input) ? input : {},
      model: String(body?.model || (isObj(input) ? input.model : '') || ''),
      group: String(body?.group || ''),
      path: String(body?.path || ''),
    };
    const config = isObj(body?.config) ? body.config : {};
    const out = builtinRequest.apply(requestCtx, config) || {};
    return {
      key: builtinRequest.key,
      hook: String(body?.hook || body?.member || 'dry_run'),
      member: String(body?.member || ''),
      kind: 'request',
      stage: builtinRequest.stage,
      route: null,
      template_applied: false,
      transform_applied: true,
      action: String(out.action || 'continue'),
      changed: !!out.changed,
      ...(out.notes ? { notes: out.notes } : {}),
      ...(out.rejected ? { rejected: out.rejected } : {}),
      capabilities: { ...builtinRequest.capabilities },
      result: out.body === undefined ? requestCtx.body : out.body,
    };
  }
  const plugin = await getTaskPlugin(DB, key, body?.version || '');
  const hook = String(body?.hook || body?.member || 'dry_run');
  const args = asArray(body?.args);
  const input = args.length ? args[0] : (body?.input ?? {});
  const vars = {
    model: String(body?.model || ''),
    upstreamModel: String(body?.upstream_model || body?.model || ''),
    apiKey: '',
  };
  let source = {};
  if (plugin.layer === 'override') {
    const row = await pluginRow(DB, plugin.key, body?.version || '');
    if (row) source = parsePluginSource(row.source);
  }
  const routes = asArray(source.routes);
  const route = routes.find((r) => String(r.incoming_path || '') === String(body?.path || '')) || routes[0] || {};
  const templates = source.templates || {};
  const isResponse = /response|rerank|parse/i.test(hook);
  const template = isResponse
    ? (route.rerank_template || route.response_template || templates.response)
    : (route.request_template || route.body_template || templates.request);
  const mapped = template
    ? applyAdvancedCustomTemplate(template, input, { ...vars, route, body: input })
    : input;
  return {
    key: plugin.key,
    hook,
    member: String(body?.member || ''),
    route: route.incoming_path || null,
    template_applied: !!template,
    result: mapped,
  };
}
