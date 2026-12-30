# GAP-057 · 上游 / 本地路由自动差异表

## 目标与范围

把原来一次性的「上游路由 vs 本地路由」人工核对，变成可重复运行的脚本与可审查的报告：

- 上游基准固定为 `QuantumNous/new-api @ 185e1e51a0110b09098f466cebbdf4633cea2855`；上游源码只读、放在本仓之外（生成时使用 `/tmp/upstream-new-api`），不进入提交。
- 本地基准为本仓当前 HEAD（生成时为 `e774a98`），只读取 `src/index.js` 及其静态 `import` 可达的模块。
- 不修改任何业务代码或路由实现；本轮只新增/修改工具、单测、`package.json` 测试入口与两份报告。

产出：`scripts/route_diff.py`、`tests/test_gap057_route_diff.py`、`reports/route-diff.md`、本文件，以及 `package.json` 中追加的单测命令。

## 脚本设计

`python3 scripts/route_diff.py` 的执行流程：

1. **上游解析**：读取上游 `router/*.go`（排除 `_test.go`），去注释后按语句解析 `gin.Engine` / `RouterGroup`、变量赋值型 group（含 `relayV1Router := router.Group("/v1")`）、`handlePermissionRoute` / `permissionRoute`、直接 `GET/POST/PUT/DELETE/PATCH/ANY` 注册。group 别名保留多个 base，因此 `registerMjRouterGroup` 能同时展开 `/mj` 与 `/:mode/mj`；多行 Go 语句按语句而非按行匹配。上游动态插件协议无法从 router 文件静态看到，因此显式读取 `pkg/jsplugin/routing.go`，补入 `POST /v1/images/generations`、`POST /v1/images/edits`。注册到 `RelayNotImplemented` 的路由标记为「上游已废弃」，不计缺失。
2. **本地解析**：从 `src/index.js` 出发，只跟随相对 `./...js` 导入；解析 `app.get/post/...`、路径字面量、对象字面量路由表（如 `BILLING_PATHS`）、绑定变量比较（`const sub = ...`）、锚定正则（如 `/^\/v1\/engines\/([^/]+)\/embeddings$/`）、纯匹配器导出（`matchMjPath`、`matchTaskRoute`）。**只写未接线的模块不计为已实现**。方法判定限定在同一行上下文，避免把相邻语句误当成方法声明。
3. **归一化与比对**：Go `:id` / `*path` 归一化为 `{id}` / `{*path}`；JS `{id}`、`${id}`、`([^/]+)` 统一为参数形状。逐条比较得到四类：`upstream_only`、`local_only`、`method_mismatch`、`param_mismatch`；完全一致的进入 `_matched`（不写进差异表）。每条差异给出状态（已实现 / 待办 / 上游已废弃 / 本地独有）与优先级（P0 核心管理与计费、P1 运营安全数据、P2 兼容与体验），并附上游/本地文件行号证据。
4. **人工基线守护**：`MANUAL_BASELINE` 固化 `reports/upstream-gap-queue.md §3` 的 34 条人工核对项。默认逐条检查报告表格中是否有对应行且标记为 `OK`；缺一项即以非零退出，防止迭代期间「人工对照过」的事实悄悄回退。

命令行：

```bash
python3 scripts/route_diff.py                              # 使用 PINNED_COMMIT
python3 scripts/route_diff.py --commit <sha> --update      # 更新上游基准并写回常量
python3 scripts/route_diff.py --upstream-dir /path/to/new-api
python3 scripts/route_diff.py --json /tmp/routes.json      # 另存机器可读结果
python3 scripts/route_diff.py --no-manual-check            # 仅调试解析器时跳过 §3 检查
```

**更新上游基准**：修改 `scripts/route_diff.py` 中的 `PINNED_COMMIT` / `PINNED_SHORT`，或直接运行 `--commit <新 SHA> --update`；然后把上游仓库 checkout 到该 SHA（只读），重新运行脚本即可。**输出位置固定为 `reports/route-diff.md`，每次运行覆盖本文件**；`--json` 只是额外导出，不替代 Markdown 报告。

## 与人工对照表的结果

`reports/upstream-gap-queue.md §3` 的 **34/34 项全部 OK**（报告中无 `CHECK` 行）。覆盖的核心面包括：

