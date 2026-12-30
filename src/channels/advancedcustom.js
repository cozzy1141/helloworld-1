// channels/advancedcustom.js — GAP-008, declarative AdvancedCustom channel.
//
// Upstream new-api (relay/channel/advancedcustom/adaptor.go @185e1e5) resolves
// an `advanced_custom` route by incoming path + model, rewrites the upstream
// URL / auth from that route and delegates protocol conversion to Goja plugins
// (service.ConvertRequestByID). Workers cannot run Goja, so this adapter keeps
// the route-resolution semantics but replaces arbitrary JS with a bounded,
// declarative JSONPath template language. No `eval`, no WASM, no new runtime.
//
// Route shape (channel `settings`/`setting`/`other`, or `options.routes`):
//   {
//     incoming_path: '/v1/{model}:generateContent',
//     upstream_path: '/v1beta/models/{model}:generateContent',
//     models: ['re:^gemini-'],
//     auth: { type:'header'|'query'|'none', name:'x-api-key', value:'{api_key}' },
//     request_template: { contents: '$.messages', model: '{model}' },
//     headers_template: { 'x-upstream-model': '{model}' },
//     response_template: { choices: { $source: '$.candidates', $each: { ... } } },
//     rerank_template: { results: { $source: '$.data', $each: { ... } } }
//   }
//
// Template expressions are a strict subset of JSONPath (same syntax family as
// jsonpath-plus): `$.a.b`, `$['a']`, `$.a[0]`, `$.a[*]`, `$..name`, plus the
// `$source`/`$each` map directive. Script expressions, filters and arbitrary
// JavaScript are intentionally NOT supported (see the GAP-008 report).

import { estimateTextTokens } from '../rerank.js';

// Leaf constant here: channel_adapter.js imports this module, so importing
// channel_types.js/channels/common.js from here would create an ESM cycle.
export const CHANNEL_TYPE_ADVANCEDCUSTOM = 58;
export const ADVANCEDCUSTOM_AUTH_NONE = 'none';
export const ADVANCEDCUSTOM_AUTH_HEADER = 'header';
export const ADVANCEDCUSTOM_AUTH_QUERY = 'query';

const KIND_CHAT = 'chat';
const KIND_RERANK = 'rerank';
const DEFAULT_PATH = {
  [KIND_CHAT]: '/v1/chat/completions',
  [KIND_RERANK]: '/v1/rerank',
  embeddings: '/v1/embeddings',
  images: '/v1/images/generations',
  audio: '/v1/audio/transcriptions',
  responses: '/v1/responses',
};

// Edge budgets: a template must never be able to pin a Worker in an infinite
// walk or allocate an unbounded intermediate structure.
const MAX_PATH_CHARS = 512;
const MAX_TEMPLATE_NODES = 4096;
const MAX_TRAVERSAL_NODES = 20000;
const MAX_EACH_ITEMS = 1024;
const MISSING = Symbol('advancedcustom.missing');

