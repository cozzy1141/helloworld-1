# P1 残项 r2 合入预演（mergeprep，分支-only）· seg0 骨架

- 日期：2026-12-06
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断）
- 预备分支（仅此一支）：`merge/oa-p1r-mergeprep-20261206`（自 `main @ 17d62c0` 起）
- 对象：P1 残项 r2 `fix/oa-p1-postmerge-residual-20261206 @ 793f2975ed47c963be0c5128f0c4df1e04866c28`（源终判 `OA-P1-RESIDUAL-R2-PARTIAL`：D1b/D2b 受分支-only/不部署与 vault/用户 key 前置限制，见源报告 `reports/oa-p1-postmerge-residual-r2-20261206.md`）
- 约束：Gate0 后把源 5 提交重放到 `main @ 17d62c0b5038733ca23ccd5762e3887ba01f2042`；`merge-tree` 预演；双侧全量对账（同跑器、同 Node、两侧独立 OUT）；**不写 main、不部署**；终判 marker 只在终稿按实测落位。

## Gate0（失败即停）

| 项 | 实测 |
|---|---|
| `git ls-remote <显式远端> HEAD refs/heads/main refs/heads/fix/oa-p1-postmerge-residual-20261206 refs/heads/merge/oa-p1r-mergeprep-20261206` | rc=0；`HEAD`=`refs/heads/main`=`17d62c0b5038733ca23ccd5762e3887ba01f2042`；源=`793f2975ed47c963be0c5128f0c4df1e04866c28`；目标分支无回读行（不存在） |
| 凭据（只报元信息，不输出值） | `/work/credstage/.config/git/credentials` 与 `~/.config/git/credentials` 均 mode=600、size=397，sha256 前缀同为 `c543bdee`；`credential.helper=store` |
| 工具链 | Node v22.23.4 / npm 10.8.2 / tsc 5.9.3 / Python 3.13.18 / git 2.43.0 |
| 依赖面 | `package.json` sha256 `48b4086f…`、`package-lock.json` sha256 `b512dbc7…`；与宿主工作树 `node_modules` 对应锁文件逐字节同源（diff ∅），故工作树软链复用，未跑 `npm ci` 改写锁面 |
| 取仓落点 | 本克隆内独立 worktree：候选 `/work/oa-p1r-mp-cand`（预备分支）、main 侧 `/work/oa-p1r-mp-main2`（detached `17d62c0`）；`node_modules` 软链未入版本库；指向 `origin/main` 的 upstream 已解除，push 一律显式 refspec 写目标分支，防误写 main |
| 源与 main 关系 | `merge-base(main, 793f297) = 17d62c0`（main 本身）；源 5 提交 = `8a309c4 467e5b2 8c13d62 a0f37ef 793f297` 已由 r2 lane 重放至当前 main 之上。本预备仍按任务书独立重演：seg0 之后逐提交重放 5 提交，并要求每步树与源对应提交树仅差本预备 seg0 报告面、终点新增/删除行集与源完全一致 |
| 全量跑器 | `tests/run_oa_wave3_full_suite.sh` sha256 `1f4aa2da…a9846`（main 与源两侧同哈希） |

## 执行计划与硬门

1. seg0 骨架提交并 push 目标分支（自证起点）。
2. 重放：`git cherry-pick 8a309c4 467e5b2 8c13d62 a0f37ef 793f297`（等价于以 `17d62c0` 为基的 rebase）；任一提交冲突即停、登记冲突面，不静默 ours/theirs。
3. `git merge-tree --write-tree --name-only 17d62c0 <候选>` 与 `17d62c0 × 793f297` 双预演；结果树须无冲突标记且与候选树关系可解释（main 为祖先时应为候选树本身）。
4. 双侧门禁：两侧 `npm run typecheck:app` rc=0；候选侧定向（D2 子代理用量面 + P1-1 七文件面）+ 探针/backtest/oracle；双侧全量 `run_oa_wave3_full_suite.sh` 同跑器同 Node、隔离 OUT，逐名对账失败集与 skip 集对称差、测试名集差逐名解释；两侧输出留证据。
5. 终稿：登记重放等价性、merge-tree 结果、双侧计数/集合差、源 PARTIAL 残项（D1b/D2b）携带状态、合入日命令与回滚点；按实测落 `OA-P1R-MERGEPREP-DONE` 或 `-PARTIAL`，并回读远端三值（main 未被本刀写入）。

