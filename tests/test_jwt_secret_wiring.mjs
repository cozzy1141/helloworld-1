// newapi · JWT_SECRET + commit 标记的「接线」断言（deploy 前置守卫 / 运行时守卫 / .cnb.yml）。
//   node tests/test_jwt_secret_wiring.mjs
//
// 目的：把三层接线钉死在测试里，任何一层被改回「静默放行」都会红：
//   1. 运行时守卫  src/jwt_secret.js  —— 有值放行；缺失/空白在生产环境拦截。
//   2. 部署前置守卫 scripts/deploy_preflight.sh —— 有值退出 0；缺失/空/纯空白退出非 0，且不回显值。
//   3. 流水线接线  .cnb.yml / .github/workflows/deploy.yml / scripts/deploy.sh / wrangler.toml
//      —— 变量名、secret-vs-var、commit 变量名三层一致（防止再次出现 20261209 的 `KEY: $KEY` 自遮蔽）。
//
// 测试里出现的 JWT_SECRET 值都是本文件内的假值，不是任何真实凭据。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SECRET_ENV, ENVIRONMENT_ENV, PRODUCTION, DEV_FALLBACK_SECRET,
  hasJwtSecret, isProduction, jwtSecret, tokenKeySecret,
} from '../src/jwt_secret.js';
import { sessionSecret, signSid, verifySid } from '../src/auth/session.js';
import { COMMIT_ENV } from '../src/build_info.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

const FAKE_TOKEN = 'test-only-cloudflare-token-NOT-A-CREDENTIAL';
const FAKE_ACCOUNT = 'test-only-account-id-0000000000000000';
const FAKE_JWT = 'test-only-jwt-secret-NOT-A-CREDENTIAL-0123456789';
const IDENTITIES = [FAKE_TOKEN, FAKE_ACCOUNT, FAKE_JWT];

let passed = 0;
let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

// ---------------------------------------------------------------- 运行时守卫
await t('env name and dev fallback are stable', () => {
  assert.equal(SECRET_ENV, 'JWT_SECRET');
  assert.equal(ENVIRONMENT_ENV, 'ENVIRONMENT');
  assert.equal(PRODUCTION, 'production');
  assert.equal(DEV_FALLBACK_SECRET, 'dev-only-insecure-secret-change-me');
});

await t('jwtSecret returns the injected value verbatim', () => {
  assert.equal(jwtSecret({ JWT_SECRET: FAKE_JWT }), FAKE_JWT);
  // Whitespace inside a real value is preserved (no silent re-keying).
  assert.equal(jwtSecret({ JWT_SECRET: '  padded  ' }), '  padded  ');
  assert.equal(hasJwtSecret({ JWT_SECRET: FAKE_JWT }), true);
});

await t('production refuses missing / empty / whitespace-only JWT_SECRET', () => {
  for (const env of [
    { ENVIRONMENT: 'production' },
    { ENVIRONMENT: 'production', JWT_SECRET: '' },
    { ENVIRONMENT: 'production', JWT_SECRET: null },
    { ENVIRONMENT: 'production', JWT_SECRET: '   ' },
    { ENVIRONMENT: ' Production ', JWT_SECRET: '\t\n' },
  ]) {
    assert.equal(isProduction(env), true);
    assert.equal(hasJwtSecret(env), false);
    assert.throws(() => jwtSecret(env), /JWT_SECRET.*missing or blank/i);
  }
  // A present secret still passes in production.
  assert.equal(jwtSecret({ ENVIRONMENT: 'production', JWT_SECRET: FAKE_JWT }), FAKE_JWT);
});

await t('local dev / unit tests keep the documented dev fallback', () => {
  for (const env of [undefined, {}, { ENVIRONMENT: 'local' }, { ENVIRONMENT: 'verification' }]) {
    assert.equal(isProduction(env || {}), false);
    assert.equal(jwtSecret(env), DEV_FALLBACK_SECRET);
  }
});

