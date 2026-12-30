// newapi · billing expressions (GAP-037)
//
// Ports the Go engine in pkg/billingexpr + service/tiered_settle.go without
// eval(): expressions are parsed into an AST by the vendored jsep parser
// (MIT, src/vendor/jsep.js) and executed by the interpreter below. The
// expression is the whole price — variables p/c/len/cr/cc/cc1h/cc12h/img/
// img_cr/img_o/ai/ao/image_count, tier()/fixed() plus the request probe
// helpers. Upstream semantics that matter for settlement:
//
//   - token coefficients are real $/1M tokens prices; a fixed() leaf returns
//     amount * 1e6 so the v1 quota conversion (output / 1e6 * QuotaPerUnit)
//     keeps working;
//   - ternaries shaped `<probe> ? <literal> : 1` are instrumented with an
//     internal trace call, so consume logs can list every request rule;
//   - fixed pricing must form a single tier(name, fixed(amount)) leaf in a
//     conditional tree; token and fixed charges cannot be combined;
//   - u() (task usage) expressions are rejected by model-level smoke tests.
//
// Deliberate divergences from Go, documented in the iteration report:
//   - jsep understands JSON-style escapes but not \uXXXX escapes;
//   - numeric results are float64 as in Go, but truthiness in &&/||/ternary
//     follows JS rather than failing on non-bool subexpressions;
//   - a failed settlement evaluates to an error for the caller to decide
//     (the relay falls back to the legacy ratio path instead of refunding).

import jsep from './vendor/jsep.js';
import { sha256Hex } from './sha256.js';

export const DEFAULT_EXPR_VERSION = 1;
export const MAX_EXPR_LENGTH = 16384;
export const MAX_AST_DEPTH = 200;
export const MAX_IMAGE_N = 128;
export const MAX_QUOTA = 2147483647;
export const MIN_QUOTA = -2147483648;
export const CLAUDE_CACHE_CREATION_1H_MULTIPLIER = 6 / 3.75;
export const OPENAI_CACHE_CREATION_12H_MULTIPLIER = 2;

export const BILLING_UNIT_TOKEN = 'token';
export const BILLING_UNIT_REQUEST = 'request';

const TRACE_FN = '_trace';
const TRACE_INT_FN = '_trace_int';
const TRACE_FUNCTIONS = new Set([TRACE_FN, TRACE_INT_FN]);

const TOKEN_VARS = new Set([
  'p', 'c', 'len', 'cr', 'cc', 'cc1h', 'cc12h',
  'img', 'img_cr', 'img_o', 'ai', 'ao', 'image_count',
]);

const CHAT_QUANTITY_VARS = [
  'p', 'c', 'len', 'cr', 'cc', 'cc1h', 'cc12h',
  'img', 'img_cr', 'img_o', 'ai', 'ao', 'image_count',
];

const REQUEST_PROBES = new Set(['param', 'header', 'hour', 'minute', 'weekday', 'month', 'day']);

const FUNCTIONS = new Set([
  'tier', 'fixed', 'param', 'header', 'has', 'u',
  'hour', 'minute', 'weekday', 'month', 'day',
  'max', 'min', 'abs', 'ceil', 'floor',
]);

const isPlainObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

// ---------- versions / hashing ----------

export function parseExprVersion(expression) {
  if (typeof expression === 'string' && expression.startsWith('v1:')) {
    return { version: 1, body: expression.slice(3) };
  }
  return { version: DEFAULT_EXPR_VERSION, body: typeof expression === 'string' ? expression : '' };
}

export function exprHashString(expression) {
  return sha256Hex(String(expression ?? ''));
}

// ---------- AST helpers ----------

function literalNumber(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'number' && Number.isFinite(node.value)) {
    return node.value;
  }
  if (node.type === 'UnaryExpression' && (node.operator === '-' || node.operator === '+')) {
    const value = literalNumber(node.argument);
    if (value === null) return null;
    return node.operator === '-' ? -value : value;
  }
  return null;
}

// jsep strips unknown escapes such as `\.` from the literal value but keeps
// the raw source. Billing paths use gjson's escaped-dot syntax, so callers
// read the raw form and keep the backslash.
function rawStringLiteral(node) {
  if (!(node?.type === 'Literal' && typeof node.value === 'string')) return null;
  const raw = node.raw;
  if (typeof raw !== 'string' || raw.length < 2) return null;
  const quote = raw[0];
  if (quote !== '"' && quote !== "'") return null;
  let out = '';
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[++i];
    switch (next) {
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case 'v': out += '\x0B'; break;
      case '\\': out += '\\'; break;
      case '"': out += '"'; break;
      case "'": out += "'"; break;
      default: out += `\\${next}`; break;
    }
  }
  return out;
}