- 模型与推理：`GET /v1/models`、`GET /v1/models/{model}`、`POST /v1/chat/completions`、`POST /v1/completions`、`POST /v1/messages`、`POST /v1/responses`、`GET /v1/realtime`、`POST /v1/responses/compact`、`POST /v1/alpha/search`、`POST /v1/tools/search`、`POST /v1/tools/fetch`、`POST /v1/embeddings`、`POST /v1/audio/speech`、`POST /v1/rerank`、`POST /v1/moderations`、`POST /v1/engines/{model}/embeddings`、`POST /v1/images/generations`、`POST /v1/images/edits`。
- 已废弃能力：`/v1/files*` 与 `/v1/fine-tunes` 保留为「上游已废弃」，不误报待办。
- 兼容入口：`POST /pg/chat/completions`、`POST /mj/submit/imagine`、`GET /mj/image/{id}`、`POST /v1beta/models/{*path}`。
- 控制台与后台：dashboard billing / token 管理路由、task 路由、video 路由。

## 生成结果（本次快照）

| 类别 | 条数 |
| --- | ---: |
| 上游有 / 本地缺 | 119 |
| 本地有 / 上游缺 | 87 |
| 方法不一致 | 4 |
| 路径参数形式不一致 | 0 |
| 已实现（逐条匹配） | 231 |

4 条方法不一致均为 P0：`POST /api/models`、`PUT /api/models`（本地仅 GET），`GET /api/token`、`POST /api/token`（本地为 PATCH/PUT）。这类行只是静态差异提示，合并前仍需人工确认本地是否用同名不同方法的兼容入口。

优先级规则：P0 = 核心管理与计费（部署、模型、令牌、渠道、定价）；P1 = 运营 / 安全 / 数据（日志、告警、2FA、统计）；P2 = 兼容与体验（旧接口、MJ/PG/VL 兼容入口）。完整逐条清单和证据见 `reports/route-diff.md`。

## 测试

- 新增 `tests/test_gap057_route_diff.py`（6 个用例，全部通过）：
  1. 上游 group base 与多行注册解析正确（不会漏掉 `/api` 前缀）；
  2. 本地解析跟随 import，但忽略未接线的 `orphan.js`；
  3. 四类差异都能产出，且已实现路由不误报为缺失；
  4. 上游 `RelayNotImplemented` 标记为「上游已废弃」；
  5. 生成的 `reports/route-diff.md` 覆盖全部 34 条人工基线且无 `CHECK`；
  6. 固定 SHA 常量与 `--commit/--update` 文档存在。
- `package.json` 的 `test:unit` 末尾追加 `python3 tests/test_gap057_route_diff.py`。完整 `npm run test:unit` 在本轮复现时先停在并行会话的 `tests/test_gap029_2fa_admin.mjs`（`200 !== 401`，与本轮文件无关）；GAP-057 单测已单独执行并通过。

## 隔离回测

为不污染其他会话共用的本地 D1 与报告，回测在独立目录 `/tmp/gap057-backtest` 完成：

- 独立端口 `8791`（inspector `8792`），独立 `.wrangler/state`，从本仓复制 `.dev.vars`、`wrangler.toml`、`schema.sql`，`public/` 用 `git archive HEAD public` 恢复（工作区 `public/*` 被并行会话删除）。
- 全新 D1：先 `wrangler d1 execute --local --file schema.sql`，再 `python3 scripts/seed.py --local --reset --admin-password ...`。
- `python3 tests/backtest.py --mode local --base http://127.0.0.1:8791 --no-reseed`：**1004/1004 passed**，零 FAIL / 零 SKIP，结果写在 `/tmp/gap057-backtest/reports/backtest-local.*`。
- 本仓共享的 `reports/backtest-local.md` / `.json` 保持原样，未覆盖。

## 提交前的 rebase

按要求执行了 `git pull --rebase --autostash`。远端已有本地 5 个提交的等价版本（GAP-050/051/052/053 与 GAP-008 part 2），因此重复播放的提交被跳过；冲突集中在并行会话文件（`src/index.js`、`src/db.js`、`scripts/migrate.py`、`reports/iteration-050-hotpath-cache.md` 等），本轮**没有手工改写这些区域**，也没有 merge main。分支最终位于远端 `e774a98`，本地 GAP-057 文件与 `package.json` 测试入口在该基线上重新生成并验证。

## 已知边界

- 静态解析只能看到字面量和本轮支持的绑定模式；运行时拼接、反射或外部配置生成的路由不会被计入。
- 本地模块必须在 `src/index.js` 的静态 import 图中才被视为接线；「文件存在但未挂载」按缺失处理，这是刻意保守的选择。
- 方法判定使用同行上下文，跨行/包装式注册可能漏判；因此 `method_mismatch` 是待人工确认的提示，不是自动修复依据。
- 上游动态插件协议通过 `pkg/jsplugin/routing.go` 静态种子补齐；上游若新增其他动态注册点，需要同步扩展脚本。
- 报告是生成时的快照（含上游 SHA 与本地短 SHA）；下游若继续改路由，应重跑脚本而不是手工编辑 `reports/route-diff.md`。

GAP-057-DONE
