#!/usr/bin/env node
/**
 * V2 独立样本矩阵（本 lane 自写；只 import 被测 SUT 的 scanText，不复用其
 * makeSyntheticSamples / selfTestCases / 测试文件）。
 *
 * 覆盖 1945 判 PARTIAL 的三处缺口：
 *   G1 40-hex 豁免的「绑定前提下 + 小写口径」
 *   G2 base64 无 padding（={0,2}）及 padding 0/1/2 三态
 *   G3 连接串空用户名（{0,64}）与单字符用户名
 * 另加 NEG 负例（git sha 非绑定、真树结构串、无口令连接串、哈希上下文、资源 id 等）。
 *
 * 用法: node v2-matrix.mjs <sut.mjs> <out.json>
 * 判定口径（与 1945 V2/V6 一致）：real = verdict ∈ {credential, weak}；real>0 ⇔ 守卫 rc=1。
 * 输出仅「前缀 4 + 长度」，不回显完整样本值。
 */
import fs from 'node:fs';
import { makePicker, ALPHA, safeSummary } from './prng.mjs';

const SUT = process.argv[2];
const OUT = process.argv[3];
if (!SUT || !OUT) {
  console.error('usage: node v2-matrix.mjs <sut.mjs> <out.json>');
  process.exit(2);
}

const SEED = 'guardr2-verify-lane::20261202T1250Z::v2';
const pick = makePicker(SEED);
const hexL = (n) => pick(ALPHA.lowerHex, n);
const hexU = (n) => pick(ALPHA.upperHex, n);
const b64 = (n) => pick(ALPHA.b64, n);
const an = (n) => pick(ALPHA.alnum, n);
const user = (n) => pick(ALPHA.alnum, n);

// 40-hex 混合大小写（非 git 对象 id 形态）
const mixed40 = hexL(40).split('').map((c, i) => (i % 3 === 0 ? c.toUpperCase() : c)).join('');
// 40-hex 小写，用于「非绑定」对照
const unboundLower40 = hexL(40);
const unboundUpper40 = hexU(40);

// base64 变体（真实 base64 字母表，含 g-z / + /，避免落入纯 hex 规则）
const b64NoPad44 = b64(44);
const b64NoPad40 = b64(40);
const b64Pad1 = b64(43) + '=';
const b64Pad2 = b64(42) + '==';
// 真树结构串（Vertex 长 URL 路径，与仓内 tests/test_gap006_vertex.mjs 同型；
// 这里是本 lane 重写的同类字面量，不是复制文件内容）
const realTreeUrl =
  "url = 'https://probe.internal/v1/projects/lane-r2/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent'";