## 回滚点（预冻结）

| 点 | 值 |
|---|---|
| main（基线，禁写） | `17d62c0b5038733ca23ccd5762e3887ba01f2042`，树 `b3e5ff30427ea4c553c39f01a44f364d156e8dc7` |
| 源尖 | `793f2975ed47c963be0c5128f0c4df1e04866c28`，树 `ad575c7f838bb3b99c292783bd23e2018dd4d15a` |
| 候选重放失败处置 | `git cherry-pick --abort` 回 seg0；预备分支废弃时删远端目标分支即可，对 main 零影响 |

（seg0 骨架；以下章节随seg1–终稿补齐。）

## seg0-relay（fresh relay 复测与续推点）

- relay 形态：fresh relay lane。前任 lane（conv 3591）因租约迁移中断未收口，本 lane **不 resume 旧会话**，只按仓内报告与远端分支事实续推。
- Gate0 复测（本 lane 实测，2026-12-06）：
  - 凭据：`/work/credstage/.git-credentials` → `~/.config/git/credentials`，mode=600、size=397，两处 sha256 前缀同为 `c543bdee`（值未输出、未入库/未入报告）；`credential.helper=store --file=$HOME/.config/git/credentials`。
  - `git ls-remote https://github.com/stickland1101/one-agent.git HEAD` → **rc=0**（匿名探测 rc=128，证明该远端需鉴权，非公开仓）。
  - 三值回读：`HEAD`=`refs/heads/main`=`17d62c0b5038733ca23ccd5762e3887ba01f2042`；源 `refs/heads/fix/oa-p1-postmerge-residual-20261206`=`793f2975ed47c963be0c5128f0c4df1e04866c28`；目标 `refs/heads/merge/oa-p1r-mergeprep-20261206`=`b19aa7742cd0a0e45c007b525c09d12170dd61d3`（**已存在 → 续推，不重做已完成对账**）。
  - 取仓：独占目录 `/work/oa-p1r-relay-20261206/repo`，`git clone --filter=tree:0 --no-checkout --sparse`（`.git` 620 KB、350 个远端 ref）；**未** raw 全量 clone、**未** `blob:none`、**未** `fetch --all`。
  - 工具链：git 2.43.0 / Node v22.23.4 / npm 10.8.2 / Python 3.13.18。
- 前任已完成段（本 lane 只核验、不重做）：
  - 重放：`main 17d62c0` 之上已有 5 个重放提交（`5e56e2e aa1a7f0 53d6989 92be97e b19aa77`）＝源 `8a309c4 467e5b2 8c13d62 a0f37ef 793f297` 的重演。
  - 等价性实测：`diff origin/fix/oa-p1-postmerge-residual-20261206 origin/merge/oa-p1r-mergeprep-20261206` 仅 1 文件差异（本预备报告，+37 行），源树 `ad575c7f838bb3b99c292783bd23e2018dd4d15a` 之外的代码/证据面**零漂移**。
- 待补段（本 lane 承担）：merge-tree 双向预演与冲突面登记；双侧全量对账（typecheck + 全量套件，失败集逐名一致）；终稿（合入顺序、冲突处理、合入后第 6 步复验清单）。

（seg0-relay 检查点；seg1 见下。）

## seg1 · rebase 复核 + merge-tree 预演与冲突面

### 1.1 重放等价性（复核前任成果，不重做）

| 项 | 实测 |
|---|---|
| 候选分支提交序列（vs `main 17d62c0`） | `c4cb923 5e56e2e aa1a7f0 53d6989 92be97e b19aa77 3cac28e`（前 6 个为前任重放 + 本次 seg0-relay 报告提交） |
| 对应源提交 | `8a309c4 467e5b2 8c13d62 a0f37ef 793f297`（源尖） |
| 树差异 | `diff 793f297 3cac28e` = **仅** `reports/oa-p1r-mergeprep-20261206.md`（本预备报告）；源码/测试/证据面**零漂移** |
| 源树 / 候选树（seg0 时） | `ad575c7f838bb3b99c292783bd23e2018dd4d15a` / 候选 = 源树 + 报告文件 |
| 结论 | 重放已完成且等价，本 lane **不重放**；仅补 merge-tree、双侧全量与终稿 |

