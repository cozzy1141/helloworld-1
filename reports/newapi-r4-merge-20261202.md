# R4 恢复合入主头 —— 合入报告（本轮 newapi 唯一合并刀）

- 日期（UTC）：2026-12-02
- 合入 lane：`migration/r4-merge-20261202`（本刀新建；开工 `ls-remote` 确认不存在）
- 主头：`migration/colab-20261126`
- 被合分支：`migration/r4-restore-20261202` @ `07c441f41865872f7ee835eda8a4a2bf86518e45`（2046 R4 恢复 DONE）
- 依据：2046 恢复 DONE / 2075 合入准备 DONE（`abddf07`）/ 2090 第 6 步复验 DONE（`c7ade9f`，V1–V6 全 PASS）
- 范围：**只做合并与门禁**。未改被合分支实现，未修任何新缺陷，未改 `src/`、`tests/`。
- 账法口径：沿用 **2090 修正口径**。rc 口径 `PASS=147 / FAIL=0 / SKIP={115}`；**严格口径 `PASS=144/148`、`SKIP={63,115,119,121}`**。本报告**不沿用**「PASS147 内部 skip 为空」的旧口径（段 63/119/121 无活服务时自跳过但 rc=0，双侧对称，非 R4 引入）。

## §0 结论表

| 门 | 内容 | 判定 |
| --- | --- | --- |
| G1 | 预测树：rebase 到当刻主头冲突 0，预测树 == 真合并树；改动面仅 `package.json` :12 单行；`src`/`tests` 与主头逐字节同 | **PASS**（`ca0d2448`，双路同值） |
| G2 | 整链 148 段实跑；严格口径配平；SKIP 逐名登记；双侧 FAIL 对称差 ∅；段 145–148 rc `[0,0,0,0]` | **PASS** |
| G3 | 回测 1004 线双侧名单 diff=0 | **PASS**（双侧 **1004/1004**，fail/skip 空，pass 名单 1004 条逐条同） |
| G4 | 消融：回退 `package.json` :12 → 账法必红；还原必绿 | **PASS**（RED rc=1 / GREEN rc=0） |
| G5 | 回滚：父树法——revert 树 == 合入前主头树；普通 push 无 force，推前后 `ls-remote` 自证 | **PASS**（`86a9f77d` == `ede9ab9c` 树） |
| — | 收尾：`git status --short` 空；主头与工作分支同 sha | **PASS**（见 §6.3 推送回执） |

## §1 开工自证

```
# git ls-remote（2026-12-02T11:33:41Z，开工当刻）
5ede693ac72af1ea59cf9bb0943f86ec382e1b87  refs/heads/main
ede9ab9c63359649b631120ca284a2013bb3f466  refs/heads/migration/colab-20261126
07c441f41865872f7ee835eda8a4a2bf86518e45  refs/heads/migration/r4-restore-20261202
（refs/heads/migration/r4-merge-20261202 无输出 = 不存在 ✔）
```

- 主头 = `ede9ab9c`，与任务书预期 `ede9ab9c` **一致，无漂移** → 预测树沿用 `ca0d2448…` 并在本刀**独立重算**（见 §2）。
- 工作分支 `migration/r4-merge-20261202` 由主头 `ede9ab9c` 新建，已 `push`（普通 push，创建分支；证据 `logs/push-merge-checkpoint.log`）。
- 独占克隆：`/work/newapi/lane-r4merge-20261202-1850/repo`（`tree:0` partial + 稀疏，`gc.auto=0`，`--depth 400` 加深直到 `d71953e8..07c441f` = 6 提交可见）。
- 稀疏含 `/tools/` 与 `/tmp/`；**开工即 `mkdir -p tmp`**（2075 坑登记：缺 `tmp/` 时段 142 `test_credential_scan_guard.mjs` 假红）。
- **环境事故登记（非门禁失败）**：`--no-checkout` 克隆在 `switch -c` 后索引为空（775 个文件呈 `D` 态），已用 `git read-tree -mu HEAD` 显式物化，随后 `git status --short` = 空。`tmp/` 为空目录（git 不跟踪空目录），故 `mkdir` 后状态仍为空。