function isObj(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function asArray(value) {
  return Array.isArray(value) ? value : [];
}
function trimBase(baseUrl) {
  return String(baseUrl || '').replace(/\/+$/, '');
}
function ruleError(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  e.code = 'advanced_custom_template';
  return e;
}

// ---------------------------------------------------------------------------
// Configuration resolution (GAP-025 settings < setting < other layering)
// ---------------------------------------------------------------------------

function channelAdvancedOptions(channel) {
  const out = {};
  if (!isObj(channel)) return out;
  for (const column of ['settings', 'setting', 'other']) {
    const raw = channel[column];
    let value = null;
    if (isObj(raw)) value = raw;
    else if (typeof raw === 'string' && raw.trim().startsWith('{')) {
      try { value = JSON.parse(raw); } catch { /* ignore malformed column */ }
    }
    if (isObj(value)) for (const [k, v] of Object.entries(value)) out[k] = v;
  }
  return out;
}

/**
 * Read the upstream `advanced_custom` object from a channel row. Accepts the
 * GAP-025 settings/setting/other layering and explicit `options` overrides
 * (`advanced_custom`, `routes` and activated `plugin_routes`).
 */
export function advancedCustomConfig(channel, options = {}) {
  const merged = { ...channelAdvancedOptions(channel), ...(isObj(options) ? options : {}) };
  const raw = isObj(merged.advanced_custom) ? merged.advanced_custom : merged;
  const routes = [
    ...asArray(raw.advanced_routes),
    ...asArray(raw.routes),
    ...asArray(merged.plugin_routes),
  ].filter(isObj);
  return { ...raw, routes };
}

// ---------------------------------------------------------------------------
// Route matching — upstream `dto.AdvancedCustomRoute` semantics
// ---------------------------------------------------------------------------

// Upstream matchAdvancedCustomRouteModelRule: exact string, or an explicit
// `re:`-prefixed regex. There is deliberately no implicit globbing.
export function matchAdvancedCustomRouteModelRule(rule, model) {
  const r = String(rule ?? '').trim();
  const m = String(model ?? '').trim();
  if (r.startsWith('re:')) {
    try { return new RegExp(r.slice(3)).test(m); } catch { return false; }
  }
  return r === m;
}

export function matchAdvancedCustomRouteModels(models, model) {
  const rules = asArray(models).map((x) => String(x).trim()).filter(Boolean);
  if (!rules.length) return true; // upstream: an empty models list accepts all
  return rules.some((rule) => matchAdvancedCustomRouteModelRule(rule, model));
}

// ---------------------------------------------------------------------------
// Q6: plugin_routes consumption (upstream pkg/jsplugin Route semantics)
// ---------------------------------------------------------------------------
//
// Upstream declares a plugin route as `{method, path, type, models}`
// (pkg/jsplugin/routing.go:26) and the host router consumes it by method+path
// (router/plugin-router.go:434), answering 405 with an empty body when the
// path is owned but the method differs (router/plugin_router_test.go:122).
// The Workers edition keeps the declarative route records, so this module is
// the single place that consumes them; the router-side registration and the
// plugin runtime itself stay out of scope (see the Q6 report).

export const PLUGIN_ROUTE_ERROR_TYPE = 'plugin_route_error';
export const PLUGIN_ROUTE_REQUEST_INVALID = 'plugin_request_invalid';

/** Upstream `jsplugin.Route.Path`; local bundles may also use `incoming_path`. */
export function routeIncomingPath(route) {
  if (!isObj(route)) return '';
  const value = route.incoming_path ?? route.path ?? '';
  return String(value).trim();
}

/** Upstream `jsplugin.Route.Method`: a single verb, case-insensitive. */
export function routeMethods(route) {
  if (!isObj(route)) return [];
  const declared = route.methods ?? route.method;
  const list = Array.isArray(declared) ? declared : [declared];
  return list.map((m) => String(m ?? '').trim().toUpperCase()).filter(Boolean);
}

/** A route with no declared method accepts every verb (advanced_custom legacy). */
export function matchAdvancedCustomRouteMethod(route, method) {
  const allowed = routeMethods(route);
  if (!allowed.length) return true;
  const verb = String(method ?? '').trim().toUpperCase();
  if (!verb) return true;
  return allowed.includes(verb);
}

/** Plugin-sourced records carry `plugin_key` (plugin_registry_gap008.js:81). */
export function isPluginSourcedRoute(route) {
  return !!(isObj(route) && route.plugin_key);
}

/**
 * Upstream `NormalizeRoutePath` + gin matching for the shapes a declarative
 * route can express: `:name` is exactly one non-empty segment and `*name` is a
 * trailing catch-all (pkg/jsplugin/routing.go:797-863). Returns null when the
 * pattern uses no params, so the legacy exact/{model}/glob rules still apply.
 */
function pathShapeSegments(pattern) {
  const segments = String(pattern || '').split('/');
  let shaped = false;
  const parsed = segments.map((segment) => {
    if (segment.startsWith(':') && segment.length > 1) { shaped = true; return { type: 'param' }; }
    if (segment.startsWith('*') && segment.length > 1) { shaped = true; return { type: 'rest' }; }
    return { type: 'literal', value: segment };
  });
  return shaped ? parsed : null;
}

function matchPathShape(segments, path) {
  const parts = String(path || '').split('/');
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment.type === 'rest') {
      // Trailing catch-all: needs at least one non-empty remainder segment.
      return parts.length > i && parts.slice(i).some((part) => part !== '');
    }
    if (i >= parts.length) return false;
    if (segment.type === 'param') {
      // A gin param never spans a separator and must not be empty, so a
      // trailing slash stays a miss (upstream: no redirect, plugin_router_test.go:145).
      if (!parts[i]) return false;
      continue;
    }
    if (segment.value !== parts[i]) return false;
  }
  return parts.length === segments.length;
}

