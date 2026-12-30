#!/usr/bin/env node
/**
 * V2/V5 真树全量审计（本 lane 自写 walk，不调用 SUT 的 scanTree / listFiles）。
 *
 * 遍历「git 已跟踪文件」（git ls-tree 枚举 HEAD 树，再按工作树根读内容），
 * 跳过二进制（含 NUL）与 >4MB 文件，只 import SUT 的 scanText 做单行形态判定。
 * 输出每条命中的 path:line:category:verdict（不含匹配值），并给出按 verdict 的分布。
 *
 * 用法: node tree-audit.mjs <treeRoot> <sut.mjs> <out.json> [--include-allowlist]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const [treeRoot, sutPath, outPath, ...flags] = process.argv.slice(2);
if (!treeRoot || !sutPath || !outPath) {
  console.error('usage: node tree-audit.mjs <treeRoot> <sut.mjs> <out.json> [--include-allowlist]');
  process.exit(2);
}
const includeAllowlist = flags.includes('--include-allowlist');

// 结构白名单（与 SUT 的 PATH_ALLOWLIST 同义：tests/fixtures/** 是合成夹具目录）
const isAllowlisted = (rel) => /^tests\/fixtures\//.test(rel);

const files = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], {
  cwd: treeRoot,
  encoding: 'utf8',
  maxBuffer: 64 << 20,
})
  .split('\n')
  .map((s) => s.trim())
  .filter(Boolean);

const { scanText } = await import(sutPath);
const isReal = (h) => h.verdict === 'credential' || h.verdict === 'weak';

const hits = [];
let scanned = 0;
let skippedBinary = 0;
let skippedLarge = 0;
let skippedMissing = 0;
let skippedAllowlist = 0;
let bytes = 0;

for (const rel of files) {
  if (!includeAllowlist && isAllowlisted(rel)) {
    skippedAllowlist++;
    continue;
  }
  const abs = path.join(treeRoot, rel);
  let buf;
  try {
    buf = fs.readFileSync(abs);
  } catch {
    skippedMissing++;
    continue;
  }
  if (buf.length > 4 * 1024 * 1024) {
    skippedLarge++;
    continue;
  }
  if (buf.includes(0)) {
    skippedBinary++;
    continue;
  }
  scanned++;
  bytes += buf.length;
  const list = scanText(buf.toString('utf8'));
  for (const h of list) hits.push({ file: rel, line: h.line, category: h.category, verdict: h.verdict });
}

const byVerdict = {};
for (const h of hits) byVerdict[h.verdict] = (byVerdict[h.verdict] || 0) + 1;
const realHits = hits.filter(isReal);
const perFile = {};
for (const h of hits) perFile[h.file] = (perFile[h.file] || 0) + 1;

const out = {
  treeRoot,
  sut: sutPath,
  trackedFiles: files.length,
  scanned,
  skippedBinary,
  skippedLarge,
  skippedAllowlist,
  skippedMissing,
  bytes,
  totalHits: hits.length,
  realHits: realHits.length,
  realHitList: realHits,
  byVerdict,
  hitFiles: Object.keys(perFile).length,
  perFile,
  hits,
};
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));

console.log(`tree=${treeRoot}`);
console.log(`sut=${sutPath}`);
console.log(`tracked=${files.length} scanned=${scanned} bytes=${bytes} binary=${skippedBinary} large=${skippedLarge} allowlist=${skippedAllowlist} missing=${skippedMissing}`);
console.log(`hits=${hits.length} hitFiles=${out.hitFiles} REAL=${realHits.length}`);
console.log('byVerdict:', JSON.stringify(byVerdict));
