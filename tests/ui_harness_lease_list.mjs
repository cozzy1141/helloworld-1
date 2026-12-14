#!/usr/bin/env node
/**
 * 控制台租约列表（accounts 租约时长 + 租约池列）行为证据（无浏览器）：
 * 从 harness/admin_ui.html 抽取真实排序/过滤/计数/余量渲染函数，在 Node 里断言：
 *  - active 优先、同状态创建时间倒序；lost/stopped 归入历史
 *  - 默认只看当前在场，历史折叠；切换后历史可见
 *  - 列头计数为「当前 N · 历史 M」
 *  - 负数截止 / 终态 0s 余量渲染为「已过期」，不出现原始负秒数
 * 无 DOM / 网络依赖。node >= 18。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'harness', 'admin_ui.html'), 'utf8');

/** 抽取一个函数声明块（配平参数括号与函数体花括号，跳过字符串/注释）。 */
function extractFunction(src, name) {
  const needle = `function ${name}(`;
  let start = src.indexOf(needle);
  if (start < 0) throw new Error(`function ${name} not found in admin_ui.html`);
  if (src.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  const paramOpen = src.indexOf('(', start);
  let pdepth = 0;
  let p = paramOpen;
  for (; p < src.length; p += 1) {
    if (src[p] === '(') pdepth += 1;
    else if (src[p] === ')') {
      pdepth -= 1;
      if (pdepth === 0) break;
    }
  }
  const open = src.indexOf('{', p);
  let depth = 0;
  let i = open;
  let inStr = null;
  for (; i < src.length; i += 1) {
    const ch = src[i];
    if (inStr) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        let end = i + 1;
        if (src[end] === ';') end += 1;
        return src.slice(start, end);
      }
    }
  }
  throw new Error(`unbalanced braces for ${name}`);
}

const NAMES = [
  'fmtHMS', 'fmtDur', 'leaseStatus', 'leaseIsTerminal', 'leaseRank', 'leaseCreated',
  'sortLeases', 'splitLeases', 'leaseCountText', 'leaseRemainingLabel',
  'fmtNum', 'fmtAgo', 'fmtClock', 'poolCardHtml', 'poolColumnHtml',
  'leaseActivatedAt', 'leaseReclaimedAt', 'leaseReclaimReason', 'leaseAliveSeconds',
];
const body = NAMES.map((n) => extractFunction(HTML, n)).join('\n');
const sandbox = new Function('esc', 'pill', `${body}\nreturn {
  fmtDur, sortLeases, splitLeases, leaseCountText, leaseRemainingLabel,
  poolCardHtml, poolColumnHtml, leaseActivatedAt, leaseReclaimedAt,
  leaseReclaimReason, leaseAliveSeconds,
};`);
const api = sandbox((v) => String(v ?? ''), (t, c) => `[${t}:${c}]`);

