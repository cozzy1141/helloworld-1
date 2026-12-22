# one-agent 已合未删分支清理 16b（2026-12-20）

- 分支：`fix/oa-cleanup16b-20261220`
- marker：`OA-CLEANUP16B-DONE`
- repo：`one-agent`
- 隔离目录：`/work/one-agent-cleanup16b-546f42e8`（唯一后缀 `546f42e8`，独立 clone）；会话临时目录 `/tmp/lane-fix-oa-cleanup16b-20261220`
- 基线：`main=3a8c24422b27be5cdafda9020de4a05da7d85845`，`beta=aac1f581aca86236beea210649668d99b3fd14ee`（`main` 是 `beta` 祖先，`beta` 领先 157 个提交）
- lane_notify：Gate0 通过后发 `start`（seq 1）；本报告推送并自核 head 后发 `done`。

## 1. Gate0

```console
$ hostname
0586ce26a374
$ ls -d /work/one-agent && cd /work/one-agent && git rev-parse --is-inside-work-tree
/work/one-agent
true
$ git remote -v
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (fetch)
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (push)
$ git config --get-regexp insteadOf
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
$ df -h /work
overlay         108G  6.5G  102G   7% /
```

判定：宿主不是控制面 `hcss-ecs-47d5`；`/work` 存在且是租约宿主工作区，`/work/one-agent` 是 git checkout，remote 经 `insteadOf` 指向 `code.stickland.top` broker，可用 102G（≥20G）。`0586ce26a374` 只是 12 位 hex，**不单独**作为沙箱证明；以上正面条件同时满足。**PASS**。

隔离 clone（broker 通路，未匿名克隆私仓、未直连 github）：

```console
$ git clone https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git /work/one-agent-cleanup16b-546f42e8
rc=0
```

## 2. 全量分支清单与祖先判定

开局 `git ls-remote --heads origin` 全列 **21** 支（`origin/HEAD` 为符号引用指向 `main`，不计）。逐支 `git merge-base --is-ancestor <tip> origin/main|origin/beta`，`ahead` = `git rev-list --count origin/beta..<tip>`：

| 分支 | tip（12） | main 祖先 | beta 祖先 | ahead beta | 本轮处置 |
|---|---|---:|---:|---:|---|
| `main` | `3a8c24422b27` | yes | yes | 0 | 保护：默认分支/发布基线 |
| `beta` | `aac1f581aca8` | no | yes | 0 | 保护：集成目标 |
| `fix/merge-oa-batch-bi-20261220` | `8bb9f1d76a0b` | no | no | 1 | 保留：在飞/未合 beta，有独有提交 |
| `fix/merge-oa-batch-bj-20261220` | `8eef2d1ccbb2` | no | yes | 0 | **删除（已执行，rc=0）** |
| `fix/merge-oa-batch-bo-20261220` | `aac1f581aca8` | no | yes | 0 | **删除（已执行，rc=0）**；与 `beta` 同头 |
| `fix/oa-cleanup14-20261220` | `c5ddc18aa3b1` | no | yes | 0 | **删除（已执行，rc=0）** |
| `fix/oa-cleanup15-20261220` | `300595b33929` | no | yes | 0 | **删除（已执行，rc=0）** |
| `fix/one-agent-assets-stale-cleanup-20261219` | `885c37250150` | no | no | 2 | 保留：独有不明，列清单 |
| `fix/one-agent-bundle-backfill-20261215` | `798d61653b1e` | no | no | 2 | 保留：独有不明 |
| `fix/one-agent-bundle-stale-audit-20261218` | `2bc22a5c4556` | no | no | 2 | 保留：独有不明 |
| `fix/one-agent-eval-nowrite-20261215` | `26d103981c62` | no | no | 8 | 保留：独有不明 |
| `fix/one-agent-integration-20261215` | `08b57acc83ea` | no | no | 4 | 保留：独有不明 |
| `fix/one-agent-integration2-20261215` | `06e08ae80188` | no | no | 7 | 保留：独有不明 |
| `fix/one-agent-integration3-20261215` | `f08231ff7fc7` | no | no | 9 | 保留：独有不明 |
| `fix/one-agent-narrow-20261215` | `cda0c4e8f510` | no | no | 1 | 保留：独有不明 |
| `fix/one-agent-pi-ai-browser-20261215` | `892878b700e3` | no | no | 1 | 保留：独有不明 |
| `fix/one-agent-stale-bundle-cleanup-20261215` | `c56592c3f520` | no | no | 5 | 保留：独有不明 |
| `fix/one-agent-wave3-entry-20261215` | `f5684726bbeb` | no | no | 1 | 保留：独有不明 |
| `investigate/one-agent-beta-ready-20261215` | `2c4f93869f1d` | no | yes | 0 | 保护：供 PR/报告；历史 403 不重试 |
| `investigate/one-agent-beta-ready-22a7974-20261215` | `2e71e54bf07d` | no | yes | 0 | 保护：供 PR/报告；历史 403 不重试 |
| `report/oa-beta-ready-20261214` | `fa511754e76d` | no | yes | 0 | 保护：供 PR/报告；历史 403 不重试 |

