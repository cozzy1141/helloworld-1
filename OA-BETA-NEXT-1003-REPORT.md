# OA-BETA-NEXT-1003 发车判定材料

- Marker: `OA-BETA-NEXT-1003-DONE`
- 任务支: `fix/oa-beta-next-1003-20261223`
- 基线: beta `39a3e0c` / main `2912d8f`
- 判定: **无积压**（beta 已整提进 main；下一班不发车）
- 冻结 SHA: beta `39a3e0cf633689081a9a3b69c4f5449ac3e32f07`，main `2912d8f44c42523d9e9037f90197729e980a1b69`
- 回滚点: `88aca4d`（main 合并 #65 前的第一父提交）

## Gate0

- 执行主机 `be8bf8af1c89`（executor 容器），`/work` 存在；控制面主机为 `hcss-ecs-47d5`（经 workspace MCP 读取，不在其上执行）。
- `df -h /work` → `overlay 108G 1.7G 107G 2% /`，可用 107G，远大于 20G。
- 结论：未触发 BLOCKED 条件。

## 方法与证据

隔离目录 `/tmp/lane-1003-3e082b`；沿用已注入的 `insteadOf`（github.com → `code.stickland.top`）与 `credential.helper`；只做单分支显式 refspec 的 `--filter=tree:0` fetch。未使用 `--no-filter`、`--unshallow`、`--find-object`。对象存在性只用本地对象集合核对，不对缺失对象做懒取回。

关键命令与原文（完整日志 `evidence-1003.txt`）：

```
$ git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/oa-beta-promote-0933-20261223
39a3e0cf633689081a9a3b69c4f5449ac3e32f07	refs/heads/beta
da23a08f9e953eebfc52bade766b4ac3bc780241	refs/heads/fix/oa-beta-promote-0933-20261223
2912d8f44c42523d9e9037f90197729e980a1b69	refs/heads/main
$ git rev-list --count origin/main..origin/beta
0
$ git rev-list --count origin/beta..origin/main
1
$ git merge-base --is-ancestor origin/beta origin/main; echo rc=$?
rc=0
$ git merge-base --is-ancestor origin/fix/oa-beta-promote-0933-20261223 origin/main; echo rc=$?
rc=1
$ git rev-list --count origin/main..origin/fix/oa-beta-promote-0933-20261223
1
$ git log --first-parent -2 --oneline origin/main
2912d8f Merge pull request #65 from stickland1101/beta
88aca4d Merge pull request #64 from stickland1101/beta
```

## beta 相对 main 的独有提交与最老未提年龄

- `origin/main..origin/beta` 独有提交数：**0**。
- `origin/beta..origin/main`：**1**（仅 `2912d8f Merge pull request #65 from stickland1101/beta`）。
- beta 是 main 的祖先：YES（rc=0）。
- beta 树与 main 树相同：`beta_tree=4e71e8d1722fff771037e1bd51870c64659a997d`，`main_tree=4e71e8d1722fff771037e1bd51870c64659a997d`。
- 最老未提提交年龄：**N/A**（没有未提提交，不存在最老项）。
- 时间戳：beta `39a3e0c` = 2026-12-23 01:01:12 +0000；main `2912d8f` = 2026-12-23 09:24:32 +0800。

## 8224 材料支 da23a08

- `da23a08` 的 parent 是 `2912d8f`（当前 main 头），其唯一独有提交为：
  `da23a08 docs(oa-beta-promote-0933): record beta no-op finalization material [OA-BETA-PROMOTE-0933-DONE]`
- 相对 main 独有提交数：**1**；`merge-base --is-ancestor da23a08 origin/main` → **rc=1（未合入）**。
- `da23a08_tree=2d20ab532cfedfdc87aca36fa476a323ef6dd483`，与 main 树 `4e71e8d...` 不同，说明该 docs 提交确实带内容变更，不是空提交。
- **判定（分两面，避免 UNKNOWN 当 PASS）**：
  - 代码/功能面载荷：**已全入 main**。理由：该支唯一 parent 就是 main 头，除追加的 1 个 docs 提交外没有更早的独有代码提交。
  - 材料 docs 提交本身：**未入 main**。若“8224 载荷”包含这份材料文档，则答案是“未全入 main”。
