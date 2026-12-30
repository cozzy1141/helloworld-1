# 1962 · 整链第 115 段解堵 —— 合入准备（redact 最小修复 + 合入预演）

> **本刀只准备，不合入。** 未推主头、未改 `src/**`、未写任何凭据/摘要全文（报告内 64-hex 一律前缀形式）。
> 依据：2039 复验 r2（`migration/unit-chain-115-verify-20261202 @ 1b9ccef`，`reports/newapi-unit-chain-115-verify-20261202.md`）。

## 0. 口径与开工自证

| 项 | 值 |
|---|---|
| 执行后端 | **remote**（pi-remote 租约；本容器无 `/home/collin`，workdir = `/work/newapi`） |
| 独占克隆 | `/work/newapi/lane-1962prep-20261202-1850`（新建，无后缀冲突） |
| 克隆方式 | `git clone --filter=tree:0 --no-checkout --single-branch -b <被测分支>`；`-c gc.auto=0`；再 `sparse-checkout init --cone` + `set .github public reports scripts src tests tools **tmp**`（**含 `tmp`**：缺 `tmp` 会让段 142 的 `git add -N` 越界假红，2039 已定性） |
| 时间窗 | UTC 2026-12-02T11:28Z 开工 → 2026-12-02T12:0xZ 收尾 |
| git identity | `1962prep-lane <1962prep@local>`（仅本 lane，不参与扫描判定） |

**ls-remote 开工自证（三值，UTC 11:30Z）：**

| ref | sha | 说明 |
|---|---|---|
| `migration/colab-20261126`（主头） | `ede9ab9c63359649b631120ca284a2013bb3f466` | 与任务预告一致（R4 合入后新头，无漂移） |
| `migration/unit-chain-115-unblock-20261202`（**本刀续做分支**） | `4083a1440f86b3c7cdb4034de2b3f44e62459411` | 实施分支，开工头；交付前复核未漂移（见 §7） |
| `migration/unit-chain-115-verify-20261202`（2039 复验） | `1b9ccef70cd7deb72deb56f6baacc61ed21f92f5` | 只读参照，未触碰 |

**实施分支定位（`ls-remote 'refs/heads/migration/*115*'` 全量只有两条）：**

- `migration/unit-chain-115-unblock-20261202 @ 4083a144` ← 唯一「解堵实施」分支（提交链：开工自证 → `SKIP-ENV` 环境门禁实现 → 证据入档 → 推送回执）。
- `migration/unit-chain-115-verify-20261202 @ 1b9ccef` ← 复验 lane（报告面），不是实施面。

**谱系校验（以 2039 报告引用的合入候选 `cdc29d63` 为准）：**

```
git merge-tree --write-tree d71953e8 4083a144   # 2039 当时的主头 d71953e8（= ede9ab9c 的祖先）
→ cdc29d63efa27206ff3fc14355045e6ff59c6ec1      # 与 2039 报告引用的合入候选树逐位相同
```

→ 确认 `4083a144` 就是 2039 复验的被测/合入候选谱系，**不是**另一条同名近似分支。任务要求的「找不到即停报」条件未触发。

## 1. G1 redact 最小面（仅报告 3 处 64-hex）

**唯一真命中**（2039 V1 + 本刀复现）：`reports/newapi-unit-chain-115-unblock-20261202.md:84`，类别 `entropy-hex`、长度 64、判定 `credential`；同报告 181/184 两处摘要被上下文规则判误报。三处都是**报告内容**（`package.json` 段序列 sha256 / `src/index.js:6189` 行 sha256），不是 `src/**` 改动。

**脱敏动作（提交 `1d3acf2`）：** 全文 64-hex → 「sha256 前 8 位 + 全长 64-hex」形态，并在该报告内新增 **§9 脱敏登记**（3 行改动 + 新增 §9 章节）：

