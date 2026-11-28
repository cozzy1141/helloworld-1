# I2 集成会话报告（E2E 补齐）

- 分支：`oa-int-i2-20261128`
- 起点 HEAD：`12a608b8911bc9b7ac10346aa62ec6714f4559e2`（Step 0 核对通过，marker `I2-STEP0-OK`）
- 工作目录：仅使用 `/work/one-agent-int-i2`；未使用共享 `/work/one-agent`，未碰 main、其他三路分支/目录、live Worker、`public/index.html` live 入口
- 完成时间（UTC）：2026-11-28T07:2xZ（以 `results.json` 的 `finishedAt` 为准：2026-11-28T07:20:56.765Z）

## 1. 落点：租约与 hostname（先核对，后干活）

会话全程在 Colab 远端执行端完成，未在本地执行实现/测试：

| 项 | 实测值 |
| --- | --- |
| hostname（`uname -n`） | `6407ff2ad5bf` |
| bridge 后端 / 服务名 | `colab` / `colab-c` |
| `BRIDGE_RUNTIME_KIND` | `colab` |
| `BRIDGE_ACCELERATOR` | `CPU` |
| `BRIDGE_RUNTIME_ID`（租约 id） | `2dfa874173d8` |
| `BRIDGE_LEASE_STATUS` | `active` |
| `BRIDGE_LEASE_EXPIRES_AT` | `1795889051` → `2026-11-28T18:04:11Z` |
| 核对时刻 | `2026-11-28T07:08:59Z`，余量约 39311s（约 10h54m） |

控制面 hostname `hcss-ecs-47d5` 仅用于桥接，不是本会话执行落点。

Git 凭据：远端 `/work/gitcred-stage/.git-credentials` 核对为权限 `600`、大小 `127B`，**未打印内容**；仅以 `credential.helper 'store --file ...'` 方式使用。

## 2. 使用的 bundle

- 模型/generation 预览 bundle：`assets/wave3-app-aQij7EAa.js`
- 显式指定：`OA_E2E_WAVE6_BUNDLE=assets/wave3-app-aQij7EAa.js`
- harness 也支持自动扫描 `public/assets/wave3-app-*.js`，只接受同时含 `model-select` 与 `generation-usage` 标记的候选，并按 mtime 取最新，避免旧 hash 抢先。
- 该 bundle 含 `budget-store`、`generation-metrics`、`generation-stream` 标记，是本次源码改动后 `npm run build:wave3` 的产物（连同其 vite chunk 一起提交到分支）。
- **live 入口未改**：`public/index.html` 仍为 `/assets/wave3-app-CIgYGLr8.js`（已用 `rg` 复核）。未部署、未切 live Worker、未合 main。

## 3. 五个目标用例结果

| 用例 ID | 结果 | 实测依据 / 原因 |
| --- | --- | --- |
| `6.model.budgetStoreUpdate` | **PASS** | 切模型后 `budget-store` 的 `data-model` 变为 `anthropic/claude-fable-5`，`data-max-tokens` 从 `2000000` → `128000`（catalog 输出上限）。接线：`applySettings()` → `services.budget.extend({maxTokens})`。 |
| `6.model.usageStoreUpdate` | **PASS** | 切模型后 `usage-store` 的 `data-model` 变为同一目标模型，`data-input/output/cost` 为合法数值（0/0/0，未伪造用量），session totals 文本完全不变。接线：`services.usage.setActiveModel()` → `UsageLedger.snapshot().activeModel/activeModelUsage`。 |
| `8.generation.streaming.text` | **SKIP（未伪造通过）** | gpt-load 网关烟雾路径真实请求返回上游 `400 MissingSessionID`（缺 `x-opencode-session`）；页面状态 `400: {"type":"MissingSessionID",...}`，`generation-stream` 仅占位文本、`data-generation-observed` 非 true。 |
| `8.generation.usage.recorded` | **SKIP（未伪造通过）** | 同上：400 导致 `message_end` 未到达，in/out/cost 仍为 0，无法断言 ledger 一致性。 |
| `8.generation.metrics.observed` | **SKIP（未伪造通过）** | 同上：无真实首 token 流事件，`firstTokenMs=0`；不做“0 即通过”的假断言。 |

