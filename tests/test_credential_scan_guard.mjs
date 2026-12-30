// 入仓凭据形态守卫 —— 测试断言层（历史凭据清理刀 / 2026-12-02）
//
// 目的：把 tools/scan-credentials.mjs 固化为 test:unit 整链的一部分，
//       使「已跟踪文件中出现真凭据形态」成为**测试失败**，而不是靠人工巡检。
//
// 断言分层：
//   1. 清理后真实树零真凭据命中（防回归）。
//   2. 注入合成假凭据到真实树 → 守卫必须命中并退出码非 0（防守卫失效）。
//   2b. D7 收紧：全大写 bearer / 纯 hex64 / 带 padding base64 / Bot 头 / X-Api-Key /
//       连接串口令 / JWT 三段式 —— 逐项植入必须变红；移除后回到 rc=0。
//   2d. r2（1945 三缺口）：40-hex 绑 api_key（小写/大写）/ 44 字符无 padding base64 /
//       redis://:pass@host 空用户名 —— 逐项植入必须变红；非绑定 40-hex、无口令连接串、
//       长 URL 路径 —— 植入必须仍 rc=0（防收过度）。
//   2c. 白名单不误杀：tests/fixtures/** 路径白名单 + 占位/哈希上下文样本。
//   3. 合成样本逐类命中 / 结构性噪声逐类不误报（防精度退化）。
//   4. 样本全部由公开种子确定性生成，源码内无可匹配字面量，绝不用真值。
//
// usage: node tests/test_credential_scan_guard.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { scanText, selfTestCases, makeSyntheticSamples } from '../tools/scan-credentials.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const scanner = join(root, 'tools/scan-credentials.mjs');
let checks = 0;

