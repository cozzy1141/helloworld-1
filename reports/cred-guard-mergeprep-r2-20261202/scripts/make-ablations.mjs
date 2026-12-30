#!/usr/bin/env node
/**
 * V4 消融配方生成器：把 r2 的三处修复分别回退成 r1 形态，写入 /tmp 影子副本
 * （绝不入仓）。每处替换都断言「恰好命中 1 次」，避免静默改错位置。
 *
 * 用法: node make-ablations.mjs <原SUT> <输出目录>
 * 输出: a-hex.mjs / b-b64.mjs / c-conn.mjs + 各变体 sha256
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SRC = process.argv[2];
const OUTDIR = process.argv[3];
if (!SRC || !OUTDIR) {
  console.error('usage: node make-ablations.mjs <sut.mjs> <outdir>');
  process.exit(2);
}
const original = fs.readFileSync(SRC, 'utf8');

const ABLATIONS = [
  {
    id: 'a-hex',
    desc: '回退 40-hex 修复：去掉「非凭据绑定」前提并恢复 /i（r1 原形态）',
    from: 'if (!hasCredentialBinding(line, start) && /^[0-9a-f]{40}$/.test(match)) {',
    to: 'if (/^[0-9a-f]{40}$/i.test(match)) {',
  },
  {
    id: 'b-b64',
    desc: '回退 base64 修复：entropy-b64 的 {0,2} 恢复为 {1,2}（无 padding 不匹配）',
    from: 're: /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])/g },',
    to: 're: /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{40,}={1,2}(?![A-Za-z0-9+/=])/g },',
  },
  {
    id: 'c-conn',
    desc: '回退连接串修复：用户名段 {0,64} 恢复为 {1,64}（空用户名不匹配）',
    from: `[^\\s:@/"'\`]{0,64}:[^\\s@/"'\`]{4,}@`,
    to: `[^\\s:@/"'\`]{1,64}:[^\\s@/"'\`]{4,}@`,
  },
];

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
fs.mkdirSync(OUTDIR, { recursive: true });

const manifest = { source: SRC, sourceSha256: sha256(original), variants: [] };
for (const a of ABLATIONS) {
  const count = original.split(a.from).length - 1;
  if (count !== 1) {
    console.error(`ABORT: ${a.id} 的 from 片段命中 ${count} 次（应为 1），拒绝生成`);
    process.exit(3);
  }
  const patched = original.replace(a.from, a.to);
  if (patched === original || patched.includes(a.from)) {
    console.error(`ABORT: ${a.id} 替换未生效或残留原片段`);
    process.exit(3);
  }
  const file = path.join(OUTDIR, `${a.id}.mjs`);
  fs.writeFileSync(file, patched);
  const rec = { id: a.id, desc: a.desc, file, sha256: sha256(patched), from: a.from, to: a.to };
  manifest.variants.push(rec);
  console.log(`${a.id}: ${file}  sha256=${rec.sha256}`);
  console.log(`  - ${a.from}`);
  console.log(`  + ${a.to}`);
}
fs.writeFileSync(path.join(OUTDIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`\nsource sha256=${manifest.sourceSha256}`);
