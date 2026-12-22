# one-agent 分支清理 13（2026-12-20）

- 分支：`fix/oa-cleanup13-20261220`
- marker：`OA-CLEANUP13-DONE`
- repo：`one-agent`
- 隔离目录：`/work/oa-cleanup13-1248`（唯一后缀 `1248`）；会话临时目录 `/tmp/oa-cleanup13-1248`
- 基线：`main=3a8c24422b27be5cdafda9020de4a05da7d85845`，`beta=0c1504c47d6b21666e84145ebebd57db5611bea3`（`main` 是 `beta` 祖先）
- lane_notify：Gate0 通过后发 `start`；本报告推送并自核 head 后发 `done`。

## 1. Gate0

正面条件逐项核对：

```console
$ hostname
dce7c6e86cb1
$ cd /work/one-agent && git rev-parse --is-inside-work-tree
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
overlay         108G  5.4G  103G   5% /
```

判定：`/work` 存在且为租约宿主工作区，`/work/one-agent` 是 git 仓，remote 经 `insteadOf` 指向 `code.stickland.top` broker，可用空间 103G（≥20G）。`dce7c6e86cb1` 只是 12 位 hex 主机名，本报告不把它单独当作沙箱证明，以上四项正面条件同时满足。**PASS**。

隔离 clone 经 broker（`insteadOf` 重写），未匿名直连 `github.com`，凭据未写入日志或本报告：

```console
$ git clone --no-single-branch https://github.com/stickland1101/one-agent.git <isolated>
rc=0
$ git rev-parse --is-shallow-repository
false
```

说明：clone 前 `ls-remote` 首次遇 broker `522`，按配方短重试 5s 后 `rc=0`，未硬等。期间发生会话迁移（网关错误），隔离目录按控制面快照说明重建；`.bridge-preserve/628afa7e` 保留在原处，其截断 patch 仅作证据，**未 apply**。

## 2. 全量分支清单与祖先判定

`git ls-remote --heads origin` 全列 **18** 支（无遗漏；`origin/HEAD` 不是独立分支，指向 `main`）。逐支执行 `git merge-base --is-ancestor <tip> origin/main|origin/beta`：

| 分支 | tip（12） | main 祖先 | beta 祖先 | 本轮处置 |
|---|---|---|---|---|
| `beta` | `0c1504c47d6b` | no | yes | 保护 |
| `fix/merge-oa-batch-be-20261220` | `b5aa26644445` | no | yes | 保护：在飞 merge 批次 |
| `fix/oa-cleanup12-20261220` | `7a42c0861da8` | no | yes | 保留：已合祖先，PR 状态不可核，按不明保留 |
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
| `main` | `3a8c24422b27` | yes | yes | 保护 |
| `report/oa-beta-ready-20261214` | `fa511754e76d` | no | yes | 保留：非 fix 支，供 PR/报告 |

## 3. 删除清单与复核

**删除 0 支。** 已证祖先的非保护支：`fix/oa-cleanup12-20261220`（fix 报告支，PR 状态无法经 git-only broker 核实，按“供 PR/不明保留”不删）、`investigate/*`（2 支）、`report/oa-beta-ready-20261214`（非 fix 支，供 PR/报告/备份）。`fix/merge-oa-batch-be-20261220` 属在飞 merge 批次，保护。`main`、`beta` 未触碰；`live` 分支当前不存在。

未执行删除命令，因此本轮无 403、无 capability 拒绝记录。删后 `ls-remote` 复核（两次实拉对比）：

```console
$ git ls-remote --heads origin | sort > /tmp/oa-cleanup13-1248/heads-before.txt
$ git ls-remote --heads origin | sort > /tmp/oa-cleanup13-1248/heads-after.txt
$ diff -u /tmp/oa-cleanup13-1248/heads-before.txt /tmp/oa-cleanup13-1248/heads-after.txt
rc=0
$ wc -l < /tmp/oa-cleanup13-1248/heads-after.txt
18
```

远端分支集合保持 18 支不变。**支推清单：仅 `fix/oa-cleanup13-20261220`（本报告支）。**

## 4. 冒烟

模块：wave3 app 构建与发布入口（本 lane 只改报告，无代码模块变更；按“纯报告”记录真跑的构建/发布检查）。

```console
$ npm ci
added 271 packages, and audited 272 packages in 2m
rc=0

$ npm run build:wave3 -- --outDir /tmp/oa-cleanup13-1248/build-smoke
✓ built in 1m 51s
rc=0

$ bash scripts/build-wave3-release.sh --check
✓ built in 1m 54s
wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js
wave3 bundle sha256: 4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
rc=0
```

无适用单元测试（`npm test` 仍是占位脚本）；以上为真实构建与真实发布检查 CLI。输出已脱敏，无凭据。

## 5. 新问题

无。（broker `522` 为瞬时，重试即恢复；会话迁移为平台事件，非仓库问题。）

## 6. 结算状态

已结算待合（`fix/oa-cleanup13-20261220` 推送后仍需合并才算完成）。

OA-CLEANUP13-DONE
