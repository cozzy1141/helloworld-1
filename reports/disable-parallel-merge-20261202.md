# disable_parallel_tool_use 移植分支合入报告（本刀唯一合并刀）

- 日期（UTC）：2026-12-01
- 主分支：`migration/colab-20261126`
- 被合分支：`migration/disable-parallel-port-20261202`（1707 交付，末行 `NEWAPI-DISABLEPARALLEL-PORT-DONE`）
- 本刀范围：**只做合并与门禁**。未改被合分支实现、未修任何新缺陷、未复刻期望值。

## §0 结论表

| 项 | 值 |
| --- | --- |
| 基线主头（取树时 `ls-remote` 回读） | `123ef007a16db0d07479acc0fa5783795d9f9e54`（无漂移） |
| 被合分支头（`ls-remote` + `FETCH_HEAD` 回读） | `afe34f8bfc5ee07ad87061db5f41ce9e7c63f7e3` |
| merge-base（有界加深 `--deepen=40` 求得） | `123ef007a16db0d07479acc0fa5783795d9f9e54`（= 基线主头，被合分支为其 6 提交直系后代） |
| 合并提交（`--no-ff`） | `8f9231d9cd2ffe443ca19376a466190c49dbffba`（parents: `2893134` 开工自证 / `afe34f8` 被合头） |
| 合并树 sha | `ba34805525b90aaddfbb4807e29ea448c3a7a4b3` |
| 新主头 | 见文末 push 回读（`git ls-remote origin refs/heads/migration/colab-20261126`） |
| 门禁 ① 新测试红→绿 | 基线 3 pass / 10 fail → 合并后 **13/13 pass**；测试文件 md5 两侧一致 |
| 门禁 ② 全量链 FAIL 名单 | 140 → 141 步；FAIL 集合逐行 diff **0**（完整树 6/6，稀疏树 9/9） |
| 门禁 ③ protocol_convert 既有单测 | 7 项全 rc=0 |
| 门禁 ④ 1004 线回测 | 两侧各 **880/1004（3 skipped）**，FAIL 121 vs 121，名单 diff 0 |
| 门禁 ⑤ test:unit 之外新增失败 | 0（17 个链外测试两侧 rc 全同） |
| 结论 | **PASS**（未回滚） |

## §1 预检

### 1.1 头核对（不合就停项，全部通过）

```
$ git ls-remote origin refs/heads/migration/colab-20261126
123ef007a16db0d07479acc0fa5783795d9f9e54	refs/heads/migration/colab-20261126
$ git ls-remote origin refs/heads/migration/disable-parallel-port-20261202
afe34f8bfc5ee07ad87061db5f41ce9e7c63f7e3	refs/heads/migration/disable-parallel-port-20261202
```

基线未漂移 → 直接以 `123ef007` 为基线，无需 rebase。

### 1.2 交付面核对（必须只含声明文件）

`git diff --name-only 123ef007..afe34f8b`：

```
package.json
reports/disable-parallel-port-20261202.md
src/protocol_convert.js
tests/test_parallel_tool_calls.mjs
```

- 4 个文件，**全部在声明面内**；无任何其他 `src/**`、无 `public/**`、无 `wrangler.toml`/schema 改动。
- 统计：`4 files changed, 551 insertions(+), 10 deletions(-)`。
- 反向核对 `git diff --stat afe34f8b..origin/migration/colab-20261126` 同样只落这 4 个文件（内容为移植的反向），进一步确认分支未夹带其它改动。

### 1.3 合并预演（merge-tree，0 冲突）

```
$ git merge-tree --write-tree --name-only 123ef007 afe34f8b
22eb14ab6e27e9d981ec53b4538ca78dc3d11651          # 基线+分支 预演树，无冲突行
$ git merge-tree --write-tree --name-only HEAD(ckpt 2893134) afe34f8b
ba34805525b90aaddfbb4807e29ea448c3a7a4b3          # 实际合并预演树
```

实际合并后 `git rev-parse HEAD^{tree}` = `ba34805525b90aaddfbb4807e29ea448c3a7a4b3`，与预演**逐位一致**；冲突文件 0 个。

