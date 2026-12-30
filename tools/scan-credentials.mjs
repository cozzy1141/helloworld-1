#!/usr/bin/env node
/**
 * tools/scan-credentials.mjs — 入仓凭据形态守卫（newapi）
 *
 * 目的：对「已跟踪文件」做有界扫描，发现长串凭据形态，防止历史凭据再次入仓。
 * 铁律：本脚本与所有输出 **永不回显匹配值**，只输出 路径 / 行号 / 类别 / 长度。
 *
 * 用法：
 *   node tools/scan-credentials.mjs                 # 扫 git 索引内全部已跟踪文件
 *   node tools/scan-credentials.mjs --self-test     # 合成假样本自证 + 真实树零命中自证
 *   node tools/scan-credentials.mjs --staged        # 只扫已暂存内容（可用于 pre-commit）
 *   node tools/scan-credentials.mjs --quiet         # 只输出汇总行
 *
 * 退出码：0 = 无真凭据形态命中；1 = 存在真凭据形态命中；2 = 运行错误。
 *
 * 收紧刀（2026-12-02，D7 回归）：1871 复验登记的 D7 偏差 —— 旧规则对「全大写 bearer /
 * 纯 hex 高熵 / 带 padding base64 / Bot·X-Api-Key 头 / 连接串口令」降级或漏检，
 * 形成「植入该类合成凭据仍是 rc=0」的假绿面。本刀新增四类规则（Entropy × 结构双判据）：
 *   auth-header-generic     任意 scheme 的鉴权头 / API key 头
 *   conn-string-credential  scheme://user:pass@host 内嵌口令（用户名可空：redis://:pass@host）
 *   entropy-hex             纯 hex ≥32（熵 ≥3.0）—— 「小写 40 位且非凭据绑定」的 git-sha1 /
 *                           哈希上下文 / 资源 id 绑定名 / URL 路径片段 → 降为误报
 *   entropy-b64             base64 ≥40（padding 可缺省，熵 ≥4.0）
 * 白名单只认「结构证据」（哈希上下文、绑定名、占位符、资产/字符表上下文、
 * tests/fixtures/** 测试夹具目录），不靠放宽阈值；每条白名单在
 * reports/newapi-cred-guard-tighten-20261202.md 中有逐条理由。
 *
 * 取舍说明（详见 reports/newapi-history-cleanup-20261202.md）：
 * 本守卫选用「仓内可跑扫描脚本 + 测试断言」，而非只加 .gitignore ——
 * .gitignore 对**已跟踪**文件完全无效（本次清理的正是已跟踪的历史产物），
 * 也无法约束 reports/*.json 之外的路径；脚本同时覆盖既有与新增文件，
 * 既可独立跑、也可作测试断言 / pre-commit 钩子。.gitignore 仅作补充卫生条目。
 *
 * 位置取舍：放在 tools/ 而非 scripts/，以保证本轮「回测面 scripts/ 零改动」自证成立。
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const REPO_ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8',
}).trim();

const MAX_BYTES = 4 * 1024 * 1024; // 单文件扫描上限，保持有界
const MAX_LINE = 20000;
const WINDOW = 40; // 占位符判定的邻域窗口

/**
 * 类别定义。
 * severity: 'credential' = 真凭据形态（须处置）；'weak' = 长串高熵候选（须人工判断）
 */
