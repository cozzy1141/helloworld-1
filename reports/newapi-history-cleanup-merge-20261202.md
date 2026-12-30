# newapi 历史文件清理刀 · 合入主头报告（merge lane / 2026-12-02）

- 合入源：`migration/history-cleanup-20261202` @ `1df6756f63e45da42bacc1be610479fd69825cdd`
- 合入目标：`migration/colab-20261126` @ `6cfe43d25b3d061f72b8d92306410ec9835f7f8b`
- 工作分支：`migration/history-cleanup-merge-20261202`
- 独占克隆：`/work/newapi/lane-histmerge-20261202T014557Z`（`--filter=tree:0` + cone sparse：src / tests / scripts / reports / tools / public / tmp）
- 上游复验基线：第 6 步验证 PASS @ `a953b0ee`（`migration/history-cleanup-verify-20261202`）
- 结论：**全门禁绿（G1–G5）**，纯快进合入。

---

## 0. 双头复核（开工前置）

`git ls-remote` 实测：

| ref | sha |
| --- | --- |
| `refs/heads/migration/colab-20261126` | `6cfe43d25b3d061f72b8d92306410ec9835f7f8b` |
| `refs/heads/migration/history-cleanup-20261202` | `1df6756f63e45da42bacc1be610479fd69825cdd` |

与任务书给定双头一致，**未触发"不等即停"**，继续。

## 1. G1 谱系（纯 FF 实测）

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 祖先关系 | `git merge-base --is-ancestor 6cfe43d2 1df6756f` | 真（main 是 cleanup 祖先） |
| merge-base | `git merge-base 6cfe43d2 1df6756f` | `6cfe43d2…`（= 目标头） |
| 前/后提交数 | `git rev-list --count` | ahead 10 / behind 0 |
| 预测树 | `git merge-tree --write-tree 6cfe43d2 1df6756f` | `80fdfced3b41432b68c1f488cf78a2b232a80b9` |
| 源头树 | `git rev-parse 1df6756f^{tree}` | `80fdfced3b41432b68c1f488cf78a2b232a80b9` |
| 真合并树 | 实跑 `git merge --ff-only` 后 `HEAD^{tree}` | `80fdfced3b41432b68c1f488cf78a2b232a80b9` |

预测树 == 源头树 == 真合并树，三者一致；FF 无冲突、无 merge commit 生成（见 §5 回滚）。

## 2. G2 改动面（合并后实测，非预测）

`git diff --name-status 6cfe43d2 HEAD` → **恰 7 文件**：

| 状态 | 路径 |
| --- | --- |
| M | `.gitignore` |
| M | `package.json` |
| D | `reports/backtest-local.json` |
| D | `reports/backtest-online.json` |
| A | `reports/newapi-history-cleanup-20261202.md` |
| A | `tests/test_credential_scan_guard.mjs` |
| A | `tools/scan-credentials.mjs` |

规模：`7 files changed, 658 insertions(+), 5268 deletions(-)`。

零改动自证：

- `src/` 改动文件数 = **0**
- `scripts/` 改动文件数 = **0**
- `schema.sql` 改动文件数 = **0**
- `wrangler.toml` 改动文件数 = **0**
- `src/index.js` blob 双侧同值：`09c40c4d1b6b20054e612fa4b1912111d669a8dc`（6cfe43d2 与 HEAD 一致，第 6136 行未漂移）
- `package.json` 唯一改动：`test:unit` 字符串**末段追加** `&& node tests/test_credential_scan_guard.mjs`；`test` / `dev` / `deploy` 脚本逐字未变

## 3. G3 守卫在链（真实运行 + 植入变红 + 恢复变绿）

- 链位置：`test:unit` 第 **142/142** 段（整链末段），`prev: node tests/test_parallel_tool_calls.mjs`，非 SKIP、非条件门。
- 合入树直跑：`node tests/test_credential_scan_guard.mjs` → rc=**0**，`17 项断言全部通过`（断言含"清理后真实树零真凭据形态"、"注入合成假凭据 → 守卫命中且退出码非 0"、"`--self-test` SELF-TEST-OK"、"探测不留痕"）。
- 植入实验（临时，不 commit）：以公开种子确定性合成 bearer 追加到已跟踪 `README.md` → 守卫 rc=**1**，失败断言 `清理后真实树：已跟踪文件零真凭据形态`，且 `--self-test` 报 `SELF-TEST-FAIL(1)`（扫描 690 文件，实得 1 命中）。
- 恢复：`git checkout -- README.md` → 守卫 rc=**0**（17/17 全过）；`git status --porcelain` 仅剩临时 runner 脚本（未跟踪，未入提交），守护检测无残留。
- 纪律：合成值全程不进日志/报告/提交。

方法学注记（一处环境坑）：cone sparse 未包含 `tmp/` 时，守卫第 2 条断言内的 `git add -f -N tmp/guard-injection-probe.json` 会被 sparse 规则拒绝，导致**假红**（rc=1，报 `paths that exist outside of your sparse-checkout definition`）。把 `tmp/` 纳入 sparse 定义后即真绿。后续 lane 跑该守卫需保证 `tmp/` 在 sparse 范围内（或全量树）。

## 4. G4 整链零新增失败（逐套件 rc 对照）

同配方对照：合入树 `HEAD=1df6756f`（142 套件） vs 基线 `6cfe43d2`（141 套件），两树各自同一 runner、同一 env（`GAP_E2E_BASE` 未设）、逐套件顺序执行并记录 rc；分段执行且每段落盘。

| 指标 | 基线 6cfe43d2 | 合入树 1df6756f |
| --- | --- | --- |
| 套件数 | 141 | 142 |
| 失败套件数 | 1 | 1 |
| 新增套件 | — | `tests/test_credential_scan_guard.mjs`（rc=0） |
| rc 发生变化套件 | — | **0** |
| 丢失去套件 | — | **0** |