const ROWS = [
  // ---------------- G1: 40-hex 绑定前提 + 小写口径 ----------------
  { id: 'G1-bound-lower-api_key', gap: 'G1', fix: 'hex', expect: 'RED',
    text: `api_key = "${unboundLower40}"`, note: '小写 40-hex 绑 api_key' },
  { id: 'G1-bound-upper-api_key', gap: 'G1', fix: 'hex', expect: 'RED',
    text: `api_key = "${unboundUpper40}"`, note: '大写 40-hex 绑 api_key' },
  { id: 'G1-bound-mixed-client_secret', gap: 'G1', fix: 'hex', expect: 'RED',
    text: `client_secret: ${mixed40}`, note: '混合大小写 40-hex 绑 client_secret（无引号）' },
  { id: 'G1-bound-capital-Key', gap: 'G1', fix: 'hex', expect: 'RED',
    text: `Key = "${unboundLower40}"`, note: '大写绑定名 Key = 40-hex' },
  { id: 'G1-unbound-lower-refs', gap: 'G1', fix: null, expect: 'GREEN',
    text: `- ${unboundLower40} refs/heads/main`, note: '小写 40-hex 非绑定（git 对象 id 形态）必须仍豁免' },
  { id: 'G1-unbound-upper-refs', gap: 'G1', fix: 'hex', expect: 'RED',
    text: `- ${unboundUpper40} refs/heads/main`, note: '大写 40-hex 非绑定：不是 git 对象 id 形态，收紧后判红' },

  // ---------------- G2: base64 padding 0/1/2 ----------------
  { id: 'G2-nopad-44-quoted', gap: 'G2', fix: 'b64', expect: 'RED',
    text: `token = "${b64NoPad44}"`, note: '44 字符无 padding 引号字面量' },
  { id: 'G2-nopad-40-boundary', gap: 'G2', fix: 'b64', expect: 'RED',
    text: `api_key: ${b64NoPad40}`, note: '40 字符无 padding（规则下界）绑 api_key' },
  { id: 'G2-pad1-quoted', gap: 'G2', fix: null, expect: 'RED',
    text: `chunk = "${b64Pad1}"`, note: '1 个 = padding' },
  { id: 'G2-pad2-quoted', gap: 'G2', fix: null, expect: 'RED',
    text: `payload = "${b64Pad2}"`, note: '2 个 = padding' },
  { id: 'G2-nopad-url-path', gap: 'G2', fix: null, expect: 'GREEN',
    text: realTreeUrl, note: '无 padding 的长 URL 路径不得误杀' },

  // ---------------- G3: 连接串空/单字符用户名 ----------------
  { id: 'G3-empty-user-redis', gap: 'G3', fix: 'conn', expect: 'RED',
    text: `redis://:${user(20)}@cache.probe.internal:6379/0`, note: 'redis 空用户名' },
  { id: 'G3-empty-user-postgres', gap: 'G3', fix: 'conn', expect: 'RED',
    text: `postgres://:${user(24)}@db.probe.internal:5432/app`, note: 'postgres 空用户名' },
  { id: 'G3-single-char-user', gap: 'G3', fix: null, expect: 'RED',
    text: `redis://u:${user(18)}@cache.probe.internal:6379/0`, note: '单字符用户名' },
  { id: 'G3-named-user-mongodb', gap: 'G3', fix: null, expect: 'RED',
    text: `mongodb+srv://svc:${user(22)}@c0.probe.internal/db`, note: '具名用户（回归对照）' },
  { id: 'G3-no-password-redis', gap: 'G3', fix: null, expect: 'GREEN',
    text: 'redis://cache.probe.internal:6379/0', note: '无口令连接串不得误杀' },

  // ---------------- NEG: ≥6 独立负例 ----------------
  { id: 'NEG-git-sha-receipt', gap: 'NEG', fix: null, expect: 'GREEN',
    text: `回执：ls-remote 实测 @ ${unboundLower40}`, note: 'git sha 非绑定（回执行）' },
  { id: 'NEG-git-sha-lsremote-row', gap: 'NEG', fix: null, expect: 'GREEN',
    text: `${unboundLower40}\trefs/heads/migration/lane`, note: 'git sha 非绑定（ls-remote 两列格式）' },
  { id: 'NEG-real-tree-vertex-url', gap: 'NEG', fix: null, expect: 'GREEN',
    text: realTreeUrl, note: '真树结构串：Vertex 长 URL 路径' },
  { id: 'NEG-conn-no-password-pg', gap: 'NEG', fix: null, expect: 'GREEN',
    text: 'postgres://probe@db.probe.internal:5432/app', note: '无口令连接串（user-only）' },
  { id: 'NEG-conn-placeholder-pass', gap: 'NEG', fix: null, expect: 'GREEN',
    text: 'postgres://user:xxxx@db.probe.internal/app', note: '占位口令 xxxx' },
  { id: 'NEG-hash-context-hex64', gap: 'NEG', fix: null, expect: 'GREEN',
    text: `sha256 = ${hexL(64)}`, note: '哈希上下文 hex64' },
  { id: 'NEG-resource-id-32hex', gap: 'NEG', fix: null, expect: 'GREEN',
    text: `kv_namespaces: [{ binding: 'KV', id: '${hexL(32)}' }]`, note: 'Cloudflare 资源 id 绑定' },
  { id: 'NEG-code-identifier', gap: 'NEG', fix: null, expect: 'GREEN',
    text: 'headers.authorization: signed.authorization', note: '代码标识符引用' },
  { id: 'NEG-inline-asset', gap: 'NEG', fix: null, expect: 'GREEN',
    text: `const PNG =\n  '${b64(88)}==';\n// image/png fixture`, note: '内联图片资产上下文' },
];

