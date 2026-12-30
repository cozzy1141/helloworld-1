# newapi · GAP-024 flaky 修复合入主头（合并类 / 本轮唯一合并刀）

- 工作分支：`migration/flaky-merge-20261202`
- 实测主头（before）：`migration/colab-20261126 @ d71953e8d8b917d0bdff813c1d7122671f4194c2`
- 源修复：`migration/authz-gap024-flaky-fix-20261202 @ d5574ce44ab8107ae562bc7522e8f7944d271081`，代码提交 `6141c59`（只改 `tests/test_authz_gap024.mjs`，+13/−1）
- 旧基底：`314bb5c8`（1971 准备报告口径；本刀不沿用旧树，按任务书以实测主头 `d71953e8` 重算全部门禁）
- 独占克隆：`/work/newapi/lane-flaky-20261202T0936Z/repo`（`--filter=tree:0 --no-checkout --sparse`，`gc.auto 0`）
- 基线对照树：`/work/newapi/lane-flaky-20261202T0936Z/base`（detach `d71953e8`）
- 实际后端：远端 executor / Colab 租约（host `f7abf8792479`，2 vCPU / 12G，Node v22.23.4，git 2.43.0，wrangler 4.170.0）；workdir 为租约 `/work/newapi`，未落 local 控制面
- 租约迁移说明：本刀首次在旧租约（`37f100e7f925` 系）开工，传输中断后在新租约重建工作树；重建提交 `684dc83` 的代码树 `ad246674` 与中断前 `a034eff` 逐字节一致，随后全部门禁在新租约重跑，报告只引用新租约实测值

## 结论速览

| 门禁 | 结果 |
|---|---|
| **G1** | 以 `d71953e8` 为基底 cherry-pick 源代码提交 `6141c59`，冲突 **0**；`merge-tree --write-tree` 预测树 `1ffd57a6` == scratch 真合并树 `1ffd57a6`（真合并提交 `db9c3921`）；改动面仅 `tests/test_authz_gap024.mjs` +13/−1 + CKPT |
| **G2** | `src/index.js` blob 双侧 `b70ed037`；`:6189` 行 sha256 双侧 `63508b9c…`（len=78）；`package.json` blob 双侧 `cf63428c`，145 段序列 sha 双侧 `69ff608d…`，守卫/运行时代码零触碰 |
| **G3** | 145 段逐段双侧各 1 轮：FAIL 集均 `{115}`，对称差 **0**；rc 向量 sha 双侧 `1eb850b4…` 逐位同；#107 双侧 rc=0；定向重复：修复侧 **120/120 绿**（60 + 还原后 60），旧逻辑侧 **5/120 假红**（base 3/60 + 消融 2/60），#107 flaky 率由 ~4.2% → **0%** |
| **G4** | 回退修复（blob `7443a80`）60 跑 **2 失败**，失败行恒为 `tampered proof is rejected`；还原（blob `10d16f95`）60 跑 **0 失败**；确定性探针证明旧篡改可解出同 MAC 被接受、新篡改必变 MAC 被拒绝 |
| **G5** | 普通 push（无 force）FF `d71953e..684dc83` 落主头；ls-remote 三值见 §6；回滚等价演练（取父树测试文件 + 新提交）代码面 diff 0，`revert -m 1 -- <path>` 实测 `fatal: bad revision` |
| 回测 | fresh local D1 + 独立端口 8877：**1004/1004 passed，0 failed，0 skipped**；1004 条 check 名单与仓内基线 `reports/backtest-local.md` **序列完全一致，diff 0** |
| marker | `NEWAPI-FLAKY-MERGE-DONE` |

## G1 rebase / 预测树 / 真合并树

```
基线 d71953e8
  └─ 26ae31f chore(flaky-merge): 开工自证（旧租约 push）
      └─ 630bcb3 fix(gap024): 消 flaky（cherry-pick 6141c59）
          └─ 684dc83 chore(flaky-merge): 租约恢复自证

git merge-tree --write-tree --no-messages d71953e8 684dc83  → rc=0，冲突 0
预测树 = 1ffd57a61701c922ace48410957f5378349e8b28
scratch 真合并（d71953e8 + --no-ff 工作分支）= db9c3921c5227a4eefc26ba91ecd14d7f4a5e5d5
真合并树 = 1ffd57a61701c922ace48410957f5378349e8b28   ← 与预测树逐字节相同
```

