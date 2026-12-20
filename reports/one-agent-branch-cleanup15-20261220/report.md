# one-agent 分支清理 15（2026-12-20）

- 分支：`fix/oa-cleanup15-20261220`
- marker：`OA-CLEANUP15-DONE`
- repo：`one-agent`
- 隔离目录：`/work/oa-cleanup15-1403/one-agent-iso`（唯一后缀 `1403`，独立 clone）；会话临时目录 `/tmp`
- 基线：`main=3a8c24422b27be5cdafda9020de4a05da7d85845`，`beta=d5142940ca7e96f2ff5777843e872e4e8e5984c6`（`main` 不是 `beta` 祖先，`beta` 包含最新合并）
- lane_notify：Gate0 通过后发 `start`；本报告推送并自核 head 后发 `done`。

## 1. Gate0

```console
$ hostname
ee8bfec42f3f
$ ls -d /work/one-agent
/work/one-agent
$ cd /work/one-agent && git remote -v
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (fetch)
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (push)
$ git config --get-regexp insteadOf
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
$ df -h /work
overlay         108G  2.0G  106G   2% /
```

判定：宿主租约工作区正常、磁盘可用 106G（≥20G）。`ee8bfec42f3f` 为 12 位 hex，不单独作为沙箱证明；上述正面条件同时满足。**PASS**。

隔离 clone：
```console
$ mkdir -p /work/oa-cleanup15-1403 && cd /work/oa-cleanup15-1403 && git clone https://github.com/stickland1101/one-agent.git one-agent-iso
```
（通过 broker `insteadOf` 自动转写，不走匿名直连）。

## 2. 全量分支清单与祖先判定

`git ls-remote --heads origin` 全列 **19** 支（不含 `HEAD`）。逐支执行 `git merge-base --is-ancestor <tip> origin/main|origin/beta`：

| 分支 | tip（12） | main 祖先 | beta 祖先 | 本轮处置 |
|---|---|---|---|---|
| `main` | `3a8c24422b27` | yes | yes | 保护：默认分支 |
| `beta` | `d5142940ca7e` | no | yes | 保护：集成目标 |
| `fix/merge-oa-batch-bi-20261220` | `8bb9f1d76a0b` | no | no | 保留：在飞/待合 beta |
| `fix/merge-oa-batch-bj-20261220` | `8eef2d1ccbb2` | no | no | 保留：在飞/待合 beta |
| `fix/oa-cleanup14-20261220` | `c5ddc18aa3b1` | no | no | 保留：上一轮清理报告支，待合 beta |
| `fix/one-agent-assets-stale-cleanup-20261219` | `885c37250150` | no | no | 保留：孤儿/不明，不盲删 |
| `fix/one-agent-bundle-backfill-20261215` | `798d61653b1e` | no | no | 保留：孤儿/不明 |
| `fix/one-agent-bundle-stale-audit-20261218` | `2bc22a5c4556` | no | no | 保留：孤儿/不明 |
| `fix/one-agent-eval-nowrite-20261215` | `26d103981c62` | no | no | 保留：孤儿/不明 |
| `fix/one-agent-integration-20261215` | `08b57acc83ea` | no | no | 保留：孤儿/不明 |
| `fix/one-agent-integration2-20261215` | `06e08ae80188` | no | no | 保留：孤儿/不明 |
| `fix/one-agent-integration3-20261215` | `f08231ff7fc7` | no | no | 保留：孤儿/不明 |
| `fix/one-agent-narrow-20261215` | `cda0c4e8f510` | no | no | 保留：孤儿/不明 |
| `fix/one-agent-pi-ai-browser-20261215` | `892878b700e3` | no | no | 保留：孤儿/不明 |
| `fix/one-agent-stale-bundle-cleanup-20261215` | `c56592c3f520` | no | no | 保留：孤儿/不明 |
| `fix/one-agent-wave3-entry-20261215` | `f5684726bbeb` | no | no | 保留：孤儿/不明 |
| `investigate/one-agent-beta-ready-20261215` | `2c4f93869f1d` | no | yes | 保护：调查/报告支（beta 祖先） |
| `investigate/one-agent-beta-ready-22a7974-20261215` | `2e71e54bf07d` | no | yes | 保护：调查/报告支（beta 祖先） |
| `report/oa-beta-ready-20261214` | `fa511754e76d` | no | yes | 保护：报告支（beta 祖先） |

`live` 分支当前不存在。

## 3. 删除尝试与结果

经遍历判定：本轮无“已合 beta 且非保护”的候选可删（上一轮 cleanup14 已清理过已合支）。
`investigate/*` 及 `report/oa-beta-ready-20261214` 虽为 beta 祖先，但属于受保护的调查/报告支，不执行删除。
故本轮删除操作为 0 支，无需执行 `git push origin --delete`。
`ls-remote` 复核远程分支清单总数保持不变（19 支头）。

## 4. 保护清单（永不删）

- `main`、`beta`
- `live`（当前不存在）
- 在飞/正在 merge：`fix/merge-oa-batch-bi-20261220`、`fix/merge-oa-batch-bj-20261220`、`fix/oa-cleanup14-20261220`
- 受保护报告/调查支：`investigate/one-agent-beta-ready-20261215`、`investigate/one-agent-beta-ready-22a7974-20261215`、`report/oa-beta-ready-20261214`

## 5. 孤儿/不明清单（不盲删）

以下 11 支 fix 孤儿分支非 main/beta 祖先，暂不盲删：
`fix/one-agent-assets-stale-cleanup-20261219`、`fix/one-agent-bundle-backfill-20261215`、`fix/one-agent-bundle-stale-audit-20261218`、`fix/one-agent-eval-nowrite-20261215`、`fix/one-agent-integration-20261215`、`fix/one-agent-integration2-20261215`、`fix/one-agent-integration3-20261215`、`fix/one-agent-narrow-20261215`、`fix/one-agent-pi-ai-browser-20261215`、`fix/one-agent-stale-bundle-cleanup-20261215`、`fix/one-agent-wave3-entry-20261215`

## 6. 新问题

无。

## 7. 冒烟

纯分支清理与清单报告，无代码修改，无关键路径 CLI 可执行。

## 8. 结算

- 已删除：0 支（无新增已合可删支）。
- 保护与在飞支均完好。
- 本报告已写入 `reports/one-agent-branch-cleanup15-20261220/report.md` 并提交至 `fix/oa-cleanup15-20261220`。

`OA-CLEANUP15-DONE`