const failures = [];
function check(cond, msg) { if (!cond) failures.push(msg); }
function eq(actual, expected, msg) {
  check(JSON.stringify(actual) === JSON.stringify(expected),
    `${msg}，期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

const NOW = Math.round(Date.now() / 1000);
const rows = [
  { id: 'lost-old', provider: 'p', kind: 'leased', status: 'lost', created: 1000,
    expires_at: 2000, remaining_s: 0,
    register: { since_push: 1000, deadline: 6400, timeout_s: 5400 },
    role: 'active', controls: {} },
  { id: 'stopped-old', provider: 'p', kind: 'leased', status: 'stopped', created: 2000,
    expires_at: 2000, remaining_s: 0, role: 'active', controls: {} },
  { id: 'active-A', provider: 'p', kind: 'leased', status: 'active', created: 5000,
    expires_at: NOW + 3600, remaining_s: 3600, role: 'active', controls: {} },
  { id: 'active-B', provider: 'p', kind: 'leased', status: 'active', created: 9000,
    expires_at: NOW + 7200, remaining_s: 7200, role: 'active', controls: {} },
  { id: 'warm-D', provider: 'p', kind: 'leased', status: 'active', created: 10000,
    expires_at: NOW + 9000, remaining_s: 9000, role: 'warm', controls: {} },
  { id: 'queued-C', provider: 'p', kind: 'leased', status: 'queued', created: 7000,
    expires_at: 0, remaining_s: null, role: 'active', controls: {} },
];

// 1) 排序：active（非 warm）按创建时间倒序 → warm → queued → 终态倒序
eq(api.sortLeases(rows).map((r) => r.id),
  ['active-B', 'active-A', 'warm-D', 'queued-C', 'stopped-old', 'lost-old'],
  '排序不符合 active 优先 + 创建时间倒序');

// 2) 过滤：默认在场列表不含终态，历史只含 lost/stopped
const split = api.splitLeases(rows);
eq(split.current.map((r) => r.id), ['active-B', 'active-A', 'warm-D', 'queued-C'], '当前在场过滤错误');
eq(split.history.map((r) => r.id), ['stopped-old', 'lost-old'], '历史终态过滤错误');

// 3) 计数：当前数而非历史总数
eq(api.leaseCountText(split.current.length, split.history.length), '当前 4 · 历史 2', '计数文案错误');

// 4) 负数截止 / 终态 0s 余量 → 已过期，且无原始负秒数
check(api.fmtDur(-899878) === '已过期', `负数截止未显示已过期: ${api.fmtDur(-899878)}`);
check(api.leaseRemainingLabel(rows[0], NOW) === '已过期', 'lost 0s 余量未显示已过期');
check(api.leaseRemainingLabel({ id: 'x', status: 'stopped', remaining_s: 0 }, NOW) === '已过期',
  'terminal remaining_s=0 未显示已过期');
check(api.poolCardHtml(rows[0]).includes('已过期'), '终态卡片缺少已过期标记');
check(!/-\d+s/.test(api.poolCardHtml(rows[0])), '卡片仍渲染原始负秒数');

// 5) 池列默认折叠历史；展开后历史可见
const pool = { provider: 'p', kind: 'leased', leases: rows, events: [] };
const folded = api.poolColumnHtml(pool, false);
check(!folded.includes('lost-old'), '默认池列仍渲染 lost 旧租约');
check(!folded.includes('stopped-old'), '默认池列仍渲染 stopped 旧租约');
check(folded.includes('active-B') && folded.includes('active-A'), '默认池列缺少当前在场租约');
check(folded.includes('当前 4 · 历史 2'), '列头计数不是当前/历史');
check(folded.includes('显示历史 2'), '折叠态缺少展开历史的按钮');
check(!/-899878s/.test(folded), '折叠态出现原始负秒数');

const expanded = api.poolColumnHtml(pool, true);
check(expanded.includes('lost-old') && expanded.includes('stopped-old'), '展开后历史终态不可见');
check(expanded.includes('历史 2 条（终态，只读）'), '展开后缺少历史分组标签');
check(expanded.includes('只看当前'), '展开态缺少收回按钮');

// 6) 当前为空时明确说明只有折叠历史，而不是误报「全死亡」
const onlyHistory = api.poolColumnHtml({ provider: 'p', kind: 'leased', leases: [rows[0]], events: [] }, false);
check(onlyHistory.includes('当前没有在场租约（历史 1 条已折叠）'), '只有历史时提示错误');

// 7) 激活/回收/存活时长：新字段优先，旧记录不伪造；卡片显示回收原因
eq(api.leaseActivatedAt({ activated_at: 1000, started: 900 }), 1000, '激活时间应优先 activated_at');
eq(api.leaseActivatedAt({ started_at: 1000 }), 1000, '缺少 activated_at 时回退 started_at');
eq(api.leaseActivatedAt({}), 0, '缺失激活时间返回 0');
eq(api.leaseReclaimedAt({ reclaimed_at: 1300 }), 1300, '回收时间读取 reclaimed_at');
eq(api.leaseReclaimedAt({}), 0, '缺失回收时间返回 0');
eq(api.leaseAliveSeconds({ activated_at: 1000, reclaimed_at: 1300 }, 2000), 300,
  '已回收租约存活时长 = 回收 - 激活');
eq(api.leaseAliveSeconds({ activated_at: 1000, status: 'active' }, 1200), 200,
  '在场租约存活时长 = now - 激活');
eq(api.leaseAliveSeconds({ status: 'active' }, 1200), null,
  '旧记录缺激活时间不得伪造存活时长');
const deadCard = api.poolCardHtml({
  id: 'dead-card', provider: 'kaggle', kind: 'leased', status: 'stopped',
  created: 900, activated_at: 1000, reclaimed_at: 1300, reclaim_reason: 'session_max',
  alive_s: 300, remaining_s: 0, controls: {},
});
check(deadCard.includes('激活') && deadCard.includes('回收') && deadCard.includes('存活'),
  '租约卡片缺少激活/回收/存活字段');
check(deadCard.includes('session_max'), '租约卡片缺少回收原因');

if (failures.length) {
  console.error('LEASE_LIST_HARNESS_FAIL');
  for (const f of failures) console.error(' - ' + f);
  process.exit(1);
}
console.log('LEASE_LIST_HARNESS_OK 7 groups: 排序/过滤/计数/负数截止/折叠/空当前/时间字段');
