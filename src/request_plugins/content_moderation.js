// content-moderation — upstream `plugins/tasks/content-moderation`
//
// Local moderation gate: scan prompt text against operator-maintained term
// lists and either reject the request or redact the hits. It is deliberately
// list-based, not a provider call:
//
//   * a relay-time call to an external moderation API would add a second
//     billable request and a second failure domain to every completion;
//   * Workers have no bundled model, and upstream's plugin is driven by its
//     own configured lists too.
//
// `capabilities.upstream_api = false` records that decision so the admin view
// and the gap report cannot claim provider moderation.
//
// Configuration:
//   blocklist      string[]  terms whose presence rejects (or redacts)
//   allowlist      string[]  terms whose presence clears a blocklist hit
//   case_sensitive boolean   default false
//   mode           'reject' | 'redact'   default 'reject'
//   replacement    string    redact replacement, default '[BLOCKED]'
//   status         number    rejection status, default 400
//   message        string    rejection message

import { asArrayOf, mapTexts, reject } from './shared.js';

const DEFAULT_MESSAGE = '请求内容未通过内置内容审核';

export const CONTENT_MODERATION_PLUGIN = Object.freeze({
  key: 'content-moderation',
  name: 'Content Moderation',
  label: '内容审核',
  description: '本地词表内容审核：命中后拒绝或脱敏（不调用外部审核 API）',
  stage: 'request',
  transform: true,
  kind: 'request',
  config_schema: {
    blocklist: { type: 'array', default: [] },
    allowlist: { type: 'array', default: [] },
    case_sensitive: { type: 'boolean', default: false },
    mode: { type: 'string', default: 'reject', enum: ['reject', 'redact'] },
    replacement: { type: 'string', default: '[BLOCKED]' },
    status: { type: 'number', default: 400 },
    message: { type: 'string' },
  },
  capabilities: { reject: true, rewrite_body: true, network: false, upstream_api: false },
  apply(ctx = {}, config = {}) {
    const body = ctx.body || {};
    const blocklist = asArrayOf(config.blocklist);
    if (!blocklist.length) return { body, action: 'continue', notes: { skipped: 'empty_blocklist' } };

    const caseSensitive = config.case_sensitive === true;
    const norm = (s) => (caseSensitive ? s : s.toLowerCase());
    const terms = blocklist.map(norm);
    const allow = asArrayOf(config.allowlist).map(norm);
    const mode = String(config.mode || 'reject') === 'redact' ? 'redact' : 'reject';
    const replacement = String(config.replacement ?? '[BLOCKED]');
    const status = Number.isFinite(Number(config.status)) ? Number(config.status) : 400;
    const message = String(config.message || DEFAULT_MESSAGE);

    // Allowlist terms clear a hit: an operator pins false positives there.
    const hits = [];
    const scanned = mapTexts(body, (text) => {
      let next = text;
      for (const term of terms) {
        if (!term) continue;
        const haystack = norm(next);
        if (!haystack.includes(term)) continue;
        if (allow.some((a) => a && haystack.includes(a))) continue;
        hits.push(term);
        if (mode === 'redact') {
          const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'g' : 'gi');
          next = next.replace(re, replacement);
        } else {
          return next;
        }
      }
      return next;
    });

    if (!hits.length) return { body, action: 'continue' };
    const unique = [...new Set(hits)];
    if (mode === 'reject') {
      return {
        body, action: 'reject',
        rejected: reject(status, `${message}：命中 ${unique.length} 条规则`, 'content_moderation_blocked'),
        notes: { hits: unique.length },
      };
    }
    return {
      body: scanned.body,
      action: 'moderated',
      changed: scanned.changed > 0,
      notes: { hits: unique.length, mode: 'redact' },
    };
  },
});