export function matchAdvancedCustomIncomingPath(configured, requestPath) {
  const pattern = String(configured ?? '').trim();
  const path = String(requestPath ?? '').trim();
  if (!pattern) return false;
  if (pattern === path) return true;
  const shape = pathShapeSegments(pattern);
  if (shape && matchPathShape(shape, path)) return true;
  // Upstream's only path placeholder is {model}; globs are a local, explicit
  // extension used by declarative templates (e.g. `/v1/{model}:*`).
  const parts = pattern.split('{model}');
  if (parts.length === 2) {
    const [prefix, suffix] = parts;
    if (!path.startsWith(prefix)) return false;
    let model = '';
    if (path.endsWith(suffix)) model = path.slice(prefix.length, path.length - suffix.length);
    // Upstream maps :generateContent to :streamGenerateContent for streaming.
    else if (suffix === ':generateContent' && path.endsWith(':streamGenerateContent')) {
      model = path.slice(prefix.length, path.length - ':streamGenerateContent'.length);
    }
    return !!model && !model.includes('/');
  }
  if (pattern.includes(':generateContent')
    && pattern.replace(':generateContent', ':streamGenerateContent') === path) return true;
  if (pattern.includes('*')) {
    const escaped = pattern.split('*').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    try { return new RegExp(`^${escaped}$`).test(path); } catch { return false; }
  }
  return false;
}

function routeList(config) {
  return asArray(isObj(config) ? (config.routes || config.advanced_routes) : config);
}

function routePathOf(route) {
  return routeIncomingPath(route);
}

export function matchAdvancedCustomRoute(config, { path, model, kind, method } = {}) {
  const routes = routeList(config);
  const fallbackPath = DEFAULT_PATH[String(kind || KIND_CHAT)] || DEFAULT_PATH[KIND_CHAT];
  const requestPath = String(path ?? fallbackPath);
  return routes.find((route) => matchAdvancedCustomIncomingPath(routePathOf(route), requestPath)
    && matchAdvancedCustomRouteMethod(route, method)
    && matchAdvancedCustomRouteModels(route.models, model)) || null;
}

/**
 * Resolve one plugin route the way upstream's router does.
 *
 * Upstream semantics (185e1e5): the router owns plugin paths per method, so a
 * path owned by a route whose method does not match answers 405 with an empty
 * body (`router/plugin_router_test.go:122`); a route whose declared `models`
 * scope rejects the request answers 400 `plugin_request_invalid`
 * (`relay/channel/task/jsplugin/adaptor.go:229-232`). Only plugin-sourced
 * records get those faces: a channel's own advanced_custom routes keep the
 * lenient forwarding they have always had (registered deviation D4).
 *
 * Returns `{ face }` when the request must not be forwarded, `{ route }` on a
 * hit and `{ miss: true }` when no record owns the path.
 */
export function resolvePluginRoute(config, { path, model, method, kind } = {}) {
  const routes = routeList(config);
  const fallbackPath = DEFAULT_PATH[String(kind || KIND_CHAT)] || DEFAULT_PATH[KIND_CHAT];
  const requestPath = String(path ?? fallbackPath);
  const owned = routes.filter((route) => matchAdvancedCustomIncomingPath(routePathOf(route), requestPath));
  if (!owned.length) return { miss: true };
  const byMethod = owned.filter((route) => matchAdvancedCustomRouteMethod(route, method));
  if (!byMethod.length) {
    const allowed = [...new Set(owned.flatMap((route) => routeMethods(route)))].sort();
    return { face: pluginRouteErrorFace(405, { allowed }) };
  }
  const route = byMethod.find((candidate) => matchAdvancedCustomRouteModels(candidate.models, model));
  if (route) return { route };
  if (byMethod.some(isPluginSourcedRoute)) {
    return { face: pluginRouteErrorFace(400, { code: PLUGIN_ROUTE_REQUEST_INVALID }) };
  }
  return { miss: true };
}