await t('TOKEN_KEY_SECRET override still fails closed when it is blank', () => {
  assert.equal(tokenKeySecret({ TOKEN_KEY_SECRET: FAKE_JWT }), FAKE_JWT);
  assert.equal(tokenKeySecret({ TOKEN_KEY_SECRET: '  ', JWT_SECRET: FAKE_JWT }), FAKE_JWT);
  assert.throws(() => tokenKeySecret({ ENVIRONMENT: 'production', TOKEN_KEY_SECRET: ' ' }), /JWT_SECRET/);
});

await t('session helpers use the same guard (sign/verify round-trip, prod fail-closed)', async () => {
  const env = { JWT_SECRET: FAKE_JWT };
  assert.equal(sessionSecret(env), FAKE_JWT);
  const sid = 'a'.repeat(64);
  const sig = await signSid(env, sid);
  assert.equal(await verifySid(env, sid, sig), true);
  assert.equal(await verifySid({ JWT_SECRET: 'other' }, sid, sig), false);

  const prod = { ENVIRONMENT: 'production' };
  assert.throws(() => sessionSecret(prod), /JWT_SECRET/);
  await assert.rejects(() => signSid(prod, sid), /JWT_SECRET/);
  // Verification degrades to "no session" instead of throwing on a bad request.
  assert.equal(await verifySid(prod, sid, sig), false);
});

// -------------------------------------------------------------- 部署前置守卫
function runPreflight(env) {
  return spawnSync('bash', ['scripts/deploy_preflight.sh'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME || '/tmp',
      ...env,
    },
  });
}

await t('deploy preflight passes when all three variables are injected', () => {
  const r = runPreflight({
    CLOUDFLARE_API_TOKEN: FAKE_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: FAKE_ACCOUNT,
    JWT_SECRET: FAKE_JWT,
  });
  assert.equal(r.status, 0, r.stderr);
  for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'JWT_SECRET']) {
    assert.match(`${r.stdout}${r.stderr}`, new RegExp(name));
  }
  // 断言守卫本身不回显任何值（无论 stdout 还是 stderr）。
  const output = `${r.stdout}${r.stderr}`;
  for (const value of IDENTITIES) assert.equal(output.includes(value), false, 'preflight leaked a value');
});

await t('deploy preflight blocks when JWT_SECRET is missing, empty or blank', () => {
  const base = { CLOUDFLARE_API_TOKEN: FAKE_TOKEN, CLOUDFLARE_ACCOUNT_ID: FAKE_ACCOUNT };
  for (const jwt of [undefined, '', '   ']) {
    const env = { ...base };
    if (jwt !== undefined) env.JWT_SECRET = jwt;
    const r = runPreflight(env);
    assert.notEqual(r.status, 0, `expected failure for JWT_SECRET=${JSON.stringify(jwt)}`);
    assert.match(r.stderr, /JWT_SECRET/);
    assert.match(r.stderr, /未注入或为空/);
    assert.equal(`${r.stdout}${r.stderr}`.includes(FAKE_TOKEN), false, 'preflight leaked a value');
  }
});

await t('deploy preflight blocks when a Cloudflare variable is missing', () => {
  for (const missing of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
    const env = {
      CLOUDFLARE_API_TOKEN: FAKE_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: FAKE_ACCOUNT,
      JWT_SECRET: FAKE_JWT,
    };
    delete env[missing];
    const r = runPreflight(env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, new RegExp(missing));
  }
});

// ---------------------------------------------------------------- 流水线接线
const cnb = read('.cnb.yml');
const deploySh = read('scripts/deploy.sh');
const verifySh = read('scripts/verify_online.sh');
const wranglerToml = read('wrangler.toml');
const ghWorkflow = read('.github/workflows/deploy.yml');
const buildInfo = read('src/build_info.js');
const indexJs = read('src/index.js');