| 标记 | 原位置（脱敏前行号） | 摘要对象 | 脱敏后 | 全长 |
|---|---|---|---|---|
| R1 | 84（§F2 不变量） | `package.json` `test:unit` 原始字符串（144 段）sha256 | 前 8 位 `4f0dbb6f` | 64 |
| R2 | 181（§守恒表） | `src/index.js:6189` 值域行逐字（不含行尾换行）sha256 | 前 8 位 `63508b9c` | 64 |
| R3 | 184（§守恒表） | 同 R1（同一摘要第二次引用） | 前 8 位 `4f0dbb6f` | 64 |

**G1 自证（可复核原命令）：**

| 检查 | 命令 | 结果 |
|---|---|---|
| 改动面 = 1 文件 | `git diff --stat 4083a144 1d3acf2` | `reports/newapi-unit-chain-115-unblock-20261202.md | 52 +, 3 -`（3 行脱敏 + §9 章节） |
| src/tests/package.json **零改动** | `git diff --name-only 4083a144 1d3acf2 -- src tests package.json wrangler.toml schema.sql tools` | **空**（0 行） |
| 报告内 64-hex 残留 | `grep -cE '\b[0-9a-f]{64}\b' <报告>` | **0** |
| 报告语义保留 | 章号/结论/不变量表述未动；仅把「全文 sha」换成「前 8 位 + 全长 64」 | 人读一致 |
| 可核查性（R1） | `node -e '…p.scripts["test:unit"] … h.slice(0,8)'`（配方见报告 §9.2） | `144 4f0dbb6f` ✅ 前缀对得上 |
| 可核查性（R2） | `git show 4083a144:src/index.js \| node -e '…[6188] … h.slice(0,8)'` | `return relayErr('user disabled', …) 63508b9c` ✅ |

**登记口径（不落全文也能对回）：** 两条摘要都给出**只读可复算配方**，任何人可重算并只比对前 8 位；审计若需完整值，按同一配方在本地重算比对，**不得写回报告**。脱敏后 3 处脱敏 ↔ 2 个不同摘要（R1 = R3）。

## 2. G2 守卫复跑（sparse 含 `tmp`）

三个环境隔离跑，结论一致：

| 树 / 环境 | 段 142 `test_credential_scan_guard.mjs` | `--self-test` | `scan-credentials` | 整链 |
|---|---|---|---|---|
| 分支自身 `1d3acf2`（sparse 含 tmp，自带旧守卫 17 项） | **17/17** rc=0 | `SELF-TEST-OK` | — | **144 段 rc=0**（段 115 = `SKIP-ENV`） |
| **合入候选** `8fa98dfa`（sparse 含 tmp，主头收紧守卫 52 项） | **52/52** rc=0 | `SELF-TEST-OK` | 真形态 **0**（778/779 文件） | **145 段 rc=0** |
| 合入候选同树（full worktree，交叉验证） | **52/52** rc=0 | `SELF-TEST-OK` | 真形态 **0** | **145 段 rc=0** |
| 合入候选同树，**redact 前** `9c4d24c2`（对照） | **47 ok / 5 fail** rc=1 | `SELF-TEST-FAIL(1)` | 真形态 **1**（`reports/…-unblock-…md:84`） | rc=1 |

- **115 段登记为 `SKIP-ENV`，不计 PASS**：`0/0 passed, 74 skipped (SKIP-ENV …)`，且 `manifest == source`（74 条声明跳过清单与源码断言名逐位一致，无 `MANIFEST DRIFT`）；真服务 74/74 的结论沿用 2039 复验（本刀无 live 服务/凭据，未重跑，见 §6）。
- 段 142 的 sparse 依赖已按 2039 定性落实：`sparse-checkout set … tmp` 后 `git add -f -N tmp/…` 正常，守卫 52/52；不做 `tmp` 补齐会复现 39 ok/13 fail 的**假红**（2039 已判清，本刀不再重复踩）。
- redact 前/后仅差「报告 3 处摘要」，其余 51 项断言两态同绿 → 守卫红点 100% 定位到报告卫生。

## 3. G3 合入预演（rebase 到当刻主头）

**主头自证**：`ls-remote` → `migration/colab-20261126 @ ede9ab9c63359649b631120ca284a2013bb3f466`（与任务预告同值，无漂移；本刀未推主头）。

