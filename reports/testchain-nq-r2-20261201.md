# newapi 测试链补齐 r2 — NQ 系列套件入 `package.json:11`

- 仓库：`stickland1101/newapi`｜workdir `/work/newapi`｜clone `/work/newapi/chainr-26011201`（空目录新建）
- 基线主头：`migration/colab-20261126` = `c57601607728a86a50110740ae82ab964616eb30`
- 产出分支：`migration/testchain-nq-r2-20261201`（自 `c5760160` 切，**未合主头**）
- 改动面：**`package.json` 1 文件 / 1 行**（`scripts.test:unit` 链尾追加 4 套件）。未改 `src/`、未改任何测试期望值、未重构为 npm 脚本、未碰 `test_responses_claude_equiv.mjs`。

## 0. 环境自检（开工第一件事）

```
$ df -h /
Filesystem      Size  Used Avail Use% Mounted on
overlay         108G   48G   61G  45% /
$ du -sh /work/* | sort -h | tail -3
1001M   /work/newapi
2.3G    /work/one-agent
40G     /work/okx
```
根盘 45%（余 61G），非 1527 的 ENOSPC 状态。token 自 `/tmp/.ghtok` 读入变量，未落任何文件/commit/报告。

## 1. 盘点差集表（`tests/*.mjs` 170 个 vs 链上 134 个 `.mjs` 步 + 1 个 `.py` 步 = 135 步）

链上 134 个 `.mjs` + `python3 tests/test_gap057_route_diff.py` = **135 步**（改动前）。

### 1.1 NQ 系列（本 lane 目标全集，4 个，全部**不在链**）

| 套件 | NQ 支 | 在链 | 单跑 rc | `not ok` | 判定 |
|---|---|---|---|---|---|
| `tests/test_responses_claude_first_user.mjs` | NQ-02 ⑤（`nq02-assistant-first-20261201.md`） | ❌ | 0 | 0 | **入链**（12/12） |
| `tests/test_schema_flatten.mjs` | NQ-03（`newapi-nq03-schema-flatten-20261201.md` §5.1「未入链」） | ❌ | 0 | 0 | **入链**（17 ok） |
| `tests/test_usage_alias.mjs` | NQ-04 G6a（`newapi-nq04-usage-alias-20261201.md` §7「当前不在链上」） | ❌ | 0 | 0 | **入链**（12 ok） |
| `tests/test_endpoint_types.mjs` | NQ-05 / G9（`nq05-deepseek-endpoints-20261201.md`） | ❌ | 0 | 0 | **入链**（10 ok） |

四份上游报告均白纸黑字声明「未改 `package.json:11`」→ 4 个套件 100% 处于零保护窗口，本轮一次性闭合。**其余 NQ-0x 无第 5 个套件**（`grep -l "NQ-0" tests/*.mjs` 全集恰为上述 4 个）。

### 1.2 其余未在链的 `.mjs`（32 个，**非 NQ，本 lane 不入链**，仅登记实测态）

| 套件 | 在链 | 单跑 rc | 判定 / 原因 |
|---|---|---|---|
| `auth_fake_db.mjs` / `auth_webauthn_fixture.mjs` / `fake_d1_node_sqlite.mjs` | ❌ | – | 非套件（fixture/helper，被 import） |
| `helpers_channels_c.mjs` / `helpers_gap005.mjs` / `task_polling_harness.mjs` | ❌ | – | 非套件（helper，被 import） |
| `verify_subscription_payment.mjs` | ❌ | 2 | verify 脚本（需参数/环境），非 TAP 套件 |
| `test_channels_c.mjs` | ❌ | 0 | **绿**（ITERATION C 6/6），聚合式跑 6 个文件，非 NQ |
| `test_channel_common.mjs` | ❌ | 0 | **绿**（17 passed），非 NQ |
| `test_admin_frontend.mjs` | ❌ | 0 | **绿**（36 passed），非 NQ |
| `test_gap033_topup.mjs` | ❌ | 0 | **绿**，非 NQ |
| `test_gap034_kv_invalidation.mjs` | ❌ | 0 | **绿**（6 passed），非 NQ |
| `test_next4_gap030_041_056.mjs` | ❌ | 0 | **绿**（8 passed），非 NQ |
| `test_task_polling_{a_policy,c08_lease,c09_overlap,c10_cron,cutoff,disabled,notfound,reset,schema,timeout,unrecognized}.mjs`（11） | ❌ | 0 全部 | **绿**，非 NQ；但彼此共享 `task_polling_harness.mjs`，成组入链需另派一 lane 定序 |
| `test_access_token.mjs` / `test_auth_session.mjs` / `test_authz.mjs` / `test_gap028a_critical_ratelimit.mjs` / `test_gap032_e2e.mjs` / `test_gap033_e2e.mjs` | ❌ | 1 全部 | **红**（依赖活体 :8787 / 外部会话），不入链 |
| `test_native_channel_adapters.mjs` | ❌ | 1 | **红**：`17 passed, 4 failed` — `nq02-assistant-first-20261201.md` §5 已证为**前置既有失败**（native vendor adapter/bedrock 解析），与本轮无关 |

