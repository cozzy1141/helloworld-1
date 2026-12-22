# one-agent beta → main 提升 preflight3 复核（2026-12-19，纯报告）

- marker：`OA-BETA-PROMOTE-PREFLIGHT3-DONE`
- 分支：`fix/oa-beta-promote-preflight3-20261219`（从 `origin/beta` = `3ce8eef` 切出，只新增本报告）
- 会话目录：`/tmp/lane-oa-beta-promote-preflight3-20261219/`
- 隔离 clone：`/work/one-agent-oa-beta-promote-preflight3-20261219`（唯一后缀，未共用 `/work/one-agent` 的 checkout）
- 性质：**纯报告**；不改产品代码、**不合并 `main`、不部署**，只推本支。
- 基线：`beta=3ce8eef`（merge-OA-G，合入 assets 审计报告）；`main=3a8c244`（现场 `ls-remote` 复核，非旧快照）。

## 0. Gate0

**PASS。**

```console
$ hostname
dca8382fb0c8
$ ls -d /work
/work
$ df -h /work | tail -1
overlay         108G  3.2G  105G   3% /
$ cd /work/one-agent && git rev-parse --show-toplevel
/work/one-agent
$ git remote -v
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (fetch)
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (push)
$ git config --get-regexp 'url\..*\.insteadof|credential\.helper'
credential.helper !cred-git-helper
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
```

- hostname 是 12 位 hex，**不作为沙箱证据**；以 `/work` 存在、目标仓为 git 仓、remote 经 broker 重写、磁盘 105G（≥20G）为正面结论。
- 隔离 clone 直接经 broker remote 完成，未匿名直连 github.com 私仓；凭据由 capability broker 提供，本文不回显任何 token。

## 1. 双头、祖先方向与 beta 独有

`git ls-remote origin refs/heads/main refs/heads/beta`：

```text
3ce8eefc76062154d0c6af444fd0b16c796f5f13	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

```console
$ git merge-base origin/main origin/beta
e158376f8538e55df7c85e4b5a76ccac1ad6c445
$ git merge-base --is-ancestor origin/main origin/beta; echo $?
1
$ git merge-base --is-ancestor origin/beta origin/main; echo $?
1
$ git rev-list --left-right --count origin/main...origin/beta
1	5
```

- **祖先方向：双向都不成立。** `main` 的 `3a8c244` 是 PR #61 把 `beta@e158376` 合入 main 的 merge commit（第二父=`e158376`）；此后 beta 又前进 5 个 commit。
- **FF 不可行**：`git merge --ff-only beta` 必然失败；禁止 `reset --hard beta` 或强推 main（会丢 PR #61 的 merge 历史）。
- **beta 独有 5 个 commit，全部是报告文档**：

```text
3ce8eef merge: OA batch G - fix/oa-assets-stale-audit-20261219 @ 7022db1 into beta ... [MERGE-OA-BATCH-G-DONE]
7022db1 docs(report): OA assets stale audit ... [OA-ASSETS-STALE-AUDIT-DONE]
a34a896 merge: OA batch F - fix/oa-beta-promote-preflight2-20261219 @ 5420f90 into beta ... [MERGE-OA-BATCH-F-DONE]
5420f90 docs(report): OA beta promote preflight2 ... [OA-BETA-PROMOTE-PREFLIGHT2-DONE]
6e5d666 docs(report): narrow/vault recheck ... [OA-NARROW-RECHECK-DONE]
```

- 内容差：`main..beta` 仅 3 个报告文件，`+543` 行，**reports/ 之外为 0**：

```console
$ git diff --stat origin/main origin/beta
 reports/oa-assets-stale-audit-20261219/report.md   | 170 ++++++++++++++++++
 .../oa-beta-promote-preflight2-20261219/report.md  | 196 +++++++++++++++++++++
 reports/oa-narrow-recheck-20261219/report.md       | 177 ++++++++++++++++++++
 3 files changed, 543 insertions(+)