## §2 G1 预测树

### 2.1 rebase 预测（第一路）

```
$ git rebase --onto ede9ab9c d71953e8 07c441f
Successfully rebased and updated detached HEAD.      # 5/5，冲突 0
newtip=f4efbd6763586e35083aa218f169693741c453de
newtree=ca0d24480aa91194da58884ca34224f5f7720c98
```

### 2.2 merge-tree 独立第二路

```
$ git merge-tree --write-tree --no-messages ede9ab9c 07c441f
ca0d24480aa91194da58884ca34224f5f7720c98           # 与 rebase 树同值，冲突行 0
```

### 2.3 真合并（`--no-ff`，parent1 = 合入前主头）

```
merge commit ddd08c1d62957cc170b11334a468b9897dab56ef
parents      ddd08c1… ede9ab9c63359649b631120ca284a2013bb3f466 07c441f41865872f7ee835eda8a4a2bf86518e45
tree         ca0d24480aa91194da58884ca34224f5f7720c98   == 预测树（逐位一致）
```

**G1 判定：PASS。** 预测树与真合并树三路同值（rebase / merge-tree / 实合并），冲突 0。
（按 2090 任务书 §5，本刀不引用 2075 产物作为门禁依据；`ca0d2448` 为本刀现场重算结果。）

### 2.4 改动面（`ede9ab9c..ca0d2448`）

```
19 files changed, 4017 insertions(+), 1 deletion(-)
package.json   1 +  1 -            ← 全库唯一代码面改动
reports/**    18 files（2046 交付证据）
```

| 项 | 结果 |
| --- | --- |
| `package.json` 改动 | `1 1`（单行），位于**第 12 行** `scripts["test:unit"]` |
| `:12` 行 sha256（前 16） | base `13b24bdff0773051` → merged `f79b47049788e020`（与 2046/2090 自证一致） |
| 非 `:12` 行逐字节相同 | **YES** |
| 段数 | 145 → **148**；前 145 段与主头**逐段相同** |
| 链尾新增 3 段 | `146 test_respdir_registry` / `147 test_responses_input_file` / `148 test_reasoning_effort`（③④⑥） |
| `git rev-parse HEAD:src` | `8e935326452ce9ec7215452d58a6ed181cc4fdd0` == 主头同 sha（**逐字节同**） |
| `git rev-parse HEAD:tests` | `ffda9c9ca205c42ec49ba2edc9d130ab5447a4da` == 主头同 sha（**逐字节同**） |
| `git diff --name-only ede9ab9c..HEAD -- src tests` | 空 |

> 主头自带的 `tests/test_authz_gap024.mjs` flaky 修复随合入**保留**（`tests` 树 sha 与主头相同）；段 107 在本刀整链与回测中均未翻转（见 §3.4、§7.4）。

## §3 G2 整链（双侧实跑）

扫描器：`scripts/chain-scan.mjs`（沿用 2090 独立扫描器；每段独立进程 + 240s 独立 timeout，rc 为准，**SKIP 由预声明集合判定**而非被测自称；`GAP_E2E_BASE=''`）。**不复用** 2046/2075 的整链结论。

| 侧 | 树 | 段数 | 耗时 | rc 口径 PASS | FAIL | SKIP | 内部自跳过（rc=0） | 严格口径 PASS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 合并树 | `ca0d2448` (ddd08c1) | **148** | 329.9s | 147 | **0** | **1**（段 115） | 3（段 63/119/121） | **144/148** |
| 主头 | `ede9ab9c` | 145 | 326.2s | 144 | **0** | 1（段 115） | 3（段 63/119/121） | 141/145 |

### 3.1 双侧比对（`chain-compare.mjs` → `RESULT: GREEN`）

| # | 断言 | 结果 |
| --- | --- | --- |
| A | 段数 148 / 145 | PASS |
| B | 公共段 1..145 命令序列逐段相同 | PASS（identical） |
| C | 公共段 rc 向量逐段相同（段 115 单列） | PASS（双侧段 115 均 rc=2） |
| D | **FAIL 集对称差为空** | PASS（双侧均 `[]`，对称差 `[]`） |
| E | 双侧 PASS+FAIL+SKIP == 段数 | PASS（148 / 145 均配平） |
| F | 内部 skip 集 == 预登记 {63,119,121} 且双侧相同 | PASS（`[63,119,121]` 双侧一致） |
| G | 段 115 双侧均不计 PASS | PASS |
| H | 严格口径 PASS | PASS（144/148、141/145） |