const RULES = [
  { id: 'private-key-block', severity: 'credential',
    re: /-----BEGIN[ A-Z0-9]*PRIVATE KEY-----/g },
  { id: 'jwt', severity: 'credential',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { id: 'openai-sk-key', severity: 'credential',
    re: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { id: 'github-token', severity: 'credential',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { id: 'aws-access-key-id', severity: 'credential',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'google-api-key', severity: 'credential',
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'slack-token', severity: 'credential',
    re: /\bxox[baprs]-[0-9A-Za-z-]{10,}/g },
  { id: 'auth-header-bearer', severity: 'credential',
    re: /\bauthorization\b\s*[:=]\s*["']?(?:bearer|basic)\s+[A-Za-z0-9._\-+/=~]{20,}/gi },
  { id: 'long-token-like', severity: 'weak',
    re: /\b(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{48,}\b/g },
  // ---- 收紧刀（2026-12-02，D7）：无序言形态 + 高熵双判据 ----
  // 1) 任意 scheme 的鉴权头 / API key 头（原规则只认 bearer|basic，Bot/Token/X-Api-Key 全漏）
  { id: 'auth-header-generic', severity: 'credential',
    re: /\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-goog-api-key|api-key|apikey)\b\s*[:=]\s*["']?(?!(?:bearer|basic)\b)(?:[A-Za-z][A-Za-z0-9_-]{1,24}\s+)?[A-Za-z0-9._\-+/=~]{20,}/gi },
  // 2) 连接串内嵌口令（postgres://user:pass@host/db；用户名可空，覆盖 redis://:pass@host）
  { id: 'conn-string-credential', severity: 'credential',
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|clickhouse|kafka|ftps?|ldaps?|smtps?):\/\/[^\s:@/"'`]{0,64}:[^\s@/"'`]{4,}@[^\s/"'`]{1,255}/gi },
  // 3) 纯 hex 高熵（熵 + 结构双判据在 classify 内做：git-sha1 长度/哈希上下文 → 误报）
  { id: 'entropy-hex', severity: 'credential',
    re: /\b[0-9a-fA-F]{32,}\b/g },
  // 4) base64 长串（padding 可缺省：base64url / raw base64 令牌常 40–47 字符且无 padding）
  // 起边界用「前一个字符不是 base64 字母表」而不是 \b：当值以 + / 开头时 \b 会从第 2 个字符起匹配。
  { id: 'entropy-b64', severity: 'credential',
    re: /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])/g },
];

/** 明显假值 / 占位符 → 降级为 false positive（样本与判定均只用明显假值） */
const PLACEHOLDER_RE =
  /(?:x{6,}|X{6,}|example|EXAMPLE|dummy|DUMMY|placeholder|PLACEHOLDER|redacted|REDACTED|sample|SAMPLE|fake|FAKE|your[-_ ]?(?:api|token|key|secret|pass|host|user)|changeme|test[-_]?token|\{\{[^}]{1,40}\}\}|\$\{[^}]{1,40}\}|<[^>]{1,40}>)/;
/** 口令段本身就是占位/插值（连接串白名单，不是放宽阈值） */
const PLACEHOLDER_PASS_RE = /^(?:pass(?:word|wd)?|pwd|secret|change[-_]?me|\*{3,}|\.{3,}|x{3,}|X{3,})$|^(?:<|\$\{|\{\{)/;
/** 哈希上下文（±2 行）：sha256/md5/blob/commit/… 等高熵串是摘要而非凭据 */
const HASH_CONTEXT_RE =
  /sha[-_]?(?:1|224|256|384|512)|digest|checksum|etag|integrity|hmac|fingerprint|\bmd5|\bblob\b|\bcommit\b|\btree\b|\boid\b|hash-object|rev-parse|ls-remote|merge[-_ ]?commit|\bHEAD\b|request[-_ ]?id|\bbytesToHex\b|\bhexToBytes\b|sigv4|aws4|\bsignature\b/i;
/** 资源/元数据标识绑定名：绑定到这些名字的 32 位 hex 是 md5 / Cloudflare 资源 id，不是凭据 */
const ID_BINDING_RE =
  /^(?:id|zone|zone_id|account_id|namespace|namespace_id|binding|kv|revision|version|etag|digest|hash|md5|sha1|sha256)$/i;
/** 摘要工具输出行：`<hex>  package.json`（sha256sum / md5sum 格式） */
const HASH_LISTING_RE = /^\s{2,}[\w./-]+\s*$/;
/** 凭据绑定位置：`key = <blob>` / `token: <blob>` / `secret="<blob>"` */
const CRED_BINDING_RE =
  /(?:api[-_]?key|key|token|secret|passw(?:or)?d|pwd|bearer|auth|credential|session|private|access[-_]?key|client[-_]?secret)\s*["']?\s*[:=]\s*["'`]?$/i;
/** URL 路径片段（非 query）：`https://host/<hex>` 是链接 / 文档 slug，不是凭据 */
const URL_BEFORE_RE = /(?:https?|ftp):\/\/[^\s]*$/;
/** 纯哈希形态：hex 长度 32/40/64/128（md5/sha1/sha256/sha512）→ 结构性误报 */
const HEX_HASH_RE = /^(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64}|[0-9a-f]{128})$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 结构性噪声：包锁 SRI 哈希 / 内联图片资产 / 字符表常量 */
const SRI_CONTEXT_RE = /"integrity"|\bsha(?:1|256|384|512)-/;
const ASSET_CONTEXT_RE = /data:image|;base64,|image\/(?:png|jpeg|gif|webp)|\b[pP][nN][gG]\b/;
const ALPHABET_SEQ_RE = /abcdefghij|ABCDEFGHIJ|0123456789|klmnopqrst|KLMNOPQRST/;
const ALPHABET_NAME_RE = /ALPHABET|CHARSET|ALPHANUMERIC|\bchars\b|\bcharset\b/;
/** PEM 头之后应出现 base64 密文行；只有头没有体 → 代码里的正则/模板字面量 */
const PEM_BODY_RE = /^\s*[A-Za-z0-9+/=]{40,}\s*$/;

/** 仓内定义的真实凭据格式（用于将「形态像但格式不可能成立」的字面量降为误报） */
/**
 * 路径白名单：仅允许「结构上就不是真凭据」的目录，逐条给出理由。
 * 写死在此处而不是读配置文件，是为了白名单本身也进入 code review 与 diff。
 */
const PATH_ALLOWLIST = [
  {
    re: /^tests\/fixtures\//,
    reason: '测试夹具目录：内均为合成假值（哨兵字符串 / 伪签名），不是任何真实凭据',
  },
];

const REAL_PAT_RE = /^pat-[A-Za-z0-9]{44}$/; // src/auth/access_token.js TOKEN_PATTERN
const REAL_NEWAPI_TOKEN_RE = /^sk-[0-9a-f]{48}$/; // src/db.js 生成格式
const MIN_PLAUSIBLE__SK_LEN = 40; // 无任何厂商签发 40 以下的 sk- 密钥

function neighbourText(line, start, end) {
  const from = Math.max(0, start - WINDOW);
  const to = Math.min(line.length, end + WINDOW);
  return line.slice(from, to);
}

function hasPemBody(lines, idx) {
  for (let k = idx + 1; k <= Math.min(idx + 8, lines.length - 1); k++) {
    if (PEM_BODY_RE.test(lines[k])) return true;
  }
  return false;
}

/** 图片/二进制资产通常在声明处 ±3 行内带类型注释 */
function hasAssetContext(lines, idx) {
  for (let k = Math.max(0, idx - 3); k <= Math.min(idx + 3, lines.length - 1); k++) {
    if (ASSET_CONTEXT_RE.test(lines[k])) return true;
  }
  return false;
}

/** 哈希上下文按「本行 + 前 2 行」判定：markdown 表格的表头在上一/两行 */
function hasHashContext(lines, idx) {
  for (let k = Math.max(0, idx - 4); k <= Math.min(idx + 2, lines.length - 1); k++) {
    if (HASH_CONTEXT_RE.test(lines[k])) return true;
  }
  return false;
}

/** blob 之前紧邻的绑定名（`id = "…"` / `revision: '…'`），用于资源 id 降级 */
function bindingName(line, start) {
  const m = line.slice(Math.max(0, start - 60), start).match(/([A-Za-z_$][\w$]*)\s*["']?\s*[:=]\s*["'`]?$/);
  return m ? m[1] : null;
}

/** 凭据绑定位置：看 blob 之前的同段（最长 60 字符） */
function hasCredentialBinding(line, start) {
  const from = Math.max(0, start - 60);
  return CRED_BINDING_RE.test(line.slice(from, start));
}

/** Shannon 熵（bit/char），与长度一起构成本刀的第二判据 */
function shannon(s) {
  const freq = new Map();
  for (const ch of s) freq.set(ch, (freq.get(ch) || 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function classify(rule, match, lines, idx) {
  const line = lines[idx];
  const start = line.indexOf(match);
  const end = start >= 0 ? start + match.length : 0;
  const near = neighbourText(line, Math.max(0, start), end);

  if (PLACEHOLDER_RE.test(match) || PLACEHOLDER_RE.test(near)) {
    return 'false-positive:placeholder';
  }
  if (SRI_CONTEXT_RE.test(line)) return 'false-positive:sri-integrity-hash';

  // 格式校验：形态命中但格式不可能成立 → 仓内测试字面量
  if (rule.id === 'openai-sk-key' && match.length < MIN_PLAUSIBLE__SK_LEN) {
    return 'false-positive:implausibly-short-sk'; // 真实 sk- 至少 48 hex（含前缀 51）
  }
  if (rule.id === 'auth-header-bearer') {
    const seg = match.trim().split(/\s+/).pop() || '';
    if (seg.startsWith('pat-') && !REAL_PAT_RE.test(seg)) {
      return 'false-positive:invalid-pat-format'; // 真 PAT 为 pat- + 44，共 48
    }
    if (seg.startsWith('sk-') && seg.length < MIN_PLAUSIBLE__SK_LEN) {
      return 'false-positive:implausibly-short-sk';
    }
  }

  if (rule.id === 'long-token-like') {
    if (HEX_HASH_RE.test(match)) return 'false-positive:hex-hash';
    if (UUID_RE.test(match)) return 'false-positive:uuid';
    if (/^[0-9a-f]+$/i.test(match)) return 'false-positive:hex-blob';
    if (!/[A-Z]/.test(match) || !/[0-9]/.test(match)) return 'false-positive:identifier';
    if (ALPHABET_SEQ_RE.test(match) || ALPHABET_NAME_RE.test(line)) {
      return 'false-positive:alphabet-constant';
    }
    if (hasAssetContext(lines, idx)) return 'false-positive:inline-asset';
  }
  if (rule.id === 'private-key-block' && !hasPemBody(lines, idx)) {
    return 'false-positive:pem-header-only';
  }

  // ---- 收紧刀新增分类 ----
  if (rule.id === 'auth-header-generic') {
    const seg = match.trim().split(/\s+/).pop() || '';
    if (seg.startsWith('pat-') && !REAL_PAT_RE.test(seg)) {
      return 'false-positive:invalid-pat-format';
    }
    if (seg.startsWith('sk-') && seg.length < MIN_PLAUSIBLE__SK_LEN) {
      return 'false-positive:implausibly-short-sk';
    }
    // 代码里的 `authorization: signed.authorization` / `headers.authorization` 是标识符引用；
    // 无数字且短的单词标识符（token/apiKey）同理。长且含数字的大写串是真 token 形态。
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(seg)) return 'false-positive:code-identifier';
    if (/^[A-Za-z_$][\w$]*$/.test(seg) && !/[0-9]/.test(seg) && seg.length < 32) {
      return 'false-positive:code-identifier';
    }
  }
  if (rule.id === 'conn-string-credential') {
    const pass = match.split('://')[1]?.split('@')[0]?.split(':').slice(1).join(':') ?? '';
    if (PLACEHOLDER_PASS_RE.test(pass)) return 'false-positive:placeholder-password';
  }
  if (rule.id === 'entropy-hex') {
    if (hasAssetContext(lines, idx)) return 'false-positive:inline-asset';
    // git 对象 id（SHA-1）恒为 40 位【小写】hex。刻意不加 /i：大写 40-hex 不是 git 对象 id 形态，
    // 与文档口径对齐。豁免还必须满足「非凭据绑定」——`api_key = "<40hex>"` 一律判红，
    // 而 reports/ 里 514 条 `<sha> refs/heads/...` / `@ <sha>` 仍豁免。
    if (!hasCredentialBinding(line, start) && /^[0-9a-f]{40}$/.test(match)) {
      return 'false-positive:git-sha1-length';
    }
    if (hasHashContext(lines, idx)) return 'false-positive:hash-context';
    if (HASH_LISTING_RE.test(line.slice(end))) return 'false-positive:hash-listing-output';
    const name = bindingName(line, start);
    if (name && ID_BINDING_RE.test(name)) return 'false-positive:resource-id-binding';
    const beforeUrl = line.slice(Math.max(0, start - 200), start);
    if (URL_BEFORE_RE.test(beforeUrl) && !/[?&=]/.test(beforeUrl.slice(beforeUrl.indexOf('://')))) {
      return 'false-positive:url-path-fragment';
    }
    if (shannon(match) < 3.0) return 'false-positive:low-entropy';
  }
  if (rule.id === 'entropy-b64') {
    if (hasAssetContext(lines, idx)) return 'false-positive:inline-asset';
    if (/^[0-9a-f=]+$/i.test(match)) return 'false-positive:hex-blob';
    if (hasHashContext(lines, idx)) return 'false-positive:hash-context';
    // 无 padding 分支失去了「padding = 真 base64」这个结构标记（见 r2 缺口 F3-3），
    // 因此改用第二个结构判据：要么是引号字面量 / 凭据绑定里的独立值，
    // 要么是「无路径分隔符且含数字」的不透明长串。否则就是 URL 路径 /
    // markdown 里的标识符列表 / camelCase 名称（真树上全部 39 条均属这三类）。
    if (!match.includes('=')) {
      if (ALPHABET_SEQ_RE.test(match) || ALPHABET_NAME_RE.test(line)) {
        return 'false-positive:alphabet-constant';
      }
      const beforeUrl = line.slice(Math.max(0, start - 200), start);
      if (URL_BEFORE_RE.test(beforeUrl) && !/[?&=]/.test(beforeUrl.slice(beforeUrl.indexOf('://')))) {
        return 'false-positive:url-path-fragment';
      }
      const quoted =
        /["']/.test(line.slice(Math.max(0, start - 1), start)) && /["']/.test(line.charAt(end));
      if (!quoted && !hasCredentialBinding(line, start) && (match.includes('/') || !/[0-9]/.test(match))) {
        return 'false-positive:identifier-or-path-run';
      }
    }
    if (shannon(match.replace(/=+$/, '')) < 4.0) return 'false-positive:low-entropy';
  }
  return rule.severity;
}

function listFiles(staged) {
  const args = staged
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR']
    : ['ls-files'];
  const out = execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
  return out.split('\n').map((s) => s.trim()).filter(Boolean);
}

export function scanText(text) {
  const hits = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.length > MAX_LINE) continue;
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let m;
      let guard = 0;
      while ((m = rule.re.exec(line)) !== null && guard++ < 50) {
        hits.push({
          line: i + 1,
          category: rule.id,
          length: m[0].length,
          verdict: classify(rule, m[0], lines, i),
        });
        if (m.index === rule.re.lastIndex) rule.re.lastIndex++;
      }
    }
  }
  return hits;
}

function allowlistReason(rel) {
  const hit = PATH_ALLOWLIST.find((a) => a.re.test(rel));
  return hit ? hit.reason : null;
}

export function scanTree({ quiet = false, staged = false } = {}) {
  const files = listFiles(staged);
  const findings = [];
  const allowlisted = [];
  let scanned = 0;
  let bytes = 0;

  for (const rel of files) {
    const reason = allowlistReason(rel);
    if (reason) {
      allowlisted.push({ file: rel, reason });
      continue;
    }
    const abs = path.join(REPO_ROOT, rel);
    if (!existsSync(abs)) continue; // 待删除项跳过
    let buf;
    try {
      buf = readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.length > MAX_BYTES) continue;
    if (buf.includes(0)) continue; // 二进制跳过
    scanned++;
    bytes += buf.length;
    const hits = scanText(buf.toString('utf8'));
    if (hits.length) findings.push({ file: rel, hits });
  }

  const all = findings.flatMap((f) => f.hits);
  const isReal = (h) => h.verdict === 'credential' || h.verdict === 'weak';
  const trueHits = all.filter(isReal).length;

  if (!quiet) {
    console.log('=== 凭据形态扫描（值绝不回显）===');
    console.log(`扫描文件数: ${scanned} / 已跟踪 ${files.length}，字节数: ${bytes}`);
    if (allowlisted.length) {
      console.log(`路径白名单跳过 ${allowlisted.length} 个文件（理由见 scan-credentials.mjs PATH_ALLOWLIST）`);
    }
    for (const f of findings) {
      const real = f.hits.filter(isReal);
      const fp = f.hits.length - real.length;
      const cats = [...new Set(f.hits.map((h) => h.category))].join(',');
      const lines = [...new Set(real.map((h) => h.line))];
      console.log(
        `\n${f.file}\n  命中 ${f.hits.length}（真形态 ${real.length} / 误报 ${fp}）类别: ${cats}` +
          (real.length ? `\n  真形态行号: ${lines.slice(0, 40).join(',')}${lines.length > 40 ? ' …' : ''}` : ''),
      );
      for (const h of real.slice(0, 12)) {
        console.log(`    L${h.line}  ${h.category}  len=${h.length}  → ${h.verdict}`);
      }
      if (real.length > 12) console.log(`    … 其余 ${real.length - 12} 条同形`);
    }
    console.log(`\n=== 汇总：真凭据形态 ${trueHits} 条 / 命中文件 ${findings.length} 个 ===`);
  }
  return { findings, trueHits, scanned, files: files.length, allowlisted };
}

/**
 * 合成假样本：由公开种子做确定性伪随机生成（不是任何真实凭据，也不可能是），
 * 且在源码中不存在可匹配字面量，因此不会污染「真实树零命中」断言。
 * 字表不含 '-'，避免意外撞上仓内真实前缀（如 pat-）。
 */
const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const HEXCH = '0123456789abcdef';
const HEXUPPER = '0123456789ABCDEF';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const B64CH = ALNUM + '+/';
const B64URL = ALNUM + '-_';

/**
 * D7 回归样本键（全部由种子确定性生成，源码中无可匹配字面量）：
 *   upperBearer / hexSecret / b64Padded / botHeader / xApiKey / connStr / jwt3 —— 植入必红；
 *   hashContextHex / resourceId32 / docsConnPlaceholder / docsConnXxxx /
 *   postmanHeaderPlaceholder / headerPlaceholder / fixtureB64 —— 白名单不误杀。
 * r2（1945 三缺口）样本键：
 *   hex40BoundL / hex40BoundU / b64Raw / connStrEmptyUser —— 植入必红；
 *   gitSha1Unbound / connStrNoPass / longUrlPath —— 不得误杀。
 */

export function makeSyntheticSamples(seed = 'newapi-credential-scan-self-test-20261202') {
  let h = 2166136261 >>> 0;
  for (const ch of seed) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const rnd = () => {
    h ^= h << 13; h >>>= 0;
    h ^= h >> 17;
    h ^= h << 5; h >>>= 0;
    return h / 4294967296;
  };
  const pick = (alphabet, n) => {
    let s = '';
    for (let i = 0; i < n; i++) s += alphabet[Math.floor(rnd() * alphabet.length)];
    return s;
  };

  const pemHead = '-----BEGIN RSA ' + 'PRIVATE KEY' + '-----';
  const pemTail = '-----END PRIVATE KEY' + '-----';

  return {
    // 44 字符 bearer（不以 pat- 开头，避开格式校验分支）
    bearer: 'auth' + 'orization: Bearer ' + pick(ALNUM, 44),
    // 严格合规的新-api 令牌格式 sk- + 48 hex
    openai: 'k = ' + 'sk-' + pick(HEXCH, 48),
    aws: 'id = ' + 'AKIA' + pick('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 16),
    github: 'tok = ' + 'ghp_' + pick(ALNUM, 36),
    // 带头且有 base64 体的 PEM（多行）
    pem: ['p = `' + pemHead, pick(ALNUM, 64), pemTail + '`'].join('\n'),
    // 纯 hex 64 位：D7 前被当作 hex-hash 结构性误报（假绿面就出在这里）
    hexOnly: 'sha = ' + pick(HEXCH, 64),
    // ---- D7 六类形态（植入必红）----
    upperBearer: 'auth' + 'orization: BEARER ' + pick(UPPER, 32),
    hexSecret: 'k = ' + pick(HEXCH, 64),
    b64Padded: 'blob2 = "' + pick(B64CH, 48) + '=="',
    botHeader: 'Auth' + 'orization: Bot ' + pick(UPPER, 64),
    xApiKey: 'X-Api-Key: ' + pick(ALNUM, 40),
    connStr: 'postgres://probeuser:' + pick(ALNUM, 24) + '@db.probe.internal:5432/probedb',
    jwt3: 'tok = ' + 'eyJ' + pick(B64URL, 24) + '.' + pick(B64URL, 32) + '.' + pick(B64URL, 43),
    // ---- r2：1945 复验三缺口形态 ----
    // 缺口1：40 位 hex 在凭据绑定位置（小写 / 大写）必须红；非绑定 40-hex 仍豁免
    hex40BoundL: 'api_key = "' + pick(HEXCH, 40) + '"',
    hex40BoundU: 'api_key = "' + pick(HEXUPPER, 40) + '"',
    gitSha1Unbound: '- ' + pick(HEXCH, 40) + ' refs/heads/main',
    // 缺口2：无 padding 的 44 字符 base64（引号字面量）必须红
    b64Raw: 'token = "' + pick(B64CH, 44) + '"',
    // 缺口3：空用户名连接串必须红；无口令连接串必须绿
    connStrEmptyUser: 'redis://:' + pick(ALNUM, 20) + '@cache.probe.internal:6379/0',
    connStrNoPass: 'redis://cache.probe.internal:6379/0',
    connStrNoPassPg: 'postgres://probe@db.probe.internal:5432/app',
    // 长 URL 路径（≥40 字符 base64 字母表）不得被无 padding 规则误杀
    longUrlPath: "url = 'https://probe.internal/v1/projects/probe/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent'",
    // ---- 白名单不误杀样本 ----
    hashContextHex: 'sha256 = ' + pick(HEXCH, 64),
    resourceId32: 'id = "' + pick(HEXCH, 32) + '"',
    docsConnPlaceholder: 'postgres://user:<password>@localhost:5432/app',
    docsConnXxxx: 'postgres://user:xxxx@host/db',
    postmanHeaderPlaceholder: 'X-Api-Key: YOUR_API_KEY_PLACEHOLDER_0000',
    headerPlaceholder: 'Auth' + 'orization: Bearer your-token-xxxxxxxxxxxxxxxx',
    // 测试夹具目录（tests/fixtures/**）内的合成串：由路径白名单跳过，不做内容判定
    fixtureB64: 'fixture_blob = "' + pick(B64CH, 60) + '=="',
    fixtureHex: 'fixture_hex = "' + pick(HEXCH, 64) + '"',
    // 高熵不透明长串
    opaqueLong: 'k2 = ' + 'Zq9' + pick(ALNUM, 53),
    // ---- 以下为「必须仍判误报」的结构性噪声样本 ----
    sri: '"integrity": "sha512-' + pick(ALNUM, 64) + '"',
    alphabet: 'const TOKEN_' + 'ALPHABET = ' + "'" + pick(ALNUM, 52) + '0123456789' + "'",
    uuid: 'id = 3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    placeholder: 'k3 = ' + 'sk-' + 'example'.repeat(3) + '0000',
    shortSk: 'k4 = ' + 'sk-' + pick(ALNUM, 24),
    badPat: 'auth' + 'orization: Bearer ' + 'pat-' + pick(ALNUM, 40),
    asset: ['const PNG =', "  '" + pick(ALNUM, 70) + "';", '// image/png fixture'].join('\n'),
  };
}

/** 自证用例表：[标签, 样本键, 期望 cat:verdict] */
export function selfTestCases() {
  const s = makeSyntheticSamples();
  return [
    ['bearer 应命中', s.bearer, 'auth-header-bearer:credential'],
    ['sk- 应命中', s.openai, 'openai-sk-key:credential'],
    ['AWS key id 应命中', s.aws, 'aws-access-key-id:credential'],
    ['GitHub token 应命中', s.github, 'github-token:credential'],
    ['PEM（带头带体）应命中', s.pem, 'private-key-block:credential'],
    ['高熵长串应命中(weak)', s.opaqueLong, 'long-token-like:weak'],
    ['SRI 完整性哈希应判误报', s.sri, 'long-token-like:false-positive:sri-integrity-hash'],
    ['字符表常量应判误报', s.alphabet, 'long-token-like:false-positive:alphabet-constant'],
    ['UUID 不产生真命中', s.uuid, null],
    ['占位符字样应判误报', s.placeholder, 'openai-sk-key:false-positive:placeholder'],
    ['过短 sk- 应判误报', s.shortSk, 'openai-sk-key:false-positive:implausibly-short-sk'],
    ['非合法 PAT 应判误报', s.badPat, 'auth-header-bearer:false-positive:invalid-pat-format'],
    ['内联图片资产应判误报', s.asset, 'long-token-like:false-positive:inline-asset'],
    // ---- D7 收紧：六类形态植入必红 ----
    ['全大写 bearer 应命中', s.upperBearer, 'auth-header-bearer:credential'],
    ['纯 hex64 高熵应命中', s.hexSecret, 'entropy-hex:credential'],
    ['带 padding 的 base64 应命中', s.b64Padded, 'entropy-b64:credential'],
    ['Bot 方案鉴权头应命中', s.botHeader, 'auth-header-generic:credential'],
    ['X-Api-Key 头应命中', s.xApiKey, 'auth-header-generic:credential'],
    ['连接串内嵌口令应命中', s.connStr, 'conn-string-credential:credential'],
    ['JWT 三段式应命中', s.jwt3, 'jwt:credential'],
    // ---- r2：1945 三缺口逐项 ----
    ['40-hex 小写绑 api_key 应命中', s.hex40BoundL, 'entropy-hex:credential'],
    ['40-hex 大写绑 api_key 应命中', s.hex40BoundU, 'entropy-hex:credential'],
    ['非绑定 40-hex 应判误报', s.gitSha1Unbound, 'entropy-hex:false-positive:git-sha1-length'],
    ['无 padding base64(44) 应命中', s.b64Raw, 'entropy-b64:credential'],
    ['空用户名连接串应命中', s.connStrEmptyUser, 'conn-string-credential:credential'],
    ['无口令连接串(redis)不产生真命中', s.connStrNoPass, null],
    ['无口令连接串(postgres)不产生真命中', s.connStrNoPassPg, null],
    ['长 URL 路径不产生真命中', s.longUrlPath, null],
    // ---- 白名单不误杀 ----
    ['哈希上下文内的 hex 应判误报', s.hashContextHex, 'entropy-hex:false-positive:hash-context'],
    ['资源 id 绑定应判误报', s.resourceId32, 'entropy-hex:false-positive:resource-id-binding'],
    ['docs 连接串占位应判误报', s.docsConnPlaceholder, 'conn-string-credential:false-positive:placeholder'],
    ['docs xxxx 口令应判误报', s.docsConnXxxx, 'conn-string-credential:false-positive:placeholder-password'],
    ['postman 头占位应判误报', s.postmanHeaderPlaceholder, 'auth-header-generic:false-positive:placeholder'],
    ['头内 your-token 占位应判误报', s.headerPlaceholder, 'auth-header-bearer:false-positive:placeholder'],
  ];
}

function runSelfTest() {
  let failures = 0;
  const check = (ok, label) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
    if (!ok) failures++;
  };

  for (const [label, sample, expect] of selfTestCases()) {
    const hits = scanText(sample);
    const got = hits.map((h) => `${h.category}:${h.verdict}`);
    if (expect === null) {
      const real = hits.filter((h) => h.verdict === 'credential' || h.verdict === 'weak');
      check(real.length === 0, `${label}（真命中须为 0）`);
    } else {
      check(got.includes(expect), `${label}（期望 ${expect}）`);
    }
  }

  const s = makeSyntheticSamples();
  // D7 后：纯 hex64 在非哈希上下文中是 credential（原先的「hex 一律误报」就是假绿面）
  const hexReal = scanText(s.hexSecret).filter((h) => h.verdict === 'credential' || h.verdict === 'weak');
  check(hexReal.length > 0, '纯 hex64 在凭据位置产生真命中（D7 已修）');
  const hexHashAway = scanText(s.hashContextHex).filter((h) => h.verdict === 'credential' || h.verdict === 'weak');
  check(hexHashAway.length === 0, '哈希上下文里的 hex64 仍判误报（不误杀摘要）');


  const real = scanTree({ quiet: true });
  check(real.trueHits === 0, `清理后真实树真凭据形态零命中（实得 ${real.trueHits} / 扫描 ${real.scanned} 文件）`);

  console.log(failures === 0 ? 'SELF-TEST-OK' : `SELF-TEST-FAIL(${failures})`);
  return failures === 0 ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
const argv = new Set(process.argv.slice(2));

if (invokedDirectly) {
  try {
    if (argv.has('--self-test')) process.exit(runSelfTest());
    const res = scanTree({ quiet: argv.has('--quiet'), staged: argv.has('--staged') });
    process.exit(res.trueHits === 0 ? 0 : 1);
  } catch (err) {
    console.error('扫描器运行错误:', err?.message ?? err);
    process.exit(2);
  }
}