$ git diff --name-only origin/main origin/beta | rg -v '^reports/'
（无输出）
```

- `main` 树 = `e158376` 树（PR #61 的 merge 未改内容）：`main tree == e158376 tree == 7470046d...`。
- 合并预演：`git merge-tree --write-tree origin/main origin/beta` → rc=0，结果树 `984b82c54fa3671bc0a0319e2a104f2afdcebc1f` = **beta 树**。即普通 merge 无冲突，只带入 3 份报告，不碰产品代码。

## 2. live bundle 闭包

```console
$ python3 scripts/wave3_entry.py resolve --index public/index.html
wave3-app-DqWKKpuX.js
$ python3 reports/one-agent-assets-wave3-cleanup-20261218/audit_closure.py public/assets wave3-app-DqWKKpuX.js
25
<25 个模块逐个列出>
rc=0
```

- **闭包 25/25 存在，missing=0**；`public/index.html` 唯一 module 入口仍是 `/assets/wave3-app-DqWKKpuX.js`（`type="module"` 计数=1）。
- `public/assets` 现有 63 个 `wave3-app-*` = 3 套代际（现行 25 / 上一回滚 25 / 更早 25，其中 6 个三代共享），与 assets 审计报告口径一致；**本 lane 未删除任何 asset**。

## 3. 金库入口 0

对真实启动的服务取首页、`/lab` 与 live bundle，逐个 token 计数：

```text
/assets/wave3-app-DqWKKpuX.js  金库=0 解锁金库=0 VaultUnlock=0 VAULT_LOCKED=0
/                             金库=0 解锁金库=0 VaultUnlock=0 VAULT_LOCKED=0
/lab                          金库=0 解锁金库=0 VaultUnlock=0 VAULT_LOCKED=0
```

全量套件中的金库守卫 3/3 通过：

```text
ok 560 - 金库相关模块文件已从源码删除
ok 561 - src 源码不含金库 UI 文案或运行时 VAULT_LOCKED 分支
ok 562 - live 入口存在、唯一且 bundle 不含金库残留
```

## 4. 窄屏（真 Chromium 复跑）

本环境用 Playwright + Chromium headless 真渲染本地服务，**320x568 / 390x844 / 540x800 各 30/30 pass、0 fail**，三档 `console errors=0`、`page errors=0`：

```text
SUMMARY VW=320x568 30/30 pass, 0 fail
SUMMARY VW=390x844 30/30 pass, 0 fail
SUMMARY VW=540x800 30/30 pass, 0 fail
```

每档覆盖：`/`、`/lab` 均 200；初始/交互后无横向溢出（`scrollWidth <= innerWidth`）；汉堡开抽屉且抽屉在视口内；`new-task` 建会话并关抽屉；行菜单 → `确认删除`/`取消` 均在视口内且取消保留会话；确认删除出 toast（在视口内）且撤销恢复；全局搜索、右面板、模型菜单均在视口内；页面无金库 token。

补充：上一轮窄屏报告（36/36，测于 `e158376`）仍成立，因为 `main` 树与 `e158376` 相同、`beta` 仅多报告文件，产品代码字节未变（bundle sha256 亦未变）。本轮脚本为会话本地脚本，未入库。

## 5. 构建与全量测试

```console
$ bash scripts/build-wave3-release.sh --check
✓ built in 51.59s
wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js
wave3 bundle sha256: 4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
rc=0

