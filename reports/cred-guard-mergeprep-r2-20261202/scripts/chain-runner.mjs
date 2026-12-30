#!/usr/bin/env node
/**
 * V5 整链逐段采集器（本 lane 自写，不引用被测 lane 的 chain-runner）。
 *
 * 从 package.json scripts['test:unit'] 按 ' && ' 切段，逐段独立执行（不早停），
 * 记录每段 rc / 耗时 / 失败 tail，并计算「段序列 sha256」用于双侧逐段对照。
 *
 * 用法: node chain-runner.mjs <repoDir> <out.json> [perSegTimeoutMs]
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const [repoDir, outPath, timeoutArg] = process.argv.slice(2);
if (!repoDir || !outPath) {
  console.error('usage: node chain-runner.mjs <repoDir> <out.json> [perSegTimeoutMs]');
  process.exit(2);
}
const perSegTimeout = Number(timeoutArg || 300000);

const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'));
const chain = pkg.scripts['test:unit'];
const segs = chain.split(' && ');
const seqSha256 = crypto.createHash('sha256').update(JSON.stringify(segs)).digest('hex');
const tail = (s, n = 12) => String(s || '').trim().split('\n').slice(-n).join('\n');

const rows = [];
const t0 = Date.now();
for (let i = 0; i < segs.length; i++) {
  const seg = segs[i];
  const st = Date.now();
  const r = spawnSync('bash', ['-c', seg], {
    cwd: repoDir,
    encoding: 'utf8',
    timeout: perSegTimeout,
    env: { ...process.env, GAP_E2E_BASE: process.env.GAP_E2E_BASE || '' },
    maxBuffer: 32 << 20,
  });
  const rc = r.status === null ? `null(signal=${r.signal})` : r.status;
  const row = {
    idx: i + 1,
    seg,
    rc,
    ms: Date.now() - st,
    stdoutBytes: (r.stdout || '').length,
    stderrBytes: (r.stderr || '').length,
  };
  if (rc !== 0) {
    row.stdoutTail = tail(r.stdout);
    row.stderrTail = tail(r.stderr);
  }
  rows.push(row);
  process.stdout.write(`${String(i + 1).padStart(3)}/${segs.length} rc=${rc} ${(row.ms / 1000).toFixed(1)}s  ${seg.slice(0, 90)}\n`);
}

const fails = rows.filter((r) => r.rc !== 0).map((r) => r.idx);
fs.writeFileSync(
  outPath,
  JSON.stringify(
    {
      repoDir,
      segments: segs.length,
      seqSha256,
      failSet: fails,
      elapsedMs: Date.now() - t0,
      rows,
    },
    null,
    2,
  ),
);
console.log(`\nsegments=${segs.length} seqSha256=${seqSha256}`);
console.log(`FAIL set: {${fails.join(',')}}  elapsed=${((Date.now() - t0) / 1000).toFixed(1)}s`);
