# OA MCP S5=A 合入 main — 合并 lane

- 工作分支: `oa-mcp-s5-merge-20261202`（合入后与 `main` 同头）
- 开工基线 main（`ls-remote` 实测）: `77a019ecc82952086cedd5945cd8b319c0f3f9ff`（与任务钉死一致，无漂移）
- 被测 S5 头: `oa-mcp-s5-token-gate-20261202 @ 169d13597a1225e1998e18bb7005df315b33d863`
  （conv 2002 复验头 `oa-mcp-s5-verify-20261202 @ f8369bdf70b920442b7b2228eac8c546f80ea760`，其 7 提交整体重放）
- 开工 UTC: 2026-12-02T08:31:28Z
- 独占克隆: `/work/one-agent/lane-mcp-s5-merge-20261202-075651`（`git init` + `--filter=tree:0` + cone sparse：`worker tests src scripts reports eval prompts skills eslint-rules .github public`；未在共享根开树；`gc.auto=0`）
- 凭据: `/work/gitcred-stage/.git-credentials`（`credential.helper=store --file=...`）；本报告与全部证据**不含任何凭据值**
- 实际后端: **pi-remote 执行**（Colab 租约容器，remote 优先）；`PI_PROVIDER=gptload` / `PI_MODEL=deepseek-flash`
- 纯前端约束未触碰：改动仅 `worker/src/mcp.ts`（网关门）+ 测试/collection/报告；无服务端沙箱引入

## 开工自证（实测）

```
$ git ls-remote origin refs/heads/main refs/heads/oa-mcp-s5-*
77a019ecc82952086cedd5945cd8b319c0f3f9ff  refs/heads/main
169d13597a1225e1998e18bb7005df315b33d863  refs/heads/oa-mcp-s5-token-gate-20261202
f8369bdf70b920442b7b2228eac8c546f80ea760  refs/heads/oa-mcp-s5-verify-20261202
```

- main 实测 = `77a019e`，无漂移；S5 双头与 2002 钉死值一致。
- 开工自证提交 `056b87c`（基线 sha + UTC）已 push 工作分支。

## G1 merge-tree 预测 == 真合并树 + 冲突登记 + 不变量 — PASS

### 三棵树（实测）

| 口径 | 命令 | tree |
|---|---|---|
| 合入前 main | `git rev-parse 77a019e^{tree}` | `69a7f8fc6e770e1dbf9d31c44038f9617c9de04d` |
| P0 未重放预测 | `git merge-tree --write-tree 77a019e f8369bdf` | `9f4c49c2c49e328d4509e066850fabef2b525972` |
| P1 实际输入预测 | `git merge-tree --write-tree 77a019e 81cedbe`（重放后工作分支头） | `9e7442e506ed0b691b33c7cda8903f61cd462912` |
| 真合并提交 `2791dca`（`--no-ff`，父 `77a019e`+`81cedbe`） | `git rev-parse HEAD^{tree}` | **`9e7442e5…`** |

- **G1 树等：P1 == 真合并树，逐 40 位 sha 相同**。
- P0→P1 唯一差异经 `git diff --stat 9f4c49c2 9e7442e5` 验证为 **1 文件**：`reports/oa-mcp-s5-merge-20261202.md`（本 lane 开工自证，属合并输入而非 S5 内容）；S5 内容面 23 条路径逐 blob 相同（见下）。P0 919 文件 / P1 920 文件。

### 冲突逐项登记

| 阶段 | 命令 | rc | 冲突项 |
|---|---|---|---|
| 重放前预测 | `merge-tree 77a019e f8369bdf` | 0 | **0**（输出仅树 sha，无 `CONFLICT`/`Changed in both`） |
| rebase | `git rebase --onto 056b87c 1048ba0 origin/oa-mcp-s5-verify-20261202` | 0 | **0**，7/7 提交顺序重放成功 |
| 真合并 | `git merge --no-ff` | 0 | **0** |

- 文件域 `worker/src/mcp.ts` + 测试（`oa_mcp_s5_token_gate_20261202.test.ts`、`oa_mcp_auth_b_failopen_20261201.test.ts`、`oa_wave2_p8_backtest.test.ts`、`tests/api-testing/*`、`tests/api-collection/*`）全部无冲突。
- 根因（登记，非推理）：`git log --oneline 1048ba0..77a019e -- worker/src/mcp.ts tests/oa_mcp_s5_token_gate_20261202.test.ts …` 为空——main 漂移（57A）只动 `public/**`、`src/app/**`、`reports/**`、`tests/oa_*_57a*`，与 S5 面不相交；但仍以 merge-tree/rebase 实测为准，未依赖该判断。