$ OUT=/tmp/lane-oa-beta-promote-preflight3-20261219/build-full bash tests/run_oa_wave3_full_suite.sh
1..693
# tests 693
# pass 692
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 399696.333198
```

bundle sha256 与 preflight2 相同，进一步说明产品代码未变。

## 6. 冒烟节

模块：Worker 真启动（wrangler local）+ 静态页/接口真 HTTP 调用（非 unit/build/typecheck）。

```console
$ npm ci --no-audit --no-fund
added 271 packages in 1m
$ printf 'LOG_QUERY_KEY=<local placeholder>\n' > .dev.vars
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local --file=schema.sql -y
"success": true
$ ./node_modules/.bin/wrangler dev --local --port 8793
[wrangler:info] Ready on http://localhost:8793
$ curl -sS -o /dev/null -w '<path> %{http_code} %{size_download}\n' http://127.0.0.1:8793<path>
```

| 模块 | 确切命令 | 结果原文（脱敏） |
|---|---|---|
| 首页 | `curl .../` | `HTTP 200` bytes=3249 |
| `/lab` | `curl .../lab` | `HTTP 200` bytes=31578 |
| live 入口 | `curl .../assets/wave3-app-DqWKKpuX.js` | `HTTP 200` bytes=6726971 |
| 日志 health | `curl .../api/logs/health` | `HTTP 200` `{"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,"query_key_required":true,...}` |
| 日志鉴权 | `curl '.../api/logs/query?limit=2'`；再带 `x-log-key` | 无 key `HTTP 401` bytes=39 `{"ok":false,"error":"log key required"}`；带 key `HTTP 200` bytes=950 `{"ok":true,...,"total":2,...}` |

服务已停止（8793 无监听）；`.dev.vars` 为 gitignore 文件，未入库。

## 7. 提升建议（供主会话执行，本 lane 未执行）

**判定：FF NO-GO；merge 方式提升 GO；无 HOLD 项。**

1. 在 main 的干净工作区：`git fetch origin && git checkout main && git pull --ff-only`，确认头仍为 `3a8c244` 或其后代。
2. `git merge --no-ff beta`（不要 `--ff-only`）。预期只新增 3 份报告，无冲突；合并后 `git diff --stat <旧main> HEAD` 应仅有 `reports/`。
3. 按仓库保护分支流程推 main（PR/合并批），**不要** `reset --hard beta`、不要强推。
4. 可选线性历史替代：cherry-pick `6e5d666`、`5420f90`、`7022db1`（3 份报告），但会丢 merge 记录，默认不推荐。
5. **部署可选**：本次无产品代码/资产 delta（bundle sha256 不变），只合报告可不部署；若仍发布，从合并后的 main 头构建并核对 sha256。

## 8. 部署后回测清单

| # | 区域 | 操作 | 期望 |
|---|---|---|---|
| 1 | 入口 | 打开首页，Network 看入口 | `/` 200；唯一 module 入口 `wave3-app-DqWKKpuX.js` 200；25 个闭包 chunk 全 200 |
| 2 | bundle | 对比发布头与 `build-wave3-release.sh --check` | fresh；sha256=`4adcfbc…8f56` |
| 3 | 窄屏 | 320/390/540 逐档：抽屉、new-task、删除确认/取消/撤销、Ctrl+K、右面板、模型菜单 | 无横向溢出；均在视口内；0 console/page error |
| 4 | 删除确认 | 行菜单删除→取消→确认→撤销 | 首击只确认；取消保留；确认有 toast；撤销恢复 |
| 5 | 金库 | 首页/`/lab`/live bundle 搜 `金库`、`解锁金库`、`VaultUnlock`、`VAULT_LOCKED` | 全为 0；无解锁步骤 |
| 6 | 接口 | `/api/logs/health`；query 无 key/带 key | health 200 且 d1/kv true；401 / 200 |
| 7 | 回滚 | 出横向溢出、无二次确认、金库文案回归、console error、入口 404 | 回滚上一 Worker 版本与上一 assets 代际（上一代已保留，勿删） |

## 9. 新问题

1. **任务前提若仍按旧快照会误判（非产品缺陷）**：现 `main=3a8c244` 已含 `beta@e158376` 的产品内容，`main-only=1 / beta-only=5`，**FF 不可行**；需 merge 或 cherry-pick，禁止 reset/强推 main。
2. **分支库存（信息项，非提升阻塞）**：非 main/beta 远端分支 41 个，其中 23 个 tip 不是 main/beta 的祖先，多为历史报告/no-op/已被后续分支取代；本 lane 未合并、未删除任何分支，提升不依赖它们。
3. **assets 代际（信息项）**：assets 审计建议在“现行 + 一套回滚”策略下可退役更早的 `CQfSJAWS` 代际 19 文件（约 7.53 MB）；需策略批准，本 lane 未删除，回滚代际必须保留。
4. **窄屏脚本未入库**：本轮 30 项脚本在会话目录，报告已列覆盖项；如需长期回归，建议另立 lane 入库。

## 10. 结论

- FF 整提：**NO-GO**（main 非 beta 祖先）。
- 内容提升：**GO**（clean merge，仅 3 份 docs 报告，无冲突、无产品 delta）。
- 闭包 25/25、金库 0 残留、窄屏三档 30/30、build fresh（sha256 不变）、真 HTTP 关键页全 200 且鉴权 401/200、全量 693 项 0 fail。
- **无 HOLD/新阻塞问题。**

## 11. 分支自核

checkpoint 推送后 `git ls-remote origin refs/heads/fix/oa-beta-promote-preflight3-20261219` 自核本支头；最终头以 lane done 消息所附输出为准。