skip 原因已同时写入 `eval/acceptance-evidence/results.json` 的每条 `reason` 与 `meta.generation`，并在控制台输出中逐条打印。

Generation 路径细节（与 `eval/e2e/generation.e2e.mjs` 一致）：
- 网关 `https://gptload.stickland.top/v1`，模型 `deepseek/deepseek-flash`，浏览器隔离 context 注入 settings（provider/modelId/baseUrl/apiKey）。
- harness 本地 `/api/proxy` 以原样 body 转发到 `https://agent.stickland.top/api/proxy`，不重写、不带 Origin；`authorizationSent=true` 已在 proxy 记录中核实。
- key 来源为本远端会话已配置的 `pi models.json (gptload)`（未新增/打印任何 key），或用 `SMOKE_KEY` 覆盖；证据文件经脚本比对确认不含 key 明文。

## 4. Eval 实测（本次最终运行）

```
$ node eval/runner.mjs --mode reference
mode=reference  total=50  pass=50  fail=0
Tier A: 10/10   Tier B: 40/40
regression gate (Tier A 10/10 + Tier B 40/40): PASS

$ node eval/runner.mjs --mode buggy
mode=buggy  total=50  pass=0  fail=50
Tier A: 0/10   Tier B: 0/40
regression gate: FAIL（符合预期）
```

报告落盘：`eval/report.reference.json`、`eval/report.buggy.json`、`eval/last-report.json`。

## 5. E2E 实测

```
$ OA_E2E_WAVE6_BUNDLE=assets/wave3-app-aQij7EAa.js \
    node eval/e2e/acceptance.e2e.mjs
exit=0
SUMMARY: totalChecks=46, passed=43, failed=[],
         skipped=[8.generation.streaming.text,
                  8.generation.usage.recorded,
                  8.generation.metrics.observed]
consoleErrorCount=1（上游 400 的浏览器资源错误，非脚本异常）
pageErrorCount=0, failedRequestCount=0
```

Playwright + Chromium：`/work/oa-e2e/node_modules/playwright`，Chromium `159.0.8154.6`，headless `--no-sandbox`。证据目录 `eval/acceptance-evidence/`：`results.json`、`console.log`、`01..08` 截图（含 `07-model-usage.png`、`08-generation.png`）。`08-generation.png` 记录 400 失败现场，未修饰。

## 6. Push 与 ls-remote 核对

第一批（实现 + 新 bundle + harness + 证据）：

```
local_head=939de8eeaa143d1dd30008fe256b761e7bbe0e88
git push -u origin oa-int-i2-20261128
12a608b..939de8e  oa-int-i2-20261128 -> oa-int-i2-20261128
git ls-remote --heads origin oa-int-i2-20261128
939de8eeaa143d1dd30008fe256b761e7bbe0e88  refs/heads/oa-int-i2-20261128
```

远端头与本地头一致；进度未只留本地。本报告提交后的核对结果见本文件末尾补充段。

## 7. 未完成 / 移交项

1. 3 个 generation 用例保持 skip：上游 gpt-load `400 MissingSessionID` 属 Wave 6 第四回合（`oa-wave6-provider-loop-20261128`，另一协调员在跑）的 `x-opencode-session` 路由问题；本 track 未修、未碰该分支。第四回合修复后，只需在相同 harness 上重跑即可转 PASS，无需改断言。
2. 未合 main、未部署、未改 `public/index.html` live 入口、未动 live Worker。
3. 新 bundle 只作为分支内预览资产提交；live 仍指向 `wave3-app-CIgYGLr8.js`。
4. E2E 的 `consoleErrorCount=1` 为上游 400 引起的浏览器资源错误，未计为 pageError；`failedRequests=0`。

## 8. 补充核对（报告 push 后）

```
report_commit=8219d29735f8bd5445784598af31327d915d01f5
git push origin oa-int-i2-20261128
939de8e..8219d29  oa-int-i2-20261128 -> oa-int-i2-20261128
git ls-remote --heads origin oa-int-i2-20261128
8219d29735f8bd5445784598af31327d915d01f5  refs/heads/oa-int-i2-20261128
```

本地与远端一致。随后对该报告追加本补充段并再次 push；最终远端头在会话汇总中给出，避免报告递归自引用。