### 内容不变量

- S5 内容面 **23/23 blob SAME**（`git rev-parse HEAD:<p>` vs `origin/oa-mcp-s5-verify-20261202:<p>`；第 24 条为仅存在于复验头的 verify 报告）。关键 blob：
  - `worker/src/mcp.ts` = `d61552ee48eb93ad32921c44b4edf0b62993cfeb`
  - `tests/oa_mcp_s5_token_gate_20261202.test.ts` = `8f0d06b8c8735ad3a95915ca3059276e524c46e8`
- **A4 六 blob 全 SAME**（HEAD = main = 复验头 = 2002 登记值）：
  | 文件 | blob |
  |---|---|
  | `src/execution/secret-sink.ts` | `2544f423d0354246d080b42a82a61e9fef541bde` |
  | `src/execution/secret-redaction.ts` | `026d358e26feff8d3cec6483accbe8e97ca133e3` |
  | `src/execution/secret-vault.ts` | `9204f4a6a727786d8eb1ff6af28da3168ffe0cb7` |
  | `src/app/sessionStore.ts` | `f7eec0ac7fb8dc070812a08b5e8d2c9451c2a699` |
  | `tests/oa_a4_secret_seen_eviction.test.ts` | `2bc56ca5b6f8fd3918dc821eac3840387fec69f9` |
  | `tests/run_oa_a4_secret_seen_eviction.sh` | `6c03e68180fa427c01f99206f5bae5aa8f525945` |
- **128 / CREDENTIAL_SHAPES 合取 sha256**（两行直接拼接，同 2002 口径）在 4 个 rev 上同为
  `096fbfda2caa920e6bc2e4f5ecac65b6faf95a08736e270ace7fcdebad423780`（`1048ba0` / `77a019e` / `f8369bdf` / 合并头）。

## G2 V3 绿矩阵复跑（合并树）— PASS 9/9

`bash tests/api-collection/run_s5_verify_green.sh`（编译**当前合并树**的 `worker/src/mcp.ts`，非复用旧产物）
→ `9 tests / 9 pass / 0 fail`，rc=0。证据 `reports/evidence-s5merge/g2-v3-green.txt`。

| 断言面 | 复跑结果 |
|---|---|
| 8 种拒绝因（匿名+secret / 匿名+无 secret / 有 token 无 secret / 坏签名 / 过期 / 错 scope / 错 srv / 垃圾 token）body 原始字节 sha256 **全等** | PASS（V3.2 全等断言 + 服务端 `authReason` 覆盖 7 类） |
| 拒体不含上游凭据/网关 token，仅 `{code,error}`；`x-oa-mcp-auth: denied`；`calls.length=0` | PASS |
| 有效签名 token / 长期静态 token 才附加配置凭据，且网关 token 不出站（`sawGatewayToken=false`） | PASS（V3.3/V3.4） |
| 无凭据条目匿名 200 fail-open；`headers:{}` 条目匿名 200 不被门控 | PASS（V3.5/V3.5b） |
| secret 未配：仅凭据条目翻 401 零上游，无凭据仍 200 | PASS（V3.7） |
| `_servers` 匿名 200 且不泄漏 header 值；无凭据条目不冒领 auth 头 | PASS（V3.6/V3.8） |

## G3 V6 全量套件 + 双 tsc — PASS（零新增失败）

同脚本 `tests/run_oa_wave3_full_suite.sh`，两棵树各跑一次（均在含 `public/` 的完整稀疏树上）：

| 树 | tests | pass | fail | skipped | todo | rc |
|---|---|---|---|---|---|---|
| 基线 main `77a019e` | 443 | 442 | 0 | 1 | 0 | 0 |
| 合并头 `2791dca` | **452** | **451** | **0** | 1 | 0 | 0 |

- 口径说明（登记）：任务钉死 `442/441/0/1` 是 2002 在 **旧 main 1048ba0** 上的被测头计数；新 main `77a019e` 因 57A 合入基线抬到 `443/442/0/1`。本 lane 以 77a019e 实测为基线，`+9` 恰为 9 条 S5 用例，**零新增失败、零新增 skip**。
- 逐用例名单 diff（名字归一后 `comm`）：新增 12 条 = 9 条 S5-1..9 + 3 条改写（B1/B4/B5），消失 3 条 = 旧 B1/B4/B5；其余 440 条完全不变。无任何既有用例翻红或消失。
- 唯一 skip 两侧同一条：`A4 R-c … [BLOCKED-CODEKNIFE]`（既有 residual，非本刀引入）。
- 双 tsc（合并树）：`tsc -p tsconfig.app.json` **rc=0**；`tsc -p tsconfig.json --noEmit` **rc=0**（两份输出为空，证据 `g3-tsc-app.txt` / `g3-tsc-root.txt`）。
- 证据：`g3-v6-baseline-77a019e.txt` / `g3-v6-merged.txt`。

