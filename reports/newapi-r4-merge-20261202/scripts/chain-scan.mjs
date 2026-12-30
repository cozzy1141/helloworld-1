#!/usr/bin/env node
// 独立整链扫描器（R4 恢复复验 lane r2 自写，不复用 2046 lane 的 run_chain.sh 结论）
// 语义：每段独立进程 + 独立 timeout；rc 为准；SKIP 由「预声明环境缺口集」判定，
// 而不是由被测输出自称（防止 skip 被洗成 PASS）。
// 用法: node chain-scan.mjs <tree> <outPrefix> <tag>
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const [, , tree, outPrefix, tag = 'chain'] = process.argv;
if (!tree || !outPrefix) { console.error('usage: chain-scan.mjs <tree> <outPrefix> <tag>'); process.exit(9); }
const PER_SEG_TIMEOUT_MS = Number(process.env.PER_SEG_TIMEOUT_MS || 240000);
// 预声明：段 115 = tests/test_subscription_payment.mjs，需活 Worker(127.0.0.1:8787)；
// 无服务时记为 SKIP-ENV（BLOCKED-ENV），不得计入 PASS。
const DECLARED_SKIP = new Map([[115, 'needs live worker on :8787 (subscription/topup integration)']]);

const pkg = JSON.parse(readFileSync(path.join(tree, 'package.json'), 'utf8'));
const segs = String(pkg.scripts['test:unit']).split('&&').map((s) => s.trim()).filter(Boolean);
mkdirSync(outPrefix + '.log', { recursive: true });

const rows = [];
const t0 = Date.now();
for (let i = 0; i < segs.length; i++) {
  const idx = i + 1;
  const cmd = segs[i];
  const started = Date.now();
  const r = spawnSync('/bin/bash', ['-c', cmd], {
    cwd: tree,
    encoding: 'utf8',
    timeout: PER_SEG_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GAP_E2E_BASE: '' },
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const rc = r.status === null ? 124 : r.status;
  writeFileSync(`${outPrefix}.log/seg-${String(idx).padStart(3, '0')}.log`, out);
  // 内部 skip 标记扫描（只记录，不改判）：node:test "# skipped N" / 显式 SKIP 行
  const skippedN = [...out.matchAll(/^# skipped (\d+)$/gm)].reduce((a, m) => a + Number(m[1]), 0);
  const skipLine = out.match(/^\s*SKIP[:-]?\s+(.+)$/im);
  rows.push({
    seg: idx, cmd, rc, ms: Date.now() - started,
    bytes: out.length,
    internal_skip: skippedN > 0 || !!skipLine ? { skipped: skippedN, line: skipLine ? skipLine[1].slice(0, 120) : null } : null,
    declared_skip: DECLARED_SKIP.has(idx) ? DECLARED_SKIP.get(idx) : null,
  });
  process.stderr.write(`${idx}/${segs.length} rc=${rc} ${Date.now() - started}ms ${cmd.slice(0, 60)}\n`);
}

const pass = rows.filter((r) => r.rc === 0).map((r) => r.seg);
const skipped = rows.filter((r) => r.rc !== 0 && r.declared_skip).map((r) => r.seg);
const fail = rows.filter((r) => r.rc !== 0 && !r.declared_skip).map((r) => r.seg);
const unexpectedPass = rows.filter((r) => r.rc === 0 && r.declared_skip).map((r) => r.seg);
const internalSkip = rows.filter((r) => r.internal_skip);
const summary = {
  tag, tree, segs: segs.length, ran: rows.length,
  rc_vector: rows.map((r) => r.rc),
  pass_set: pass, fail_set: fail, skip_set: skipped, declared_skip_passed: unexpectedPass,
  ledger: { PASS: pass.length, FAIL: fail.length, SKIP: skipped.length, total: rows.length },
  internal_skip: internalSkip.map((r) => ({ seg: r.seg, ...r.internal_skip })),
  elapsed_ms: Date.now() - t0,
  rows,
};
writeFileSync(outPrefix + '.json', JSON.stringify(summary, null, 1));
writeFileSync(outPrefix + '.tsv', rows.map((r) => `${r.seg}\t${r.rc}\t${r.cmd}`).join('\n') + '\n');
console.log(JSON.stringify({ tag, segs: segs.length, ledger: summary.ledger, fail_set: fail, skip_set: skipped, declared_skip_passed: unexpectedPass, internal_skip: summary.internal_skip, elapsed_ms: summary.elapsed_ms }));
process.exit(0);