### 3.1 rebase 与预测树（严格相等）

```
git rebase --onto ede9ab9c 314bb5c8 1d3acf2      # 5 个提交，0 冲突
→ rebase tip ad40a0 (detached) ; HEAD^{tree} = 8fa98dfafdaba5d2efe5575b3a08dbfc9cc80c01

git merge-tree --write-tree ede9ab9c 1d3acf2
→ 8fa98dfafdaba5d2efe5575b3a08dbfc9cc80c01        # 输出仅 1 行 = 树 id，无冲突段
```

| 项 | 值 |
|---|---|
| merge-base | `314bb5c8afc0b7ade644483516f43d942eb69891` |
| 冲突数 | **0**（merge-tree 无冲突段；rebase 5/5 干净） |
| 预测树（merge-tree） | `8fa98dfa…` |
| 真 rebase 树 | `8fa98dfa…` → **严格相等** |
| 报告提交 `1d3acf2` 自身树 | `a0e58efa…`（= 预测树去掉主头侧文件差异后的分支树） |

### 3.2 段向量双侧对照（`test:unit` 全段逐段 rc，`BASE=http://127.0.0.1:18792` 隔离）

| 树 | 段数 | FAIL 集 | 段 115 | 段 142 | 合计耗时 |
|---|---|---|---|---|---|
| 主头 `ede9ab9c` | 145 | **{115}** | rc=**2** `FATAL TypeError: fetch failed`（主头该段无 SKIP-ENV 门） | rc=0 | 224s |
| 合入候选 `8fa98dfa` | 145 | **∅** | rc=0 `SKIP-ENV 74/74` | rc=0（52/52） | 223s |
| 分支自身 `1d3acf2` | 144 | **∅** | rc=0 `SKIP-ENV 74/74` | rc=0（17/17） | 92s |

- **144/145 段逐位相同**，唯一差异 = 第 115 段（有意修复）。
- **双侧 FAIL 集对称差 = {115}**，方向为「主头红 → 候选绿」，**无任何新增失败**（候选侧新增 FAIL = 0）。

### 3.3 回测 1004 名单 diff

环境：两侧各起一个独立 `wrangler dev --local`（主头 `:8795` / 候选 `:8796`），**同一份已 seed 的本地 D1 快照**（`schema.sql` 建表 + `scripts/seed.py --local --reset`，快照复制给两侧），`python3 tests/backtest.py --mode local --no-reseed`。

| 树 | 端口 | passed | FAIL | SKIP |
|---|---|---|---|---|
| 主头 `ede9ab9c` | 8795 | **880/1004** | 121 | 3 |
| 合入候选 `8fa98dfa` | 8796 | **880/1004** | 121 | 3 |

- **名单 diff（pass / fail / skip 三集合，逐条 name）**：`0 / 0 / 0` → **`BACKTEST_NAMELIST_DIFF_ZERO`**；1004 条总名单也逐条对齐（880+121+3）。
- 与仓库既有记录（`reports/disable-parallel-merge-20261202.md`：基线/合并后各 880/1004、FAIL 121 / SKIP 3）**数值完全吻合** → 本刀增量 0。
- **如实声明**：`detail` 文本 257/1004 条不同，成因是**非确定性输出**（request id、session `sid`/`iat`、随机用户名后缀、`Retry-After` 秒数、各自身端口回显 8795/8796），**不是行为差异**；因此名单判据只取 name + 状态，detail 不作判据。
- 本环境**未复现 1004/1004**（与既有记录一致，属基线口径），故按「增量 0」判绿，不宣称全绿。

## 4. G4 消融（红/绿双向可证）

隔离副本 `/tmp/wt-ablate`（合入候选树，**不动分支**）：

| 步骤 | 操作 | 段 142 结果 | `scan-credentials` |
|---|---|---|---|
| ① 还原 1 处 | 由 §9.2 配方从 `4083a144:package.json` **重算** R1 全文并写回第 84 行（不硬编码、不落任何报告） | **47 ok / 5 fail, rc=1**；`SELF-TEST-FAIL(1)`；负向对照与白名单断言同步红 | 真形态 **1** |
| ② 再 redact | `git checkout -- <报告>` 还原脱敏版 | **52/52, rc=0** | 真形态 **0** |