const { scanText } = await import(SUT);
const isReal = (h) => h.verdict === 'credential' || h.verdict === 'weak';

/** 观察项（不参与 V2 判定）：记录与本刀三门禁无关、预存在的口径边界。 */
const OBSERVATIONS = [
  { id: 'O1-hash-context-keyword-blob', gap: 'OBS', fix: null, expect: 'GREEN',
    text: `blob = "${b64Pad1}"`, note: '变量名 blob 触发 hash-context 豁免（HASH_CONTEXT_RE 含 \\bblob\\b）' },
  { id: 'O2-hash-context-keyword-commit', gap: 'OBS', fix: null, expect: 'GREEN',
    text: `commit = "${b64NoPad44}"`, note: '变量名 commit 触发 hash-context 豁免' },
  { id: 'O3-conn-short-pass-3', gap: 'OBS', fix: null, expect: 'GREEN',
    text: `redis://u:${'ab9'}@cache.probe.internal:6379/0`, note: '口令长度 3 < 规则下界 4（设计下界，非本刀缺口）' },
];

const rows = ROWS.map((r) => {
  const hits = scanText(r.text);
  const real = hits.filter(isReal);
  const actual = real.length ? 'RED' : 'GREEN';
  return {
    id: r.id,
    gap: r.gap,
    fix: r.fix,
    expect: r.expect,
    actual,
    ok: actual === r.expect,
    realHits: real.length,
    cats: [...new Set(real.map((h) => h.category))].join(',') || '-',
    verdicts: [...new Set(real.map((h) => h.verdict))].join(',') || '-',
    sample: safeSummary(r.text.replace(/^[A-Za-z_.-]+\s*[:=]\s*/, '').replace(/["']/g, '')),
    note: r.note,
  };
});

const observations = OBSERVATIONS.map((r) => {
  const hits = scanText(r.text);
  const real = hits.filter(isReal);
  return { id: r.id, actual: real.length ? 'RED' : 'GREEN', expect: r.expect, ok: (real.length ? 'RED' : 'GREEN') === r.expect,
    cats: [...new Set(real.map((h) => h.category))].join(',') || '-', note: r.note };
});

const mismatches = rows.filter((r) => !r.ok).map((r) => r.id);
const gapCounts = {};
for (const r of rows) {
  if (r.expect !== 'RED') continue;
  gapCounts[r.gap] = (gapCounts[r.gap] || 0) + 1;
}
fs.writeFileSync(
  OUT,
  JSON.stringify(
    {
      sut: SUT,
      seed: SEED,
      total: rows.length,
      positivesByGap: gapCounts,
      rows,
      observations,
      mismatches,
      expectedFlips: Object.fromEntries(
        ['hex', 'b64', 'conn'].map((f) => [
          f,
          rows.filter((r) => r.fix === f && r.expect === 'RED').map((r) => r.id),
        ]),
      ),
    },
    null,
    2,
  ),
);

for (const r of rows) {
  console.log(
    `${r.id.padEnd(30)} ${r.gap.padEnd(4)} expect=${r.expect.padEnd(5)} actual=${r.actual.padEnd(5)} ${
      r.ok ? 'PASS' : 'FAIL'
    } cats=${r.cats} ${r.sample}`,
  );
}
console.log(
  `\n#V2 total=${rows.length} pass=${rows.length - mismatches.length} fail=${mismatches.length} ` +
    `positives=${JSON.stringify(gapCounts)}`,
);
console.log('\n#OBS(不参与判定)');
for (const o of observations) console.log(`${o.id.padEnd(32)} expect=${o.expect} actual=${o.actual} ${o.ok ? 'as-expected' : 'CHANGED'} cats=${o.cats}  ${o.note}`);
if (mismatches.length) console.log('MISMATCH:', mismatches.join(','));