候选相对 main 的改动面：**26 文件（23 新增 / 3 修改），+30479 / −6**。

- 修改：`src/app/wave3-app.tsx`、`src/providers/subagentUsage.ts`、`tests/providers_subagent_usage.test.ts`
- 新增（代码/工具）：`scripts/patch_subagent_usage_rec.py`、`tests/subagent_usage_rec_backtest.py`、`public/assets/index-9ef2b59f40.js`（legacy 补丁产物 fixture）
- 新增（报告/证据）：`reports/oa-p1-postmerge-residual-20261206.md`、`…-r2-20261206.md` 及两份 `-evidence/` 目录、本预备报告

### 1.2 merge-tree 预演（只读，不落工作树）

| # | 预演 | 结果树 | rc | 冲突 |
|---|---|---|---|---|
| A | `git merge-tree --write-tree main(17d62c0) × 候选(3cac28e)` | `5a811a6d9bdeeae9073f26a03c6f02d73a0dc548` | **0** | **0 文件**；结果树与候选树 OID **逐字节相同**（`main` 是候选祖先，`merge-base = main`） |
| B | `git merge-tree --write-tree main(17d62c0) × 源(793f297)` | `ad575c7f838bb3b99c292783bd23e2018dd4d15a` | **0** | **0 文件**；结果树 = 源树 |
| C | 冲突标记扫描（A 的结果树 `git grep -l '^<<<<<<<|^>>>>>>>'`） | — | 0 | 无冲突残留 |

结论：**候选合入当前 main 零冲突**，合入后 main 树应为 `5a811a6d…`（= 候选树）。

### 1.3 冲突面（与在飞分支的交叉）

以「各分支相对 `main 17d62c0` 的改动集」取交集：

| 在飞分支 | 改动文件数 | 与候选交集 |
|---|---|---|
| `merge/oa-stopretry-mergeprep-20261206` | 11 | **`src/app/wave3-app.tsx`** |
| `merge/oa-p1-mergeprep-20261205` | 1 | ∅ |
| `merge/oa-p2-mergeprep-20261205` | 1 | ∅ |
| `verify/oa-p1-postmerge-20261205` | 91 | ∅ |

- 朴素三方（自动 `merge-base = 274d9e0`，即 stopretry 的旧基）`stopretry × 候选` → **rc=1，`src/app/wave3-app.tsx` 内容冲突**；`main × stopretry` 同样 rc=1。根因是 stopretry 基线是旧 main（`274d9e0`），其 diff 里含 main 已自行改动的同一区域，**不是 P1 候选引入**。
- 以 `main` 为显式基（`--merge-base=main`，等价于 stopretry 先 rebase 到当前 main 再与候选合并）：两个方向 **rc=0、结果树同为 `5a405c4b35b32d56e4cc2fa20364b80aa16ca76e`** → **无实质冲突**，仅相邻 hunk（候选插在 424 后 / stopretry 插在 423 后、候选 817 / stopretry 814），文本不相交。
- 冲突处理口径：见终稿 §合入顺序，**P1 残项先合（零冲突）**；stopretry 若随后合入，必须先 `git rebase main` 再合，冲突只会在 `wave3-app.tsx` 的相邻插入点做「并存保留」，禁 ours/theirs 整文件取舍。

（seg1 检查点；seg2 见下。）

## seg2 · 双侧全量对账（本轮实测）

### 2.0 迁移与 Gate0 复发（本段起点）

- **会话迁移**：seg1 之后执行端由 `359b25a3661b` 迁到 `02bdabdae80c`（后端 `colab-e`），旧租约磁盘不随会话迁移 —— `/work/oa-p1r-relay-20261206/**` 与 `/work/credstage/**` 全部消失，本 lane 从零重建。
- **以远端为准续推**：`ls-remote` 回读 `main=17d62c0b50…`、源 `fix/oa-p1-postmerge-residual-20261206=793f2975…`、目标 `merge/oa-p1r-mergeprep-20261206=bf0881fb1b…`（= 本 lane seg1 已推头）→ seg0/seg0-relay/seg1 **不重做**，自 seg2 续推。
- **凭据复发**：`/work/credstage/.git-credentials` 不存在；凭据由会话快照恢复至 `~/.config/git/credentials`（mode 600、size 397、sha256 前缀 `c543bdee`，与 seg0 同一指纹；值未输出、未入库）。`credential.helper=store --file=$HOME/.config/git/credentials`；`git ls-remote <显式远端> HEAD` **rc=0** 后才继续。
- **取仓**：独占目录 `/work/oa-p1r-relay-20261206/repo`，`git clone --filter=tree:0 --no-checkout --sparse`（`.git` 696 KB、351 个远端 ref）；未 raw 全量 clone、未 `blob:none`、未 `fetch --all`。
- **工具链**：git 2.43.0 / Node v22.23.4 / npm 10.8.2 / Python 3.13.18。