→ 单点还原（仅 R1）即复现全部 5 条红断言，与 redact 前的 3 处全还原同签名 → **唯一触发点 = 报告摘要文本**，与 115 段测试逻辑、`src/**`、`tools/` 无关。

## 5. G5 合入任务书（执行方按此走，本刀禁合入）

**5.1 合入次序（串行，R4 之后）**

1. 等 **R4** 合入主头（`migration/r4-*` 收敛），`ls-remote` 取新主头 `M0`，并核对 `git show M0:package.json` 的 `test:unit` 段数（预期 **145**）与 `git diff M0 -- src tools/scan-credentials.mjs tests/test_credential_scan_guard.mjs` 是否与本刀记录一致；若守卫/段数又变，**重跑 G2/G3 全部门禁**后再合。
2. 合 1962：`git merge --no-ff migration/unit-chain-115-unblock-20261202 -m "merge(chain115): 整链第115段环境门禁（SKIP-ENV 声明清单）"`。合入前先 `git merge-tree --write-tree M0 <候选头>`，期望 **0 冲突**、树 == 候选头 rebase 后的树（模板见 §3.1）。
3. 若期间主头又动：重做 §3.1 的 `rebase --onto`，不要手改冲突。

**5.2 合入后最小重跑集（按序，全绿才收工）**

```
1) node tests/test_credential_scan_guard.mjs            # 期望 52/52 rc=0（主头守卫版本）
2) node tools/scan-credentials.mjs --quiet              # 期望 rc=0，真形态 0
3) node tests/test_subscription_payment.mjs             # 期望 SKIP-ENV 74/74 rc=0（manifest==source）
   # 有真服务时改跑 STAGE115_REQUIRE_SERVICE=1（期望 74/74 passed，不得 SKIP）
4) BASE=http://127.0.0.1:18792 npm run test:unit        # 期望 145 段 rc=0
5) python3 tests/backtest.py --mode local --base <port> # 期望 880/1004、FAIL 121、名单 diff 0
6) git status --short  # 空；git ls-remote  # 主头 == 合入提交
```

**5.3 回滚（父树法，二选一）**

- 合入提交记为 `M`，其 **first-parent** = 合入前主头 `M1`。
- 首选（保留历史）：`git revert -m 1 M` → 树回到 `M1^{tree}`；**不得 force-push / rewrite**。
- 未推送时可纯树回退：`git read-tree -u --reset M1^{tree} && git commit -m "rollback to M1 tree"`（等价父树回退，历史线性可查）。
- 回滚判定：重跑 §5.2 的 4) → 段向量回到合入前口径（FAIL 集 `{115}`），5) 名单 diff 仍为 0。

**5.4 红线（合入刀同样适用）**

- redact 只许**报告面**，禁止为了过守卫去放宽 `tools/scan-credentials.mjs` 或守卫断言（2039 已把「放宽守卫」列为次选，本刀不采纳）。
- 任何报告/回执中 64-hex 只许前缀形式；不得把 §9.2 配方算出的全文写回仓库。

## 6. 未验项 / 声明

1. **115 真服务未重跑**：本刀无 live Worker + 种子用户 + provider stub，段 115 只登记 `SKIP-ENV 74/74`（**不计 PASS**）；真服务 74/74 引用 2039 复验结论。
2. **1004 非全绿**：两侧 880/1004（FAIL 121 / SKIP 3）与仓库既有基线一致，按「增量 0」判绿。
3. **wrangler 版本外借**：用 `/work/newapi/node_modules/.bin/wrangler` 4.162.0（仓库 `devDependencies: ^4.0.0` 同版本线），两侧同版本，差异归零。
4. **D1 初始态为本 lane 重建**：`schema.sql` + `scripts/seed.py --reset`，两侧**同一快照**复制；非生产库、非旧 lane 状态移植。
5. **detail 文本非确定**：回测明细含 request id / 随机 sid / 随机用户名 / 秒级 `Retry-After` / 端口回显，故回测判据取名单而非 detail。
6. **未合入、未推主头**：本刀只准备；`src/**`、`tests/**`、`package.json`、`wrangler.toml`、`schema.sql` 零改动。
7. 转录/日志体量：段向量与回测日志均落 `/tmp`（单文件 ≤ 600KB，合计 < 3MB），未超 8MB 阈值，**无 PARTIAL 触发**。