### 3.2 SKIP 逐名登记（合入后裁决必须能定位到段）

| 段 | 命令 | rc | 裁决 | 依据 |
| --- | --- | --- | --- | --- |
| 115 | `node tests/test_subscription_payment.mjs` | 2 | **SKIP / BLOCKED-ENV，不计 PASS** | 需活 Worker `127.0.0.1:8787`；`test_subscription_payment.mjs:139` ECONNREFUSED。**双侧同为 rc=2**，属 1962 未合入的已知环境断点，本刀零触碰 |
| 63 | `node tests/test_dashboard_billing.mjs` | 0 | 内部自跳过，**不计 PASS** | 打印 `SKIP - end-to-end checks (set BILLING_E2E_BASE=… after wiring)`；无活服务，双侧对称 |
| 119 | `node tests/test_gap032_route_matrix_e2e.mjs $GAP_E2E_BASE` | 0 | 内部自跳过，**不计 PASS** | `SKIP: … BASE http://127.0.0.1:8971 unreachable (ECONNREFUSED); live assertions not run`；双侧对称 |
| 121 | `node tests/test_gap033_topup_matrix_e2e.mjs $GAP_E2E_BASE` | 0 | 内部自跳过，**不计 PASS** | 同上；双侧对称 |

段 63/119/121 在 2090 已做过活服务复跑（双侧均 rc=1、同因「无种子管理员账号」= BLOCKED-ENV）；本刀沿用其登记，不把自跳过洗成 PASS。

### 3.3 R4 三段与链尾

| 段 | 命令 | rc | 断言输出 |
| --- | --- | --- | --- |
| 145 | `node tests/test_ssrf_ops_hatches.mjs`（链尾旧段，对照） | 0 | 10 passed, 0 failed |
| 146 | `node tests/test_respdir_registry.mjs`（③ registry response 方向） | **0** | `2 passed, 0 failed` |
| 147 | `node tests/test_responses_input_file.mjs`（④ input_file base64） | **0** | `# pass 18 / # fail 0 / # skipped 0` |
| 148 | `node tests/test_reasoning_effort.mjs`（⑥ reasoning.effort） | **0** | `24 passed, 0 failed` |

**段 145–148 rc = `[0,0,0,0]` ✔**

### 3.4 单门禁（`verify-gate.mjs … 148` → `RESULT: GREEN`）

```
PASS G1 段数 == 148                    :: pkg=148 run=148
PASS G2 R4 三段位于链尾连续 3 段       :: 段号=[146,147,148]
PASS G3 账法配平                       :: {"PASS":147,"FAIL":0,"SKIP":1,"total":148}
PASS G4 FAIL 集为空                    :: []
PASS G5 SKIP 集恰为 {115}（不计 PASS） :: skip=[115] pass115=false
PASS G6 内部 skip ⊆ 预登记 {63,119,121}:: [63,119,121]
PASS G6b 严格口径 PASS == 144          :: rc口径PASS=147 严格PASS=144
PASS G7 R4 三段真跑 rc==0              :: rc=[0,0,0]
PASS G8 rc_vector 与逐段行一致         :: consistent
```

**G2 判定：PASS**（严格口径 `PASS=144 / FAIL=0 / SKIP={63,115,119,121}`，逐名登记如上）。

## §4 G3 回测（1004 线）

两侧各起独立本地 Worker（各自 `.wrangler` D1 状态，同 `schema.sql` + `scripts/seed.py --reset` 自动重灌），跑同一套 `tests/backtest.py --mode local`：

| 树 | 端口 | 时刻（UTC） | 结果 | FAIL | SKIP |
| --- | --- | --- | --- | --- | --- |
| 合并树 `ca0d2448` | 8791 | 2026-12-02T11:47:03Z | **1004/1004 passed** | 0 | 0 |
| 主头 `ede9ab9c` | 8792 | 2026-12-02T11:49:42Z | **1004/1004 passed** | 0 | 0 |

