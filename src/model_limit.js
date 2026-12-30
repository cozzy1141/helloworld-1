// newapi · token model-limit matching (upstream `TokenModelLimitAllows`).
//
// Upstream new-api gates every relayed request through
// `middleware.TokenModelLimitAllows(limit, model)` (see distributor.go), where
// `limit` is the token's comma-separated `model_limits` turned into a map by
// `Token.GetModelLimitsMap()`. Three names are accepted: the exact request
// name, `FormatMatchingModelName` (thinking-budget / gizmo wildcard folding),
// and `RoutingMatchModelName` (strip @ modifiers + legacy -thinking aliases,
// then wildcard-fold). Upstream compares all of them as literal map keys.
//
// The Cloudflare build previously used a raw, untrimmed
// `token.model_limits.split(',').includes(model)` at every protocol entry, so:
//   - a whitespace-padded config ("gpt-4o, gpt-4o-mini") silently never matched
//     the second model (403) even though the usage API reported it allowed —
//     an internal contradiction between query and enforcement;
//   - wildcard entries (e.g. "gemini-2.5-flash-thinking-*") never matched;
//   - modifier / legacy-alias variants (@thinking:on, -thinking) were rejected
//     even though upstream admits them.
//
// Note that the relay entry points still resolve the request model through an
// exact catalog/pricing lookup before this matcher runs, so modifier/alias
// variants only matter once such names are known models (configured pricing
// entries). Trimming and wildcard folding are the parts that bite today.
//
// This module is pure, side-effect-free and Worker-safe (no Node builtins,
// no I/O). Exact-name behaviour is byte-for-byte backward compatible: any name
// that the old `.includes()` admitted is still admitted, and a non-empty
// configuration that names no parsable model still denies everything.