await t('.cnb.yml imports the keys repo and applies it to every pipeline entry', () => {
  assert.match(cnb, /imports:\s*https:\/\/cnb\.cool\/stickland\.top\/cnb-keys\/-\/blob\/main\/envs\.yaml/);
  // 4 个触发入口（main push / main web_trigger / beta push / 其他分支 web_trigger）
  // 都通过 YAML 锚点复用同一个 pipeline 配置，才都能拿到 imports 的变量。
  assert.equal((cnb.match(/<<: \*pipeline_base/g) || []).length, 4);
});

await t('.cnb.yml has no `KEY: $KEY` env shadowing (20261209 regression)', () => {
  // CNB 里 stage env 优先于 imports，且 env 不能引用 imports 的变量：
  // 自引用会把真实凭据遮蔽成字面量，deploy 会以 "Invalid account ID" 之类失败。
  const offenders = cnb
    .split('\n')
    .map((line, i) => ({ line: line.trim(), i: i + 1 }))
    .filter(({ line }) => /^[A-Z0-9_]+:\s*\$\{?[A-Z0-9_]+\}?$/.test(line))
    .filter(({ line }) => {
      const name = line.split(':')[0];
      const value = line.slice(line.indexOf(':') + 1).trim().replace(/^\$\{?|\}?$/g, '');
      return name === value;
    });
  assert.deepEqual(offenders, []);
});

await t('.cnb.yml deploy stage passes the checkout commit and runs deploy.sh', () => {
  assert.match(cnb, /export NEWAPI_COMMIT_SHA="\$\(git rev-parse HEAD\)"/);
  assert.match(cnb, /bash scripts\/deploy\.sh/);
});

await t('deploy.sh runs the preflight and stores JWT_SECRET as a secret', () => {
  assert.match(deploySh, /bash scripts\/deploy_preflight\.sh/);
  assert.match(deploySh, /wrangler secret put JWT_SECRET/);
  // 不允许为了「让它过」而把守卫删掉或改成无条件通过。
  assert.equal(/: "\$\{JWT_SECRET:\?/.test(deploySh), false, 'guard must live in deploy_preflight.sh');
});

await t('JWT_SECRET stays a secret: never a plaintext [vars] entry', () => {
  const varsSection = wranglerToml.split(/^\[/m).find((b) => b.startsWith('vars]')) || '';
  assert.equal(/^\s*JWT_SECRET\s*=/m.test(varsSection), false, 'JWT_SECRET must not be a [vars] entry');
  assert.match(wranglerToml, /^\s*ENVIRONMENT = "production"$/m);
  assert.equal(/wrangler secret put JWT_SECRET/.test(deploySh), true);
});

await t('commit variable name is identical in deploy.sh, build_info.js and .cnb.yml', () => {
  assert.equal(COMMIT_ENV, 'NEWAPI_COMMIT_SHA');
  assert.match(buildInfo, /COMMIT_ENV = 'NEWAPI_COMMIT_SHA'/);
  assert.match(deploySh, /--var NEWAPI_COMMIT_SHA:"\$COMMIT_SHA"/);
  assert.match(cnb, /NEWAPI_COMMIT_SHA/);
  assert.match(ghWorkflow, /NEWAPI_COMMIT_SHA: \$\{\{ github\.sha \}\}/);
});

await t('/api/status commit field comes from buildCommit(env)', () => {
  assert.match(indexJs, /commit: buildCommit\(env\)/);
});

await t('online verification checks /api/status.commit before the backtest', () => {
  assert.match(verifySh, /\/api\/status/);
  assert.match(verifySh, /data\.commit|"commit"/);
  assert.match(verifySh, /EXPECTED_COMMIT/);
  assert.match(verifySh, /backtest\.py --mode online/);
});

await t('local dev overrides ENVIRONMENT so the dev fallback never claims production', () => {
  assert.match(cnb, /--var ENVIRONMENT:local/);
  assert.match(ghWorkflow, /--var ENVIRONMENT:local/);
});

if (failed) {
  console.error(`\n${failed} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`\n${passed} passed`);