### 2.1 双工作树与依赖面

| 项 | main 侧 | 候选侧 |
|---|---|---|
| 工作树 | `/work/oa-p1r-relay-20261206/main-wt` @ `17d62c0`（detached） | `/work/oa-p1r-relay-20261206/cand-wt` @ `bf0881f`（detached，树 `f828bccdd18db86df830c5ccca31b34ef25accab`） |
| 检出文件数 | 1311 | 1334 |
| `package.json` / `package-lock.json` blobs | `48b4086f315c` / `b512dbc73630` | 同左（**逐字节一致**） |
| 依赖 | `npm ci` → 273 包，锁面未改写 | 复用同树 `node_modules` 软链（依赖面同源） |

### 2.2 typecheck（`npm run typecheck:app`）

| 侧 | rc | 诊断 |
|---|---|---|
| main `17d62c0` | **0** | 0（输出 0 行） |
| 候选 `bf0881f` | **0** | 0（输出 0 行） |

### 2.3 全量套件（同跑器、同 Node、两侧隔离 OUT）

跑器 `tests/run_oa_wave3_full_suite.sh` sha256 前缀 `1f4aa2da`（**两侧同哈希**）；`OUT=/tmp/oa-p1r-full-main` / `/tmp/oa-p1r-full-cand`。

| 项 | main `17d62c0` | 候选 `bf0881f` |
|---|---|---|
| tests / pass / fail / skipped | **625 / 624 / 0 / 1** | **630 / 629 / 0 / 1** |
| 自洽性（tests = pass+fail+skipped） | ✓ | ✓ |
| 失败集 | **∅** | **∅** |
| skip 集 | `A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]` ×1 | 同名同 1 项 |
| 输出 sha256 前缀 / 字节 | `4e642352719947d8…` / 149516 | `fccb4d8ccf52a862…` / 150946 |
| 套件耗时 | 334.8 s | 513.2 s |
| `only_main` / `only_cand` | ∅ / — | — / **5 例** |

`only_cand`（5 例，全部 PASS，恰为 D2 子代理用量面新增用例）：
1. `legacy direct result with rec.usage is recorded under a synthesised id`
2. `legacy direct result without usage still records nothing`
3. `subagentRunFromResult reads v26 registry and legacy direct shapes`
4. `wave3 services wire the subagent sink and wrap a host runtime`
5. `wave3 services without a host runtime still expose the sink`

**对账判定**：失败集对称差 **∅**、skip 集对称差 **∅**、`only_main = ∅`，新增 5 例全在候选侧且全 PASS，基线（main 同轮重跑）与本侧逐名一致 → **无回归（PASS）**。

### 2.4 定向与专项（候选侧，源报告口径复跑）

| 命令 | 结果 |
|---|---|
| `node scripts/probe_pi_retry_taxonomy.mjs` | **17/17 PASS**，rc=0 |
| `python3 tests/subagent_usage_rec_backtest.py` | **ALL PASS（13/13）**，rc=0 |
| `python3 tests/session_entries_v49_backtest.py --js public/assets/index-9ef2b59f40.js --baseline-js tests/fixtures/legacy-index/index-96f833cf00.js` | **67/67 PASS**，rc=0 |

### 2.5 构建入口（复核源报告 D1 口径；未部署、未写 main）

| 侧 | 入口 | 字节 | sha256 前缀 |
|---|---|---|---|
| main `17d62c0` | `wave3-app-BuZOe9fO.js` | 1049882 | `90521beda2b9…` |
| 候选 `bf0881f` | `wave3-app-Dy9WXb_D.js` | 1052842 | `e41d3c720b0a…` |

与源报告 §D1a/§D1b 记录的入口名、字节数、sha256 前缀**完全一致**（复现成功）；本 lane 仍**不部署**，线上同源判定留给合入后第 6 步。

（seg2 检查点；以下为终稿。）