function t(name, fn) {
  try {
    fn();
    checks++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}\n        ${err.message}`);
    process.exitCode = 1;
  }
}

const isReal = (h) => h.verdict === 'credential' || h.verdict === 'weak';

function runScanner(args) {
  return spawnSync(process.execPath, [scanner, ...args], { cwd: root, encoding: 'utf8', timeout: 180000 });
}

// ---- 1. 真实树零命中 ----
t('清理后真实树：已跟踪文件零真凭据形态', () => {
  const res = runScanner(['--quiet']);
  assert.ok(res.status !== 2, `扫描器运行错误: ${res.stderr}`);
  assert.equal(
    res.status,
    0,
    '扫描器报告存在真凭据形态命中（定位：node tools/scan-credentials.mjs）',
  );
});

// ---- 2. 注入合成假凭据到真实树 → 必须命中（证明守卫对"再入仓"有效） ----
function withInjectedFile(rel, content, fn) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  try {
    const tracked = spawnSync('git', ['add', '-f', '-N', rel], { cwd: root, encoding: 'utf8' });
    assert.equal(tracked.status, 0, `git add -N 失败: ${tracked.stderr}`);
    return fn();
  } finally {
    spawnSync('git', ['rm', '-q', '--cached', '--force', rel], { cwd: root });
    if (existsSync(abs)) rmSync(abs, { force: true });
  }
}

t('注入合成假凭据样本 → 守卫命中且退出码非 0', () => {
  const s = makeSyntheticSamples('injection-probe-seed-20261202');
  withInjectedFile(
    'tmp/guard-injection-probe.json',
    // 合成值：公开种子确定性生成，不是任何真实凭据
    JSON.stringify(
      {
        synthetic_probe: 'credential-scan guard injection test',
        bearer: s.bearer,
        token: s.openai.replace(/^k = /, ''),
        aws: s.aws.replace(/^id = /, ''),
      },
      null,
      1,
    ),
    () => {
      const res = runScanner(['--quiet']);
      assert.equal(res.status, 1, `注入后守卫未命中（status=${res.status}）——守卫失效`);
      const listed = runScanner([]);
      assert.ok(listed.stdout.includes('tmp/guard-injection-probe.json'), '注入文件未出现在扫描报告中');
    },
  );
});

// ---- 2b. D7 六类形态：逐项植入真实树 → 每一项都必须变红 ----
const D7_FORMS = [
  ['全大写 bearer', 'upperBearer'],
  ['纯 hex64 高熵', 'hexSecret'],
  ['base64 带 padding', 'b64Padded'],
  ['Authorization: Bot <长串>', 'botHeader'],
  ['X-Api-Key: <长串>', 'xApiKey'],
  ['连接串 postgres://user:pass@host/db', 'connStr'],
  ['JWT 三段式', 'jwt3'],
];

for (const [label, key] of D7_FORMS) {
  t(`D7 植入必红：${label}`, () => {
    const s = makeSyntheticSamples('d7-injection-seed-20261202');
    withInjectedFile(`tmp/d7-probe-${key}.txt`, `# synthetic probe, fake value
${s[key]}
`, () => {
      const res = runScanner(['--quiet']);
      assert.equal(res.status, 1, `植入 ${key} 后守卫未命中（status=${res.status}）—— 假绿面`);
    });
  });
}

// ---- 2d. r2：1945 复验三缺口，逐项植入必红；负向对照必须仍绿 ----
const R2_RED_FORMS = [
  ['40-hex 小写绑 api_key', 'hex40BoundL'],
  ['40-hex 大写绑 api_key', 'hex40BoundU'],
  ['无 padding base64(44)', 'b64Raw'],
  ['空用户名连接串 redis://:p@h', 'connStrEmptyUser'],
];

for (const [label, key] of R2_RED_FORMS) {
  t(`r2 植入必红：${label}`, () => {
    const s = makeSyntheticSamples('r2-injection-seed-20261202');
    withInjectedFile(`tmp/r2-probe-${key}.txt`, `# synthetic probe, fake value
${s[key]}
`, () => {
      const res = runScanner(['--quiet']);
      assert.equal(res.status, 1, `植入 ${key} 后守卫未命中（status=${res.status}）—— 缺口未闭合`);
    });
  });
}

t('r2 负向对照：非绑定 40-hex / 无口令连接串 / 长 URL 路径 → rc=0', () => {
  const s = makeSyntheticSamples('r2-negative-seed-20261202');
  withInjectedFile(
    'tmp/r2-probe-negative.txt',
    [s.gitSha1Unbound, s.connStrNoPass, s.connStrNoPassPg, s.longUrlPath].join('\n') + '\n',
    () => {
      const res = runScanner(['--quiet']);
      assert.equal(res.status, 0, `负向对照被误杀（status=${res.status}）—— 收得过宽`);
    },
  );
});

t('D7 探测移除后守卫回到 rc=0（还原可证）', () => {
  const res = runScanner(['--quiet']);
  assert.equal(res.status, 0, '探测移除后真实树应为 0 命中');
});

// ---- 2c. 白名单不误杀（逐类） ----
t('白名单：tests/fixtures/** 内的合成串不产生命中', () => {
  const s = makeSyntheticSamples('fixtures-allowlist-seed-20261202');
  const dir = join(root, 'tests/fixtures');
  // 卫生：只有当 fixtures 目录是本探针新建的，才允许事后回收它。
  const createdDir = !existsSync(dir);
  withInjectedFile('tests/fixtures/cred-probe.txt', `${s.fixtureHex}\n${s.fixtureB64}\n`, () => {
    const res = runScanner(['--quiet']);
    assert.equal(res.status, 0, `路径白名单失效（status=${res.status}）`);
  });
  // 只清本探针自建的文件；已跟踪的 tests/fixtures/** 必须原封不动
  // （历史上这里整目录 rmSync，删掉 nq02 golden 导致后续链段 ENOENT 假红）。
  rmSync(join(dir, 'cred-probe.txt'), { force: true });
  if (createdDir) rmSync(dir, { recursive: true, force: true });
});

// ---- 3. 合成样本 / 噪声分类准确性（与 --self-test 共用同一用例表） ----
for (const [label, sample, expect] of selfTestCases()) {
  t(`分类：${label}`, () => {
    const hits = scanText(sample);
    if (expect === null) {
      assert.equal(hits.filter(isReal).length, 0, `真命中应为 0，实得 ${JSON.stringify(hits.map((h) => h.verdict))}`);
      return;
    }
    const got = hits.map((h) => `${h.category}:${h.verdict}`);
    assert.ok(got.includes(expect), `期望 ${expect}，实得 [${got.join(',')}]`);
  });
}

// ---- 4. 守卫自证总闸 ----
t('守卫自证：--self-test 全绿（SELF-TEST-OK）', () => {
  const res = runScanner(['--self-test']);
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  assert.ok(out.includes('SELF-TEST-OK'), `自证未通过:\n${out.trim().split('\n').slice(-6).join('\n')}`);
  assert.equal(res.status, 0, '--self-test 退出码非 0');
});

// ---- 5. 清理后的回归保障：注入探测不得留痕 ----
t('探测结束：工作树已跟踪文件不含探测残留', () => {
  const res = spawnSync('git', ['ls-files', '--', 'tmp/guard-injection-probe.json', 'tmp/d7-probe-*.txt', 'tmp/r2-probe-*.txt', 'tests/fixtures/cred-probe.txt'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal((res.stdout || '').trim(), '', '注入探测文件仍留在索引中');
});

// ---- 6. fixtures 卫生：探针不得删除已跟踪的 tests/fixtures/** ----
t('探测结束：已跟踪 fixtures 未被删除（nq02 golden 等在位）', () => {
  const res = spawnSync('git', ['ls-files', '-d', '--', 'tests/fixtures'], { cwd: root, encoding: 'utf8' });
  assert.equal((res.stdout || '').trim(), '', `fixtures 被探针删除：\n${res.stdout}`);
});

console.log(`\ncredential-scan-guard: ${checks} 项断言${process.exitCode ? ' — 存在失败' : '全部通过'}`);
