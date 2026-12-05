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

（seg0-relay 检查点；seg1–终稿补齐。）
