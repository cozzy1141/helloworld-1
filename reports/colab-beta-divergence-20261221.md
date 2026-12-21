# Colab main/beta 分叉核查（2026-12-21）

- Lane：`fix/colab-beta-divergence-20261221`
- Marker：`COLAB-BETA-DIVERGENCE-DONE`
- Repo：`colab-lab`
- 隔离目录：`/work/colab-div1133`（唯一后缀 `1133`）
- 会话临时：`/tmp/lane-1133-colab-beta-divergence/`
- 性质：**纯调查报告支**。未改代码，未合并 `main`/`beta`，未部署。**无冒烟**（见 §5）。
- 凭据：capability broker；凭据不进日志/报告。

## 0. Gate0

| 条件 | 实际值 | 结论 |
| --- | --- | --- |
| 租约宿主 | `/work` 存在 | 通过 |
| 目标仓 | `/work/colab-lab` 为 git 仓 | 通过 |
| remote 指向 | `url.*.insteadof` 将 `https://github.com/` 改写到 `code.stickland.top` capability broker | 通过 |
| 磁盘 | `/work` 可用约 104G | 通过（≥20G） |
| 隔离 | 独立 clone `/work/colab-div1133`，未用共享 checkout | 通过 |
| 主机名 | `f84246b3e59b`（12 位 hex） | **不单独**作为沙箱证据 |

Clone 为普通全量 clone；未使用 `--no-filter`、`--unshallow`、`--find-object` 或批量 blob 取回。

## 1. 分支头与祖先关系

`git ls-remote` 与本地对象一致：

| 分支 | ls-remote / 本地 head |
| --- | --- |
| `main` | `d1fe1e090bff83540d22a0e8b74f3a7de00e20c5` |
| `beta` | `ea42bfb2bcb95c2d3b6ed82a9f2643299b587479` |

- merge-base：`1d2dd155d91a8ab73a9d7883bd2e8268afb384cb`（`docs(reports): merge-colab-batch-ci-20261220`）
- `git rev-list --left-right --count main...beta` = **`1 11`**（main 独有 1，beta 独有 11）
- `git cherry main beta`：10 个非 merge 的 beta 独有提交均为 `+`（无 patch 等价项已在 main）
- `git diff merge-base..main --stat`：**空**。即 `main` 的树与 merge-base 完全相同。
- `git merge-tree --write-tree main beta`：rc=0，无冲突；结果树 `ba4fbf1b...` **等于 beta 的树**。

结论：`main` 在内容上是 `beta` 的子集；`beta` 不是 `main` 的祖先，但 `beta` 的树包含 `main` 的全部内容。反向（`main` → `beta`）没有独有内容可合。

## 2. main 独有提交（1 个）

| sha | 日期 | 内容 | 价值/判定 |
| --- | --- | --- | --- |
| `d1fe1e0` | 2026-12-20 | `Merge pull request #15 from stickland1101/beta`；父为 `3442365`、`1d2dd15`，两父都已是 beta 祖先 | 纯 merge 结构，树等于 `1d2dd15`，无独有内容；**已部署（main head）**，但不需要再合回 beta |

## 3. beta 独有提交（11 个，按时间正序）

“已部署”按 keeper 现状 `colab 线上=d1fe1e0` 判定：以下均不是 `d1fe1e0` 的祖先，故 git 层均为**未部署**（本 lane 不独立验证线上状态；文档类无运行时部署语义）。