- 该支已结算、只作材料；本任务不合并它，也不删除远端支。

## 已合未删支清单

口径：远端仍存在、支头是 main 祖先（因此必然已合）。共 57 个远端 heads，其中 8 个满足（含 main/beta 自身）：

| 支 | 支头 | 备注 |
|---|---|---|
| `beta` | `39a3e0c` | 长期集成分支，保留 |
| `fix/oa-beta-9eb7-train-20261223` | `027016a` | 已合，可清理 |
| `fix/oa-beta-promote-verify-20261223` | `955674d` | 已合，可清理 |
| `fix/oa-verify52-20261222` | `c47b280` | 已合，可清理 |
| `fix/oa-verify53-20261223` | `da6d45f` | 已合，可清理 |
| `investigate/one-agent-beta-ready-20261215` | `2c4f938` | 已合，按保留策略处理 |
| `report/oa-beta-ready-20261214` | `fa51175` | 已合，按保留策略处理 |
| `main` | `2912d8f` | 主支，不删 |

排除 main/beta 后为 **6 个已合未删支**。未列入者只表示“不是 main 祖先”，不推断其是否 squash 合并。

## 下一班发车判定

- **无积压 → 作废（不发车）**：不需要整提，也没有可 cherry-pick 的 beta 独有提交。
- 冻结：`beta=39a3e0c`、`main=2912d8f`。
- 回滚点：`88aca4d`（main 的上一第一父提交）。
- 若未来出现新 beta 载荷：因 beta 当前是 main 祖先，优先“整提”而非 cherry-pick；本班不合并 beta、不合并 main、不部署。

## 冒烟节（纯核查）

本任务不改代码，且在 tree:0 隔离克隆中没有工作树；因此**不跑构建/页面**，也不拿 unit 充数。实际冒烟只覆盖 git 图与远端状态，命令及 rc 如下：

1. `git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/oa-beta-promote-0933-20261223` → **rc=0**；输出见上（三支分别为 39a3e0c / 2912d8f / da23a08）。
2. `git rev-list --count origin/main..origin/beta` → **rc=0**，输出 `0`。
3. `git merge-base --is-ancestor origin/beta origin/main` → **rc=0**。
4. `git rev-list --count origin/main..origin/fix/oa-beta-promote-0933-20261223` → **rc=0**，输出 `1`。
5. `git merge-base --is-ancestor origin/fix/oa-beta-promote-0933-20261223 origin/main` → **rc=1**（未合入）。
6. `git cat-file -p origin/beta|main` 取 tree → 两者均为 `4e71e8d...`（rc=0）。

## 登记面清单

| 面 | 结论 | 理由 |
|---|---|---|
| registry | 无 | 未改依赖、模型、工具或能力注册表；只读 git 图并追加文档。 |
| env | 无 | 未改环境变量、密钥或 wrangler 配置；只用既有 insteadOf/credential.helper。 |
| 双写面 | 无 | 未改任何数据写入/双写路径，未部署。 |
| 冲突面 | 无 | 未向 main/beta 合并；任务支基于 beta 且只加文档，无代码冲突面。 |
| schema | 无 | 未改 `schema.sql` 或迁移。 |

## 新问题

- 无阻塞性新问题。
- 非阻塞观察：6 个已合未删支待清理；`da23a08` 材料支仍未合 main（已结算，按材料处理）。
- 过程说明：本会话发生租约迁移，旧隔离克隆不可达；已在 `/tmp/lane-1003-3e082b` 重建并复跑上述检查，两次结论一致（beta 独有 0、da23a08 未合、已合未删 6）。