## seg3 · 合入顺序、冲突处理与合入后第 6 步复验清单（终稿）

### 3.1 预演结论（全部为实测）

| 门 | 结果 |
|---|---|
| rebase 等价（源 5 提交 → `main 17d62c0` 之上） | 已在前序段完成并复核：源码/测试/证据面零漂移，仅多本预备报告 |
| `merge-tree --write-tree main(17d62c0) × 候选(bf0881f)` | **rc=0，冲突 0**；结果树 `f828bccdd18db86df830c5ccca31b34ef25accab` **= 候选树本身** |
| `merge-tree --write-tree main(17d62c0) × 源(793f297)` | **rc=0，冲突 0**；结果树 `ad575c7f838bb3b99c292783bd23e2018dd4d15a` **= 源树** |
| 冲突标记扫描（结果树 `git grep '^<<<<<<<|^>>>>>>>'`） | 0 命中 |
| 双侧 typecheck | main rc=0 / 候选 rc=0（各 0 诊断） |
| 双侧全量 | main 625/624/0/1 vs 候选 630/629/0/1；失败集 ∅=∅；skip 同名同 1；`only_main=∅` |
| 定向/专项（候选） | probe 17/17、backtest 13/13、oracle 67/67 |
| 构建入口 | main `BuZOe9fO`(90521bed…) / 候选 `Dy9WXb_D`(e41d3c72…)，与源报告逐字一致 |

**合入后 main 的树应为 `f828bccd…`**（即候选树）；若实际不符，立即停手回滚（§3.5）。

### 3.2 合入顺序（建议，P1 先合）

1. **P1 残项 r2 先合（零冲突）**
   ```bash
   git fetch https://github.com/stickland1101/one-agent.git main merge/oa-p1r-mergeprep-20261206
   git switch -c merge-run main            # 不直接改 main 工作区
   git merge --no-ff FETCH_HEAD -m "merge(oa-p1r): P1 残项 r2 (D2 subagent usage wiring; OA-P1-RESIDUAL-R2-PARTIAL)"
   git rev-parse HEAD^{tree}                # 必须 == f828bccd…（候选树）
   ```
   - 若组织要求线性历史：对 8 个提交 `git rebase main` 后再合，**但 hash 全变**，§3.4 第 2–5 项必须整轮重跑后重新留证。
   - 禁 `--squash`（会丢重放等价性与证据文件的提交边界，除非同步重跑 §3.4）。
2. **`merge/oa-stopretry-mergeprep-20261206` 后合**：必先 `git rebase main`（其旧基 `274d9e0`，否则朴素三方必冲突于 `src/app/wave3-app.tsx`）。rebase 后与 P1 的改动 hunk **不相交**（`--merge-base=main` 双向预演 rc=0，结果树同为 `247f5b2c…`），仅两处**相邻插入点**（候选插在 424 后 / stopretry 插在 423 后；候选 817 / stopretry 814）需并存保留。
3. **其余在飞分支**（`merge/oa-p1-mergeprep-20261205`、`merge/oa-p2-mergeprep-20261205`、`verify/oa-p1-postmerge-20261205`）与 P1 改动集**无文件交集**，顺序任意。
4. 合入前若 `main` 已前进：以新 main 重跑 `git merge-tree --write-tree <new-main> bf0881f`；**本报告结论只对 `17d62c0` 有效**。

### 3.3 冲突处理口径（若出现）

| 冲突文件 | 事实 | 处置 |
|---|---|---|
| `src/app/wave3-app.tsx` | 唯一潜在冲突面（与 stopretry 分支）；P1 侧 7 个 hunk（`+41,6 / +128,7 / +164,4 / +223,23 / +329,2 / +467,1 / +861,15`），stopretry 侧多为独立插入点 | **禁整文件 ours/theirs、禁 `-X ours|theirs` 静默**；按 hunk 并存保留，保留 P1 的 `__piSubUsageSinkAttached` / `legacy-sub-` / `__piSubRuntime` 接线与 stopretry 的 retry/stop 逻辑 |
| `src/providers/subagentUsage.ts`、`tests/providers_subagent_usage.test.ts` | 与现有在飞分支无交集 | 若被他人改动：以 P1 版本为基线，逐个 hunk 语义合并，保留双方新增用例 |
| `public/assets/index-9ef2b59f40.js`、`reports/**` | 纯新增 | 不参与冲突；`public/assets` 下构建产物**不入库**（本预备提交只含报告与证据） |

