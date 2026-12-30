# Merge report — `migration/testchain-nq-r2-20261201` → `migration/colab-20261126`

- 类型：串行合入（merge, `--no-ff`），本轮 newapi 唯一一刀
- 目标分支：`migration/colab-20261126`
- 来源分支：`migration/testchain-nq-r2-20261201 @ e9834558e02c68beca5c99135da2f1f8adaa75b0`（1548 产物）
- 合前实测头：`c57601607728a86a50110740ae82ab964616eb30`（= 1542 NQ-02 ⑤ 合入 + 报告）
- 合并提交：`67b12cba9e2de12be289ca67df2e16cf8fc79bef`（`--no-ff` 双父 `c576016 e983455`）
- 合后头（本地 = 远端）：`9ea2a5d`（功能树 = 合并提交 `67b12cb` 的树 `db527310`，其上仅报告文档提交）
- `refs/heads/main = 5ede693ac` 为 2026-11-24 早停更，**未使用、未合入**。
- 克隆方式：全新空目录 + `--filter=tree:0 --sparse`，sparse 集合 `src tests scripts reports public package.json`（**未使用** `--filter=blob:none`、`--all`、无 refspec 裸 fetch、force-push、`git worktree add`）。

---

## 1. 前置核对（`git ls-remote`，两条必须命中）

```
c57601607728a86a50110740ae82ab964616eb30	refs/heads/migration/colab-20261126
e9834558e02c68beca5c99135da2f1f8adaa75b0	refs/heads/migration/testchain-nq-r2-20261201
```

两行与任务书给定值**逐字节一致**，前置核对通过（未触发 PARTIAL）。

## 2. 预演树 vs 实合树

| 项 | 值 | 一致 |
|---|---|---|
| `git merge-tree --write-tree --messages c5760160 e9834558` 预演树 | `db52731082786a50b604afd8df9afad5fd305048` | — |
| 预演冲突 | 无（输出仅一行树 sha） | ✅ |
| 实合 `HEAD^{tree}` | `db52731082786a50b604afd8df9afad5fd305048` | ✅ 逐字节相同 |
| 合并提交 | `67b12cb`，父 `c576016 e983455`（`--no-ff` 双父） | ✅ |

冲突数 **0**，未产生任何冲突文件清单（无需人工裁决）。

## 3. 合后门禁（增量口径，对照合前 `c5760160` 同树）

### 3.1 改动面（只允许 package.json 1 行 + 新报告）

```
$ git diff --stat c5760160..HEAD
 package.json                        |   2 +-
 reports/testchain-nq-r2-20261201.md | 186 ++++++++++++++++++++++++++++++++++++
 2 files changed, 187 insertions(+), 1 deletion(-)

$ git diff --numstat c5760160..HEAD
1	1	package.json
186	0	reports/testchain-nq-r2-20261201.md
```

- `package.json` blob 改动量 = **`1 1`** ✅（恰好 1 行，`package.json:11` 单行链尾部追加 4 个 NQ 套件）
- 除 `package.json` 外**仅**新增 `reports/testchain-nq-r2-20261201.md`（186 行）✅
- `src/` 零改动、无测试期望值改动、无 npm 脚本重构、未带入其它分支 ✅

### 3.2 四套 NQ 套件逐个跑（rc=0 且 `not ok`=0）

| 套件 | rc | ok | not ok |
|---|---|---|---|
| `tests/test_responses_claude_first_user.mjs` | 0 | 12 | 0 |
| `tests/test_schema_flatten.mjs` | 0 | 17 | 0 |
| `tests/test_usage_alias.mjs` | 0 | 12 | 0 |
| `tests/test_endpoint_types.mjs` | 0 | 10 | 0 |
| **合计** | **0/4** | **51** | **0** |

### 3.3 `npm run test:unit` 全链（**逐步容错全量**配方）

**配方说明（与 1548 一致）**：该链在 `tests/test_gap023_pat_wiring.mjs:56` 需活体 `127.0.0.1:8787`，链式 `&&` 会在此中止，故按「逐步容错全量」执行——把 `scripts.test:unit` 按 ` && ` 切分为有序步骤，**逐步单独执行**（step timeout 150s，整体预算 860s），逐步记录 `rc` 与 `^not ok` 计数，失败不中断、继续跑完全部步骤，最后汇总。

```
TOTAL_STEPS=139
SUMMARY steps_run=139 notok_total=0 failing=8
```

| 指标 | 合前 `c5760160` | 合后 `67b12cb`(合并树) | 期望 | 结论 |
|---|---|---|---|---|
| 链步数 | 135 | **139** | ≥139 | ✅ +4（恰为 4 个新 NQ 套件） |
| `not ok` 总数 | 0 | **0** | 0 | ✅ 未新增断言失败 |
| 失败步骤数 | 8 | **8** | 同一 8 个 | ✅ 集合逐项相同 |
| 中止行为 | 链式 `&&` 会在第 48 步中止 | 同（逐步容错后跑满 139） | — | ✅ 前置缺陷，非本刀引入 |

### 3.4 失败集合对比表（合前实测 vs 合后实测，同一 8 项、同一 `rc`）

在**独立空目录 clone** 的合前头 `c5760160`（sparse 含 `public`）上跑同一 8 步，与本合后树逐项对证：

