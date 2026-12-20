# one-agent 分支清理 14（2026-12-20）

- 分支：`fix/oa-cleanup14-20261220`
- marker：`OA-CLEANUP14-DONE`
- repo：`one-agent`
- 隔离目录：`/work/oa-cleanup14-0548`（唯一后缀 `0548`，复用 `/work/one-agent` checkout 的隔离 worktree，未另行 clone）；会话临时目录 `/tmp/oa-cleanup14-0548`
- 基线：`main=3a8c24422b27be5cdafda9020de4a05da7d85845`，`beta=0c1504c47d6b21666e84145ebebd57db5611bea3`（`main` 是 `beta` 祖先）
- lane_notify：Gate0 通过后发 `start`；本报告推送并自核 head 后发 `done`。

## 1. Gate0

```console
$ hostname
30a159652d4f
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
overlay         108G  2.3G  106G   3% /
```

判定：hostname 非 `hcss-ecs-47d5`、`/work` 存在且为租约宿主工作区、磁盘可用 106G（≥20G）。`30a159652d4f` 只是 12 位 hex，**不单独**作为沙箱证明；以上正面条件同时满足。**PASS**。

隔离 worktree（不是匿名直连 GitHub；broker rewrite 已在 `/work/one-agent` 配置中就绪）：

```console
$ git -C /work/one-agent worktree add -b fix/oa-cleanup14-20261220 /work/oa-cleanup14-0548 origin/beta
HEAD is now at 0c1504c docs(report): merge batch BH ... [MERGE-OA-BH-DONE]
```

## 2. 全量分支清单与祖先判定

`git ls-remote --heads origin` 起始全列 **19** 支（无遗漏；`origin/HEAD` 不是独立分支，指向 `main`）。逐支执行 `git merge-base --is-ancestor <tip> origin/main|origin/beta`（`ahead` = 相对该目标的独有提交数）：

| 分支 | tip（12） | main 祖先 | beta 祖先 | ahead main/beta | 本轮处置 |
|---|---|---|---|---|---|
| `main` | `3a8c24422b27` | yes | yes | 0/0 | 保护：默认分支/发布基线 |
| `beta` | `0c1504c47d6b` | no | yes | 909/0 | 保护：集成目标 |
| `fix/merge-oa-batch-be-20261220` | `b5aa26644445` | no | yes | 903/0 | **删除（已执行成功）** |
| `fix/merge-oa-batch-bi-20261220` | `8bb9f1d76a0b` | no | no | 910/1 | 保留：未合，待 merge 批合 beta（在飞） |
| `fix/oa-cleanup13-20261220` | `069668fe7b53` | no | no | 1/1 | 保留：未合，BJ merge 批正在合入 beta（在飞） |
| `investigate/one-agent-beta-ready-20261215` | `2c4f93869f1d` | no | yes | 727/0 | 保留：非 fix 报告支，按报告/PR 保护 |
| `investigate/one-agent-beta-ready-22a7974-20261215` | `2e71e54bf07d` | no | yes | 732/0 | 保留：非 fix 报告支，按报告/PR 保护 |
| `report/oa-beta-ready-20261214` | `fa511754e76d` | no | yes | 694/0 | 保留：非 fix 报告支；删除尝试 403（见 §3） |
| `fix/one-agent-assets-stale-cleanup-20261219` | `885c37250150` | no | no | 695/2 | 保留：未合，孤儿不明，列清单不盲删 |
| `fix/one-agent-bundle-backfill-20261215` | `798d61653b1e` | no | no | 733/2 | 保留：未合，孤儿不明 |
| `fix/one-agent-bundle-stale-audit-20261218` | `2bc22a5c4556` | no | no | 695/2 | 保留：未合，孤儿不明 |
| `fix/one-agent-eval-nowrite-20261215` | `26d103981c62` | no | no | 739/8 | 保留：未合，孤儿不明 |
| `fix/one-agent-integration-20261215` | `08b57acc83ea` | no | no | 735/4 | 保留：未合，孤儿不明 |
| `fix/one-agent-integration2-20261215` | `06e08ae80188` | no | no | 738/7 | 保留：未合，孤儿不明 |
| `fix/one-agent-integration3-20261215` | `f08231ff7fc7` | no | no | 740/9 | 保留：未合，孤儿不明 |
| `fix/one-agent-narrow-20261215` | `cda0c4e8f510` | no | no | 732/1 | 保留：未合，孤儿不明 |
| `fix/one-agent-pi-ai-browser-20261215` | `892878b700e3` | no | no | 732/1 | 保留：未合，孤儿不明 |
| `fix/one-agent-stale-bundle-cleanup-20261215` | `c56592c3f520` | no | no | 736/5 | 保留：未合，孤儿不明 |
| `fix/one-agent-wave3-entry-20261215` | `f5684726bbeb` | no | no | 732/1 | 保留：未合，孤儿不明 |