function astString(node) {
  if (!node) return '';
  switch (node.type) {
    case 'Literal':
      if (node.value === null || node.value === undefined) return 'nil';
      if (typeof node.value === 'string') return rawStringLiteral(node) !== null ? node.raw : JSON.stringify(node.value);
      if (typeof node.value === 'boolean') return node.value ? 'true' : 'false';
      return String(node.value);
    case 'Identifier':
      return node.name;
    case 'MemberExpression':
      return node.computed
        ? `${astString(node.object)}[${astString(node.property)}]`
        : `${astString(node.object)}.${node.property?.name ?? ''}`;
    case 'CallExpression':
      return `${astString(node.callee)}(${(node.arguments || []).map((arg) => astString(arg)).join(', ')})`;
    case 'UnaryExpression':
      return `${node.operator}${astString(node.argument)}`;
    case 'BinaryExpression': {
      const wrap = (child) => (child && (child.type === 'BinaryExpression' || child.type === 'ConditionalExpression')
        ? `(${astString(child)})` : astString(child));
      return `${wrap(node.left)} ${node.operator} ${wrap(node.right)}`;
    }
    case 'ConditionalExpression':
      return `${astString(node.test)} ? ${astString(node.consequent)} : ${astString(node.alternate)}`;
    case 'ArrayExpression':
      return `[${(node.elements || []).map((item) => astString(item)).join(', ')}]`;
    default:
      return '';
  }
}

function walkAst(node, visit, parent = null, depth = 0) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  if (depth > MAX_AST_DEPTH) throw new Error('expression is nested too deeply');
  visit(node, parent);
  switch (node.type) {
    case 'CallExpression':
      walkAst(node.callee, visit, node, depth + 1);
      for (const arg of node.arguments || []) walkAst(arg, visit, node, depth + 1);
      break;
    case 'MemberExpression':
      walkAst(node.object, visit, node, depth + 1);
      walkAst(node.property, visit, node, depth + 1);
      break;
    case 'UnaryExpression':
      walkAst(node.argument, visit, node, depth + 1);
      break;
    case 'BinaryExpression':
      walkAst(node.left, visit, node, depth + 1);
      walkAst(node.right, visit, node, depth + 1);
      break;
    case 'ConditionalExpression':
      walkAst(node.test, visit, node, depth + 1);
      walkAst(node.consequent, visit, node, depth + 1);
      walkAst(node.alternate, visit, node, depth + 1);
      break;
    case 'ArrayExpression':
      for (const item of node.elements || []) walkAst(item, visit, node, depth + 1);
      break;
    case 'Compound':
      for (const item of node.body || []) walkAst(item, visit, node, depth + 1);
      break;
    default:
      break;
  }
}

function findIdentifier(node, predicate) {
  let found = null;
  walkAst(node, (part) => {
    if (!found && part.type === 'Identifier' && predicate(part.name)) found = part.name;
  });
  return found;
}

function containsPricingMarker(node) {
  return findIdentifier(node, (name) => name === 'tier' || name === 'fixed') !== null;
}

function usesRequestProbe(node) {
  return findIdentifier(node, (name) => REQUEST_PROBES.has(name)) !== null;
}

function isRequestPriceMultiplier(node) {
  if (!node) return false;
  if (node.type === 'Identifier' && node.name === 'image_count') return true;
  if (node.type !== 'ConditionalExpression') return false;
  if (!usesRequestProbe(node.test) || containsPricingMarker(node.test)) return false;
  const multiplier = literalNumber(node.consequent);
  const fallback = literalNumber(node.alternate);
  return multiplier !== null && fallback !== null && fallback === 1
    && multiplier >= 0 && Number.isFinite(multiplier);
}

// Mirrors pkg/billingexpr/fixed.go validateFixedPricingTree. The original AST
// is validated (including branches short-circuiting would skip) before the
// request-rule instrumentation rewrites ternaries.
export function validateFixedPricingTree(node) {
  switch (node?.type) {
    case 'ConditionalExpression': {
      if (containsPricingMarker(node.test)) break;
      validateFixedPricingTree(node.consequent);
      validateFixedPricingTree(node.alternate);
      return;
    }
    case 'BinaryExpression': {
      if (node.operator !== '*') break;
      if (isRequestPriceMultiplier(node.right)) {
        validateFixedPricingTree(node.left);
        return;
      }
      if (isRequestPriceMultiplier(node.left)) {
        validateFixedPricingTree(node.right);
        return;
      }
      break;
    }
    case 'CallExpression': {
      const callee = node.callee;
      if (!(callee?.type === 'Identifier' && callee.name === 'tier')
        || (node.arguments || []).length !== 2
        || containsPricingMarker(node.arguments[0])) break;
      const price = node.arguments[1];
      if (price?.type === 'CallExpression'
        && price.callee?.type === 'Identifier'
        && price.callee.name === 'fixed'
        && (price.arguments || []).length === 1) {
        const amount = literalNumber(price.arguments[0]);
        if (amount !== null && amount >= 0 && Number.isFinite(amount * 1_000_000)) return;
        throw new Error('expr compile error: fixed price must be a finite, non-negative numeric literal with a finite v1 value');
      }
      if (!containsPricingMarker(price)) return;
      break;
    }
    default:
      break;
  }
  throw new Error('expr compile error: fixed pricing requires tier(name, fixed(amount)) leaves, conditional tiers and request multipliers; token and fixed charges cannot be combined in one leaf');
}

