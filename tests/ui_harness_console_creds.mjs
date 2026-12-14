#!/usr/bin/env node
/**
 * 控制台租约页/凭据卡的行为证据（无浏览器、无网络）。
 * 从 harness/admin_ui.html 抽取真实渲染/添加/操作函数，在最小 DOM/fetch 桩里跑：
 *  - 租约：首屏只渲染 current 槽位卡；历史 lost/stopped 收进 <details>，且历史卡无操作按钮
 *  - 凭据：列表只显示用户名+状态；添加后密钥输入被清空、列表/页面不含 key；删除后行消失
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'harness', 'admin_ui.html'), 'utf8');

function extractFunction(src, name) {
  const needle = `function ${name}(`;
  let start = src.indexOf(needle);
  if (start < 0) throw new Error(`function ${name} not found`);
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

function extractConst(src, name) {
  const needle = `const ${name} = `;
  const start = src.indexOf(needle);
  if (start < 0) throw new Error(`const ${name} not found`);
  const end = src.indexOf('\n', start);
  return src.slice(start, end);
}

const ESC = "const esc = (v) => String(v ?? '').replace(/[&<>\"']/g, c => "
  + "({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]));";
const snippets = [
  ESC,
  extractConst(HTML, 'pill'),
  ...['fmtHMS', 'fmtNum', 'fmtDur', 'leaseStatus', 'leaseIsTerminal', 'leaseRank',
      'leaseCreated', 'sortLeases', 'splitLeases', 'leaseCountText', 'leaseRemainingLabel',
      'fmtAgo', 'fmtClock', 'visiblePools', 'visibleImportProviders', 'poolCardHtml', 'poolColumnHtml', 'renderPools',
      'credProvider', 'credPill', 'renderCredentialAccounts', 'readFileText',
      'addCredentialAccount', 'credentialAction'].map((n) => extractFunction(HTML, n)),
];

// —— 最小 DOM 桩 ——
const els = new Map();
function el(key) {
  if (!els.has(key)) {
    els.set(key, { innerHTML: '', textContent: '', value: '', hidden: false, options: [] });
  }
  return els.get(key);
}
const $ = (sel) => el(sel);

const state = { poolsAgg: {}, credAccounts: [], credProvider: '' };
const toasts = [];
const toast = (msg, bad) => toasts.push({ msg, bad: !!bad });
const confirm = () => true;

// —— fetch 桩：模拟控制台后端（凭据只存在服务端，"网络"里不含明文列表）——
const MOCK_KEY = 'mock-kaggle-key-abcdefghijklmnop';
const server = {
  accounts: [{ slug: 'mockuser', username: 'mockuser', enabled: true, credential_ok: true,
               status_text: '可用' }],
};
const calls = [];
let fetchImpl = null;
const api = async (p, opts = {}) => {
  calls.push({ path: p, method: opts.method || 'GET', body: opts.body });
  if (opts.method === 'POST' && p.endsWith('/accounts')) {
    const b = opts.body || {};
    return { ok: true, slug: b.slug || b.username, username: b.username };
  }
  if (opts.method === 'DELETE') {
    server.accounts = server.accounts.filter((a) => !p.endsWith('/' + a.slug));
    return { deleted: true };
  }
  if (opts.method === 'POST' && p.endsWith('/toggle')) {
    return { slug: 'mockuser', enabled: !!(opts.body || {}).enabled };
  }
  if (p === '/api/pools') return fetchImpl();
  return { accounts: server.accounts, current_leases: [], history_leases: [] };
};

const failures = [];
function check(name, cond) {
  if (cond) { console.log('PASS ' + name); return; }
  console.log('FAIL ' + name);
  failures.push(name);
}

// 用真实函数体重建执行体（函数声明会提升，引用解析到桩全局）。
// eslint-disable-next-line no-new-func
const factory = new Function(
  '$', 'state', 'api', 'toast', 'confirm',
  snippets.join('\n') + '\n;return { poolCardHtml, renderPools, renderCredentialAccounts, addCredentialAccount, credentialAction, credProvider, credPill };'
);
const ui = factory($, state, api, toast, confirm);

// —— 租约场景：12-04 的 lost/stopped 历史 + 12-14 的 5 台 active ——
const now = Math.floor(Date.now() / 1000);
const current = [1, 2, 3, 4, 5].map((slot) => ({
  provider: 'kaggle', id: `mock-slot${slot}`, account: 'mockacct', backend: `mock-slot${slot}`,
  slot, status: 'active', status_text: '在线服务中', role: 'active',
  submitted: now - 3000, started: now - 2400, expires_at: now + 9 * 3600,
  remaining_s: 9 * 3600, queue_latency_s: 40, controls: { stop: true, takeover: true, sentinel: true },
  budget: { used: 0, limit: 10 }, register: { since_push: now - 2400, deadline: now + 3000, timeout_s: 5400 },
}));
const history = [];
for (let i = 0; i < 87; i += 1) history.push({ id: `lost-${i}`, account: 'a', status: 'lost', status_text: '丢失（疑似死亡）', failure_reason: 'kernel_error', slot: 0 });
for (let i = 0; i < 51; i += 1) history.push({ id: `stopped-${i}`, account: 'a', status: 'stopped', status_text: '已停止', slot: 0 });
fetchImpl = async () => ({
  providers: [{
    provider: 'kaggle', kind: 'leased', leases: current.concat(history),
    current_leases: current, history_leases: history,
    lease_counts: { current: 5, history: 138, active: 5, by_status: { active: 5, lost: 87, stopped: 51 } },
    accounts: server.accounts, controls: {}, events: [],
  }],
  account_providers: ['kaggle'],
  importable_providers: ['kaggle', 'modelscope'],
});
state.poolsAgg = await fetchImpl();
ui.renderPools(state.poolsAgg);
const grid = el('#poolGrid').innerHTML;
check('当前 5 张槽位卡都在', current.every((c) => grid.includes(`data-lease="${c.id}"`)));
check('槽位编号显示', grid.includes('#1') && grid.includes('#5'));
check('后端名显示', grid.includes('mock-slot1'));
check('提交/启动/到期/排队有值', grid.includes('提交') && grid.includes('启动')
  && grid.includes('到期') && grid.includes('排队'));
check('历史折叠不占首屏', grid.includes('<details') && grid.includes('历史 138 条'));
check('标题计数 = 当前 5 · active 5 · 历史 138',
  grid.includes('当前 5') && grid.includes('active 5') && grid.includes('历史 138'));
const detailsHtml = grid.slice(grid.indexOf('<details'));
check('历史卡在 <details> 内且带状态',
  detailsHtml.includes('data-lease="lost-0"') && detailsHtml.includes('丢失（疑似死亡）'));
check('历史卡不渲染操作按钮', !/data-lease="lost-0"[\s\S]*?data-act=/.test(
  detailsHtml.slice(0, detailsHtml.indexOf('data-lease="stopped-0"'))));
check('首屏卡有操作按钮', grid.includes('data-act="stop"'));

// —— 凭据卡：列表只显示用户名+状态 ——
state.poolsAgg = { account_providers: ['kaggle'] };
state.credAccounts = server.accounts;
ui.renderCredentialAccounts();
const listHtml = el('#credList').innerHTML;
check('凭据列表显示用户名', listHtml.includes('mockuser'));
check('凭据列表显示状态', listHtml.includes('可用'));
check('凭据列表不含 key', !listHtml.includes(MOCK_KEY));
check('标题由平台名生成', el('#credTitle').textContent === 'kaggle 凭据');

// —— 添加：key 输入被清空、列表不含 key、请求体带 key 但不写进 DOM ——
el('#credUser').value = 'mockuser';
el('#credKey').value = MOCK_KEY;
el('#credSlug').value = '';
el('#credFile').files = [];
ui.credProvider = () => 'kaggle';
// 用真实 addCredentialAccount：内部引用的是全局 refresh*，这里用同名全局覆盖。
globalThis.refreshCredentialAccounts = async () => {
  state.credAccounts = server.accounts;
  ui.renderCredentialAccounts();
};
globalThis.refreshPools = async () => {};
await ui.addCredentialAccount();
check('添加后 key 输入被清空', el('#credKey').value === '');
check('添加结果只报用户名/slug', el('#credAddResult').textContent.includes('mockuser'));
check('页面 DOM 不含明文 key', el('#credList').innerHTML.indexOf(MOCK_KEY) < 0
  && JSON.stringify([...els.keys()].map((k) => el(k).innerHTML + el(k).textContent)).indexOf(MOCK_KEY) < 0);
const addCall = calls.find((c) => c.method === 'POST' && /\/accounts$/.test(c.path));
check('添加走平台参数化路由', !!addCall && /^\/api\/pools\/[a-z0-9_-]+\/accounts$/.test(addCall.path));

// —— 删除：行消失 ——
await ui.credentialAction('mockuser', 'delete');
check('删除后列表空', !el('#credList').innerHTML.includes('mockuser'));
check('删除走 DELETE 路由', calls.some((c) => c.method === 'DELETE' && /\/mockuser$/.test(c.path)));

console.log(failures.length ? `UI_CONSOLE_CREDS_FAIL ${failures.length}` : 'UI_CONSOLE_CREDS_OK');
process.exit(failures.length ? 1 : 0);