/**
 * Upstream error faces, shared by every consumer of plugin routes.
 * 405 keeps an empty body (upstream `c.Status(405)`); 400 uses the plugin
 * request-invalid code; 500 is the panic/recovery envelope
 * (`router/plugin-router.go:402-430`).
 */
export function pluginRouteErrorFace(status, extra = {}) {
  const code = Number(status) || 500;
  if (code === 405) {
    const allowed = asArray(extra.allowed).map((m) => String(m).toUpperCase()).filter(Boolean).sort();
    return { status: 405, body: null, headers: allowed.length ? { allow: allowed.join(', ') } : {} };
  }
  if (code === 400) {
    const errorCode = extra.code || PLUGIN_ROUTE_REQUEST_INVALID;
    return {
      status: 400,
      body: { error: { message: 'plugin route rejected the requested model', type: 'invalid_request_error', code: errorCode } },
      headers: {},
    };
  }
  return {
    status: 500,
    body: { error: { message: 'internal plugin route error', type: PLUGIN_ROUTE_ERROR_TYPE } },
    headers: {},
  };
}

function routeFromOptions(options = {}) {
  if (isObj(options.route)) return options.route;
  const config = advancedCustomConfig(options?.channel || {}, options);
  const kind = String(options.kind || KIND_CHAT);
  const explicitPath = options.path || options.incoming_path || '';
  const path = explicitPath || DEFAULT_PATH[kind] || DEFAULT_PATH[KIND_CHAT];
  const matched = matchAdvancedCustomRoute(config, { path, model: options.model, kind, method: options.method })
    || matchAdvancedCustomRoute(config, { path: DEFAULT_PATH[kind], model: options.model, kind, method: options.method });
  if (matched) return matched;
  // With no client path available (e.g. prepareRequest called from a bound
  // channel adapter), fall back to the route whose model rule matches.
  if (!explicitPath) {
    return (config.routes || []).find((r) => matchAdvancedCustomRouteModels(r.models, options.model)) || {};
  }
  return {};
}

// ---------------------------------------------------------------------------
// Bounded JSONPath reader + declarative template evaluator
// ---------------------------------------------------------------------------