function validateIdentifiers(node) {
  walkAst(node, (part, parent) => {
    if (part.type !== 'Identifier') return;
    const isCallee = parent?.type === 'CallExpression' && parent.callee === part;
    if (isCallee) {
      if (TRACE_FUNCTIONS.has(part.name)) return;
      if (!FUNCTIONS.has(part.name)) {
        throw new Error(`expr compile error: unknown function "${part.name}"`);
      }
      return;
    }
    if (part.name === 'nil' || TOKEN_VARS.has(part.name)) return;
    throw new Error(`expr compile error: unknown identifier "${part.name}"`);
  });
}

// Rewrites `<probe> ? <number> : 1` into `_trace(index, <probe>, <number>)`,
// preserving the numeric result while recording which rules matched.
function instrumentRequestRules(node, rules, depth = 0) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
  if (depth > MAX_AST_DEPTH) throw new Error('expression is nested too deeply');

  if (node.type === 'ConditionalExpression') {
    const multiplier = literalNumber(node.consequent);
    const fallback = literalNumber(node.alternate);
    if (usesRequestProbe(node.test) && multiplier !== null && fallback !== null && fallback === 1) {
      const index = rules.length;
      rules.push({ cond: astString(node.test), multiplier });
      return {
        type: 'CallExpression',
        callee: { type: 'Identifier', name: TRACE_FN },
        arguments: [
          { type: 'Literal', value: index, raw: String(index) },
          node.test,
          { type: 'Literal', value: multiplier, raw: String(multiplier) },
        ],
      };
    }
    return { ...node, test: instrumentRequestRules(node.test, rules, depth + 1), consequent: instrumentRequestRules(node.consequent, rules, depth + 1), alternate: instrumentRequestRules(node.alternate, rules, depth + 1) };
  }

  switch (node.type) {
    case 'CallExpression':
      return { ...node, arguments: (node.arguments || []).map((arg) => instrumentRequestRules(arg, rules, depth + 1)) };
    case 'MemberExpression':
      return { ...node, object: instrumentRequestRules(node.object, rules, depth + 1), property: node.computed ? instrumentRequestRules(node.property, rules, depth + 1) : node.property };
    case 'UnaryExpression':
      return { ...node, argument: instrumentRequestRules(node.argument, rules, depth + 1) };
    case 'BinaryExpression':
      return { ...node, left: instrumentRequestRules(node.left, rules, depth + 1), right: instrumentRequestRules(node.right, rules, depth + 1) };
    case 'ArrayExpression':
      return { ...node, elements: (node.elements || []).map((item) => instrumentRequestRules(item, rules, depth + 1)) };
    case 'Compound':
      return { ...node, body: (node.body || []).map((item) => instrumentRequestRules(item, rules, depth + 1)) };
    default:
      return node;
  }
}

function collectUsedVars(node) {
  const vars = new Set();
  walkAst(node, (part) => {
    if (part.type === 'Identifier' && !TRACE_FUNCTIONS.has(part.name)) vars.add(part.name);
  });
  return vars;
}

function collectUsageKeys(node) {
  const keys = new Set();
  walkAst(node, (part) => {
    if (part.type !== 'CallExpression') return;
    if (!(part.callee?.type === 'Identifier' && part.callee.name === 'u')) return;
    if ((part.arguments || []).length !== 1) return;
    const arg = part.arguments[0];
    if (arg?.type === 'Literal' && typeof arg.value === 'string') keys.add(arg.value.trim());
  });
  return keys;
}

// ---------- compile cache ----------

const COMPILE_CACHE = new Map();
const COMPILE_CACHE_LIMIT = 256;

export function compileBillingExpr(expression) {
  if (typeof expression !== 'string') throw new Error('expression must be a string');
  if (expression.length > MAX_EXPR_LENGTH) throw new Error(`expression exceeds ${MAX_EXPR_LENGTH} characters`);
  const cached = COMPILE_CACHE.get(expression);
  if (cached) return cached;

  const { version, body } = parseExprVersion(expression);
  if (!body.trim()) throw new Error('expr compile error: expression is empty');

  let ast;
  try {
    ast = jsep(body);
  } catch (e) {
    throw new Error(`expr compile error: ${e.message}`);
  }
  if (!ast) throw new Error('expr compile error: empty expression');
  if (ast.type === 'Compound') throw new Error('expr compile error: multiple expressions are not supported');

  const reserved = findIdentifier(ast, (name) => TRACE_FUNCTIONS.has(name));
  if (reserved) {
    throw new Error(`expr compile error: identifier "${reserved}" is reserved for internal use`);
  }

  const fixedPricing = findIdentifier(ast, (name) => name === 'fixed') !== null;
  if (fixedPricing) validateFixedPricingTree(ast);
  validateIdentifiers(ast);

  const rules = [];
  const instrumented = instrumentRequestRules(ast, rules);
  const entry = {
    expression,
    version,
    body,
    ast: instrumented,
    requestRules: rules,
    usedVars: collectUsedVars(instrumented),
    usedUsageKeys: collectUsageKeys(instrumented),
    fixedPricing,
    hash: exprHashString(expression),
  };
  if (COMPILE_CACHE.size >= COMPILE_CACHE_LIMIT) COMPILE_CACHE.clear();
  COMPILE_CACHE.set(expression, entry);
  return entry;
}

export function invalidateExprCache() {
  COMPILE_CACHE.clear();
}

export function usedVars(expression) {
  try {
    return compileBillingExpr(expression).usedVars;
  } catch {
    return null;
  }
}