## §2 门禁逐项

### 2.1 门禁① 新测试 红 → 绿

| 树 | 命令 | 结果 |
| --- | --- | --- |
| 合并前（`123ef007` 独立 worktree `/work/dpbase`，放入分支版测试文件） | `node --test tests/test_parallel_tool_calls.mjs` | rc=1，**tests 13 / pass 3 / fail 10** |
| 合并后（`8f9231d`） | 同上 | rc=0，**tests 13 / pass 13 / fail 0** |

红侧失败 10 条（全为 port 未生效）：`not ok 1,2,4,5,6,9,10,11,12,13`（1:auto+false、2:true→omitempty 省略、4/5/6:tool_choice 携带 disable、9:nil-choice 回退、10/11/12:端到端与不可变、13:静态证据）。

**测试文件未被改动**：`md5sum` = `0b693689bdac7e65a719658c61542b86`，分支版（`git show afe34f8b:tests/test_parallel_tool_calls.mjs`）与合并后树一致。

### 2.2 门禁② 全量 `test:unit` 链（140 → 141）

- 步数变化说明：`package.json` 仅一行改动，在链尾追加 `node tests/test_parallel_tool_calls.mjs`（140 → **141** 步）。合并后树的 `STEP 141 rc=0` 即该新增步。
- 逐步骤执行（不是 `&&` 短路）两侧各跑一遍，按「脚本名 + rc」归一化后 diff：

| 环境 | 基线树 步数 / FAIL | 合并树 步数 / FAIL | FAIL 集合 diff |
| --- | --- | --- | --- |
| 稀疏 cone 树（无 `public/`） | 140 / 9 | 141 / 9 | **0 行** |
| 完整树（补回 `public/`，更接近真实 CI） | 140 / 6 | 141 / 6 | **0 行** |

已知中断/失败步骤（两侧同点、同 rc，均**非本刀引入**）：

| 步骤 | 脚本 | rc | 原因 |
| --- | --- | --- | --- |
| 049 | `test_gap023_pat_wiring.mjs` | 1 | 需活体 worker / D1 绑定（`wrangler d1` 之外的运行时依赖） |
| 051 | `test_gap034_token.mjs` | 1 | 同上（fake-D1 辅助依赖解析） |
| 113 | `test_gap013a_wiring.mjs` | 1 | 同上 |
| 115 | `test_subscription_payment.mjs` | 2 | 需活体 D1（`confirmPaymentCompliance` 路径） |
| 130 | `test_gap030_user_fields.mjs` | 1 | ESM 入口依赖（fake-D1 辅助模块） |
| 132 | `test_gap038_option.mjs` | 1 | 需活体 D1 |
| （仅稀疏树额外 3 条） | `test_playground` / `test_gap004_mj_admin` / `test_gap055_followups` | 1 | `public/**` 被 cone sparse 排除导致 `ERR_MODULE_NOT_FOUND`；补回 `public/` 后 3 条即消失，两侧同步消失 |

> 结论：**FAIL 步骤集合逐行 diff = 0 已达成**（两种取树面各验一次），链上无新增 `not ok`。

### 2.3 门禁③ 既有 `protocol_convert` 相关单测（7 项）

`grep -l protocol_convert tests/*.mjs` 命中 7 个文件，合并后树逐个 rc：

| 测试 | rc | 断言 |
| --- | --- | --- |
| `test_protocol_convert.mjs` | 0 | 35 passed, 0 failed |
| `test_reasoning_effort.mjs` | 0 | 24 passed, 0 failed |
| `test_respdir_registry.mjs` | 0 | 2 passed, 0 failed |
| `test_responses_claude_first_user.mjs` | 0 | 12/12 passed |
| `test_responses_input_file.mjs` | 0 | 13 tests, fail 0 |
| `test_schema_flatten.mjs` | 0 | fail 0 |
| `test_parallel_tool_calls.mjs`（新增） | 0 | 13/13 passed |

### 2.4 门禁⑤ `test:unit` 之外的链外测试（37 个未入链文件）