唯一失败为**双侧同款环境性失败**（非本次改动引入）：

- `node tests/test_subscription_payment.mjs` rc=**2**，`TypeError: fetch failed` → 该套需 `127.0.0.1:8787` 上运行中的服务；本 lane 无 wrangler dev，基线树同样 rc=2。
- **新增失败 = 0**。

回测面零改动自证：`git diff --name-only 6cfe43d2 HEAD -- tests/backtest.py scripts src schema.sql wrangler.toml` → 0 行；`package.json` 的 `test` 脚本未变；`reports/backtest-*.json` 属产物删除（且已入 `.gitignore`），回测代码面完全未动。

初轮采集说明：首轮基线因 sparse 缺 `public/`，3 个套件（`test_playground` / `test_gap004_mj_admin` / `test_gap055_followups`）报 `ENOENT public/...` 假红；补齐 `public/` 后重采，两树均为 1 失败，故上表为最终口径。

## 5. G5 推送、复核与回滚/后续处置预案

推送（均非强推、非改写历史）：

1. `git push origin migration/history-cleanup-merge-20261202`（工作分支，含本报告）。
2. `git push origin HEAD:migration/colab-20261126`（**FF**；`6cfe43d2` 为其祖先，无 `--force`）。
3. 推送后 `git ls-remote origin refs/heads/migration/colab-20261126` 复核（回执见 §6）。

### 回滚预案

本次为**纯快进**，仓库内不存在 merge commit，`git revert -m 1 <merge>` 不适用。回滚口径（禁止强推、禁止 reset --hard 后强推，避免与后续 lane 分叉）：

```bash
# 在 migration/colab-20261126 之上生成反向提交（保留历史可审计）
git switch migration/colab-20261126
git pull --ff-only
git revert --no-commit 6cfe43d2..1df6756f   # 10 个清理提交整体反向
git commit -m "revert(history-cleanup): 回滚历史清理刀合入（1df6756f 范围反向）"
# 该反向提交使 reports/backtest-*.json 复活、删掉守卫与扫描器、恢复 package.json 末段
git push origin migration/colab-20261126
```

注意：反向会同时复活 `reports/backtest-*.json`（含历史会话 cookie 与令牌 key 的回显正文）。若回滚目的仅为"撤销守卫误报"，**不要**整体 revert，改为只 revert 守卫尾段（`package.json` 单行）+ 保留扫描器与删除结果，避免凭据重新入仓。

### 1862 后续合入的 package.json 末段处置预案

两条 lane 都在 `test:unit` 字符串**末段**追加套件，是唯一冲突面。处置原则：**保留两条末段，不得二选一**。

1. 合入 1862 前先 `git pull --ff-only`，使本地基于 `1df6756f` 之后的主头；
2. 若 `package.json` 出现末段冲突，取**并集**：
   `... && node tests/test_parallel_tool_calls.mjs && node tests/test_credential_scan_guard.mjs && <1862 新增套件>`
   顺序固定为"历史链 → 本刀守卫 → 1862 新增"，守卫保持在整链倒数第二位之前，1862 新套件置于最末；
3. 解冲突后**必须结构校验**：`node -e "const s=require('./package.json').scripts['test:unit'];console.log(s.split(' && ').length, s.trim().endsWith('<1862 末段套件>'))"`；
4. 若 1862 lane 先合入，则本刀改以"末段插入"方式落到 1862 之后，同样保留两条（守卫不在最末亦可，但需确认仍在链内被 `&&` 串行执行）；
5. 两条末段都必须在合入树**实跑一遍**（逐套件 rc），不得只做字符串并集就推主头。

## 6. 推送回执

实测（UTC 2026-12-02）：

| 步骤 | 命令 | 结果 |
| --- | --- | --- |
| 1 | `git push origin migration/history-cleanup-merge-20261202` | `[new branch]` → `8bfa6c95d6715b86d812c438271790a4f4a78800` |
| 2 | `git ls-remote origin refs/heads/migration/history-cleanup-merge-20261202` | `8bfa6c9…`（与本地 HEAD 一致） |
| 3 | 推前复核远程主头 | `6cfe43d25b3d061f72b8d92306410ec9835f7f8b`（未漂移），`merge-base --is-ancestor` → 真 |
| 4 | `git push origin HEAD:migration/colab-20261126`（无 `--force`） | `6cfe43d..8bfa6c9  HEAD -> migration/colab-20261126` |
| 5 | 推后 `git ls-remote origin refs/heads/migration/colab-20261126` | `8bfa6c95d6715b86d812c438271790a4f4a78800` |

说明：本回执提交（在 `8bfa6c9` 之上追加本节）随后以同一"仅 FF"方式推主头，其自身 sha 即最终主头值（推送后 `ls-remote` 复核与推送回执均为该 sha，记录于 lane 运行回执与提交后的复核输出）。主头历史链：`6cfe43d2` → `1df6756f`（10 个清理提交）→ 报告/回执提交，全程快进，无强推、无历史改写。

## 7. 凭据纪律声明

- 全程未读取、未输出 `.git/config` 任何内容；远端 URL 输出一律掩码。
- 报告与提交仅含文件路径、行数、sha 与 rc 计数，**不含任何凭据值**；植入样本为公开种子确定性合成值，且仅存在于临时工作树副本中，已还原、未入索引。
- 未改写历史、未强推、未执行 `filter-repo`；历史清除与凭据轮换仍属用户决策（清理报告 `reports/newapi-history-cleanup-20261202.md` 内为轮换建议，非本次执行项）。

NEWAPI-HISTORY-CLEANUP-MERGE-DONE