`live` 分支当前不存在；`main` 未被动过。

## 3. 删除尝试与结果

只删除“已证 beta/main 祖先且非保护”的源支；未合支不删（会丢提交）。

```console
$ git push origin --delete fix/merge-oa-batch-be-20261220
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git
 - [deleted]         fix/merge-oa-batch-be-20261220
rc=0
```

删后 `ls-remote` 复核：heads 由 19 → **18**，`fix/merge-oa-batch-be-20261220` 已不在清单。

非 fix 报告支删除尝试（如实记录）：

```console
$ git push origin --delete report/oa-beta-ready-20261214
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
rc=1
```

**403 清单（未删除，仍存在）**：`report/oa-beta-ready-20261214`。按 403 处理，不重试、不强删。`investigate/*` 两支属同类非 fix 报告支，按保护不尝试。未合支、`main`、`beta` 均未尝试删除。

## 4. 保护清单（永不删）

- `main`、`beta`
- `live`（当前不存在）
- 在飞/供 merge：`fix/merge-oa-batch-bi-20261220`、`fix/oa-cleanup13-20261220`
- 供 PR/报告：`investigate/one-agent-beta-ready-20261215`、`investigate/one-agent-beta-ready-22a7974-20261215`、`report/oa-beta-ready-20261214`

## 5. 孤儿/不明清单（不盲删）

以下 11 支均非 `beta`/`main` 祖先，各有独有提交，归属/是否被取代无法经 git-only broker 确证，保留待人工判定：

`fix/one-agent-assets-stale-cleanup-20261219`、`fix/one-agent-bundle-backfill-20261215`、`fix/one-agent-bundle-stale-audit-20261218`、`fix/one-agent-eval-nowrite-20261215`、`fix/one-agent-integration-20261215`、`fix/one-agent-integration2-20261215`、`fix/one-agent-integration3-20261215`、`fix/one-agent-narrow-20261215`、`fix/one-agent-pi-ai-browser-20261215`、`fix/one-agent-stale-bundle-cleanup-20261215`、`fix/one-agent-wave3-entry-20261215`

## 6. 新问题

无新增阻塞问题。唯一异常是上述非 fix 报告支删除 403（服务端拒绝），已按保护处理并如实列出。

## 7. 冒烟

无冒烟：本轮是纯报告/分支清理，未修改任何代码模块，无启动、关键路径或接口调用可跑。

## 8. 结算

- 删除：1 支（`fix/merge-oa-batch-be-20261220`，已证 beta 祖先且非保护）。
- 403：1 支（`report/oa-beta-ready-20261214`）。
- 保护：`main`、`beta`、2 在飞/待合、3 报告/PR 支；`live` 不存在。
- 孤儿不明：11 支，已列清单，未删。
- 本报告在 `fix/oa-cleanup14-20261220` 上，供 merge 批合入 `beta`。

`OA-CLEANUP14-DONE`
