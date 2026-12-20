# Bridge merge lane DB 结算（DA / CZ 批次核验 -> beta）【checkpoint】

- Lane：`fix/merge-bridge-batch-db-20261220`；Marker：`MERGE-BRIDGE-DB-DONE`
- 任务：ls-remote 核 `fix/merge-bridge-batch-da-20261220`（6908 结算）与 `fix/merge-bridge-batch-cz-20261220`（6903 结算）头/祖先，干净则合入 beta 只 push 一次；本报告推本分支。
- 隔离目录：`/tmp/merge-bridge-db-npTW7Zj0/repo`（`mktemp -d` 唯一后缀）
- 会话临时目录：`/tmp/merge-bridge-db-npTW7Zj0/tmp`（`TMPDIR` 已 export；Go cache 在隔离目录内）
- 远端：`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（既有 insteadOf broker rewrite；未匿名直连、未输出凭据）
- 日期：2026-12-20（UTC）

## 1. Gate0

| 项 | 证据 | 判定 |
|---|---|---|
| 落点 | `hostname`=`fd934cdd00af`（非控制面主机 `hcss-ecs-47d5`） | PASS |
| `/work` | `/work` 存在（`drwxr-xr-x root root`），工作目录 `/work/bridge` | PASS |
| 磁盘 | `df -h /work`：overlay 108G，可用 107G（>=20G） | PASS |
| insteadOf | `git config --get-regexp 'url\..*insteadOf'`：github/cnb 的 https 与 ssh -> `code.stickland.top` broker | PASS |

Gate0 PASS；无 BLOCKED。

## 2. 合前核验（ls-remote 快照）

| 源支 | 远端头 | 与 beta 关系 | 独有提交/内容 | 结算冒烟节 | 结论 |
|---|---|---|---|---|---|
| `fix/merge-bridge-batch-da-20261220`（6908 结算） | `776ce0750035fddd703834b7868d1dc5d8e011d0` | 已是 beta 祖先（`merge-base` = 源头；`beta..src` 为空） | 0（已全部在 beta） | `reports/merge-bridge-batch-da-20261220.md` §5 真进程冒烟（`bridge relay`+`bridge serve`，`SMOKE_SCRIPT_RC=0`） | **no-op（已合入）** |
| `fix/merge-bridge-batch-cz-20261220`（6903 结算） | `cf1341c0ad56e5c0d528781a61d7edd17d5163ab` | 非祖先，领先 beta 1 个提交 | 1：`docs(report): settle MERGE-BRIDGE-CZ-DONE`；仅 `reports/merge-bridge-batch-cz-20261220.md`（+92） | 报告 §4 真构建/关键包/真 CLI（transcript dry-run+apply rc=0，含脱敏结果原文） | **合入（仅报告）** |

beta 基线：`98c33fe38c5e25f095914ad45fd54d9344fc2d67`。

敏感配置核查：`6752 cleanup19` 的 `.pi/mcp.json` **不在** da/cz 任一分支树中（`git ls-tree -r` 无 `.pi/mcp.json`），本批未合入任何敏感配置。

## 3. 合入

```text
$ git merge --no-edit origin/fix/merge-bridge-batch-da-20261220
Already up to date.
MERGE_DA_RC=0
$ git merge --no-edit origin/fix/merge-bridge-batch-cz-20261220
Updating 98c33fe..cf1341c
Fast-forward
 reports/merge-bridge-batch-cz-20261220.md | 92 ++++++++++++++++++++++++++++++++
MERGE_CZ_RC=0
```

合后本地 beta 头：`cf1341c0ad56e5c0d528781a61d7edd17d5163ab`。

## 4. 冒烟

进行中（checkpoint 先推）。真构建 `go build ./cmd/bridge` + `go test ./cmd/bridge` + 真 CLI 启动/调用，完成后本节回填模块、确切命令与结果原文（脱敏 rc）。

## 5. push 与源支删除

待冒烟通过后 beta 只 push 一次；源支删除尝试结果随后回填。

## 6. 新问题

待定。

`MERGE-BRIDGE-DB-DONE`（checkpoint，最终节待回填）