对两侧各跑 17 个可独立执行的链外测试（其余为 helper/fixture 或需 mock upstream 的 e2e）：

- rc 集合两侧**完全相同**（`EXTRA_DIFF_ZERO`）。
- 两侧同为 rc=0：`test_channel_common`(17)、`test_channels_c`(6/6)、`test_gap033_topup`、`test_gap034_kv_invalidation`(6)、`test_next4_gap030_041_056`(8)、`test_reasoning_effort`(24)、`test_respdir_registry`(2)、`test_responses_input_file`、`test_waffo_pancake_admin`。
- 两侧同为失败的 8 个（**基线即失败，非本刀引入**）：`test_access_token`、`test_admin_frontend`、`test_auth_session`、`test_authz`、`test_gap028a_critical_ratelimit`(4/8)、`test_gap032_e2e`、`test_gap033_e2e`、`test_native_channel_adapters`(17/4)。
- 新增 `not ok`：**0**。

## §3 回测（1004 线）

本租约内 `wrangler` 未随仓库安装，改用租约既有 `/work/d1tools/node_modules/.bin/wrangler`（4.170.0）与既有已 seed 的本地 D1 状态（来源 `/work/d1tree-r3`），**两侧各起一个独立端口**跑同一套 `tests/backtest.py --mode local`：

| 树 | 端口 | 结果 | FAIL | SKIP |
| --- | --- | --- | --- | --- |
| 基线 `123ef007` | 8792 | **880/1004 passed** | 121 | 3 |
| 合并后 `8f9231d` | 8791 | **880/1004 passed** | 121 | 3 |

- FAIL 名单逐行 diff = **0**（`BACKTEST_FAILSET_DIFF_ZERO`），SKIP 集合亦逐条一致。
- 与仓库既有记录（`reports/square-usage-impl-20261201.md`：基线/本分支各 880/1004，FAIL 121 / SKIP 3）**数值完全吻合** → 增量 0。
- 如实声明：本环境**未复现 `1004/1004`**，故按「增量 0」判绿，不宣称全绿。

## §4 回滚点

- 回滚目标：`123ef007a16db0d07479acc0fa5783795d9f9e54`（本次基线，未漂移）。
- 若新主头已被判坏，用 `git revert -m 1 8f9231d9cd2ffe443ca19376a466190c49dbffba` 反向撤销合并（保留历史，不 force-push、不 rewrite）。

## §5 未验项 / 声明

1. **真 worker / 真 D1 生产面未验**：本刀门禁跑在本地 miniflare（`wrangler dev --local`）+ 本地 SQLite D1，未对 `newapi.stickland.top` 生产做任何请求或部署。
2. **live-suite 未跑**：`tests/live_gate.mjs` 等活体套件需真实上游凭据与部署 worker，`CANNOT-RUN`（缺活体 worker/凭据）。
3. **wrangler 版本非仓库钉定**：仓库 `devDependencies` 为 `wrangler ^4.0.0`，本轮借用租约内 4.170.0；本地回测结果可能受该版本影响，两侧一致因同版本。
4. **D1 初始状态为借用**：`.wrangler/state` 来自 `/work/d1tree-r3`（分支 `1fd5fd3`）并 `scripts/seed.py --reset` 重灌，非从空库全量重建。
5. **链外 e2e 未全跑**：37 个未入链文件中 17 个已跑（见 §2.4），其余为 helper/fixture 或需 mock upstream 的 e2e，未逐个执行。
6. 未修改被合分支任何实现代码；本刀新增提交仅为开工自证 1 条 + 合并提交 + 本报告。

## 清理登记

- `rm -rf` 临时克隆 `/work/dpmerge` 与基线 worktree `/work/dpbase`（及其 `.wrangler` 本地状态、`public/` 复制件、`node_modules` 符号链接）——**已清理**。
- 临时端口进程 8791 / 8792（`wrangler dev` + `workerd`）——**已 kill，回读端口 CLOSED**。
- 既有 `/work/newapi` 脏工作树未触碰（仅用于 `ls-remote` 回读）；租约上他人端口 8787 未动。

NEWAPI-DISABLEPARALLEL-MERGE-DONE
