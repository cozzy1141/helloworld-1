#!/usr/bin/env node
// r2 真树审计（自写 walk，不调用 SUT 的 scanTree/文件枚举；只 import scanText）
// usage: node tree-audit.mjs <repoRoot> <scannerPath> [out.json]
import { readFileSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.argv[2];
const sut = process.argv[3];
const outPath = process.argv[4];
const { scanText } = await import(pathToFileURL(sut).href);

const MAX_BYTES = 4 * 1024 * 1024;
const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 })
  .split('\n')
  .map((s) => s.trim())
  .filter(Boolean);

const isReal = (h) => h.verdict === 'credential' || h.verdict === 'weak';
let scanned = 0;
let bytes = 0;
let allHits = 0;
let trueHits = 0;
const hitFiles = [];
const reasons = new Map();
const reals = [];

for (const rel of files) {
  if (/^tests\/fixtures\//.test(rel)) continue; // 与 PATH_ALLOWLIST 同口径
  const abs = path.join(root, rel);
  if (!existsSync(abs) || !statSync(abs).isFile()) continue;
  const buf = readFileSync(abs);
  if (buf.length > MAX_BYTES || buf.includes(0)) continue;
  scanned++;
  bytes += buf.length;
  const hits = scanText(buf.toString('utf8'));
  if (!hits.length) continue;
  hitFiles.push({ file: rel, hits: hits.length, real: hits.filter(isReal).length });
  for (const h of hits) {
    allHits++;
    const key = isReal(h) ? `REAL:${h.category}:${h.verdict}` : h.verdict;
    reasons.set(key, (reasons.get(key) || 0) + 1);
    if (isReal(h)) {
      trueHits++;
      reals.push({ file: rel, line: h.line, category: h.category, verdict: h.verdict, length: h.length });
    }
  }
}

const reasonRows = [...reasons.entries()].sort((a, b) => b[1] - a[1]);
const summary = { root, sut, tracked: files.length, scanned, bytes, hitFiles: hitFiles.length, allHits, trueHits, reasons: reasonRows, reals };
if (outPath) {
  const fs = await import('node:fs');
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
}
console.log(`tracked=${files.length} scanned=${scanned} bytes=${bytes} hitFiles=${hitFiles.length} allHits=${allHits} trueHits=${trueHits}`);
for (const [k, v] of reasonRows) console.log(`  ${String(v).padStart(4)}  ${k}`);
process.exit(trueHits === 0 ? 0 : 1);