// Split a comma-separated model_limits string into a de-duplicated, trimmed
// list. Upstream's GetModelLimits() only splits on commas (a padded entry never
// matches there either); trimming is the deliberate fix that makes enforcement
// agree with the usage API, which has always trimmed. Blank segments are dropped
// and non-string input yields an empty list.
export function parseModelLimits(value) {
  if (typeof value !== 'string' || value.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const part of value.split(',')) {
    const name = part.trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

// Recognised @ modifier keys. Upstream's ParseModelModifiers strips a trailing
// chain of any identifier-shaped `@key:value` segment, but exempts names on
// its thinking-suffix blacklist (e.g. `re:.*@sha256:.*`). We use a conservative
// allowlist instead: only these keys are stripped, so an opaque tail such as
// `opaque@sha256:deadbeef` is preserved verbatim and a bare-base whitelist
// cannot accidentally authorise it. Unknown keys fail closed (the request name
// is compared as-is), which is never more permissive than upstream.
const MODIFIER_KEYS = [
  'thinking', 'reasoning', 'reasoning_effort', 'effort',
  'temperature', 'top_p', 'top_k', 'max_tokens', 'service_tier',
];

// Strip trailing @key:value modifiers, keeping only recognised keys. Returns
// the bare base name. Applied repeatedly for chains like
// `qwen3-max@thinking:on@temperature:0.2` -> `qwen3-max`.
export function stripModifiers(name) {
  if (typeof name !== 'string') return name;
  let base = name;
  for (;;) {
    const at = base.lastIndexOf('@');
    if (at <= 0) break;
    const tail = base.slice(at + 1);
    const colon = tail.indexOf(':');
    if (colon <= 0) break;
    const key = tail.slice(0, colon).toLowerCase();
    if (!MODIFIER_KEYS.includes(key)) break;
    base = base.slice(0, at);
  }
  return base;
}

// Legacy aliases upstream folds via ParseLegacyModelSuffix when the thinking
// adapter is enabled: `claude-3-7-sonnet-thinking` -> `claude-3-7-sonnet`.
// Upstream only does this for positively matched claude-*/gemini-* families,
// so we keep other `-thinking` names verbatim instead of widening them.
export function stripLegacyThinkingAlias(name) {
  if (typeof name !== 'string') return name;
  if (!/^(claude-|gemini-)/i.test(name)) return name;
  if (!/-thinking$/i.test(name)) return name;
  return name.replace(/-thinking$/i, '');
}

// Thinking-budget wildcard folding from FormatMatchingModelName:
// `gemini-2.5-flash-thinking-8192` -> `gemini-2.5-flash-thinking-*` and
// `gpt-4o-gizmo-abc` -> `gpt-4o-gizmo-*`. Used to match wildcard whitelist
// entries the same way upstream does (see handleThinkingBudgetModel).
const THINKING_BUDGET_PREFIXES = ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-pro'];

export function formatMatchingName(name) {
  if (typeof name !== 'string') return name;
  for (const prefix of THINKING_BUDGET_PREFIXES) {
    if (name.startsWith(prefix) && name.includes('-thinking-')) {
      return `${prefix}-thinking-*`;
    }
  }
  if (name.startsWith('gpt-4-gizmo')) return 'gpt-4-gizmo-*';
  if (name.startsWith('gpt-4o-gizmo')) return 'gpt-4o-gizmo-*';
  return name;
}

// Decide whether a token whose `model_limits` is `limits` may use `model`.
// No configuration at all -> unrestricted (upstream: ModelLimitsEnabled off).
// A non-empty configuration is a restriction: if none of its entries survives
// parsing (e.g. ", " or "  "), every model is denied. Upstream does the same
// when ModelLimitsEnabled is set but GetModelLimitsMap() is empty, and the
// previous raw `split(',').includes()` check denied too — failing open here
// would silently turn a misconfigured allowlist into an unrestricted token.
//
// Entries are compared literally, exactly like upstream's map lookups: a `*`
// in an entry is not a glob. Entries such as `gpt-4o-gizmo-*` still match
// because `formatMatchingName` folds the request name to that literal.
// GAP-034: upstream only installs the allowlist into the relay context when
// tokens.model_limits_enabled is true (middleware/auth.go:696-700), and the
// distributor gates on that flag before consulting the map. This build used
// to ignore the flag entirely: a token whose limits were switched off still
// got every /v1 model denied because the raw `model_limits` string survived.
// Return the *effective* limits string so every existing gate can keep calling
// tokenModelAllowsModel() unchanged:
//   * flag off  -> ''     (unrestricted, even if a stale list is stored)
//   * flag on/empty -> ' ' (no parsable entry => deny every model, as upstream)
// A missing flag (virtual Playground token, pre-migration caller) keeps the
// legacy string so third-party callers are not silently widened.
export function effectiveModelLimits(token) {
  if (!token) return '';
  const limits = typeof token.model_limits === 'string' ? token.model_limits : '';
  if (token.model_limits_enabled === undefined || token.model_limits_enabled === null) return limits;
  if (!Number(token.model_limits_enabled)) return '';
  return limits.trim() === '' ? ' ' : limits;
}

// Convenience for unit tests / new call sites that hold the whole token row.
export function tokenModelAllowsModelForToken(token, model) {
  return tokenModelAllowsModel(effectiveModelLimits(token), model);
}

export function tokenModelAllowsModel(limits, model) {
  if (limits === null || limits === undefined || limits === '') return true;
  const entries = parseModelLimits(limits);
  if (entries.length === 0) return false;
  if (typeof model !== 'string' || model.length === 0) return false;

  const raw = model.trim();
  const base = stripModifiers(raw);
  const alias = stripLegacyThinkingAlias(base);
  const candidates = [];
  const push = (n) => { if (n && !candidates.includes(n)) candidates.push(n); };
  for (const name of [raw, base, alias]) {
    push(name);
    push(formatMatchingName(name));
  }

  return candidates.some((c) => entries.includes(c));
}
