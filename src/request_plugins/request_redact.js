// request-redact — upstream `plugins/tasks/request-redact`
//
// Replace sensitive values in prompt text before the request leaves the edge,
// so a leaked token or a customer's phone number is not forwarded upstream (and
// not written into upstream logs). Purely local: no lookup service, no network.
//
// Configuration:
//   presets        string[]  subset of ['email','phone_cn','id_card_cn','ipv4',
//                            'bearer','api_key']; default ['email','phone_cn','api_key']
//   patterns       array     [{ name?, regex, flags?, replacement? }] extra rules
//   replacement    string    default '[REDACTED]'
//   keep_prefix    number    keep this many leading chars of each match (0)
//   max_per_text   number    cap replacements per text slot (default 100)
//
// A malformed `regex` is ignored (documented, counted in notes.invalid_patterns)
// instead of throwing: a plugin config error must never turn into a 500 on the
// relay path.

import { asArrayOf, mapTexts } from './shared.js';

const DEFAULT_REPLACEMENT = '[REDACTED]';

const PRESETS = Object.freeze({
  email: { name: 'email', regex: '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}', flags: 'g' },
  phone_cn: { name: 'phone_cn', regex: '(?<!\\d)1[3-9]\\d{9}(?!\\d)', flags: 'g' },
  id_card_cn: { name: 'id_card_cn', regex: '(?<!\\d)\\d{17}[\\dXx](?!\\d)', flags: 'g' },
  ipv4: { name: 'ipv4', regex: '(?<!\\d)(?:\\d{1,3}\\.){3}\\d{1,3}(?!\\d)', flags: 'g' },
  bearer: { name: 'bearer', regex: '\\bBearer\\s+[A-Za-z0-9._~+/=-]{8,}', flags: 'gi' },
  api_key: { name: 'api_key', regex: '\\b(?:sk|ak|pk|rk)[-_][A-Za-z0-9]{12,}', flags: 'g' },
});

export const REDACT_PRESETS = Object.freeze(Object.keys(PRESETS));

function compile(rule, fallbackName) {
  const regex = String(rule?.regex ?? '');
  if (!regex) return null;
  try {
    return {
      name: String(rule?.name || fallbackName || 'custom'),
      re: new RegExp(regex, String(rule?.flags || 'g').replace(/[^gimsuy]/g, '') || 'g'),
      replacement: rule?.replacement === undefined ? null : String(rule.replacement),
    };
  } catch {
    return { name: String(rule?.name || fallbackName || 'custom'), invalid: true };
  }
}

export const REQUEST_REDACT_PLUGIN = Object.freeze({
  key: 'request-redact',
  name: 'Request Redact',
  label: '敏感信息脱敏',
  description: '在转发前脱敏提示文本中的邮箱/手机号/身份证/密钥/IP',
  stage: 'request',
  transform: true,
  kind: 'request',
  config_schema: {
    // Array-valued: the enum is per item, so validateInstanceConfig cannot
    // check it (its enum rule compares the whole value). Unknown preset names
    // are reported in notes.invalid_patterns instead of throwing.
    presets: { type: 'array', default: ['email', 'phone_cn', 'api_key'] },
    patterns: { type: 'array', default: [] },
    replacement: { type: 'string', default: DEFAULT_REPLACEMENT },
    keep_prefix: { type: 'number', default: 0 },
    max_per_text: { type: 'number', default: 100 },
  },
  capabilities: { reject: false, rewrite_body: true, network: false },
  apply(ctx = {}, config = {}) {
    const body = ctx.body || {};
    const replacement = String(config.replacement ?? DEFAULT_REPLACEMENT);
    const keep = Math.max(0, Number(config.keep_prefix) || 0);
    const maxPerText = Number.isFinite(Number(config.max_per_text)) ? Math.max(1, Number(config.max_per_text)) : 100;

    const rules = [];
    const invalid = [];
    for (const name of asArrayOf(config.presets ?? ['email', 'phone_cn', 'api_key'])) {
      const preset = PRESETS[name];
      if (preset) rules.push(compile(preset, name));
      else invalid.push(`preset:${name}`);
    }
    (Array.isArray(config.patterns) ? config.patterns : []).forEach((rule, i) => {
      const compiled = compile(rule, `pattern[${i}]`);
      if (compiled?.invalid) invalid.push(compiled.name);
      else if (compiled) rules.push(compiled);
    });

    const active = rules.filter((r) => r && !r.invalid);
    if (!active.length) {
      return { body, action: 'continue', notes: invalid.length ? { invalid_patterns: invalid } : undefined };
    }

    const hits = {};
    const out = mapTexts(body, (text) => {
      let next = text;
      for (const rule of active) {
        let count = 0;
        next = next.replace(rule.re, (match) => {
          if (count >= maxPerText) return match;
          count++;
          const tail = keep > 0 && match.length > keep
            ? `${match.slice(0, keep)}${'*'.repeat(Math.min(4, match.length - keep))}`
            : '';
          return (rule.replacement ?? `${replacement}${tail}`);
        });
        if (count) hits[rule.name] = (hits[rule.name] || 0) + count;
      }
      return next;
    });

    const changed = out.changed > 0;
    return {
      body: out.body,
      action: changed ? 'redacted' : 'continue',
      changed,
      notes: {
        ...(changed ? { redactions: hits } : {}),
        ...(invalid.length ? { invalid_patterns: invalid } : {}),
      },
    };
  },
});
