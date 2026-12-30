# 凭证守卫收紧 r2 合入主头（合并刀 · 1964 合入准备 r2）

- 执行道：newapi exec lane（Colab 租约，后端 **remote 优先**），workdir `/home/collin/newapi`
- 隔离：独立克隆 `git clone --filter=tree:0 --no-checkout --sparse`（**非** `blob:none`），随后关 sparse 做 full checkout；**未在** `/work/newapi` 共享脏树开工/提交
- 主头（开工 ls-remote 实测）：`migration/colab-20261126 @ 314bb5c8afc0b7ade644483516f43d942eb69891`（与派单一致，无漂移）
- 合入源：`migration/cred-guard-mergeprep-r2-20261202 @ 9a1b01d6bcf69e1113273e1550ac0ec688e24a16`（1964；基底 r2 `b808a7f8`，1954 复验 PASS）
- 工作分支：`migration/cred-guard-merge-r2-20261202`（基 314bb5c）
- 开工自证：`4545fbc`（`--allow-empty`，**树恒等于主头树**，故真合并树可与预测树逐字节相等），已 push，`ls-remote` 落地复核通过
- 合入提交（merge commit）：`399f503b0ca94b6132355af32a9c0856b63bee14`，parents = `4545fbc`（主头 + 空自证）/ `9a1b01d6`（合入源）
- 判定：**G1–G6 全绿 → 已推主头**（普通 FF push，未 force）
- 交付标记：见文末

> 口径说明（自证空提交）：开工自证做成**空提交**而非新增 `CKPT-*.txt`，目的是让 `4545fbc^{tree} == 314bb5c^{tree} == 2f698fd7…`，从而「真合并树 == merge-tree 预测树」为**逐字节严格等式**（而非「modulo ckpt」）。本刀自身证据一律在合并之后作为 docs 提交追加，不参与合并树。

---

## G1 预测树 / 真合并树 —— PASS

| 项 | 值 |
|---|---|
| `git merge-tree --write-tree 314bb5c 9a1b01d6` | `0c0bc316875145e87b9eb60c078938acd5e1e385`，rc=0，冲突 0 |
| 1964 预测（`9a1b01d` 空回执 commit message 记载） | `0c0bc316875145e87b9eb60c078938acd5e1e385` → **一致** |
| `9a1b01d6^{tree}` | `0c0bc316…`（主头为合入源祖先，预测树即源树） |
| 真合并：`git merge --no-ff --no-commit 9a1b01d6` → `git write-tree` | `0c0bc316875145e87b9eb60c078938acd5e1e385` |
| 冲突文件数（`git ls-files -u`） | **0** |
| 合并提交 `399f503^{tree}` | `0c0bc316875145e87b9eb60c078938acd5e1e385` |
| 修复/rerere/中断 | 无（一次性干净合并） |

- **等式链**：预测树 == 源树 == 真合并树 == 合入提交树 == `0c0bc316…`，无例外。
- 推送后**远端复核**（重新 fetch 主头 ref 后算树）：`refs/heads/migration/colab-20261126^{tree} == 0c0bc316…`，即落到主头字节与预测树相同。
- 证据：`logs/g1-merge-tree.txt`。

## G2 改动面 —— PASS

