// Q5 relay · per-segment chain runner (serially executes package.json test:unit
// segments and records rc / ms / skip so the FAIL *sets* can be diffed).
//
//   node tmp/q5_chain_runner.mjs <label> <out.tsv> [excludeRegex]
//
// rc semantics per segment: 0 = pass, 2 = skip-only (rc=0 + skip marker),
// anything else = FAIL. A segment that prints a skip marker but still has
// real assertions counted is reported as PASS-partial, exactly like the
// 1962 merge report's segment 63 classification.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const [label, out, exclude] = process.argv.slice(2);
if (!label || !out) { console.error('usage: runner <label> <out.tsv> [excludeRegex]'); process.exit(2); }
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const all = pkg.scripts['test:unit'].split('&&').map((s) => s.trim()).filter(Boolean);
const ex = exclude ? new RegExp(exclude) : null;
const segs = all.filter((s) => !(ex && ex.test(s)));

const rows = [];
const t0 = Date.now();
segs.forEach((cmd, i) => {
  const started = Date.now();
  const r = spawnSync(cmd, { shell: true, encoding: 'utf8', timeout: 300000 });
  const ms = Date.now() - started;
  const output = `${r.stdout || ''}${r.stderr || ''}`;
  const rc = r.status === null ? 124 : r.status;
  // skip markers used across the suite
  const skipMarker = /(\d+)\s+skipped|SKIP-ENV|^\s*SKIP[: ]|SKIP:/m.test(output);
  const realAssert = /(\d+)\s+passed/i.test(output) && !/0\s+passed/i.test(output);
  let kind = 'FAIL';
  if (rc === 0) kind = skipMarker ? (realAssert ? 'PASS-partial' : 'SKIP') : 'PASS';
  rows.push({ n: i + 1, rc, ms, kind, cmd, tail: output.trim().split('\n').slice(-3).join(' | ').slice(0, 300) });
  console.log(`[${label}] ${String(i + 1).padStart(3)}/${segs.length} rc=${rc} ${kind} ${ms}ms ${cmd.replace('node tests/', '')}`);
});

const count = (k) => rows.filter((r) => r.kind === k).length;
const fails = rows.filter((r) => r.kind === 'FAIL');
writeFileSync(out, rows.map((r) => [label, r.n, r.rc, r.ms, r.kind, r.cmd, r.tail].join('\t')).join('\n') + '\n');
const summary = {
  label, tree: 'same-worktree', segments: segs.length, excluded: all.length - segs.length,
  pass: count('PASS'), partial: count('PASS-partial'), fail: count('FAIL'), skip: count('SKIP'),
  fail_set: fails.map((f) => `${f.n}:${f.cmd.replace('node tests/', '')} rc=${f.rc}`),
  total_ms: Date.now() - t0,
};
writeFileSync(out.replace(/\.tsv$/, '.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(`SUMMARY ${label} ` + JSON.stringify(summary));
process.exit(0);