export function usedUsageKeys(expression) {
  try {
    return compileBillingExpr(expression).usedUsageKeys;
  } catch {
    return null;
  }
}

export function usesFixedPricing(expression) {
  try {
    return compileBillingExpr(expression).fixedPricing;
  } catch {
    return false;
  }
}

export function usesChatQuantities(expression) {
  const vars = usedVars(expression);
  return !!vars && CHAT_QUANTITY_VARS.some((name) => vars.has(name));
}

// ---------- request helpers ----------

function normalizeHeaders(headers) {
  const out = {};
  if (!headers) return out;
  const entries = headers instanceof Map ? headers.entries() : Object.entries(headers);
  for (const [key, value] of entries) {
    const name = String(key ?? '').trim().toLowerCase();
    const text = typeof value === 'string' ? value : (value == null ? '' : String(value));
    if (!name || !text.trim()) continue;
    out[name] = text.trim();
  }
  return out;
}

function parseBody(body) {
  if (body == null) return null;
  if (typeof body === 'string') {
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  }
  if (body instanceof Uint8Array) {
    try {
      return JSON.parse(new TextDecoder().decode(body));
    } catch {
      return null;
    }
  }
  return body;
}

function splitEscapedPath(path) {
  const segments = [];
  let current = '';
  for (let i = 0; i < path.length; i++) {
    const ch = path[i];
    if (ch === '\\' && i + 1 < path.length) {
      current += path[++i];
    } else if (ch === '.') {
      segments.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  segments.push(current);
  return segments;
}

// gjson-compatible subset: dot path, array index, `#` for array length (or
// key count of an object), and `\.` escaped dots. Unknown paths return null
// like a missing gjson result; modifiers are unsupported.
export function resolveBodyPath(body, path) {
  const source = parseBody(body);
  const trimmed = String(path ?? '').trim();
  if (source == null || !trimmed) return null;
  let current = source;
  for (const rawSegment of splitEscapedPath(trimmed)) {
    const segment = rawSegment.trim();
    if (!segment) return null;
    if (segment === '#') {
      if (Array.isArray(current)) return current.length;
      if (isPlainObject(current)) return Object.keys(current).length;
      return null;
    }
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return null;
      current = current[Number(segment)];
      continue;
    }
    if (!isPlainObject(current)) return null;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return null;
    current = current[segment];
  }
  return current == null ? null : current;
}

function goSprint(value) {
  if (value === null || value === undefined) return '<nil>';
  if (Array.isArray(value)) return `[${value.map((item) => goSprint(item)).join(' ')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `map[${keys.map((key) => `${key}:${goSprint(value[key])}`).join(' ')}]`;
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

const TIME_FORMATTERS = new Map();
const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function utcFormatter() {
  let formatter = TIME_FORMATTERS.get('UTC');
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC', hourCycle: 'h23', weekday: 'short',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    TIME_FORMATTERS.set('UTC', formatter);
  }
  return formatter;
}

function timeParts(tz) {
  const name = String(tz ?? '').trim();
  const key = name || 'UTC';
  let formatter = TIME_FORMATTERS.get(key);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: key, hourCycle: 'h23', weekday: 'short',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      });
    } catch {
      formatter = utcFormatter();
    }
    TIME_FORMATTERS.set(key, formatter);
  }
  const parts = {};
  for (const part of formatter.formatToParts(new Date())) parts[part.type] = part.value;
  return {
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: WEEKDAYS[parts.weekday] ?? 0,
    month: Number(parts.month),
    day: Number(parts.day),
  };
}

function exprEquals(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a === null || a === undefined) && (b === null || b === undefined);
  }
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  return a === b;
}

function mapValue(value, path) {
  if (value == null) return null;
  let current = value;
  for (const segment of String(path ?? '').trim().split('.')) {
    if (segment === '') return null;
    if (current == null) return null;
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return null;
      current = current[Number(segment)];
    } else if (isPlainObject(current)) {
      current = current[segment];
    } else {
      return null;
    }
  }
  return current === undefined ? null : current;
}

// ---------- interpreter ----------

function evaluate(node, env) {
  if (!node) throw new Error('invalid expression node');
  switch (node.type) {
    case 'Literal':
      return node.value;
    case 'Identifier':
      if (node.name === 'nil') return null;
      if (!Object.prototype.hasOwnProperty.call(env.vars, node.name)) {
        throw new Error(`expr run error: unknown identifier "${node.name}"`);
      }
      return env.vars[node.name];
    case 'ArrayExpression':
      return (node.elements || []).map((item) => evaluate(item, env));
    case 'MemberExpression': {
      const object = evaluate(node.object, env);
      const property = node.computed ? evaluate(node.property, env) : node.property?.name;
      return mapValue(object, property);
    }
    case 'UnaryExpression': {
      const value = evaluate(node.argument, env);
      switch (node.operator) {
        case '-': return -Number(value);
        case '+': return Number(value);
        case '!': return !value;
        case '~': return ~Number(value);
        default: throw new Error(`expr run error: unsupported unary operator ${node.operator}`);
      }
    }
    case 'BinaryExpression':
      return evaluateBinary(node, env);
    case 'ConditionalExpression':
      return evaluate(node.test, env) ? evaluate(node.consequent, env) : evaluate(node.alternate, env);
    case 'CallExpression':
      return evaluateCall(node, env);
    case 'Compound': {
      let result = null;
      for (const item of node.body || []) result = evaluate(item, env);
      return result;
    }
    default:
      throw new Error(`expr run error: unsupported node ${node.type}`);
  }
}

function evaluateBinary(node, env) {
  const op = node.operator;
  if (op === '&&') {
    const left = evaluate(node.left, env);
    return left ? evaluate(node.right, env) : left;
  }
  if (op === '||') {
    const left = evaluate(node.left, env);
    return left || evaluate(node.right, env);
  }
  if (op === '??') {
    const left = evaluate(node.left, env);
    return left === null || left === undefined ? evaluate(node.right, env) : left;
  }
  const left = evaluate(node.left, env);
  const right = evaluate(node.right, env);
  switch (op) {
    case '==': return exprEquals(left, right);
    case '!=': return !exprEquals(left, right);
    case '===': return left === right;
    case '!==': return left !== right;
    case '<': return left < right;
    case '>': return left > right;
    case '<=': return left <= right;
    case '>=': return left >= right;
    case '+':
      if (typeof left === 'string' || typeof right === 'string') return String(left) + String(right);
      return Number(left) + Number(right);
    case '-': return Number(left) - Number(right);
    case '*': return Number(left) * Number(right);
    case '/': return Number(left) / Number(right);
    case '%': return Number(left) % Number(right);
    case '**': return Number(left) ** Number(right);
    case '<<': return Number(left) << Number(right);
    case '>>': return Number(left) >> Number(right);
    case '>>>': return Number(left) >>> Number(right);
    case '&': return Number(left) & Number(right);
    case '|': return Number(left) | Number(right);
    case '^': return Number(left) ^ Number(right);
    default:
      throw new Error(`expr run error: unsupported operator ${op}`);
  }
}

function requireArray(value) {
  if (!Array.isArray(value)) throw new Error('expr run error: function argument must be an array');
  return value;
}

function evaluateCall(node, env) {
  if (node.callee?.type !== 'Identifier') throw new Error('expr run error: unsupported call target');
  const name = node.callee.name;
  const args = (node.arguments || []).map((arg) => evaluate(arg, env));
  switch (name) {
    case 'tier':
      env.trace.matchedTier = String(args[0] ?? '');
      env.trace.cost = Number(args[1]) || 0;
      return Number(args[1]);
    case 'fixed':
      env.trace.billingUnit = BILLING_UNIT_REQUEST;
      env.trace.fixedPrice = Number(args[0]);
      return Number(args[0]) * 1_000_000;
    case TRACE_FN:
    case TRACE_INT_FN: {
      const index = Number(args[0]);
      if (Number.isInteger(index) && index >= 0 && index < env.trace.requestRules.length && args[1]) {
        env.trace.requestRules[index].matched = true;
      }
      return args[1] ? Number(args[2]) : 1;
    }
    case 'param': {
      const raw = rawStringLiteral(node.arguments?.[0]);
      return resolveBodyPath(env.request.body, raw !== null ? raw : String(args[0] ?? ''));
    }
    case 'header':
      return env.headers[String(args[0] ?? '').trim().toLowerCase()] ?? '';
    case 'u':
      return env.request.usage ? mapValue(env.request.usage, String(args[0] ?? '').trim()) : null;
    case 'has': {
      const source = args[0];
      const needle = args[1];
      if (source === null || source === undefined || needle === null || needle === undefined || String(needle) === '') return false;
      return goSprint(source).includes(String(needle));
    }
    case 'hour': return timeParts(args[0]).hour;
    case 'minute': return timeParts(args[0]).minute;
    case 'weekday': return timeParts(args[0]).weekday;
    case 'month': return timeParts(args[0]).month;
    case 'day': return timeParts(args[0]).day;
    case 'max': return Math.max(...args.map(Number));
    case 'min': return Math.min(...args.map(Number));
    case 'abs': return Math.abs(Number(args[0]));
    case 'ceil': return Math.ceil(Number(args[0]));
    case 'floor': return Math.floor(Number(args[0]));
    default:
      throw new Error(`expr run error: unknown function "${name}"`);
  }
}

function runCompiled(entry, params = {}, request = {}) {
  const trace = {
    imageCount: undefined,
    billingUnit: BILLING_UNIT_TOKEN,
    fixedPrice: undefined,
    matchedTier: '',
    requestRules: entry.requestRules.map((rule) => ({ cond: rule.cond, multiplier: rule.multiplier, matched: false })),
    cost: 0,
  };

  let imageCount = 1;
  if (entry.usedVars.has('image_count')) {
    if (request.imageCount !== undefined && request.imageCount !== null) {
      imageCount = Number(request.imageCount);
    }
    if (!Number.isInteger(imageCount) || imageCount < 1 || imageCount > MAX_IMAGE_N) {
      throw new Error(`image_count must be between 1 and ${MAX_IMAGE_N}`);
    }
    trace.imageCount = imageCount;
  }

  const vars = {
    p: Number(params.p) || 0,
    c: Number(params.c) || 0,
    len: Number(params.len) || 0,
    cr: Number(params.cr) || 0,
    cc: Number(params.cc) || 0,
    cc1h: Number(params.cc1h) || 0,
    cc12h: Number(params.cc12h) || 0,
    img: Number(params.img) || 0,
    img_cr: Number(params.imgCr) || 0,
    img_o: Number(params.imgO) || 0,
    ai: Number(params.ai) || 0,
    ao: Number(params.ao) || 0,
    image_count: imageCount,
  };

  const cost = evaluate(entry.ast, {
    vars,
    headers: normalizeHeaders(request.headers),
    request: {
      body: request.body ?? null,
      usage: request.usage ?? null,
    },
    trace,
  });
  if (typeof cost !== 'number') {
    throw new Error(`expr result is ${typeof cost}, want number`);
  }
  trace.cost = cost;
  return { cost, trace };
}

export function runBillingExpr(expression, params = {}, request = {}) {
  return runCompiled(compileBillingExpr(expression), params, request);
}

// ---------- task/model smoke tests ----------

const SMOKE_VECTORS = [
  { p: 0, c: 0, len: 0 },
  { p: 1000, c: 1000, len: 1000 },
  { p: 100000, c: 100000, len: 100000 },
  { p: 1000000, c: 1000000, len: 1000000 },
  { p: 300, c: 100, len: 1000, cr: 100, img: 400, imgCr: 200 },
  { p: 800, c: 50, len: 1000, ai: 200, ao: 50 },
  { len: MAX_QUOTA, imgCr: MAX_QUOTA },
];

function smokeRequests() {
  return [
    {},
    {
      headers: { 'anthropic-beta': 'fast-mode-2026-02-01' },
      body: { service_tier: 'fast', stream_options: { include_usage: true }, messages: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21] },
    },
  ];
}

// Mirrors setting/billing_setting/smokeTestExpr for model-level prices: u()
// keys are rejected (no task schema), then every vector must stay finite and
// non-negative under both probe environments.
export function smokeTestExpr(expression) {
  const entry = compileBillingExpr(expression);
  if (entry.usedUsageKeys.size > 0) {
    const keys = [...entry.usedUsageKeys].sort();
    throw new Error(`expression references usage keys ${JSON.stringify(keys)} but the model has no task plugin usage schema`);
  }
  for (const vector of SMOKE_VECTORS) {
    for (const request of smokeRequests()) {
      const { cost } = runCompiled(entry, vector, request);
      if (!Number.isFinite(cost) || cost < 0) {
        throw new Error(`vector {p=${vector.p ?? 0}, c=${vector.c ?? 0}}: result must be finite and non-negative, got ${cost}`);
      }
    }
  }
  return true;
}

// ---------- quota conversion / rounding ----------

export function quotaRoundChecked(value) {
  const original = Number(value);
  let rounded;
  if (Number.isNaN(original)) {
    return { quota: 0, clamp: { op: 'QuotaRound', kind: 'nan', original, clamped: 0 } };
  }
  if (!Number.isFinite(original)) {
    const clamped = original > 0 ? MAX_QUOTA : MIN_QUOTA;
    return { quota: clamped, clamp: { op: 'QuotaRound', kind: original > 0 ? 'overflow' : 'underflow', original, clamped } };
  }
  rounded = original < 0 ? -Math.round(-original) : Math.round(original);
  if (rounded > MAX_QUOTA) {
    return { quota: MAX_QUOTA, clamp: { op: 'QuotaRound', kind: 'overflow', original, clamped: MAX_QUOTA } };
  }
  if (rounded < MIN_QUOTA) {
    return { quota: MIN_QUOTA, clamp: { op: 'QuotaRound', kind: 'underflow', original, clamped: MIN_QUOTA } };
  }
  return { quota: rounded, clamp: null };
}

export function quotaRound(value) {
  return quotaRoundChecked(value).quota;
}

export function quotaRoundStrict(value) {
  const { quota, clamp } = quotaRoundChecked(value);
  if (clamp) {
    throw new Error(`quota conversion (${clamp.op}) ${clamp.kind}: original=${clamp.original}, clamped=${clamp.clamped}`);
  }
  return quota;
}

// v1: coefficients are $/1M tokens; task usage expressions already return USD.
export function quotaConversion(exprOutput, snapshot) {
  const quotaPerUnit = Number(snapshot.quotaPerUnit ?? snapshot.quota_per_unit ?? 500000);
  const task = !!(snapshot.taskUsageBilling ?? snapshot.task_usage_billing);
  if (task) return exprOutput * quotaPerUnit;
  return (exprOutput / 1_000_000) * quotaPerUnit;
}

export function computeTieredQuota(snapshot, params = {}, request = {}) {
  const exprString = snapshot.exprString ?? snapshot.expr_string ?? '';
  const task = !!(snapshot.taskUsageBilling ?? snapshot.task_usage_billing);
  const entry = compileBillingExpr(exprString);
  if (task && entry.fixedPricing) {
    throw new Error('fixed pricing is not supported for task usage expressions');
  }
  const { cost, trace } = runCompiled(entry, params, request);
  const quotaBeforeGroup = quotaConversion(cost, snapshot);
  const groupRatio = Number(snapshot.groupRatio ?? snapshot.group_ratio ?? 0);
  const { quota: afterGroup, clamp } = quotaRoundChecked(quotaBeforeGroup * groupRatio);
  const estimatedTier = snapshot.estimatedTier ?? snapshot.estimated_tier ?? '';
  const exprVersion = Number(snapshot.exprVersion ?? snapshot.expr_version ?? entry.version);

  const result = {
    imageCount: trace.imageCount,
    billingUnit: trace.billingUnit,
    fixedPrice: trace.fixedPrice,
    actualQuotaBeforeGroup: quotaBeforeGroup,
    actualQuotaAfterGroup: afterGroup,
    matchedTier: trace.matchedTier,
    requestRules: trace.requestRules,
    crossedTier: trace.matchedTier !== estimatedTier,
    clamp,
    exprVersion,
  };
  if (trace.billingUnit === BILLING_UNIT_TOKEN && entry.usedVars.has('img_cr')) {
    result.billingTokens = { ...params };
  }
  return result;
}

// ---------- usage normalization (service/tiered_settle.go) ----------

function toCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

// Upstream 5f8525d83c reads Claude's reasoning split from
// output_tokens_details.thinking_tokens and clamps it into output_tokens
// (relaykit/dto/claude.go:687-700). Mirror that as an *alias read*: when the
// canonical completion_tokens_details.reasoning_tokens is absent but the
// Claude spelling is present, expose the same number under the canonical key,
// clamped to the completion total so these tokens can never be counted
// twice (they are already part of output_tokens). A present reasoning_tokens
// always wins (canonical key over alias) and the two are never summed. When
// neither field is present the detail object is returned untouched, so usage
// without the alias keeps byte-identical behaviour.
function completionDetailWithReasoningAlias(usage, completion) {
  const explicit = completion.reasoning_tokens;
  if (explicit !== undefined && explicit !== null) return completion;
  const thinking = isPlainObject(usage.output_tokens_details)
    ? usage.output_tokens_details.thinking_tokens : undefined;
  if (thinking === undefined || thinking === null) return completion;
  const completionTokens = toCount(usage.completion_tokens ?? usage.output_tokens);
  return { ...completion, reasoning_tokens: Math.min(toCount(thinking), completionTokens) };
}

function detailObjects(usage) {
  const prompt = isPlainObject(usage.prompt_tokens_details) ? usage.prompt_tokens_details
    : (isPlainObject(usage.input_tokens_details) ? usage.input_tokens_details : {});
  const completion = isPlainObject(usage.completion_tokens_details) ? usage.completion_tokens_details
    : (isPlainObject(usage.output_tokens_details) ? usage.output_tokens_details : {});
  return { prompt, completion: completionDetailWithReasoningAlias(usage, completion) };
}

// Canonical detail view with the upstream thinking_tokens alias applied.
// Exported so usage readers share one definition of
// completion_tokens_details.reasoning_tokens (never mutates the caller's usage).
export function usageDetailObjects(usage) {
  return detailObjects(isPlainObject(usage) ? usage : {});
}

export function extractTieredUsage(usage, isClaudeUsageSemantic) {
  const u = isPlainObject(usage) ? usage : {};
  const { prompt: promptDetails, completion: completionDetails } = detailObjects(u);
  const prompt = toCount(u.prompt_tokens ?? u.input_tokens);
  const completion = toCount(u.completion_tokens ?? u.output_tokens);

  if (isClaudeUsageSemantic) {
    const cached = toCount(u.cache_read_input_tokens ?? promptDetails.cached_tokens);
    // CacheCreationTokensTotal takes the largest reported alias so the same
    // writes are never counted twice, then falls back to the TTL split.
    const total = Math.max(
      toCount(u.cache_creation_input_tokens ?? u.cache_creation_tokens),
      toCount(promptDetails.cache_write_tokens),
      toCount(promptDetails.cached_creation_tokens),
      toCount(promptDetails.cache_creation_input_tokens),
    );
    const split5m = toCount(u.claude_cache_creation_5_m_tokens
      ?? u.cache_creation?.ephemeral_5m_input_tokens);
    const split1h = toCount(u.claude_cache_creation_1_h_tokens
      ?? u.cache_creation?.ephemeral_1h_input_tokens);
    return {
      prompt, completion, cached,
      cacheCreation: total || split5m + split1h,
      cacheCreation5m: split5m, cacheCreation1h: split1h,
      cacheWrite12h: 0, image: 0, imageCacheRead: null, audio: 0, imageOut: 0, audioOut: 0,
      promptIncludesCached: false,
      // Informational only: reasoning tokens are already part of `completion`,
      // so the alias read never adds a priced dimension.
      reasoning: toCount(completionDetails.reasoning_tokens),
    };
  }

  const cached = toCount(promptDetails.cached_tokens ?? u.cached_tokens);
  const cacheCreation = Math.max(
    toCount(promptDetails.cache_write_tokens),
    toCount(promptDetails.cached_creation_tokens),
    toCount(promptDetails.cache_creation_input_tokens ?? u.cache_creation_input_tokens),
  );
  const writeDetails = promptDetails.cache_write_tokens_details;
  const cacheWrite12h = writeDetails && isPlainObject(writeDetails)
    ? Math.min(toCount(writeDetails.ttl_12h_tokens), cacheCreation)
    : 0;
  const cachedDetails = promptDetails.cached_tokens_details;
  return {
    prompt, completion, cached,
    cacheCreation, cacheCreation5m: 0, cacheCreation1h: 0, cacheWrite12h,
    image: toCount(promptDetails.image_tokens),
    imageCacheRead: cachedDetails && isPlainObject(cachedDetails) ? cachedDetails : null,
    audio: toCount(promptDetails.audio_tokens),
    imageOut: toCount(completionDetails.image_tokens),
    audioOut: toCount(completionDetails.audio_tokens),
    promptIncludesCached: true,
    // Informational only (see the Claude branch above).
    reasoning: toCount(completionDetails.reasoning_tokens),
  };
}

// Builds the normalized token dimensions exactly as BuildTieredTokenParams:
// p/c mean "tokens the expression does not price separately"; len always
// stays the full input context length.
export function buildTieredTokenParams(usage, isClaudeUsageSemantic, used = new Set()) {
  const u = extractTieredUsage(usage, isClaudeUsageSemantic);
  let p = u.prompt;
  let c = u.completion;
  let cr = u.cached;
  let cc = u.cacheCreation;
  let cc1h = 0;
  let cc12h = 0;
  let img = u.image;
  let imgCR = 0;
  const ai = u.audio;
  const imgO = u.imageOut;
  const ao = u.audioOut;

  if (isClaudeUsageSemantic) {
    const remainder = Math.max(0, cc - u.cacheCreation5m - u.cacheCreation1h);
    cc = u.cacheCreation5m + remainder;
    cc1h = u.cacheCreation1h;
  }

  if (used.has('img_cr') && !isClaudeUsageSemantic && isPlainObject(u.imageCacheRead)
    && u.imageCacheRead.image_tokens !== undefined && u.imageCacheRead.image_tokens !== null) {
    const cachedImage = Number(u.imageCacheRead.image_tokens);
    const cachedTotal = u.cached;
    const image = u.image;
    let valid = Number.isInteger(cachedImage) && cachedImage >= 0
      && cachedTotal >= cachedImage && image >= cachedImage
      && cachedTotal <= u.prompt && image <= u.prompt - (cachedTotal - cachedImage);
    if (valid) {
      let remaining = cachedTotal - cachedImage;
      for (const field of [u.imageCacheRead.text_tokens, u.imageCacheRead.audio_tokens]) {
        if (field === undefined || field === null) continue;
        const count = Number(field);
        if (!Number.isInteger(count) || count < 0 || count > remaining) {
          valid = false;
          break;
        }
        remaining -= count;
      }
    }
    if (valid) {
      imgCR = cachedImage;
      cr -= imgCR;
      img -= imgCR;
    }
  }

  let inputLen = p;
  if (isClaudeUsageSemantic) inputLen = p + cr + cc + cc1h;

  if (isClaudeUsageSemantic) {
    if (!used.has('cr')) p += cr;
    if (!used.has('cc1h')) {
      cc += cc1h * CLAUDE_CACHE_CREATION_1H_MULTIPLIER;
      cc1h = 0;
    }
    if (!used.has('cc')) {
      p += cc;
      cc = 0;
    }
  } else {
    if (used.has('cr')) p -= cr;
    cc12h = u.cacheWrite12h;
    cc -= cc12h;
    let ccTokens = cc;
    if (used.has('cc12h')) {
      p -= cc12h;
    } else {
      ccTokens += cc12h;
      cc += cc12h * OPENAI_CACHE_CREATION_12H_MULTIPLIER;
      cc12h = 0;
    }
    if (used.has('cc')) {
      p -= ccTokens;
    } else {
      p += cc - ccTokens;
      cc = 0;
    }
    if (used.has('cc1h')) p -= cc1h;
    if (used.has('img')) p -= img;
    if (used.has('img_cr')) p -= imgCR;
    if (used.has('ai')) p -= ai;
    if (used.has('img_o')) c -= imgO;
    if (used.has('ao')) c -= ao;
  }

  p = Math.max(0, p);
  c = Math.max(0, c);

  return {
    p, c, len: inputLen,
    cr, cc, cc1h, cc12h,
    img, imgCr: imgCR, imgO,
    ai, ao,
  };
}

// Convenience used by model_pricing.computeQuota: compile once to read the
// expression's variables, normalize the usage, run settlement.
export function settleTieredUsage({
  exprString,
  usage,
  semantic = 'openai',
  groupRatio = 1,
  quotaPerUnit = 500000,
  taskUsageBilling = false,
  estimatedTier = '',
  request = {},
}) {
  const entry = compileBillingExpr(exprString);
  const isClaude = semantic === 'anthropic';
  const params = buildTieredTokenParams(usage, isClaude, entry.usedVars);
  const snapshot = {
    exprString,
    groupRatio,
    quotaPerUnit,
    taskUsageBilling,
    estimatedTier,
    exprVersion: entry.version,
  };
  const result = computeTieredQuota(snapshot, params, { ...request, usage: request.usage ?? null });
  return { quota: result.actualQuotaAfterGroup, params, result, usedVars: entry.usedVars };
}