function tokenisePath(expression) {
  const expr = String(expression || '').trim();
  if (expr.length > MAX_PATH_CHARS) throw ruleError('JSONPath expression is too long');
  if (!expr.startsWith('$')) throw ruleError(`unsupported template path ${JSON.stringify(expr)}`);
  const tokens = [];
  let i = 1;
  while (i < expr.length) {
    if (expr.startsWith('..', i)) {
      const m = /^\.\.([A-Za-z_$][\w$]*|\*)/.exec(expr.slice(i));
      if (!m) throw ruleError(`unsupported recursive selector at ${i}`);
      tokens.push({ type: 'recursive', name: m[1] });
      i += m[0].length;
      continue;
    }
    if (expr[i] === '.') {
      const m = /^\.([A-Za-z_$][\w$]*|\*)/.exec(expr.slice(i));
      if (!m) throw ruleError(`unsupported selector at ${i}`);
      tokens.push({ type: 'member', name: m[1] });
      i += m[0].length;
      continue;
    }
    if (expr[i] === '[') {
      const close = expr.indexOf(']', i);
      if (close < 0) throw ruleError('unterminated bracket selector');
      const raw = expr.slice(i + 1, close).trim();
      if (raw === '*') tokens.push({ type: 'wildcard' });
      else if (/^\d+$/.test(raw)) tokens.push({ type: 'index', index: Number(raw) });
      else if (/^(['"])(.*)\1$/.test(raw)) tokens.push({ type: 'member', name: raw.slice(1, -1) });
      else throw ruleError(`unsupported bracket selector ${JSON.stringify(raw)}`);
      i = close + 1;
      continue;
    }
    throw ruleError(`unsupported character ${JSON.stringify(expr[i])} in path`);
  }
  return tokens;
}

/** Resolve a bounded JSONPath subset. Missing paths return `undefined`. */
export function readJsonPath(root, expression) {
  const tokens = tokenisePath(expression);
  let current = [root];
  let visited = 0;
  for (const token of tokens) {
    const next = [];
    for (const node of current) {
      if (++visited > MAX_TRAVERSAL_NODES) throw ruleError('JSONPath traversal budget exceeded');
      if (node === null || node === undefined) continue;
      if (token.type === 'recursive') {
        const walk = (value, depth) => {
          if (depth > 32 || visited++ > MAX_TRAVERSAL_NODES || value === null || typeof value !== 'object') return;
          if (token.name === '*') next.push(value);
          else if (Object.prototype.hasOwnProperty.call(value, token.name)) next.push(value[token.name]);
          if (Array.isArray(value)) for (const item of value) walk(item, depth + 1);
          else for (const item of Object.values(value)) walk(item, depth + 1);
        };
        walk(node, 0);
      } else if (token.type === 'wildcard') {
        if (Array.isArray(node)) next.push(...node);
        else if (isObj(node)) next.push(...Object.values(node));
      } else if (token.type === 'index') {
        if (Array.isArray(node) && node[token.index] !== undefined) next.push(node[token.index]);
      } else if (isObj(node) && Object.prototype.hasOwnProperty.call(node, token.name)) {
        next.push(node[token.name]);
      }
    }
    current = next;
  }
  if (current.length === 0) return undefined;
  return current.length === 1 ? current[0] : current;
}

function renderString(text, ctx, budget) {
  if (text.includes('{model}')) return text.replaceAll('{model}', String(ctx.vars.model ?? ''));
  if (text.includes('{api_key}')) return text.replaceAll('{api_key}', String(ctx.vars.apiKey ?? ''));
  if (text.includes('{upstream_model}')) {
    return text.replaceAll('{upstream_model}', String(ctx.vars.upstreamModel ?? ctx.vars.model ?? ''));
  }
  // {{ $.path }} and ${path} are both accepted; a bare `$...` string is a
  // typed JSONPath expression and is handled by renderTemplate below.
  const replaced = text.replace(/\{\{\s*(\$[^}]+?)\s*\}\}|\$\{([^}]+)\}/g, (_, a, b) => {
    const expr = a || b;
    const value = readJsonPath(ctx.root, expr.trim().startsWith('$') ? expr : `$.${expr}`);
    return value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  });
  void budget;
  return replaced;
}

function renderTemplate(template, ctx, budget = { nodes: 0 }) {
  if (++budget.nodes > MAX_TEMPLATE_NODES) throw ruleError('template node budget exceeded');
  if (template === null || template === undefined) return template;
  if (typeof template === 'string') {
    const text = template.trim();
    if (text.startsWith('$') && !text.includes('{{') && !text.includes('{model}')
      && !text.includes('{api_key}') && !text.includes('{upstream_model}')) {
      const value = readJsonPath(ctx.root, text);
      return value === undefined ? null : value;
    }
    return renderString(template, ctx, budget);
  }
  if (Array.isArray(template)) return template.map((v) => renderTemplate(v, ctx, budget));
  if (!isObj(template)) return template;

  if (Object.prototype.hasOwnProperty.call(template, '$const')) return template.$const;
  if (Object.prototype.hasOwnProperty.call(template, '$source')) {
    const source = readJsonPath(ctx.root, template.$source);
    const items = Array.isArray(source) ? source : [];
    const each = template.$each === undefined ? null : template.$each;
    return items.slice(0, MAX_EACH_ITEMS).map((item, index) => {
      const child = {
        root: item,
        vars: { ...ctx.vars, index, parent: ctx.root, item },
      };
      return each === null ? renderTemplate(item, child, budget) : renderTemplate(each, child, budget);
    });
  }
  if (Object.prototype.hasOwnProperty.call(template, '$first')) {
    const source = readJsonPath(ctx.root, template.$first);
    return Array.isArray(source) && source.length ? renderTemplate(source[0], ctx, budget) : null;
  }
  const out = {};
  for (const [key, value] of Object.entries(template)) {
    if (key.startsWith('$')) continue;
    const rendered = renderTemplate(value, ctx, budget);
    if (rendered !== MISSING && rendered !== undefined) out[key] = rendered;
  }
  return out;
}

/** Apply a declarative template to a payload; exported for plugins/dry-run. */
export function applyAdvancedCustomTemplate(template, input, vars = {}) {
  if (template === undefined || template === null) return input;
  return renderTemplate(template, {
    root: input === null || input === undefined ? {} : input,
    vars: { model: '', upstreamModel: '', apiKey: '', ...(isObj(vars) ? vars : {}) },
  });
}

// ---------------------------------------------------------------------------
// Request / response mapping
// ---------------------------------------------------------------------------

function templateVars(options, route) {
  return {
    model: String(options.model ?? ''),
    upstreamModel: String(options.upstreamModel ?? options.model ?? ''),
    apiKey: String(options.apiKey ?? ''),
    path: String(options.path ?? routePathOf(route)),
    ...(isObj(options.vars) ? options.vars : {}),
  };
}

function endpointForRoute(baseUrl, route, options) {
  const vars = templateVars(options, route);
  const raw = String(route.upstream_path || route.upstream_url || '').trim();
  const path = renderString(raw || (DEFAULT_PATH[String(options.kind || KIND_CHAT)] || DEFAULT_PATH[KIND_CHAT]),
    { root: isObj(options.body) ? options.body : {}, vars }, {});
  if (/^https?:\/\//i.test(path)) return path;
  if (path.startsWith('/') && !path.startsWith('//')) return `${trimBase(baseUrl)}${path}`;
  throw ruleError('advanced_custom upstream_path must be a full URL or a path starting with /');
}

function applyQueryAuth(url, route, options) {
  const auth = isObj(route.auth) ? route.auth : null;
  if (!auth || String(auth.type || '') !== ADVANCEDCUSTOM_AUTH_QUERY) return url;
  const key = String(auth.name || '').trim();
  if (!key) throw ruleError('query auth requires a name');
  const value = renderString(String(auth.value ?? '{api_key}'), {
    root: isObj(options.body) ? options.body : {}, vars: templateVars(options, route),
  }, {});
  const parsed = new URL(url);
  parsed.searchParams.set(key, value);
  return parsed.toString();
}

export function advancedCustomAuthHeaders(route, options = {}) {
  const headers = { 'content-type': 'application/json' };
  const auth = isObj(route?.auth) ? route.auth : null;
  const ctx = { root: isObj(options.body) ? options.body : {}, vars: templateVars(options, route) };
  if (auth && String(auth.type || ADVANCEDCUSTOM_AUTH_NONE) !== ADVANCEDCUSTOM_AUTH_NONE) {
    const value = renderString(String(auth.value ?? '{api_key}'), ctx, {});
    if (String(auth.type) === ADVANCEDCUSTOM_AUTH_HEADER) {
      const name = String(auth.name || '').trim();
      if (!name) throw ruleError('header auth requires a name');
      headers[name.toLowerCase()] = value;
    } else if (String(auth.type) !== ADVANCEDCUSTOM_AUTH_QUERY) {
      throw ruleError(`unsupported auth type ${JSON.stringify(auth.type)}`);
    }
  }
  const extra = isObj(route.headers_template) ? route.headers_template : {};
  for (const [name, valueTemplate] of Object.entries(extra)) {
    const rendered = applyAdvancedCustomTemplate(valueTemplate, options.body || {}, templateVars(options, route));
    if (rendered !== null && rendered !== undefined) headers[name.toLowerCase()] = String(rendered);
  }
  return headers;
}

export function mapAdvancedCustomRequest(body, options = {}) {
  const route = routeFromOptions(options);
  const vars = templateVars(options, route);
  const input = {
    ...(isObj(body) ? body : {}),
    model: String(options.model ?? body?.model ?? ''),
    upstream_model: vars.upstreamModel,
  };
  const template = route.request_template || route.body_template;
  if (!template) {
    const out = { ...input };
    if (options.model !== undefined) out.model = vars.upstreamModel;
    return out;
  }
  const mapped = applyAdvancedCustomTemplate(template, input, vars);
  return isObj(mapped) ? mapped : { model: vars.upstreamModel, value: mapped };
}

export function mapAdvancedCustomResponse(payload, options = {}) {
  const { model = '', kind = KIND_CHAT, ...ctx } = options;
  const route = routeFromOptions(options);
  if (kind === KIND_RERANK || (route.rerank_template && !route.response_template)) {
    const template = route.rerank_template || route.response_template;
    const results = template
      ? applyAdvancedCustomTemplate(template, payload, templateVars(options, route))
      : payload?.results;
    const mapped = isObj(results) ? results : { results: Array.isArray(results) ? results : [] };
    if (!Array.isArray(mapped.results)) mapped.results = [];
    const promptTokens = Number(mapped.usage?.prompt_tokens)
      || Number(payload?.usage?.prompt_tokens)
      || estimateTextTokens(JSON.stringify(options.body?.query || '') + JSON.stringify(options.body?.documents || []));
    mapped.usage = {
      prompt_tokens: promptTokens,
      completion_tokens: Number(mapped.usage?.completion_tokens) || 0,
      total_tokens: promptTokens + (Number(mapped.usage?.completion_tokens) || 0),
    };
    for (const item of mapped.results) {
      if (!isObj(item)) continue;
      if (item.index === undefined || item.index === null) item.index = 0;
      if (item.relevance_score === undefined) item.relevance_score = 0;
      item.index = Number(item.index);
      item.relevance_score = Number(item.relevance_score);
    }
    void model;
    void ctx;
    return mapped;
  }
  const template = route.response_template;
  if (!template) return payload;
  const mapped = applyAdvancedCustomTemplate(template, payload, templateVars(options, route));
  if (isObj(mapped?.usage) && mapped.usage.total_tokens === undefined) {
    const p = Number(mapped.usage.prompt_tokens) || 0;
    const c = Number(mapped.usage.completion_tokens) || 0;
    mapped.usage.total_tokens = p + c;
  }
  return mapped;
}

export function buildAdvancedCustomRequest(body, options = {}) {
  const route = routeFromOptions(options);
  const mapped = mapAdvancedCustomRequest(body, options);
  return { route, body: mapped, headers: advancedCustomAuthHeaders(route, options) };
}

/** GAP-007-style fetch-ready form; also used by the dry-run plugin hook. */
export async function prepareRequest(ctx = {}) {
  const route = routeFromOptions(ctx);
  const url = applyQueryAuth(endpointForRoute(ctx.baseUrl, route, ctx), route, ctx);
  return {
    url,
    // Q6: upstream forwards a plugin route with its own declared verb
    // (jsplugin.Route.Method); routes without one keep the POST default.
    method: (routeMethods(route)[0] || 'POST'),
    headers: advancedCustomAuthHeaders(route, ctx),
    body: mapAdvancedCustomRequest(ctx.body, { ...ctx, route }),
    meta: { adapter: 'advancedcustom', channel_type: CHANNEL_TYPE_ADVANCEDCUSTOM, route },
    route,
  };
}

export const ADVANCEDCUSTOM_ADAPTER = Object.freeze({
  id: 'advancedcustom',
  channelType: CHANNEL_TYPE_ADVANCEDCUSTOM,
  // The adapter boundary stays OpenAI-shaped; template mappings translate to
  // and from the provider's wire format inside this module.
  protocol: 'openai',
  kinds: [KIND_CHAT, KIND_RERANK, 'embeddings'],

  endpoint(baseUrl, options = {}) {
    return applyQueryAuth(endpointForRoute(baseUrl, routeFromOptions(options), options),
      routeFromOptions(options), options);
  },
  authHeaders(options = {}) {
    return advancedCustomAuthHeaders(routeFromOptions(options), options);
  },
  buildChatRequest(body, options = {}) {
    return mapAdvancedCustomRequest(body, options);
  },
  parseChatResponse(reply, options = {}) {
    return mapAdvancedCustomResponse(reply, options);
  },
  parseResponse(reply, options = {}) {
    return mapAdvancedCustomResponse(reply, options);
  },
  buildRerankRequest(body, options = {}) {
    return mapAdvancedCustomRequest(body, { ...options, kind: KIND_RERANK });
  },
  mapResponse(reply, options = {}) {
    return mapAdvancedCustomResponse(reply, options);
  },
  prepareRequest,
});