冲突解决后**必须**：`npm ci` → `typecheck:app` rc=0 → 全量套件（期望 630/629/0/1）→ `build:wave3` 入口仍为 `Dy9WXb_D`；任一项不符即回滚。

### 3.4 合入后第 6 步复验清单（发布门；本 lane 未执行，禁部署）

1. **远端回读**：`git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/main` → 新头 = 合入提交；`git rev-parse <新头>^{tree}` = `f828bccd…`。
2. **类型**：合入后的 main 工作树 `npm ci && npm run typecheck:app` → rc=0、0 诊断。
3. **全量**：`OUT=<隔离目录> bash tests/run_oa_wave3_full_suite.sh` → 期望 **630 / 629 / 0 / 1**；失败集必须 ∅；skip 必须仍是同名 1 项（`A4 R-c … [BLOCKED-CODEKNIFE]`）；新增 5 例在列。
4. **定向**：`node scripts/probe_pi_retry_taxonomy.mjs` = 17/17；`python3 tests/subagent_usage_rec_backtest.py` = 13/13；`python3 tests/session_entries_v49_backtest.py --js …/index-9ef2b59f40.js --baseline-js tests/fixtures/legacy-index/index-96f833cf00.js` = 67/67。
5. **构建同源**：`npm run build:wave3` → 入口 **`wave3-app-Dy9WXb_D.js`**（1,052,842 B，sha256 `e41d3c72…`）逐字节一致；不一致先查 lock/Node 版本再谈部署。
6. **线上与活体（D1b + D2b）**：部署后回读线上首页/入口 → 入口切为 `wave3-app-Dy9WXb_D.js`；bundle 计数 `__piSubUsageSinkAttached` / `legacy-sub-` / `__piSubRuntime` = **1 / 2 / 1**；再用真实子代理委派比对 `subagent:<id>:<seq>` 与父会话成本增量，回填源报告 D1b/D2b 的 BLOCKED。**需部署授权与 vault/用户 key 解锁，本 lane 明确不做。**

### 3.5 回滚点

| 点 | 值 |
|---|---|
| main（基线，未被本 lane 写入） | `17d62c0b5038733ca23ccd5762e3887ba01f2042`，树 `b3e5ff30427ea4c553c39f01a44f364d156e8dc7` |
| 候选尖（预演对象） | `bf0881fb1b9c68cff43b07c1128f2314892cd8dd`，树 `f828bccd…` |
| 源尖 | `793f2975ed47c963be0c5128f0c4df1e04866c28`，树 `ad575c7f…` |
| 合入后回滚 | `git revert -m 1 <merge-commit>`（保历史）或 `git reset --hard 17d62c0b50…`（仅未部署时）；预演分支删除对 main 零影响 |

### 3.6 结论

| 项 | 判定 | 依据 |
|---|---|---|
| rebase 到当前 main | **DONE** | 零漂移等价（见 seg1） |
| merge-tree 预演 | **DONE** | rc=0、0 冲突、结果树 = 候选树 `f828bccd…` |
| 冲突面登记 | **DONE** | 仅 `wave3-app.tsx`（stopretry 旧基所致）+ 相邻插入点处理口径 |
| 双侧 typecheck | **PASS** | 0/0 |
| 双侧全量对账 | **PASS** | 625/624/0/1 vs 630/629/0/1；失败集 ∅、skip 同名同 1、`only_main=∅` |
| 定向/专项 | **PASS** | 17/17、13/13、67/67 |
| 合入顺序与第 6 步清单 | **DONE** | §3.2 / §3.4 |
| D1b 线上同源、D2b 活体委派 | **携带 BLOCKED** | 需合入 + 部署 + vault/用户 key；本 lane 分支-only、不部署，不冒充 DONE |

- 本 lane 只推 `merge/oa-p1r-mergeprep-20261206`；**未写 main**（`main` 仍 `17d62c0b50…`）、**未部署**、未本地打包任何 Docker 镜像（构建仅走本租约内 `npm run build:wave3`）。
- 落点：后端 `colab-e`，hostname `02bdabdae80c`（迁移前 `359b25a3661b`）；控制面 `hcss-ecs-47d5`。
- 终判：**OA-P1R-MERGEPREP-DONE**
