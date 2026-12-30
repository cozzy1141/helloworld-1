#!/usr/bin/env node
// r2 整链逐段采集器（自写，不复用 1945 脚本）
// 逐段执行 package.json scripts['test:unit'] 的每一条（以 && 分隔），记录 rc 与 tail。
// 默认跑满全部段（不因某段失败而早停），以便双侧 FAIL 集可直接比对。
// usage: node chain-runner.mjs <repoRoot> <out.json> [maxSecondsPerSegment]
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const root = process.argv[2];
const outPath = process.argv[3];
const perSeg = Number(process.argv[4] || 180);

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const chain = pkg.scripts['test:unit'];
const segments = chain.split('&&').map((s) => s.trim()).filter(Boolean);

const rows = [];
const started = Date.now();
for (let i = 0; i < segments.length; i++) {
  const cmd = segments[i];
  const t0 = Date.now();
  const res = spawnSync('/bin/sh', ['-c', cmd], {
    cwd: root,
    encoding: 'utf8',
    timeout: perSeg * 1000,
    maxBuffer: 32 << 20,
  });
  const rc = res.status === null ? 124 : res.status; // timeout / signal
  const tail = `${res.stdout || ''}${res.stderr || ''}`.trim().split('\n').slice(-4).join(' | ');
  rows.push({ index: i + 1, cmd, rc, ms: Date.now() - t0, tail: tail.slice(0, 400) });
  console.log(`[${i + 1}/${segments.length}] rc=${rc} ${Date.now() - t0}ms ${cmd}`);
  if (rc !== 0) console.log(`  tail: ${tail.slice(0, 200)}`);
}

const fails = rows.filter((r) => r.rc !== 0).map((r) => r.index);
const summary = {
  root,
  segments: segments.length,
  chainSha256: (await import('node:crypto')).createHash('sha256').update(chain).digest('hex'),
  ranAll: rows.length,
  failed: fails,
  failDetail: rows.filter((r) => r.rc !== 0).map((r) => ({ index: r.index, cmd: r.cmd, rc: r.rc, tail: r.tail })),
  wallMs: Date.now() - started,
  rows,
};
writeFileSync(outPath, JSON.stringify(summary, null, 2));
console.log(`\nsegments=${segments.length} failed=[${fails.join(',')}] wall=${(summary.wallMs / 1000).toFixed(1)}s chainSha256=${summary.chainSha256}`);
