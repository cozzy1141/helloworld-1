/**
 * 配置面回归：MCP 白名单的 KV 路线必须「绑定 + seed + 验证」三件套齐备（2026-12-05 lane）。
 *
 * 动机（实测缺口，见 reports/oa-mcp-kv-deploy-20261205.md 段1）：3176 lane 把白名单
 * 登记合入 main（e47c6e3，带 [skip ci] 未部署），但生产 `GET /api/mcp/_servers` 仍是
 * `serverCount:0, origin:"default"` —— 因为 `worker/src/mcp.ts` 读的是
 * `env.MCP_SERVERS_KV`，而 `wrangler.toml` 只有 `LOG_KV`。KV 绑定缺失时，
 * 「写 KV 键 MCP_SERVERS 即生效」这条路线是断的，且没有任何测试会红。
 *
 * 本测试把这个不变量钉死（纯静态检查，不联网、不依赖 CF 凭据）：
 *   1. wrangler.toml 声明 `binding = "MCP_SERVERS_KV"` 的 kv_namespaces 块；
 *   2. CI（deploy.yml）在「部署到 Cloudflare」之前有 KV seed 步骤，且注入了 CF 凭据；
 *   3. CI 在部署后有生产白名单验证步骤；
 *   4. seed 的数据源 scripts/mcp-servers.json 形状合法（https URL / 不带凭据）。
 * 判据口径与 worker/src/mcp.ts:151/522-536（KV 键名、KV > env 顺序）一致。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 仓库根定位：套件把 TS 编译到 /tmp 再跑（见 tests/run_oa_whitelist*.sh 同款 harness），
 * 所以编译产物所在的 tests/ 目录不在仓库里。优先从 cwd 向上找 wrangler.toml，
 * 找不到再退回本文件位置向上找——两种跑法（直接跑 / 编译后跑）都能定位到根。
 */