`git diff --name-status d71953e8 684dc83`：`A CKPT-flaky-merge-20261202.txt`、`M tests/test_authz_gap024.mjs`；`--numstat -- tests/` = `13 1`。未与主头冲突，无需冲突登记。

## G2 改动面守恒

| 项 | 主头 `d71953e8` | 合入头 `684dc83` | 判定 |
|---|---|---|---|
| `src/index.js` blob | `b70ed0379575342c294814eaa30709a202894643` | 同 | ✅ |
| `src/index.js:6189` 行 sha256（去 LF） | `63508b9cff43d11fafe7ec19da9d485c93dba0e4fa2264b693df2cc0b067e7e3`（len=78） | 同 | ✅ |
| `package.json` blob | `cf63428c2c21198df384281664f0783bc8a43ff8` | 同 | ✅ |
| `test:unit` 段序列 | 145 段 / sha `69ff608dfa07b1fbd3de94244af25d470649f972da327e5939a28af248d3daf3` | 同 / 同 | ✅ |
| `tools/scan-credentials.mjs` blob | `18c08d682dc432212e11a7bf6ebd022b515f56cd` | 同 | ✅ 守卫面零触碰 |
| `tests/test_credential_scan_guard.mjs` blob | `007b69c51a33e4b4d7c73bcc7a9e750f216009ed` | 同 | ✅ |
| `tests/test_subscription_payment.mjs` blob | `3a9b8371319b919eb9d689227d3a88d0d8fd701f` | 同 | ✅ 1962 面零触碰 |

flaky 面只触及 `tests/test_authz_gap024.mjs`：源修复本身就是该测试文件内的签名篡改位点与断言增强，未改 `src/**`、未改 `package.json`、未加 retry/容错。段序列在本刀前后均为 145 段（R2/R3 合入时已由 144→145），#107 仍为 `node tests/test_authz_gap024.mjs`。

## G3 整链逐段双侧复跑 + #107 统计

runner：自建 `segscan.sh`，从各侧 `package.json.scripts["test:unit"]` 按 ` && ` 切段，逐段 `timeout 240 bash -c`，记录每段 rc/耗时（非整链单 rc）。两侧均 `git sparse-checkout disable`，避免 `public/`/`tools/` 缺失造成伪红。

| 侧 | 段数 | FAIL 集 | rc 向量 sha256 | #107 |
|---|---|---|---|---|
| base `d71953e8` | 145 | `{115 rc=2}` | `1eb850b4d55ad9e621551f0def35c793684dde4a394f0254c87e00a205cda745` | rc=0 |
| branch `684dc83` | 145 | `{115 rc=2}` | `1eb850b4d55ad9e621551f0def35c793684dde4a394f0254c87e00a205cda745` | rc=0 |

- **FAIL 集对称差 = 0**；rc 向量逐位同；145 段名称逐段对齐。
- `#115` = `node tests/test_subscription_payment.mjs` rc=2，双侧同款，属 1962 未合入的已知环境断点，本刀零触碰、不掩盖。
- `#142` 守卫段双侧 rc=0（52/52）；本刀所有整链数字均来自串行单实例，避开并发守卫 `tmp/` 探针互污。

### #107 重复跑统计（>=5 次，双侧）

| 侧 | 运行 | 失败 | 失败率 | 失败行 |
|---|---|---|---|---|
| 修复侧（`10d16f95`） | 60 | 0 | 0% | — |
| 修复侧还原后（`10d16f95`） | 60 | 0 | 0% | — |
| 旧逻辑基线（`7443a80`，base） | 60 | 3 | 5.00% | 均为 `tampered proof is rejected` |
| 旧逻辑消融（`7443a80`，工作树） | 60 | 2 | 3.33% | 均为同一行 |

修复侧合计 **120/120 绿**；旧逻辑侧合计 **5/120 假红（4.17%）**，与 1/16 = 6.25% 的机制预期同量级。合入后 #107 的单跑假红在本刀样本中消失。

## G4 消融