## 7. 交付前 ls-remote 复核 + 检查点

| ref | sha | 说明 |
|---|---|---|
| `migration/unit-chain-115-unblock-20261202` | 见文末回执（`CKPT-1962-mergeprep-20261202.txt`） | 本刀：redact 提交 `1d3acf2`（首个 90 秒检查点，已 push）+ 本报告 + 回执 |
| `migration/colab-20261126`（主头） | `ede9ab9c6335…` | **未由本刀推进**（开工/交付同值） |
| `migration/unit-chain-115-verify-20261202` | `1b9ccef70cd7…` | 只读参照，未改 |

- 90 秒检查点：`4083a14..1d3acf2` 推送成功（redact 落盘即推，避免租约中断丢证据）。
- 收尾：`git status --short` **空**；`ls-remote` 与本地 HEAD 同值（回执内登记）。

## 8. 主头漂移复核 r2（交付前 ls-remote 自证，UTC 2026-12-02T12:1xZ）

交付前 `ls-remote` 发现主头已从 `ede9ab9c` 推进到 **`0c83732c8b4e5dccba6aca4ee258c7b749f143ee`**（**R4 已合入主头**：`ddd08c1` merge 恢复三套件登记 145→148 段 + `0c83732c` 回测证据值级掩码 + 若干 docs）。按任务口径「预期 `ede9ab9c` 或 R4 合入后新头，ls-remote 自证并登记」，在**新主头**上重做 G3 预演与 G2 复跑，不沿用旧头数字：

| 项 | 新主头 `0c83732c` 上的结果 |
|---|---|
| `test:unit` 段数 | **148**（145→148；R4 三套件追加在 **146–148**，**115/142 段号未变**） |
| rebase | `--onto 0c83732c`，7 提交，**0 冲突** |
| 预测树（merge-tree） | `62ba881a6959e9746990679e27afa5283ce04787` |
| 真 rebase 树 | `62ba881a…` → **严格相等**（merge-tree 输出单行，无冲突段） |
| 段 142 守卫 | **52/52** rc=0（`--self-test` `SELF-TEST-OK`） |
| `scan-credentials` | 真形态 **0**，rc=0 |
| 合入候选整链 | **148 段 rc=0**（段 115 = `SKIP-ENV 0/0 passed, 74 skipped`） |
| 主头整链 | 148 段，FAIL 集 **{115}**（rc=2 `FATAL fetch failed`） |
| FAIL 集对称差 | **{115}**（主头红 → 候选绿），候选侧**新增 FAIL 0** |
| 段向量 | 147/148 逐位相同，唯一差异 = 第 115 段 |
| 耗时 | 候选 139s / 主头 175s（同容器同 `BASE=127.0.0.1:18792`） |

**1004 回测在新头上的处理（如实登记）：** `git diff --stat ede9ab9c 0c83732c -- src tests` = **空**（主头这几次推进只动 `reports/**` 与 `package.json` 段表，Worker `src/**` 与 `tests/backtest.py` 逐字节未变）。因此 §3.3 的 880/1004、FAIL 121、SKIP 3、名单 diff 0 对 `0c83732c` **按被测面恒等传递**；本刀**未在 0c83732c 上重跑 1004**，此处不冒充重跑。若执行方在合入前又改了 `src/**`，必须重跑 §5.2 第 5 条。

**结论不变：** 115 解堵合入在**新主头**上同样 0 冲突、守卫 52/52、整链 148 段 rc=0；redact 最小修复仍是唯一必要前置。

NEWAPI-1962-MERGEPREP-DONE