名单比对（`logs/backtest-compare.txt`）：

```
fail names: merged=0 base=0 diff=[]
skip names: merged=0 base=0 diff=[]
pass names: merged=1004 base=1004 symmetric-diff=0
RESULT: GREEN (diff=0)
```

- FAIL/SKIP 名单 diff=0，且 1004 条 **PASS 名单逐条相同**（集合对称差 0）→ 回测面零增量。
- 本环境**无环境口径失败**，故无「双侧同现失败」需登记；若后续出现，须以双侧同现证据登记，不以单侧失败判红。
- **如实声明**：两侧均 1004/1004，非「增量 0 近似」，是逐条通过。

**G3 判定：PASS。**

## §5 G4 消融（回退 `package.json` :12 → 必红 / 还原 → 必绿）

在独立 worktree `wt-abl`（= 合并提交 `ddd08c1`）上把 `package.json` 第 12 行换回主头版（`git checkout ede9ab9c -- package.json`，文件 sha `db618ef7…`，145 段），**重跑整链**（145 段，150.5s，PASS144/FAIL0/SKIP1，rc 向量与主头侧逐段相同），再对同一份实跑结果做账法：

| 阶段 | 段数 | 账法 | 结果 |
| --- | --- | --- | --- |
| A 回退 `:12` | 145 | `verify-gate.mjs wt-abl chain/abl.json 148` | **RED，rc=1**：`G1`（145≠148）、`G2`（R4 段号 `[0,0,0]`）、`G6b`（严格 PASS 141≠144）、`G7`（rc `[null,null,null]`）失败 |
| B 还原 `:12`（同一 worktree，`git checkout HEAD -- package.json`） | 148 | `verify-gate.mjs wt-abl chain/merged.json 148` | **GREEN，rc=0**（G1–G8 全 PASS） |
| C 对照 | — | `chain/abl.json` vs `chain/base.json` 逐段 rc | diff = `[]` |

**G4 判定：PASS**（消融可被反向击穿，非「天然绿」）。

## §6 G5 回滚演练与推送

### 6.1 父树法回滚演练（不推送、不入主历史）

```
before: HEAD=ddd08c1  tree=ca0d2448…
$ git revert -m 1 --no-edit ddd08c1        # 19 files changed, 1 insertion(+), 4017 deletions(-)
after : HEAD=fafc417  tree=86a9f77d079d584f8cc89b50b89f40c0e7f9791a
parent1(合入前主头 ede9ab9c) tree = 86a9f77d079d584f8cc89b50b89f40c0e7f9791a
revert_tree == main_tree: YES
回滚后 segment=145，src/tests 树 sha 与主头相同，工作区 clean
```

**判定：PASS** —— 父树法（`revert -m 1`）产出的树与合入前主头树**逐位相同**，回滚面 = 本刀全部 19 个文件（`:12` 单行 + 18 个证据文件），无残留。

### 6.2 推送（普通 push，无 force）

```
# 推前 ls-remote：主头 ede9ab9c / 分支 ddd08c1
$ git push origin migration/r4-merge-20261202
   ede9ab9..ddd08c1  migration/r4-merge-20261202 -> migration/r4-merge-20261202
```

主头推送为**快进**（`ede9ab9c` → 本分支头），不使用 `--force` / 不改写历史；推前推后各做一次 `ls-remote` 自证（见推送回执）。

### 6.3 推送回执（推前 / 推后 ls-remote 三值）

```
# 推前（logs/lsremote-pre-mainpush.txt，2026-12-02T11:5xZ）
ede9ab9c63359649b631120ca284a2013bb3f466  refs/heads/migration/colab-20261126
15b748e8a7b90121c60e1751eff107f817902791  refs/heads/migration/r4-merge-20261202

$ git push origin migration/r4-merge-20261202:refs/heads/migration/colab-20261126
   ede9ab9..15b748e  migration/r4-merge-20261202 -> migration/colab-20261126   # 快进，无 force

# 推后（logs/lsremote-post-mainpush.txt）
5ede693ac72af1ea59cf9bb0943f86ec382e1b87  refs/heads/main                                   # 未动（非本刀目标）
15b748e8a7b90121c60e1751eff107f817902791  refs/heads/migration/colab-20261126
15b748e8a7b90121c60e1751eff107f817902791  refs/heads/migration/r4-merge-20261202
```

