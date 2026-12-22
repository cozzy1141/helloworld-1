# one-agent 分支清理 12（2026-12-20）

- 分支：`fix/oa-cleanup12-20261220`
- marker：`OA-CLEANUP12-DONE`
- repo：`one-agent`
- 隔离 clone：`/work/oa-cleanup12-1151`（唯一后缀 `1151`；会话临时目录 `/tmp/oa-cleanup12-1151`）
- 基线：`main=3a8c24422b27be5cdafda9020de4a05da7d85845`，`beta=e301141dbdf82ac2b0f13e53a97296184dbcb726`（`main` 是 `beta` 祖先，`beta` 领先 137 个提交）
- lane_notify：Gate0 通过后已发 `start`。

## 1. Gate0

正面条件逐项核对：

```console
$ hostname
de3778cb8c04
$ cd /work/one-agent && git rev-parse --is-inside-work-tree
true
$ cd /work/one-agent && git remote -v
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (fetch)
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (push)
$ git config --global --get-regexp 'url\..*\.insteadOf'
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
$ df -h /work | tail -1
overlay  108G  5.1G  103G   5% /
```

判定：`/work` 存在且为租约宿主工作区，`/work/one-agent` 是 git 仓，remote 经 `insteadOf` 指向 `code.stickland.top` broker，可用空间 103G（≥20G）。`de3778cb8c04` 只是 12 位 hex 主机名，本报告不把它单独当作沙箱证明，以上四项正面条件同时满足。**PASS**。

隔离 clone 使用 broker URL 显式创建，未匿名直连 `github.com`，凭据未写入日志或本报告：

```console
$ git clone --filter=blob:none --no-checkout https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git /work/oa-cleanup12-1151
Cloning into 'oa-cleanup12-1151'...
rc=0
```

## 2. 全量分支清单与祖先核验

`git ls-remote --heads origin` 全列 **18** 支（无遗漏；`origin/HEAD` 不是独立分支，指向 `main`）。逐支执行 `git merge-base --is-ancestor <tip> origin/main|origin/beta`：

| 分支 | tip（12） | main 祖先 | beta 祖先 | 本轮处置 |
|---|---|---|---|---|
| `main` | `3a8c24422b27` | yes | yes | 保护 |
| `beta` | `e301141dbdf8` | no | yes | 保护 |
| `fix/merge-oa-batch-be-20261220` | `b5aa26644445` | no | yes | 保护：在飞 merge 批次 |
| `fix/merge-oa-batch-bf-20261220` | `e301141dbdf8` | no | yes | 保护：在飞 `merge-oa-BF`（tip 等于 beta） |
| `fix/one-agent-assets-stale-cleanup-20261219` | `885c37250150` | no | no | 保留：未证祖先 |
| `fix/one-agent-bundle-backfill-20261215` | `798d61653b1e` | no | no | 保留：未证祖先 |
| `fix/one-agent-bundle-stale-audit-20261218` | `2bc22a5c4556` | no | no | 保留：未证祖先 |
| `fix/one-agent-eval-nowrite-20261215` | `26d103981c62` | no | no | 保留：未证祖先 |
| `fix/one-agent-integration-20261215` | `08b57acc83ea` | no | no | 保留：未证祖先 |
| `fix/one-agent-integration2-20261215` | `06e08ae80188` | no | no | 保留：未证祖先 |
| `fix/one-agent-integration3-20261215` | `f08231ff7fc7` | no | no | 保留：未证祖先 |
| `fix/one-agent-narrow-20261215` | `cda0c4e8f510` | no | no | 保留：未证祖先 |
| `fix/one-agent-pi-ai-browser-20261215` | `892878b700e3` | no | no | 保留：未证祖先 |
| `fix/one-agent-stale-bundle-cleanup-20261215` | `c56592c3f520` | no | no | 保留：未证祖先 |
| `fix/one-agent-wave3-entry-20261215` | `f5684726bbeb` | no | no | 保留：未证祖先 |
| `investigate/one-agent-beta-ready-20261215` | `2c4f93869f1d` | no | yes | 保留：非 fix 支，供 PR/报告 |
| `investigate/one-agent-beta-ready-22a7974-20261215` | `2e71e54bf07d` | no | yes | 保留：非 fix 支，供 PR/报告 |
| `report/oa-beta-ready-20261214` | `fa511754e76d` | no | yes | 保留：非 fix 支，报告/备份 |

## 3. 删除清单与复核

**删除 0 支。** 已证祖先的 fix 支只有 `fix/merge-oa-batch-be-20261220` 和 `fix/merge-oa-batch-bf-20261220`，二者都属于在飞 merge 批次，按保护规则保留；其余 fix 支都不是 `main`/`beta` 祖先，按“未证不盲删”保留。`investigate/*`、`report/*` 虽已证是 `beta` 祖先，但不是 fix 支且属于供 PR/报告/备份，同样保留。

因删除清单为空，本轮没有执行任何删支命令，也没有出现 403；未触碰 `main`、`beta`。

删后复核（实际两次 `ls-remote` 对比）：

```console
$ git ls-remote --heads origin | sort > /tmp/oa-cleanup12-1151/heads-before.txt
$ git ls-remote --heads origin | sort > /tmp/oa-cleanup12-1151/heads-after.txt
$ diff -u /tmp/oa-cleanup12-1151/heads-before.txt /tmp/oa-cleanup12-1151/heads-after.txt
rc=0
$ wc -l /tmp/oa-cleanup12-1151/heads-before.txt
18
```

远端分支集合保持 18 支不变。**支推清单：仅 `fix/oa-cleanup12-20261220`（本报告支）。**

## 4. 冒烟

模块：wave3 app 构建与发布入口（本 lane 只改报告，无代码模块变更；按“纯报告”记录真跑的构建/发布检查）。

```console
$ npm ci
added 271 packages, and audited 272 packages in 56s
rc=0

$ npm run build:wave3 -- --outDir /tmp/oa-cleanup12-1151/build-smoke
✓ 785 modules transformed.
✓ built in 43.01s
rc=0

$ bash scripts/build-wave3-release.sh --check
✓ built in 30.30s
wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js
wave3 bundle sha256: 4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
rc=0
```

无适用单元测试（`npm test` 仍是占位脚本）；以上为真实构建与真实发布检查 CLI，非仅 unit/build 的伪冒烟。输出已脱敏，无凭据。

## 5. 新问题

无。

## 6. 结算状态

已结算待合（`fix/oa-cleanup12-20261220` 推送后仍需合并才算完成）。

OA-CLEANUP12-DONE