`git diff --name-status 314bb5c 399f503`：**38 项 = 34 A（reports/**）+ 2 A（lane 元数据）+ 2 M（守卫面）**

| 类别 | 项 |
|---|---|
| M（产品面，唯一） | `tools/scan-credentials.mjs`（`1f2dfb4c` → `18c08d68`）<br>`tests/test_credential_scan_guard.mjs`（`eae7788e` → `007b69c5`） |
| A（报告/证据） | `reports/**` 34 个文件（r2 / 1964 合入准备 / 本刀） |
| A（lane 元数据，非产品面） | `.pi/lane-open-proof.txt`、`CKPT-cred-guard-tighten-20261202.txt`（随 r2 谱系原样带入） |

禁触面（**零差异**，硬判据）：

```
git diff --stat 314bb5c 399f503 -- src wrangler.toml schema.sql package.json scripts public DESIGN.md README.md
→ 空输出
```

- `package.json` blob 双侧同为 `8589772f003fc7d37929013814200bff987b942b`；`scripts['test:unit']` 段数 **144**，段序列
  `json_sha256=1520155d0336476a95c1ab3bb7ca21ccccdfddba31dff58e62d502904b15328e`、
  `join_sha256=e16f76d2862ba03a0b540abd9753d126388302a8295fb7e129920f1a3394181a`（与 1964 记录同值 → **逐字节不变**）。
- `src/index.js` blob 双侧同为 `b70ed0379575342c294814eaa30709a202894643`，8198 行。
- 并行隔离面 `tests/test_subscription_payment.mjs`（1962）/ `tests/test_authz_gap024.mjs`（1963）：diff 文件数 **0**。
- 证据：`logs/g2-surface.txt`。

**值域行口径注记（如实登记）**：派单写「6136 值域 sha 63508b9c」。实测（与 1954/1964 同口径，行文本不含行尾换行）：
`:6116 = cf074339…`、`:6136 = 3dbe772c…`、`:6189 = 63508b9c…`。即 `63508b9c` 落在 **`:6189`（当前实际值域行）**；`:6136` 的值为 `3dbe772c…`。
两侧（主头 / 合并树）三个行 sha **逐位相同**，`63508b9c…` 双侧守恒，本刀未动 `src/index.js` 任何字节。

## G3 形态矩阵（1945 独立集） + 真树 + 熵阈值 —— PASS

### 3.1 1945 独立形态集：18/18 + 21/21 全对

脚本取自 1945 复验道原样（`origin/migration/cred-guard-verify-20261202:reports/cred-guard-verify-20261202/scripts/{v2-matrix2,v6-assert}.mjs`），只 import 合并树 `tools/scan-credentials.mjs` 的 `scanText`，未复制其样本进产品树：

| 脚本 | 覆盖面 | 结果 |
|---|---|---|
| `v2-matrix2.mjs`（seed 20261202） | 6 形态 × 3 = **18 样本**（全大写 bearer / 纯 hex 含 40-hex 绑定 / base64 含无 padding / Bot+Api-Key 头 / 连接串含空用户名 / JWT） | **18/18 PASS**，`MISMATCH: (none)` |
| `v6-assert.mjs`（seed 777001） | **21 断言**（大小写不变式、长度阈值、哈希/资源 id/占位/内联资产豁免、b64 padding 边界、空用户名连接串） | **21 PASS / 0 FAIL** |

三个目标形态逐条确认命中类：40-hex 绑定 → `entropy-hex`（A09/A10 红）；无 padding base64 → `entropy-b64`（A18 红）；空用户名连接串 → `conn-string-credential`（A21 红）。
交叉复核：1964 的 25 条矩阵（`v2-matrix.mjs`）在合并树上 **25/25**，`positives={"G1":5,"G2":4,"G3":4}`，与 1964 记录一致。

### 3.2 真树真凭据 = 0

真树自走审计（`reports/cred-guard-r2-20261202/scripts/tree-audit.mjs`，自走 `git ls-files`，跳过 `tests/fixtures/**`，只 import `scanText`）：

| 树 | 跟踪/扫描 | 命中文件 | 总命中 | **真凭据** |
|---|---|---|---|---|
| 合并树 `399f503`（推送主头的树） | 739 / 739 | 203 | 1594 | **0** |
| 最终主头树（合并 + 本刀 docs/CKPT，+22 文件） | 761 / 761 | 216 | 1723 | **0** |

命中全部为结构性误报（最终树：`hex-blob 682`、`git-sha1-length 606`、`sri-integrity-hash 149`、`hash-context 128`、`identifier-or-path-run 48`、`url-path-fragment 27`、`placeholder 25`、`alphabet-constant 18`、`placeholder-password 9`、`inline-asset 9`、`pem-header-only 6`、`low-entropy 6`、`code-identifier 4`、`resource-id-binding 4`、`implausibly-short-sk 1`、`invalid-pat-format 1`），逐类理由与 1964 §2 一致，无新增类别；docs 增量只抬高 `hex-blob` / `git-sha1-length` / `hash-context`（本刀日志内的 sha256 / blob / 40-hex 回执）。
守卫自证：`node tools/scan-credentials.mjs --quiet` → **rc=0**；`--self-test` → **SELF-TEST-OK**；`node tests/test_credential_scan_guard.mjs` → **52 项断言全部通过**。

### 3.3 熵阈值未改

- 合并树守卫 blob `18c08d68…` == 合入源 `9a1b01d6` 的 blob（`git rev-parse` 同值），本刀零改动；r2 谱系 `b808a7f8→9a1b01d` 对该文件 diff 文件数 **0**。
- 数值阈值仍为 `entropy-hex < 3.0`、`entropy-b64 < 4.0`（`:262` / `:286`）；r1→r2 修复期的 `git diff` 仅在**规则注释**上出现 3.0/4.0 字样，数值行未变（未靠抬高阈值换绿）。
- 证据：`logs/g3-matrix-v2-1945-18.{json,txt}`、`logs/g3-assert-v6-1945-21.txt`、`logs/g3-matrix-v25-1964.{json,txt}`、`logs/g3-tree-audit-merged.json`、`logs/g3-tree-audit-final.json`、`logs/g3-thresholds.txt`。

## G4 消融（关新规则 → 三形态转绿/矩阵转红；还原复绿） —— PASS

在 `/tmp` 影子副本上逐项回退三处修复（`source sha256=54255558…`，变体**未入仓**）：

| 消融 | 回退内容 | 1945 矩阵翻转集 | 断言 FAIL | 结论 |
|---|---|---|---|---|
| `abl-hex` | 40-hex 恢复 `/i` 且去掉「非凭据绑定」前提 | `F2-hex-3` | **A09, A10**（`entropy-hex` 不再判红 → GREEN） | 5 条 40-hex 形态失去防护 |
| `abl-b64` | `{40,}={0,2}` → `{40,}={1,2}` | `F3-base64-3` | **A18**（无 padding 44 字符 → GREEN） | 无 padding 令牌漏检复现 |
| `abl-conn` | 连接串用户名 `{0,64}` → `{1,64}` | `F5-connStr-3` | **A21**（`redis://:pass@` → GREEN） | 空用户名连接串漏检复现 |
| **还原** | 写回原文件（`cmp` 与合并树逐字节相同） | `MISMATCH: (none)` | **21 PASS / 0 FAIL**，18/18 | 双向可逆 |

即：三处新规则各自必要、互不遮掩；关闭任一条即出现对应形态假绿，还原后立即复绿。
证据：`logs/g4-ablation.txt`、`logs/g4-abl-*-v2.json`。

## G5 整链逐段（144 段，双侧） —— PASS

采集器复用 1964 自写 `chain-runner.mjs`（解析 `package.json#scripts.test:unit` 按 ` && ` 切 144 段，逐段独立 spawn、不早停）。两侧均为 **full checkout**（非 sparse）：主头侧 `/tmp/cgmain` worktree @ `314bb5c`；合并侧 `/home/collin/newapi`（`399f503` 树）。

| 项 | 主头 `314bb5c` | 合并树 |
|---|---|---|
| 段数 / 实跑 | 144 / 144 | 144 / 144 |
| 段序列 sha256 | `1520155d0336476a95c1ab3bb7ca21ccccdfddba31dff58e62d502904b15328e` | **同值** |
| FAIL 集 | `{115}` | `{115}` |
| 对称差 | — | **∅（diff=0）** |
| 逐段 rc 相同 | — | **144/144** |
| 段 142（凭证守卫） | rc=0（3.8s） | rc=0（45.0s，多跑 52 项植入断言） |
| 总耗时 | 87.8s | 137.3s（耗时不计入判据） |

在**最终主头树**（合并树 + 本刀 docs/CKPT 提交，即本报告所在提交的树）再跑一遍整链确认 docs 未扰动：144/144、段序列 sha 同值 `1520155d…`、FAIL 集 `{115}`、逐段 rc 与主头 **diff=0**、段 142 rc=0（358.6s，机器负载波动）。

- **段 115 = 活服务断点（活口径，非本刀引入）**：`node tests/test_subscription_payment.mjs`，双侧 `rc=2`，根路径归一后 tail **逐字节相同**：
  `== target http://127.0.0.1:8787` → `FATAL :: Error: dev server reachable`（`tests/test_subscription_payment.mjs:74` / `:217`）。
  注：本次环境与 1964 时点（当时为 `fetch failed` / 连接被拒）**表现不同**——当前 8787 上有服务在听，导致该用例反向断言失败；**双侧同款、同一条 tail、同一 rc**，属环境态变化，1962 并行解堵中，本刀不改其口径。
- 证据：`logs/g5-chain-main.json`、`logs/g5-chain-merged.json`、`logs/g5-summary.txt`。

## G6 推送 + 复核 + 回滚口径 —— PASS

### 6.1 推送（普通 push，未 force）

```
git push origin HEAD:refs/heads/migration/cred-guard-merge-r2-20261202   # 工作分支
git push origin HEAD:refs/heads/migration/colab-20261126                # 主头 FF：314bb5c..399f503
```

### 6.2 推送后 `ls-remote` 实测（`2026-12-02T06:13:12Z`）

| ref | sha | 判读 |
|---|---|---|
| `migration/colab-20261126` | `399f503b0ca94b6132355af32a9c0856b63bee14` | **新主头**（合入提交），远端树复核 == `0c0bc316…` == 预测树 |
| `migration/cred-guard-merge-r2-20261202` | `399f503b…` | 本刀工作分支，与主头同 sha |
| `migration/cred-guard-mergeprep-r2-20261202` | `9a1b01d6bcf69e1113273e1550ac0ec688e24a16` | 合入源，**未动** |
| `migration/cred-guard-tighten-r2-20261202` | `b808a7f87bf75c51081a79639d9a02f1575fd4a6` | r2 被测头，**未动** |

> 本报告是主头 `399f503` 之**后**的 docs-only FF 提交（parent = `399f503`），只新增 `reports/**` 与本刀 `CKPT`；它**不改变**合入树的守卫面。主头推进后的最终 sha 由紧随的**空回执提交**（message 内记录复核三值）与 lane 终报登记。

### 6.3 回滚口径（revert，禁强推）

**硬禁**：禁 `git push --force` / `--force-with-lease`；禁 `reset --hard` 后强推；禁无 pathspec 的整体 revert（会连带删除 `reports/**` 证据）；禁在回滚提交里放宽 allowlist / 抬阈值 / 改样本换绿。

**已实测可用（本刀校正 1964 §5.1 口径 A）**：本机 `git 2.43.0` 的 `git revert` **不接受 pathspec**（`git revert -m 1 <merge> -- tools tests` → `fatal: bad revision 'tools'`），故外科手术式回滚改用已通过探测的等价命令：

```bash
# 1) 守卫面回到合入前 blob（= 主头 314bb5c 的两文件）
git checkout 399f503^1 -- tools/scan-credentials.mjs tests/test_credential_scan_guard.mjs
git commit -m "revert(cred-guard-r2): 回滚守卫面至合并前 blob (tools 1f2dfb4c / tests eae7788e)"
git push origin HEAD:refs/heads/migration/colab-20261126       # 普通 push
```

探测结果（见 `logs/g6-rollback.txt`）：两文件 blob 复位为 `1f2dfb4c…` / `eae7788e…`，`git diff 314bb5c HEAD -- tools tests` 为空，`node tools/scan-credentials.mjs --quiet` rc=0，生成**新提交**（不改写历史）。

触发条件（任一成立即回滚，不得改绿续推）：`scan --quiet` rc≠0；`--self-test` ≠ `SELF-TEST-OK`；`tests/test_credential_scan_guard.mjs` < 52/52；144 段 FAIL 集 ⊋ `{115}`；`git diff <合入前主头> HEAD -- tools tests` 与本报告 G2 面不符。

## 7. 证据索引（本分支内）

| 路径（`reports/cred-guard-merge-r2-20261202/`） | 内容 |
|---|---|
| `logs/g1-merge-tree.txt` | 预测树 / 源树 / 真合并 `write-tree` / 合并提交 parents / 空自证树等价 |
| `logs/g2-surface.txt` | name-status 全表、禁触面零差异、隔离面零差异、blob、144 段序列 sha、值域行双口径 sha |
| `logs/g3-matrix-v2-1945-18.{json,txt}`、`g3-assert-v6-1945-21.txt` | 1945 独立 18 样本 / 21 断言 |
| `logs/g3-matrix-v25-1964.{json,txt}` | 1964 25 条矩阵交叉复核 |
| `logs/g3-tree-audit-merged.json`、`logs/g3-tree-audit-final.json`、`g3-thresholds.txt` | 真树审计（合并树 739/1594/REAL=0；最终树 761/1723/REAL=0）、阈值未改 |
| `logs/g4-ablation.txt`、`g4-abl-*-v2.json` | 三消融翻转集 + 还原复绿 |
| `logs/g5-chain-main.json`、`g5-chain-merged.json`、`g5-chain-final.json`、`g5-summary.txt` | 144 段逐段 rc/耗时/tail + 段序列 sha + 对称差（主头 / 合并树 / 最终主头树） |
| `logs/g6-rollback.txt` | 回滚探测（revert 无 pathspec 的实测失败 + 可用命令复位结果） |
| `scripts/v2-matrix2.mjs`、`scripts/v6-assert.mjs` | 1945 原脚本原样取用（仅作复核，标注来源） |

## 8. 收尾

- 合入提交：`399f503`（merge，parents `4545fbc` / `9a1b01d6`，树 `0c0bc316…`）
- 本报告提交：docs-only FF（parent `399f503`），仅 `reports/**` + 本刀 `CKPT-cred-guard-merge-r2-20261202.txt`
- 主头最终 sha 与推送后 `ls-remote` 复核三值：见紧随的空回执提交 message（避免「报告文件写自身所在提交 sha」的自指）
- 卫生：未读取/输出 `.git/config`；未输出任何凭据内容；样本全部为固定种子合成假值；本报告只登记 `path:line:category` 级别命中

NEWAPI-CRED-GUARD-MERGE-R2-DONE