| # | sha | 日期 | 内容/文件 | 价值 | 已部署？ | 建议 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `d61a917` | 12-20 | docs：merge-cf 报告（5+/5-） | 仅合并批存档 | 否 | 整提随带；选择性合并可**作废** |
| 2 | `8ddc2e9` | 12-20 | docs：merge-cj 报告（+166） | 仅合并批存档 | 否 | 整提随带；选择性合并可**作废** |
| 3 | `265d7dd` | 12-20 | docs：merge-ck 报告（+199） | 仅合并批存档 | 否 | 整提随带；选择性合并可**作废** |
| 4 | `418b1f4` | 12-20 | merge `cg` → `cl`；树变更只有 cf 报告，且与 `d61a917` 内容相同 | 结构提交，无独立代码 | 否 | **可跳过**（cherry-pick 勿取 merge） |
| 5 | `bbf7189` | 12-20 | docs+脚本：verify4（467 行），记录 #4 首台放行与 attempt 计数不一致 | 修复 `dca0d5a` 的证据 | 否 | 可选；建议与代码系列一起保留 |
| 6 | `dca0d5a` | 12-20 | fix：successor push 失败累计 attempts/退避；含测试与报告 | **高**（防每 tick 烧 starts 预算） | 否 | **保留，cherry-pick 第 1 个** |
| 7 | `65cfcf5` | 12-21 | fix：controller 传 lease/state 路径；0→1 不被 pending successor 挡住；含测试 | **高**（看门狗盯错文件、全 lost 首个补台） | 否 | **保留，cherry-pick 第 2 个** |
| 8 | `b8ff14e` | 12-21 | fix：0→1 例外下仍尊重 push 失败退避；含 verify6 脚本 | **高**，但依赖 `65cfcf5` | 否 | **保留，cherry-pick 第 3 个** |
| 9 | `40e5d39` | 12-21 | docs：verify6 报告（+97） | verify6 证据 | 否 | 可选；选择性合并可**作废** |
| 10 | `bc8b83b` | 12-21 | fix：跨账号动态 slot 端口去重；含 58 行测试 | **高**（两个账号 slot≥5 会撞端口） | 否 | **保留，cherry-pick 第 4 个**（独立） |
| 11 | `ea42bfb` | 12-21 | docs+脚本：verify7 报告（395 行），含 relay 对账 | verify7 证据 | 否 | 可选；选择性合并可**作废** |

## 4. 定版建议（交主会话决定）

1. **整提（首选）**：`beta` → `main` 的 git 层面为 **GO**。`merge-tree` 干净且结果树等于 `beta` 树；`main` 无独有内容会丢失。部署另议，本 lane 不部署。
2. **Cherry-pick（备选）**：只取 4 个代码修复，顺序 `dca0d5a` → `65cfcf5` → `b8ff14e` → `bc8b83b`。已在临时分支从 `main` 演练：4 个依序全部 CLEAN；单独 cherry-pick `b8ff14e` 会冲突（依赖 `65cfcf5`）。`bc8b83b` 可独立。
3. **作废/跳过**：合并批文档 `d61a917`/`8ddc2e9`/`265d7dd` 与 merge 提交 `418b1f4`（仅存档/结构）。verify4/6/7 报告是证据，若只取运行时代码可不带。
4. **main → beta**：无内容可合，不建议为“对齐”再造 merge。
5. 本 lane **不**合 `main`、不推 `beta`；以上仅定版清单。

## 5. 无冒烟声明

本 lane 未修改任何模块，因此**未跑启动/关键路径/接口冒烟**，也未跑单元测试。仅执行只读 git 核查，以及在隔离 clone 的临时分支做 cherry-pick 演练（未推送，演练后已清理）。不得把本报告当作冒烟 PASS。

## 6. 新问题

- `b8ff14e` 不能单独 cherry-pick，必须与 `65cfcf5` 同批；主会话若做“只合小项”需按序取。
- `main` 独有提交 `d1fe1e0` 是无内容差异的 merge，`main` 无法 fast-forward 到 `beta`；整提必须产生 merge 提交。
- 4 个 Kaggle 代码修复（`dca0d5a`/`65cfcf5`/`b8ff14e`/`bc8b83b`）只在 `beta`，未部署；`beta` 继续前进会扩大与线上 `d1fe1e0` 的差距。

## 7. 自核

- 报告支：`fix/colab-beta-divergence-20261221`
- 基线：`origin/main` = `d1fe1e0`
- 未改 `main`/`beta`，未部署，未删任何分支。