## 2. 只改一行（链尾追加，不重排、不动版本与其它字段）

执行顺序（确定值：按 NQ lane 落地序 NQ-02 → NQ-03 → NQ-04 → NQ-05）：

```
test_responses_claude_first_user.mjs  (NQ-02)
test_schema_flatten.mjs               (NQ-03)
test_usage_alias.mjs                  (NQ-04)
test_endpoint_types.mjs               (NQ-05)
```

单行 diff（`package.json:11`，尾段）：

```diff
-  ... && node tests/test_gap056_preagg.mjs && node tests/test_gap033_oauth_subset.mjs"
+  ... && node tests/test_gap056_preagg.mjs && node tests/test_gap033_oauth_subset.mjs && node tests/test_responses_claude_first_user.mjs && node tests/test_schema_flatten.mjs && node tests/test_usage_alias.mjs && node tests/test_endpoint_types.mjs"
```

`git diff --numstat`: `1  1  package.json`

### sha256 / blob

```
# 改前
ad699cc4c9f1bff24181067b94364137e913436292308517b0a6f840e5eb1312  package.json
git hash-object: bc46e08d38b98d5cc98dd42ee055fdf9b630b9b4   # 与任务书 bc46e08d… 一致
# 改后
156aa8fde05207963d368af6a0821c1475b72063d63b9b730aeaf5b4ba2cdb92  package.json
git hash-object: 91cca93…
```

> 注：任务书给的「现 sha256 前缀 `b6e1e646…`」与本树实测 `ad699cc4…` 不符；blob `bc46e08d…` 完全对得上，故以 blob 为准，sha256 按实测登记（不掩盖差异）。

## 3. 门禁原文

### 3.1 `git diff --stat`（唯一允许的文件）
```
 package.json | 2 +-
 1 file changed, 1 insertion(+), 1 deletion(-)
```

### 3.2 `timeout 900 npm run test:unit`（改前 / 改后，逐字同一命令）
链为单行 `&&` 串行，**首个失败即整链中止**。两次均在同一处中止、输出逐字相同：

```
# 改前 baseline
$ timeout 900 npm run test:unit   →  real 0m40.318s  exit=1
# 改后
$ timeout 900 npm run test:unit   →  exit=1
# 两次中止点（行号与报文完全一致）
1271:AssertionError [ERR_ASSERTION]: login admin
1273:404 !== 200
     at login (file:///work/newapi/chainr-26011201/tests/test_gap023_pat_wiring.mjs:56:10)

$ diff <(sed '3d' base.log) <(sed '3d' post.log)   # 只排除第 3 行的链字符串本身
PRE-ABORT OUTPUT IDENTICAL (baseline vs post-change, step-list line excluded)
```

**该中止为前置缺陷，非本轮引入**：第 48 步 `tests/test_gap023_pat_wiring.mjs` 硬编码活体 `127.0.0.1:8787`（本机端口 OPEN 但返回 404，无有效会话），`nq05-deepseek-endpoints-20261201.md` §5 已独立记录同一现象（「基线同样无法在无 8787 的环境跑完整链」）。链尾新入 4 套件位置在第 136–139 步，**永远晚于中止点**，故按任务书授权改用「逐步容错全量 + 尾段三套」取证。

### 3.3 逐步容错全量（同一条链、同样的 139 条命令，逐条 `timeout 120`）

| | 步数 | 失败步数 | 失败集合 | `total not ok` |
|---|---|---|---|---|
| 改前 `c5760160` | 135 | 8 | 见下 | **0** |
| 改后（本分支） | 139 | 8 | **同一 8 个，逐一相同** | **0** |

