#!/usr/bin/env node
/**
 * F2/F3 行为证据（无浏览器）：从 harness/admin_ui.html 抽取真实 api() / poolImport() /
 * formatImportResults() 源码，在最小 DOM/fetch 桩里跑失败(422)与成功(200)两条路径，断言：
 *  - 422 时逐条 results[].error 被渲染（不是只有 "HTTP 422"）
 *  - 失败路径同样清空口令输入（F3），输入框里不留 token 明文
 *  - 成功路径行为不回归（已导入 + token_file）
 * 无 DOM 依赖、无网络依赖。node >= 18。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'harness', 'admin_ui.html'), 'utf8');

/** 从 html 中抽取一个函数声明块的源码（先配平参数括号，再配平函数体花括号）。 */
function extractFunction(src, name) {
  const needle = `function ${name}(`;
  let start = src.indexOf(needle);
  if (start < 0) throw new Error(`function ${name} not found in admin_ui.html`);
  if (src.slice(Math.max(0, start - 6), start) === 'async ') start -= 6; // 保留 async 前缀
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

const apiSrc = extractFunction(HTML, 'api');
const poolImportSrc = extractFunction(HTML, 'poolImport');
const formatSrc = extractFunction(HTML, 'formatImportResults');

const els = new Map();
function el(key) {
  if (!els.has(key)) els.set(key, { value: '', textContent: '' });
  return els.get(key);
}
function resetEls() {
  els.clear();
  el('#poolImportProvider').value = 'modelscope';
  el('#poolImportSlug').value = 'msfake';
  el('#poolImportUser').value = 'cn';
  el('#poolImportBatch').value = '';
  el('#poolImportResult').textContent = '';
}

let fetchImpl = null;
const toasts = [];
const failures = [];

function check(cond, msg) {
  if (!cond) failures.push(msg);
}

const sandbox = new Function(
  '$', 'fetch', 'state', 'showLogin', 'toast', 'refreshPools', 'clearInterval', 'pollTimer',
  `${apiSrc}\n${formatSrc}\n${poolImportSrc}\nreturn { api, poolImport, formatImportResults };`,
);

function makeApi(fetchResponse) {
  return sandbox(
    (sel) => el(sel),
    async () => fetchResponse,
    { authed: true },
    () => {},
    (msg, bad) => { toasts.push({ msg, bad }); },
    async () => {},
    () => {},
    null,
  );
}

function jsonResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() { return body; },
  };
}

const TOKEN = 'faketokenFAKE1234567890abcdef';

// --- Case 1: 422 逐条失败（F2 + F3） ---
resetEls();
el('#poolImportToken').value = TOKEN;
{
  const { poolImport } = makeApi(jsonResponse(422, {
    provider: 'modelscope',
    results: [{
      slug: 'msfake', site: 'cn', owner: 'msfake', ok: false,
      error_code: 'probe_failed', error: '探针未通过：HTTPError',
    }],
  }));
  await poolImport(false);
  const out = el('#poolImportResult').textContent;
  check(out.includes('探针未通过：HTTPError'), `422 逐条 error 未渲染，实际: ${out}`);
  check(out.includes('probe_failed'), `422 error_code 未渲染，实际: ${out}`);
  check(!out.includes('HTTP 422'), `422 仍只显示裸 HTTP 状态: ${out}`);
  check(el('#poolImportToken').value === '', 'F3: 422 失败路径未清空 token 输入');
  check(toasts.length === 1 && toasts[toasts.length - 1].bad === true, '422 未给出失败 toast');
  check(!JSON.stringify([...els.values()]).includes(TOKEN), 'F3: 页面上仍残留 token 明文');
}

// --- Case 2: 200 成功路径不回归 ---
resetEls();
el('#poolImportToken').value = TOKEN;
{
  const { poolImport } = makeApi(jsonResponse(200, {
    provider: 'modelscope',
    results: [{ slug: 'ms1', ok: true, token_file: '/tmp/tokens/ms1' }],
  }));
  await poolImport(false);
  const out = el('#poolImportResult').textContent;
  check(out.includes('已导入 → /tmp/tokens/ms1'), `成功路径渲染回归，实际: ${out}`);
  check(el('#poolImportToken').value === '', '成功路径未清空 token 输入');
  check(!JSON.stringify([...els.values()]).includes(TOKEN), '成功路径残留 token 明文');
}

// --- Case 3: 无逐条信息（如 500）退回 message ---
resetEls();
el('#poolImportToken').value = TOKEN;
{
  const { poolImport } = makeApi(jsonResponse(500, { error: 'boom' }));
  await poolImport(false);
  check(el('#poolImportResult').textContent === 'boom', `500 未回退 message: ${el('#poolImportResult').textContent}`);
  check(el('#poolImportToken').value === '', 'F3: 500 失败路径未清空 token 输入');
}

// --- Case 4: 批量模式失败也清空批量框 ---
resetEls();
el('#poolImportBatch').value = `{"slug":"ms2","site":"cn","token":"${TOKEN}"}`;
{
  const { poolImport } = makeApi(jsonResponse(422, {
    provider: 'modelscope',
    results: [{ slug: 'ms2', ok: false, error_code: 'probe_failed', error: '探针未通过：HTTPError' }],
  }));
  await poolImport(true);
  check(el('#poolImportBatch').value === '', 'F3: 批量失败路径未清空批量框');
  check(!JSON.stringify([...els.values()]).includes(TOKEN), '批量失败后页面残留 token 明文');
}

if (failures.length) {
  console.error('UI_HARNESS_FAIL');
  for (const f of failures) console.error(' - ' + f);
  process.exit(1);
}
console.log('UI_HARNESS_OK 4 cases: 422 逐条 error 渲染 + F3 清空 + 成功路径不回归');