- 回退：`git checkout d71953e8 -- tests/test_authz_gap024.mjs` → blob `7443a809cbcc436b138af3c1df2a476dfd91a485`；60 跑 2 失败（第 22、54 跑），失败行恒为 `tampered proof is rejected (payload and signature)`。
- 还原：`git checkout HEAD -- tests/test_authz_gap024.mjs` → blob `10d16f9514f9f91e3d59166cef90630f09bd0d6a`（sha256 `ab8cf82d…`）；60 跑 0 失败。
- 确定性机制探针（真实 `signProofToken`/`verifyProofToken`，采样至末位为 `A`）：
  `{"tries_to_pin_A":7,"sig_len":43,"last_char":"A","old_same_mac":true,"old_verify_accepted":true,"new_diff_mac":true,"new_verify_rejected":true}`
  ⇒ 旧篡改落在 base64url 填充位、解码 MAC 不变而被接受；新篡改落在中间有效位、解码 MAC 必变而被拒绝。

## G5 push / ls-remote / 回滚等价演练

推送为**普通 push，无 force**，主头快进：

```
d71953e..684dc83  HEAD -> migration/colab-20261126
```

ls-remote 三值（推送后、报告提交前）：

| # | ref | sha | 说明 |
|---|---|---|---|
| 1 | `refs/heads/migration/colab-20261126` | `684dc83cda47af108e256ff4b4c4a8adf3a56a6f` | before `d71953e` → after `684dc83`，FF |
| 2 | `refs/heads/migration/flaky-merge-20261202` | `684dc83cda47af108e256ff4b4c4a8adf3a56a6f` | 工作分支与主头同 sha |
| 3 | `refs/heads/migration/authz-gap024-flaky-fix-20261202` | `d5574ce44ab8107ae562bc7522e8f7944d271081` | 源分支未被改写 |

回滚等价演练（临时分支，已删除）：

```bash
git checkout d71953e8 -- tests/test_authz_gap024.mjs
git commit -m "revert(flaky-drill): 取 d71953e8 父树测试文件 + 新提交"
# 结果：blob=7443a809…（旧逻辑）；git diff --stat d71953e8 HEAD -- tests/ src/ package.json tools/ scripts/ .github/ wrangler.toml schema.sql = 空
# 仅 CKPT-flaky-merge-20261202.txt 相对主头保留
```

git 2.43 实测禁用口径：`git revert --no-commit HEAD -- tests/test_authz_gap024.mjs` → `fatal: bad revision 'tests/test_authz_gap024.mjs'`。故回滚一律用「取父树路径 + 新提交」，不写 `revert -m 1 -- <paths>`。

## 回测（1004/1004，名单 diff 0）

环境：新租约内**全新 local D1**（`schema.sql` → `scripts/migrate.py --local` → `scripts/seed.py --local --reset`），独立端口 `8877` / inspector `8878`，`.dev.vars` 为 test-only（`JWT_SECRET` 空、mock OAuth/email；`SSRF_ALLOW_PRIVATE_IP=1` 且 `SSRF_ALLOWED_PORTS` 置空，以允许回测 mock 上游的 `127.0.0.1` 临时端口）。`.dev.vars` 未入仓。

```
python3 tests/backtest.py --mode local --base http://127.0.0.1:8877 --no-reseed
==> 1004/1004 passed（0 failed, 0 skipped），exit 0
```

名单对齐：`reports/backtest-local.json.pass` 1004 条 vs 仓内基线 `reports/backtest-local.md` 的 1004 条 `- [✓]` 名称，**序列逐条相同，diff 0**（集合双向差均为 0）。回测产物已清理：`reports/backtest-local.md` 恢复为 git 原状，`reports/backtest-local.json` 删除，未带入提交。

## 未做边界

1. **1962 的 #115 段**：`tests/test_subscription_payment.mjs` 双侧 rc=2，本刀仅登记，不修、不 SKIP、不冒充绿。
2. **R4 恢复**：不在本刀，串行其后。
3. **1979 合入**：不在本刀。
4. 未改 `src/**`、`package.json`、`wrangler.toml`、`schema.sql`、守卫工具面；未新增依赖；`node_modules` 仅为本地测试软链，不入仓。

## 推送回执（最终）

- 代码/自证头：`684dc83`
- 报告提交：本文件所在提交（push 后 ls-remote 复核主头 = 本报告最终提交，工作分支同 sha，源分支 `d5574ce` 未变）

NEWAPI-FLAKY-MERGE-DONE