## G4 消融 — PASS（可红可绿）

| 步 | 操作 | 结果 |
|---|---|---|
| 关拒绝分支 | `worker/src/mcp.ts` L909 `if (decision.state === "denied")` → `if (false && …)` | **红**：6/9 pass，3 fail（V3.1 / V3.2 / V3.7），rc=1 |
| 还原 | `git checkout -- worker/src/mcp.ts`（blob 回到 `d61552ee`） | **绿**：9/9 pass，rc=0 |

证据 `g4-ablate-red.txt` / `g4-restore-green.txt`。消融仅改工作区、未入仓。

## G5 普通 push main + ls-remote 三值 + revert 树演练 — PASS

- **push（禁 force，普通 FF）**：`77a019e..2791dca  main -> main`，rc=0；无 `--force`、无 lease。
- **ls-remote 三值（合入提交 push 后立即实测）**：
  ```
  2791dcaa90bf322af5d8d9efddc6bef12a8141f9  refs/heads/main
  81cedbe8460aafe5b360e666581c661463efabf7  refs/heads/oa-mcp-s5-merge-20261202
  169d13597a1225e1998e18bb7005df315b33d863  refs/heads/oa-mcp-s5-token-gate-20261202
  ```
  其后 main 仅追加本报告/证据提交（同样普通 FF），本报告不在合入树内，**合入点树 `9e7442e5…` 不变**；工作分支随后 FF 到 main 同头。
- **revert 演练**（scratch 分支，`git revert --no-edit -m 1 2791dca`，rc=0，未 push）：
  revert 提交树 = `69a7f8fc6e770e1dbf9d31c44038f9617c9de04d` == **合入前 main 树**，逐位相同。演练临时分支已删。

## V5 API Testing MCP 真 HTTP 抽验（合并树）— PASS 8/8

`PORT=8811 ATM_ENTRY=/tmp/atm/node_modules/@cocaxcode/api-testing-mcp/dist/index.js bash tests/api-collection/run_s5_verify_http.sh`
（`wrangler dev --local` 真 Worker + 真 HTTP，上游 `httpbin.org/headers` 回显请求头；collection 用 `{{GATEWAY_TOKEN}}` 等占位符，token 全为合成值）

| 项 | 结果 |
|---|---|
| 四态：匿名+凭据条目 / 有效 token / 错 token / 无凭据条目匿名 | 401(3/3 assert) / 200+上游 `Authorization`(4/4) / 401(2/2) / 200 且 `upstreamAuthHeader=false` — 全 PASS |
| 拒体逐字节（匿名 vs 错 token，`diff_responses`） | `✅ IDÉNTICAS` |
| `flow_run` 匿名拒→带 token 通→错 token 拒 | `[401,200,401]` |
| `load_test` 5 并发 | p50=354.18ms p95=432.66ms，全 200 |
| collection/env/Postman 导出 | 5 requests |
| 退出清理 | `port 8811 closed`（rc=0） |

证据 `g5-v5-http-8811.txt`。运行期导出产生的 collection 时间戳/端口差异已 `git checkout --` 丢弃，入库版本保持提交态占位符。

## 未做边界（不宣称）

- **vault 部署切换**：未做（按任务留待 14C2② 复验后单独立刀）。
- **S3 面板合入**：未做。
- **CS-04**：未做。
- **DB 效果**：CANNOT-TELL（无 D1 binding，`D1_LOG_NO_DB` 回退；本刀不宣称 D1 一致）。
- 真 HTTP 仅 `wrangler dev --local`，未验真实 Cloudflare 隔离环境；上游依赖公网 httpbin。
- 未做浏览器端 UI 联调（本刀为合入类，不含浏览器取证）。

## 判定

- G1–G5 + V5 真 HTTP 四态**全 PASS**，无 FAIL/BLOCKED：重放后预测树 == 真合并树、零冲突（逐阶段登记）、S5 23 blob 与 A4 六 blob 不变、128/CREDENTIAL_SHAPES 合取 sha 同；V3 9/9、V6 基线 443/442/0/1 → 合并 452/451/0/1（+9 全为 S5 用例，零新增失败）、双 tsc rc=0；消融 6/9 红→9/9 绿；main 普通 FF push `77a019e..2791dca`，revert 树 == 合入前 main 树。
- S5=A 已合入 main，工作分支与 main 同头。

OA-MCP-S5-MERGE-DONE