- **主头 sha == 工作分支 sha == `15b748e8a7b90121c60e1751eff107f817902791`**（内部一致，`main` 未动）。
- 主头推进为 `ede9ab9c` → `15b748e`，仅包含 1 个 merge 提交 + 1 个报告/证据提交，**无 force、无历史改写**。
- **回执提交的自指说明**：本节所在提交（仅追加文案/回执文件，`package.json`/`src`/`tests` 三个树对象与 `ca0d2448` 逐位相同）为最终头；其推送为同一条快进链上的再快进，推送后两 refs 仍为**同一 sha**（lane 证据 `30-lsremote-final.txt` 记录；亦可随时 `git ls-remote` 复核）。

## §7 未验项 / 声明

1. **活服务面**：G2 整链在**无活服务**口径下跑（`GAP_E2E_BASE=''`），段 63/119/121 自跳过、段 115 rc=2，均按 2090 登记口径处理；未在本刀重新起种子库复跑这 4 段（2090 已双侧复跑并登记 BLOCKED-ENV）。
2. **生产面**：未对 `newapi.stickland.top` 或远程 D1/KV 做任何请求或部署；G3 全部为 `wrangler dev --local` + 本地 SQLite D1。
3. **wrangler 版本非仓库钉定**：仓库 `devDependencies` 为 `wrangler ^4.0.0`，本轮使用租约内 **4.162.0**；双侧同版本，故比对成立。
4. **段 107 flaky**：`tests/test_authz_gap024.mjs` 的 flaky 为被测树自带（2090 独立抽样：旧树 1/20、主头修复版 0/20）。合入后 `tests` 树与主头逐字节同（修复保留），本刀整链（段 107 rc=0，17 passed）与 G3 回测均未翻转；不排除后续偶发，**不得据此判本刀引入**。
5. **1962/1979 文件面零触碰**：`tests/test_subscription_payment.mjs`（1962 面）与 1979 相关面均未改动、未 skip、未冒充绿；段 115 仅登记。
6. **证据提交不改变被验代码面**：合并树 `ca0d2448` 上的 G1–G5 均为实测；最终分支头在合并提交之上只追加 `reports/**` 证据与报告，`package.json` / `src` / `tests` 三个树对象与 `ca0d2448` 逐位相同（§8 自证）。
7. **回测日志的凭据形态消毒（自查事故与处置，如实登记）**：首版证据直接提交了 `tests/backtest.py` 的原始输出，其中含**本地种子库生成的临时令牌**（`wrangler dev --local` + `scripts/seed.py --reset` 产生的 `sk-…` 假令牌，非任何真实凭据）。
   - 被仓库自带守卫 `tools/scan-credentials.mjs` 判为 **158 条真形态 / 227 个文件**（全仓其余 223 个文件均 0 真形态）→ 若就这么留在主头，**段 142 `test_credential_scan_guard.mjs` 会红**。
   - 处置：对 4 个回测证据文件做**值级掩码**（`sk-…` → `sk-REDACTED`；≥32 字符高熵串 / JWT → `REDACTED`），JSON 走**结构化遍历后重写**（保持合法 JSON 与名单完整性）。
   - 复验：`node tools/scan-credentials.mjs` → **rc=0（真形态 0 条）**；`node tests/test_credential_scan_guard.mjs` → **rc=0，52 项断言全过**（`logs/seg-142-final.txt`）。
   - 掩码后名单未变：`backtest-merged.json` / `backtest-base.json` 仍 `total=1004 passed=1004 failed=0 skip=0`、`pass` 名单 1004 条，`backtest-*.txt` 末尾仍为 `==> 1004/1004 passed`。
   - 教训：**证据入仓前必须先跑守卫段（142）**，不能只跑整链——本刀合并时的整链在 `reports/**` 证据目录还没落地时跑的，故当时绿；发现后已按上述方式修正，并对**最终头重跑守卫段**补证。