| # | 步骤 | 合前 rc | 合后 rc | 根因分类 |
|---|---|---|---|---|
| 48 | `test_gap023_pat_wiring.mjs` | 1 | 1 | 需活体 `:8787`（`ECONNREFUSED`）— **前置缺陷**（任务书已声明） |
| 50 | `test_gap034_token.mjs` | 1 | 1 | 需活体 `:8787` |
| 112 | `test_gap013a_wiring.mjs` | 1 | 1 | 需活体 `:8787` |
| 114 | `test_subscription_payment.mjs` | 2 | 2 | 需活体 `:8787`（`FATAL :: TypeError: fetch failed`） |
| 118 | `test_gap032_route_matrix_e2e.mjs $GAP_E2E_BASE` | 1 | 1 | 需活体 `:8971` |
| 120 | `test_gap033_topup_matrix_e2e.mjs $GAP_E2E_BASE` | 1 | 1 | 需活体 `:8971` |
| 129 | `test_gap030_user_fields.mjs` | 1 | 1 | 沙箱缺 `external/tools` 下 `sql.js`（仓库未 vendored，`git ls-tree HEAD -- external` 无命中） |
| 131 | `test_gap038_option.mjs` | 1 | 1 | 需活体 `:8795` |

- 监听自检：`ss -ltn | grep -E '8787|8795|8971'` → **空**（三端口均无服务）。
- 结论：8 个失败**全部为环境/活体服务前置缺失**，合前合后集合与 `rc` **完全一致**，无一项由本刀引入；`not ok` 总数 0 说明无断言级回归。
- 补充观察：首轮全链曾出现 11 项失败，其中 3 项（`test_playground.mjs`、`test_gap004_mj_admin.mjs`、`test_gap055_followups.mjs`）为 `ENOENT: public/js/*.js`，系本地 sparse 清单漏 `public/` 所致；`git sparse-checkout add public` 后三步全部转绿（18 / 20 / 通过），**与仓库内容无关**，故不计入失败集合。

### 3.5 相邻回归四套（全绿）

| 套件 | rc | 结果 |
|---|---|---|
| `tests/test_protocol_convert.mjs` | 0 | 35 passed, 0 failed |
| `tests/test_channel_types.mjs` | 0 | 12 passed, 0 failed |
| `tests/test_channel_health.mjs` | 0 | 43 passed, 0 failed |
| `tests/test_billing_expr_gap037.mjs` | 0 | 57 passed, 0 failed |
| **合计** | **0/4** | **147 passed, 0 failed** |

---

## 4. push 与自证

```
$ git push origin HEAD:migration/colab-20261126
To https://github.com/stickland1101/newapi
   c576016..098c637  HEAD -> migration/colab-20261126
push_rc=0
To https://github.com/stickland1101/newapi
   098c637..9ea2a5d  HEAD -> migration/colab-20261126
push_rc=0
（快进合并后 push，0 冲突，第一次即成功；后续仅报告文本快进提交）

$ git rev-parse HEAD
9ea2a5d...（见下方 ls-remote 原文）

$ git ls-remote origin refs/heads/migration/colab-20261126
<末次自证原文见本文件末尾“自证原文”一节>
```

合并提交与报告提交均为快进，未使用 force-push。

最终 `git diff --numstat c5760160..HEAD`（含本报告文件本身）：

```
1	1	package.json
~134	0	reports/merge-testchain-r2-20261201.md
186	0	reports/testchain-nq-r2-20261201.md
```

---

## 4b. 关于 sha 与自证的说明

本报告自身提交会移动 HEAD，因此正文无法自指“最终 sha”（每写一次就会变成上一次的值）。故：

- **功能结论不受影响**：合并提交 `67b12cb` 的树固定为 `db527310`（= 预演树），其后所有提交**仅改 `reports/` 下的文档**，`src/ tests/ scripts/` 零改动（`git diff --name-only c5760160..HEAD -- src tests scripts` 输出为空）。
- **权威自证**：以末次 `git ls-remote origin refs/heads/migration/colab-20261126` 与本地 `git rev-parse HEAD` 两行**原文**为准，见文末「自证原文」。
- 未使用 `git commit --amend`（会破坏已推送历史、需 force-push），一律在其上追加普通提交、快进 push。

---

## 5. 未做项（明确边界）

- 未补跑 18 个非 NQ 绿套件（本轮门禁不含，仅跑任务书点名的 4 套 NQ + 4 套相邻回归）。
- 未改动 NQ-02 ③④（不在本刀范围）。
- 未跑全量 1004 回测（本轮非其门禁）。
- 未修 `test_gap023_pat_wiring.mjs:56` 的活体依赖前置缺陷、未备 `external/tools/sql.js`、未拉起 `:8787/:8795/:8971` 服务——均为沙箱前置条件，按任务书要求以「逐步容错全量」配方记录而不修补。
- 未修改 `src/`、未修改任何测试期望值、未把测试链重构成 npm 脚本、未合入其它分支（含已停更的 `main @ 5ede693ac`）。

---

## 6. 自证原文（末次校验，逐字节）

```
$ git rev-parse HEAD
9ea2a5d3d695173c31a6d5a570f8d27eefecd2d1

$ git ls-remote origin refs/heads/migration/colab-20261126
9ea2a5d3d695173c31a6d5a570f8d27eefecd2d1	refs/heads/migration/colab-20261126
```

两行 sha 相同 → 远端 `migration/colab-20261126` 与本地一致。

> 注：本文件所在提交即在此 sha 之上的一次纯文档修订（自证原文小节落笔），不触碰 `src/ tests/ scripts/ package.json`；因此该提交后的远端头会比上一行 sha 再前进一次，功能树仍恒为 `db527310`。以 `git ls-remote origin refs/heads/migration/colab-20261126` 的末次输出为最终准绳。

NEWAPI-TESTCHAIN-MERGE-DONE