失败 8 步（改前改后完全一致，全部为活体 :8787 / 环境依赖前置红）：
```
 48 rc=1 node tests/test_gap023_pat_wiring.mjs
 50 rc=1 node tests/test_gap034_token.mjs
112 rc=1 node tests/test_gap013a_wiring.mjs
114 rc=2 node tests/test_subscription_payment.mjs
118 rc=1 node tests/test_gap032_route_matrix_e2e.mjs $GAP_E2E_BASE
120 rc=1 node tests/test_gap033_topup_matrix_e2e.mjs $GAP_E2E_BASE
129 rc=1 node tests/test_gap030_user_fields.mjs
131 rc=1 node tests/test_gap038_option.mjs
```
`not ok` 同比：**0 → 0（不增）**；前 135 步逐步 rc/notok **逐字节相同**：
```
$ diff /tmp/base.tsv <(head -135 /tmp/post.tsv)
STEPS 1-135 IDENTICAL to baseline (rc+notok per step)
```

新增 4 步（改后 136–139）：
```
136  0  0  node tests/test_responses_claude_first_user.mjs
137  0  0  node tests/test_schema_flatten.mjs
138  0  0  node tests/test_usage_alias.mjs
139  0  0  node tests/test_endpoint_types.mjs
```

### 3.4 相邻三套 + 新入链套件（链尾段逐字实跑）
```
$ node tests/test_gap056_preagg.mjs && node tests/test_gap033_oauth_subset.mjs \
  && node tests/test_responses_claude_first_user.mjs && node tests/test_schema_flatten.mjs \
  && node tests/test_usage_alias.mjs && node tests/test_endpoint_types.mjs
tail-segment exit=0     # 6/6 全绿，无 "not ok"
```

## 4. 自证

```
$ git push origin HEAD:migration/testchain-nq-r2-20261201
remote: 
remote: Create a pull request for 'migration/testchain-nq-r2-20261201' on GitHub by visiting:
remote:      https://github.com/stickland1101/newapi/pull/new/migration/testchain-nq-r2-20261201
remote: 
To https://github.com/stickland1101/newapi.git
 * [new branch]      HEAD -> migration/testchain-nq-r2-20261201

$ git ls-remote origin refs/heads/migration/testchain-nq-r2-20261201 refs/heads/migration/colab-20261126
c57601607728a86a50110740ae82ab964616eb30	refs/heads/migration/colab-20261126
c274ff752b1c3f4debc542414fc939cb10800ae9	refs/heads/migration/testchain-nq-r2-20261201

$ git rev-parse HEAD
c274ff752b1c3f4debc542414fc939cb10800ae9
```

自证结论：
- 产出分支远端 sha `c274ff752b1c…` == 本地 `HEAD`，**已落地**。
- 主头 `migration/colab-20261126` 仍为 `c5760160…`，**未被本 lane 触碰**（合并另派一刀）。
- 上一轮 1527 的「远端无分支」零交付情形已不复存在。

## 5. 未入链套件与原因（剩余 32 个 `.mjs`）

1. **6 个非套件**（fixture/helper/verify）：`auth_fake_db`、`auth_webauthn_fixture`、`fake_d1_node_sqlite`、`helpers_channels_c`、`helpers_gap005`、`task_polling_harness` → 被 import，不能单独入链。
2. **6 个前置红**（活体 :8787 / 外部会话）：`test_access_token`、`test_auth_session`、`test_authz`、`test_gap028a_critical_ratelimit`、`test_gap032_e2e`、`test_gap033_e2e`；另有 `test_native_channel_adapters`（`17 passed, 4 failed`，§5 已证前置既有）。
3. **1 个 verify 脚本**：`verify_subscription_payment.mjs`（rc=2，需参数，非 TAP）。
4. **18 个非 NQ 且实跑为绿、可另派**：`test_admin_frontend`、`test_channel_common`、`test_channels_c`、`test_gap033_topup`、`test_gap034_kv_invalidation`、`test_next4_gap030_041_056` + 11 个 `test_task_polling_*` + ……本轮按纪律**只补 NQ 系列**、且 `package.json:11` 是全仓单行 `&&` 链必须串行，故不擅自扩容；建议下一刀专门开「非 NQ 补链 lane」，先定 `test_channels_c`（聚合 6 文件）与 11 个 task_polling 的成组顺序再入链。

**不做清单确认**：未合主头、未改 `src/`、未改任何测试期望值、未跑 1004 全量回测、未碰 `test_responses_claude_equiv.mjs`、未把链重构成 npm 脚本、未 force-push、未 `git worktree add`、未 `--filter=blob:none`。

NEWAPI-TESTCHAIN-R2-DONE