## §8 收尾自证

```
$ git status --short            # 空
$ git rev-parse HEAD:package.json HEAD:src HEAD:tests
# package.json ae975a06abf055197eb551f786e74d3b391e7be5  == ca0d2448
# src          8e935326452ce9ec7215452d58a6ed181cc4fdd0  == ca0d2448
# tests        ffda9c9ca205c42ec49ba2edc9d130ab5447a4da  == ca0d2448
$ git ls-remote origin refs/heads/migration/r4-merge-20261202 refs/heads/migration/colab-20261126
# 两行同 sha（主头 == 工作分支），见 §6.3 与 lane 证据 30-lsremote-final.txt
```

- 工作区 `git status --short` = 空（`node_modules` 为本地依赖符号链接，已入 `.git/info/exclude`，不改变仓库 tracked 面）。
- 报告/证据提交只追加 `reports/**`，被验代码面（`package.json` / `src` / `tests`）三个树对象与 `ca0d2448` **逐位相同** → G1–G5 结论对最终头仍成立。

## §9 证据索引

| 文件 | 内容 |
| --- | --- |
| `logs/g1-rebase.log` | rebase --onto 全过程（5/5，冲突 0） |
| `logs/g1-surface.txt` | 预测树 / 双路 sha / 改动面 / src·tests 树 sha / 段数前缀 |
| `logs/g1-line12.txt` | `package.json` :12 单行 diff + 行 sha256 + 非 :12 行同 + 145→148 |
| `logs/g1-merge.log` | 真合并（--no-ff）输出、tree、parents |
| `logs/chain-merged.tsv` / `chain-base.tsv` / `chain-abl.tsv` | 三侧逐段 `段号 rc 命令` |
| `logs/chain-merged.json` / `chain-base.json` / `chain-abl.json` | 三侧完整扫描结果（ledger / rc_vector / internal_skip / rows） |
| `logs/seg-merged-{063,107,115,119,121,145,146,147,148}.txt` | 关键段原始输出 |
| `logs/g2-chain-gate.txt` | 单门禁 + 双侧比对 + 段 145–148 rc + 严格口径 |
| `logs/ablation…` → `logs/g4-ablation.txt` | 消融 A/B/C |
| `logs/g5-rollback.txt` | 父树法回滚演练 |
| `logs/backtest-merged.txt` / `backtest-base.txt` / `backtest-compare.txt` | 1004 线双侧原始输出与名单比对 |
| `logs/backtest-{merged,base}.json` | 回测 JSON（pass/fail/skip 名单，已值级掩码） |
| `logs/seg-142-final.txt` | 最终头上守卫段直测（52 断言全过，rc=0）+ 全仓扫描真形态 0 |
| `logs/lsremote-before.txt` / `lsremote-postmerge.txt` / `push-merge-checkpoint.log` | 开工与合并检查点的 ls-remote / push 回执 |
| `scripts/` | `chain-scan.mjs` / `verify-gate.mjs` / `chain-compare.mjs` / `live_up.sh` / `repro.sh` |

## §10 终态回执

```
# 推送后 ls-remote（lane 证据 31-lsremote-final2.txt；只要两行同 sha 即满足收尾条件）
6f6f0b46fd3b6536a8dda934a3707b59518d4273  refs/heads/migration/colab-20261126
6f6f0b46fd3b6536a8dda934a3707b59518d4273  refs/heads/migration/r4-merge-20261202
5ede693ac72af1ea59cf9bb0943f86ec382e1b87  refs/heads/main    # 未动
```

- 合入链：`ede9ab9c`（原主头）→ `ddd08c1`（merge，树 `ca0d2448`）→ `15b748e`（报告+证据）→ `6f6f0b4`（推送回执）→ 本终稿提交（追加 §10/标记行，仅 `reports/**`）。
- 三个被验代码面树对象对 `ca0d2448` 逐位相同（§8），故 G1–G5 结论对本终稿头仍成立。

NEWAPI-R4-MERGE-DONE