function findRepoRoot(start: string): string {
  let dir = path.resolve(start);
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(path.join(dir, "wrangler.toml")) && existsSync(path.join(dir, "worker"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new Error(`找不到仓库根（从 ${start} 向上）：需要同时含 wrangler.toml 与 worker/`);
}

const ROOT = findRepoRoot(existsSync(path.join(HERE, "..", "wrangler.toml")) ? path.join(HERE, "..") : process.cwd());
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf-8");

const TOML = read("wrangler.toml");
const WORKFLOW = read(".github/workflows/deploy.yml");
const SERVERS = JSON.parse(read("scripts/mcp-servers.json")) as Record<string, unknown>;

/** 取出 `[[kv_namespaces]]` 各块的 binding → id 映射。 */
function kvBindings(toml: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const block of toml.split(/^\[\[/m).slice(1)) {
    if (!block.startsWith("kv_namespaces]]")) continue;
    const binding = block.match(/^\s*binding\s*=\s*"([^"]+)"/m);
    const id = block.match(/^\s*id\s*=\s*"([^"]+)"/m);
    if (binding && id) out[binding[1]] = id[1];
  }
  return out;
}

/** deploy-production job 的步骤名序列（保持文件顺序）。 */
function deploySteps(): string[] {
  const job = WORKFLOW.split(/^\s{2}deploy-production:\s*$/m)[1];
  assert.ok(job, "deploy.yml 里找不到 deploy-production job");
  return [...job.matchAll(/^\s{6}- name:\s*(.+)$/gm)].map((m) => m[1].trim());
}

test("wrangler.toml 声明 MCP_SERVERS_KV 绑定（否则 Worker 读不到 KV，seed 无效）", () => {
  const bindings = kvBindings(TOML);
  assert.ok(
    bindings.MCP_SERVERS_KV,
    `缺少 binding="MCP_SERVERS_KV" 的 [[kv_namespaces]]；现有绑定：${JSON.stringify(bindings)}`,
  );
  assert.match(bindings.MCP_SERVERS_KV, /^[0-9a-f]{32}$/, "KV 命名空间 id 形态应为 32 位 hex");
  // 绑定名必须与代码读取的 env 属性一致
  assert.match(
    read("worker/src/mcp.ts"),
    /MCP_SERVERS_KV\??:\s*KvLike/,
    "worker/src/mcp.ts 的 env 契约里没有 MCP_SERVERS_KV，绑定名与代码不一致",
  );
});

test("部署前有 KV seed 步骤，且注入了 CF 凭据（seed 先、部署后）", () => {
  const steps = deploySteps();
  const seedIdx = steps.findIndex((s) => s.includes("MCP 白名单 KV seed"));
  const deployIdx = steps.findIndex((s) => s.includes("部署到 Cloudflare"));
  assert.ok(seedIdx >= 0, `deploy-production 缺 KV seed 步骤；步骤：${steps.join(" | ")}`);
  assert.ok(deployIdx >= 0, "deploy-production 缺部署步骤");
  assert.ok(
    seedIdx < deployIdx,
    "KV seed 必须在部署之前：MCP_SERVERS_KV 绑定随本次部署上线，seed 先落地才能同一次运行生效",
  );

  // seed 步骤必须拿到 CF 凭据（否则 curl 到控制面只会 401）
  const seedBlock = WORKFLOW.split(/name:\s*MCP 白名单 KV seed/)[1].split(/- name:/)[0];
  for (const key of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
    assert.match(seedBlock, new RegExp(`secrets\\.${key}`), `seed 步骤缺 ${key} 注入`);
  }
});

test("部署后有生产 MCP 白名单验证步骤，且验证脚本存在", () => {
  const steps = deploySteps();
  const deployIdx = steps.findIndex((s) => s.includes("部署到 Cloudflare"));
  const verifyIdx = steps.findIndex((s) => s.includes("线上 MCP 白名单验证"));
  assert.ok(verifyIdx >= 0, `deploy-production 缺线上 MCP 验证步骤；步骤：${steps.join(" | ")}`);
  assert.ok(verifyIdx > deployIdx, "线上 MCP 验证必须在部署之后");
  assert.match(WORKFLOW, /verify_mcp_online\.py/, "workflow 应调用 scripts/verify_mcp_online.py");
  const script = read("scripts/verify_mcp_online.py");
  for (const needle of ["/api/mcp/_servers", "/api/mcp/", "serverCount", "tools/list", "initialize"]) {
    assert.ok(script.includes(needle), `验证脚本缺少判据片段 ${needle}`);
  }
});

test("seed 数据源：纯 https URL、不带上游凭据（S5=A fail-open 口径不变）", () => {
  const ids = Object.keys(SERVERS).sort();
  assert.deepEqual(ids, ["context7", "deepwiki"], `白名单 id 应为 context7/deepwiki，实测 ${ids}`);
  for (const [id, value] of Object.entries(SERVERS)) {
    assert.equal(typeof value, "string", `${id} 必须是纯 URL 字符串（登记纯 URL 不 attach 凭据）`);
    const url = new URL(value as string);
    assert.equal(url.protocol, "https:", `${id} 必须是 https（网关 SSRF 护栏口径）`);
  }
});

test("seed 脚本：幂等 PUT + 读回比对 + 从 wrangler.toml 解析命名空间（不硬编码 id）", () => {
  const script = read("scripts/seed-mcp-kv.sh");
  assert.match(script, /-X PUT/, "seed 应走 PUT（同名 key 覆盖写 = 幂等）");
  assert.match(script, /storage\/kv\/namespaces\/\$NS_ID\/values\/\$KEY/, "seed 应写 KV values 接口");
  assert.match(script, /读回/, "seed 应有读回比对（不让“看起来成功”溜过去）");
  assert.ok(!/ad6f37cf40f447e0ab95863a4d0dee5d/.test(script), "命名空间 id 不应硬编码在脚本里");
  assert.match(script, /wrangler\.toml/, "seed 应从 wrangler.toml 解析绑定");
});