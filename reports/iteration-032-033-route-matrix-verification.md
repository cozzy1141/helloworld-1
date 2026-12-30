# GAP-032 / GAP-033 里程碑报告：路由矩阵补测与上游一致性验收

- 分支：`migration/colab-20261126`
- 任务起点远端头：`e812c18`，执行强制 `git pull --ff-only` 后为 `568456d`（并行会话的 GAP-031 落地）；提交/推送前远端继续前进到 `e34e3ee` → `50b1081`，全部通过 `pull --rebase` 纳入，无 force push。
- 隔离工作树：`/tmp/gap032033-wt`（从 `origin/migration/colab-20261126` 创建）；共享工作树 `/work/newapi` 中其他并行改动/删除文件未被触碰、未暂存、未提交。
- 上游基准：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`（本地对照副本 `/tmp/upstream056`）。
- 里程碑提交：
  - GAP-032：`2e0999e2ed53eca0955a027155aa1a8f9961d993` — `test(gap032): pin log/audit/task route matrix and upstream parity`（已 push 并用 `git ls-remote` 核对）。
  - GAP-033：本报告与 GAP-033 矩阵测试同批提交，推送后再次用 `git ls-remote` 核对。

## 0. 先行检查与避免双派

1. `/work/newapi/.git` 存在，无需 clone；`credential.helper` 已显式指向 `/work/gitcred-stage/.git-credentials`，全程未打印、未提交任何凭证。
2. 动手前执行 `git pull --ff-only`，远端由 `e812c18` 前进到 `568456d`（GAP-031）。`git log`/转录检索未发现正在并行实施 GAP-032/033 的新任务；仓库历史中已有早期实现提交 `1d43f51`（GAP-032）与 `e5dbbc7`（GAP-033），它们是本分支 HEAD 的祖先。
3. 因此本轮不重复生产代码：对既有实现做**逐路由行为验收 + 新增回归矩阵**，并把依赖现状、权限折中与回测口径写清。若后续版本误删/误改任一路径，新增测试立即失败。
4. 推送前 `git pull --rebase origin migration/colab-20261126`；每次 push 后 `git ls-remote origin refs/heads/migration/colab-20261126` 与本地 HEAD 逐字一致。

## 1. 上游源码对照（185e1e5）

| 本地路径 | 上游依据 |
| --- | --- |
| `GET /api/log/self/search` | `router/api-router.go`：`logRoute.GET("/self/search", controller.GetUserLogs)` |
| `GET /api/log/search` | `router/api-router.go`：`logRoute.GET("/search", controller.GetLogs)`（`AdminAuth` + `SearchRateLimit`） |
| `GET /api/audit` | `router/api-router.go`：`handlePermissionRoute(..., "/audit", ...)`，`authz.AuditRead`；`controller/access_token.go:GetAuditLogs` |
| `GET /api/audit/self` | `router/api-router.go`：`"/audit/self"`，`UserAuth`；同一 controller 按 `self=true` 分支 |
| `GET /api/log/channel_affinity_usage_cache` | `router/api-router.go:185`；`controller/channel_affinity_cache.go:GetChannelAffinityUsageCacheStats`（`rule_name`、`key_fp` 必填，缺参 400） |
| `GET /api/task/self` | `router/api-router.go:685`；`controller/task.go:GetUserTask` |
| `GET /api/task` | `router/api-router.go:686`；`controller/task.go:GetAllTask` |
| `GET /api/task/:task_id/artifacts` | `router/api-router.go:687`；`controller/task.go:GetDashboardTaskArtifacts`，`dto/task.go` 的 `TaskArtifact` 键 |
| `GET /api/user/topup` | `controller/topup.go:GetAllTopUps`（admin route 注册，分页默认 10） |
| `POST /api/user/topup/complete` | `controller/topup.go:AdminCompleteTopUp`（CAS 完成、幂等、审计） |

新增的 `tests/test_gap032_route_matrix.mjs` / `tests/test_gap033_topup_matrix.mjs` 在快照存在时直接校验 `router/api-router.go`、`controller/topup.go` 中的这些注册/处理函数，避免“凭记忆对齐”。

## 2. 复用方案与采用/不采用理由

**采用**

- `src/gap032.js` + `src/index.js` 的精确路径前置分发：已有实现把 `/api/log/channel_affinity_usage_cache`、`/api/audit/self`、`/api/task`、`/api/task/...` 放在 `/api/log/`、`/api/audit` 前缀处理之前，新增测试锁定该顺序。
- `src/index.js` 中 `handleLog` 的 `/api/log/self/search`、`/api/log/search` 别名复用既有日志分页、脱敏与 GAP-028 SearchRateLimit；不另起一套查询实现。
- `src/auth/authz.js` / `src/auth/authz_policy.js` 的 `audit:read` 权限目录与 `requirePermission`；`src/auth/oauth_supplement.js` 已有 `user_oauth_bindings` / `bindingsFor` / `/api/user/oauth/bindings`。
- `src/billing/topup.js` 的 `createTopUp` / `completeTopUp` / `listAllTopUps` / `listUserTopUps` 与 `src/billing/activation.js` 的 GET/POST 方法拆分：GAP-014 已落地支付链路，GAP-033 只验收管理面，不重复支付 SDK。
- `tests/fake_d1_node_sqlite.mjs`、`scripts/seed.py`、`scripts/migrate.py`：用全新内存/本地 D1 做纯函数与端到端双层断言。

**不采用**

- 不引入 `@casbin/casbin` 等通用 RBAC npm 包：其 Node builtins 依赖不适合 Workers，且仓库已有可运行的权限目录；新建权限表会破坏回测种子与现有 admin 语义。
- 不新增 `audit_logs` 表：本地唯一审计表是 `admin_audit`；上游 `AuditRead` 的 root-only 默认值以权限目录 `defaultRoles: []` 表达，见 §3。
- 不为亲和缓存补写侧实现：写侧属于 GAP-051；当前读侧对 miss 返回上游同形全零结构，测试锁定这一点。
- 不重做 OAuth 绑定管理：原任务描述称其依赖 GAP-027 未做，但当前分支已由 `2ad8178 feat(gap027): unified OAuth, custom providers, bindings and login helpers` 落地。按“依赖未满足则只做不依赖部分并报告”的要求，本轮仅核对存在性、不重复实现，也不把 GAP-027 的内部行为纳入本里程碑验收。

## 3. 关键行为与已知折中

- **权限折中**：上游 `AuditRead` 默认仅 root；本地 `catalog()` 中 `audit:read` 的 `defaultRoles` 为空，但 `checkPermission` 保留旧版 `role >= 10` 兜底，因此本地 admin 也能读 `/api/audit`。这是已有代码的既定折中，本轮没有发明新权限表/新角色位，测试锁定 `requirePermission(env, user, 'audit:read')` 与 `admin_audit` 查询。
- **日志**：`/api/log/self/search` 与 `/api/log/self` 的同用户分页包络一致；`/api/log/search` 与 `/api/log/` 的管理员包络一致，普通用户被拒绝。
- **审计**：`/api/audit/self` 按 `operator_id` 严格限定为当前用户；`/api/audit` 仅管理员可用。未伪造上游 `audit_logs` 中不存在的 `token_ref` / `request_id` 字段。
- **亲和缓存**：`rule_name`、`key_fp` 缺失返回 HTTP 400 JSON；命中 miss 时 `hit/total/fallback/cache_hits/window_seconds/prompt_tokens/completion_tokens/total_tokens/cached_tokens/prompt_cache_hit_tokens/last_seen_at` 全为 0，键格式与 `AFFINITY_USAGE_PREFIX` 一致。
- **任务**：`taskRowToDto` 保留上游键名，`status/progress` 字符串化；self 视图把 `channel_id` 归零且不暴露 `username`，admin 列表保留真实 `channel_id` 和 `username`。artifacts 仅成功任务返回 `{key,type,mime_type?,content_url}`，未知任务 404，匿名 401。
- **充值管理**：admin 列表默认 `page_size=10`（不是 1），上限 100；支持 `status` / `payment_provider` / `user_id` / `keyword` 与 provider 统计；手动完成幂等、重复完成不重复加配额，未知 `trade_no` 返回普通失败包络而非 500；`/api/__runtime_info` 不回显管理员密码/Webhook 内容。

## 4. 测试与回测

### 4.1 单元/静态矩阵（隔离工作树）

| 套件 | 结果 |
| --- | --- |
| `node tests/test_gap032.mjs` | 17 passed / 0 failed |
| `node tests/test_gap032_route_matrix.mjs`（新增） | 9 passed / 0 failed |
| `node tests/test_gap033_topup.mjs` | 7 passed / 0 failed |
| `node tests/test_gap033_topup_matrix.mjs`（新增） | 6 passed / 0 failed |
| `python3 tests/test_gap057_route_diff.py` | 6 tests OK |

### 4.2 端到端矩阵（隔离 wrangler dev + 全新 D1 seed）

| 套件 | 结果 |
| --- | --- |
| `node tests/test_gap032_route_matrix_e2e.mjs`（新增） | 10 passed / 0 failed |
| `node tests/test_gap033_topup_matrix_e2e.mjs`（新增） | 9 passed / 0 failed |
| `node tests/test_gap032_e2e.mjs` | 17 passed / 0 failed |
| `node tests/test_gap033_e2e.mjs` | 9 passed / 0 failed |

隔离条件：独占端口 **8971**（首轮）和 **8972**（提交前最终轮），均未使用 8787；独立 `--persist-to` 持久化目录；`schema.sql` → 迁移列/索引/一次性数据 → `build_sql('AdminPass123!', reset=True)` 全新 seed；`.dev.vars` 仅含 mock 开关与开发伪值（gitignored，未提交/未打印真实凭据）。每轮结束 `kill` 本轮 wrangler 进程并确认端口已关闭。

首轮回测曾得到 `1001/1004`（仅 3 条 redemption 失败），原因是复用已被 E2E 消费过兑换码的库；重新 seed 后复跑为 `1004/1004`。这不是代码回归。

### 4.3 全量回测

命令：

```
python3 tests/backtest.py --mode local --base http://127.0.0.1:8972 --no-reseed
```

结果：**1004 / 1004 passed，0 failed，0 skipped**（提交 `2e0999e` 所在的当前分支头）。

关于用户指定的基线口径：任务说明中的 **993/1003**（固定失败恰为 **9 × pxr + 1 × gemini-stream**）是旧快照基线；当前分支已包含并行修复 `8e601a9 fix(pxr): integrate Responses chaining, conversion bridge and Gemini tool streams on merged head`，该修复把用例数从 1003 提升到 1004 并消除了这 10 条失败（见 `reports/iteration-029-2fa-admin.md` §5）。因此当前权威基线是 **1004/1004**，本轮与之逐条一致、**零新增回归**；未使用也不会声称旧的 `970/970` 口径。

## 5. 边界与清理

- 生产源码 `src/index.js`、`src/gap032.js`、`src/billing/*` 本轮未改；提交仅包含新增的 4 个测试文件与本报告。
- 共享工作树中的并行改动（`package.json`、`schema.sql`、`src/channels/*`、报告产物等）以及 untracked 的 `.pi/`、`tmp/`、其他 GAP 文件均未 stage/commit。
- 回测生成的 `reports/backtest-local.json` / `.md` 在隔离工作树中已还原，不随推送带走。
- 凭证 helper 未被修改；没有 token、密钥、cookie 或真实凭据进入提交、日志或本报告。

GAP-032-033-DONE