`backup*`、`live*` 分支当前均不存在；`main` 未被推送或移动。

## 3. 删除证据与复核

只删除「已证 `main`/`beta` 祖先」且「非保护（main/beta/备份/live/在飞/供 PR）」的支；4 支一批，一次推送。删除前 `ls-remote` 复核各 tip 与判定一致，并用 `--force-with-lease` 防核后被更新。

首次尝试遇 broker 瞬时 HTTP 520（未删除任何 ref，随后 `ls-remote` 仍为 21 支、4 支 tip 未变），短重试一次：

```console
$ git push origin \
    --force-with-lease=refs/heads/fix/merge-oa-batch-bj-20261220:8eef2d1ccbb24a35128895ef2023c989f5273e74 \
    --force-with-lease=refs/heads/fix/merge-oa-batch-bo-20261220:aac1f581aca86236beea210649668d99b3fd14ee \
    --force-with-lease=refs/heads/fix/oa-cleanup14-20261220:c5ddc18aa3b13208ec480fcbf8bdc4090fbfb561 \
    --force-with-lease=refs/heads/fix/oa-cleanup15-20261220:300595b339294c3244203dabbca5d14d105fd7b0 \
    --delete fix/merge-oa-batch-bj-20261220 fix/merge-oa-batch-bo-20261220 fix/oa-cleanup14-20261220 fix/oa-cleanup15-20261220
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git
 - [deleted]         fix/merge-oa-batch-bj-20261220
 - [deleted]         fix/merge-oa-batch-bo-20261220
 - [deleted]         fix/oa-cleanup14-20261220
 - [deleted]         fix/oa-cleanup15-20261220
rc=0
```

删后 `git ls-remote --heads origin` 复核：heads 由 **21 → 17**；上述 4 支单支查询均为空；`main = 3a8c24422b27`、`beta = aac1f581aca8` 未变；403 清单 3 支 tip 未变、仍在。

## 4. 保护清单（不删）

- `main`、`beta`
- `backup*`、`live*`：当前不存在
- 在飞/merge：`fix/merge-oa-batch-bi-20261220`（相对 beta 独有 1 提交）
- 供 PR/报告：`investigate/one-agent-beta-ready-20261215`、`investigate/one-agent-beta-ready-22a7974-20261215`、`report/oa-beta-ready-20261214`

## 5. 独有/不明清单（不盲删）

以下 11 支均非 `main`/`beta` 祖先，各有独有提交，归属/是否被取代无法经 git-only broker 确证，保留待人工判定：

`fix/one-agent-assets-stale-cleanup-20261219`、`fix/one-agent-bundle-backfill-20261215`、`fix/one-agent-bundle-stale-audit-20261218`、`fix/one-agent-eval-nowrite-20261215`、`fix/one-agent-integration-20261215`、`fix/one-agent-integration2-20261215`、`fix/one-agent-integration3-20261215`、`fix/one-agent-narrow-20261215`、`fix/one-agent-pi-ai-browser-20261215`、`fix/one-agent-stale-bundle-cleanup-20261215`、`fix/one-agent-wave3-entry-20261215`

## 6. 403 清单（不重试）

以下 3 支已证 `beta` 祖先，但历史删除尝试返回 HTTP 403，按规则列清单、不重试：

| 分支 | tip（12） | 历史结果 |
|---|---|---|
| `investigate/one-agent-beta-ready-20261215` | `2c4f93869f1d` | rc=1，`HTTP 403` |
| `investigate/one-agent-beta-ready-22a7974-20261215` | `2e71e54bf07d` | rc=1，`HTTP 403` |
| `report/oa-beta-ready-20261214` | `fa511754e76d` | rc=1，`HTTP 403` |

## 7. 新问题

无新增未决问题。一次 broker 瞬时 `HTTP 520`（删除首次推送）已短重试成功，未造成 ref 丢失或误删；证据见 §3。

## 8. 冒烟

无冒烟：本轮仅远端分支删除与报告写入，未修改任何代码模块，无启动、关键路径或接口可跑。

## 9. 结算

- 删除：4 支（`fix/merge-oa-batch-bj-20261220`、`fix/merge-oa-batch-bo-20261220`、`fix/oa-cleanup14-20261220`、`fix/oa-cleanup15-20261220`），一批一次推送 rc=0。
- 403 清单：3 支（未重试）。
- 保护：`main`、`beta` 未动；`backup`/`live` 不存在；1 支在飞、3 支供 PR/报告完好。
- 独有不明：11 支，已列清单，未删。
- 本报告在 `fix/oa-cleanup16b-20261220` 上，只推本分支，供合入 `beta`。

`OA-CLEANUP16B-DONE`
