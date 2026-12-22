# one-agent beta → main 提升 preflight2 复核（2026-12-19，纯报告）

- marker：`OA-BETA-PROMOTE-PREFLIGHT2-DONE`
- 分支：`fix/oa-beta-promote-preflight2-20261219`（从 `origin/beta` = `6e5d666` 切出，只新增本报告）
- 会话目录：`/tmp/oa-preflight2-0533/`
- 隔离 clone：`/work/oa-preflight2-0533`
- 性质：**纯报告**；不改产品代码、**不合并 `main`、不部署**，只推本支。

## 0. Gate0

**PASS。**

```console
$ hostname
9a6d10f0bbfa
$ ls -ld /work/one-agent
drwxr-xr-x 16 root root 4096 Dec 18 21:50 /work/one-agent
$ df -h /work | tail -1
overlay         108G  2.3G  106G   3% /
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
```

- 12 位 hex hostname 不作为沙箱证据；以上为正面核验：git 仓、remote/insteadOf 指向 broker `code.stickland.top`、磁盘 106G（≥20G）。
- 隔离 clone 直接经 broker remote 完成，未匿名直连 github.com 私仓，凭据未落日志。

## 1. 双头与祖先关系（核心差异）

`git ls-remote origin`（2026-12-18T22:10Z）：

```text
6e5d6665623c0a5391e1c809d01e559a12391a6a	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

```console
$ git log -1 --format='%H %P' origin/main
3a8c24422b27be5cdafda9020de4a05da7d85845 666b198c2d2197ab50b5240587656652a3708f05 e158376f8538e55df7c85e4b5a76ccac1ad6c445
$ git merge-base origin/main origin/beta
e158376f8538e55df7c85e4b5a76ccac1ad6c445
$ git rev-list --left-right --count origin/main...origin/beta
1	1
$ git merge-base --is-ancestor origin/main origin/beta; echo $?
1
$ git merge-base --is-ancestor origin/beta origin/main; echo $?
1
```

结论：

- 任务背景里的 `main=666b198` 是旧快照；现 `main=3a8c244`，它是 PR #61 把 `beta@e158376` 合入 main 的 merge commit（第一父=666b198）。
- **`main` 已不是 `beta` 的祖先 → `git merge --ff-only beta` 不可行**（不是“beta-only=75”的旧局面，现 main-only=1 / beta-only=1）。
- 但内容层面：`3a8c244` 的树与 `e158376` 完全相同（merge 未改内容），而 beta 只多 1 个 docs 报告：

```console
$ git diff --stat e158376 3a8c244          # 空输出
$ git diff --stat origin/main origin/beta
 reports/oa-narrow-recheck-20261219/report.md | 177 +++++++++++++++++++++++++++
 1 file changed, 177 insertions(+)
$ git diff --stat e158376 6e5d666
 reports/oa-narrow-recheck-20261219/report.md | 177 +++++++++++++++++++++++++++
 1 file changed, 177 insertions(+)
```

- 合并预演无冲突：`git merge-tree --write-tree origin/main origin/beta` → rc=0，结果树 `6ffac7e339c587a9a104e833993056b3d6e52b6d`（= beta 树）。即普通 merge 只会带入这份报告，不碰产品代码。

## 2. live bundle 闭包

```console
$ python3 scripts/wave3_entry.py resolve --index public/index.html
wave3-app-DqWKKpuX.js
$ python3 reports/one-agent-assets-wave3-cleanup-20261218/audit_closure.py public/assets wave3-app-DqWKKpuX.js
25
<25 个模块逐个列出>
rc=0
```

- 闭包 **25/25 存在**，missing=0；`public/index.html` 唯一 module 入口仍是 `/assets/wave3-app-DqWKKpuX.js`（`script type="module"` 计数=1）。
- `main` 的 `public/index.html` 入口同值（3a8c244 已含 beta 前端），不存在旧入口 `index-5285dcbc10.js` 的切换风险。

## 3. 金库 0 残留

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

## 4. 窄屏证据是否仍成立

- 6e5d666 的窄屏报告（320x568 / 390x844 / 540x800，各 36/36 pass、0 fail、console/page error 0）测的是 `e158376` 的代码。
- 本环境无 chromium/playwright，未重跑浏览器 DOM；但 `git diff e158376 6e5d666` **只新增该报告文件**，`main` 树又与 `e158376` 相同 → 被测试的代码在 `beta` 与 `main` 中都字节一致，**证据仍成立**。
- 本支另做了真实 HTTP 启动与关键页冒烟（下节），未做 DOM 交互复跑。

## 5. 构建与全量测试

```console
$ bash scripts/build-wave3-release.sh --check
✓ built in 40.94s
wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js
wave3 bundle sha256: 4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
rc=0

$ OUT=/tmp/oa-preflight2-0533/build-full bash tests/run_oa_wave3_full_suite.sh
1..693
# tests 693
# pass 692
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 313494.800631
```

bundle sha256 与上一轮窄屏报告一致，进一步说明产品代码未变。

## 6. 冒烟节

模块：Worker 真启动 + 静态页/接口真 HTTP 调用（非 unit/build/typecheck）。

```console
$ printf 'LOG_QUERY_KEY=local-backtest-key-0123456789\n' > .dev.vars
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local --file=schema.sql -y
"success": true
$ ./node_modules/.bin/wrangler dev --local --port 8787
[wrangler:info] Ready on http://localhost:8787
$ curl -sS -o /dev/null -w '<path> %{http_code} %{size_download}\n' http://127.0.0.1:8787<path>
```

| 模块 | 确切命令 | 结果原文（脱敏） |
|---|---|---|
| 首页 | `curl .../` | `HTTP 200` bytes=3249 |
| `/lab` | `curl .../lab` | `HTTP 200` bytes=31578 |
| live 入口 | `curl .../assets/wave3-app-DqWKKpuX.js` | `HTTP 200` bytes=6726971 |
| 日志 health | `curl .../api/logs/health` | `HTTP 200` `{"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,"query_key_required":true,...}` |
| 日志鉴权 | `curl '.../api/logs/query?limit=2'`；再带 `x-log-key` | 无 key `HTTP 401`；带 key `HTTP 200` |

服务已停止；`.dev.vars` 为 gitignore 文件，未入库。

## 7. 提升建议（供主会话执行，本 lane 未执行）

**FF 不可行，别用 `--ff-only`。** 当前事实是 main 已含 beta 的产品内容（树相同），只差 1 个 docs 报告：

1. 首选（保留历史、无冲突）：`git checkout main && git pull --ff-only && git merge --no-ff beta`，然后按常规推 main。merge 结果只新增 `reports/oa-narrow-recheck-20261219/report.md`。
2. 若 main 要求线性历史：`git cherry-pick 6e5d666`（同样只新增该报告）。
3. **禁止** `git reset --hard beta` / 强推 main：会丢掉 PR #61 的 merge commit `3a8c244`。
4. 不需要再“整提 75 个 commit”：那些已在 main 中。也不需要等 rebase 支；本复核不涉及其他支。

部署：本次没有产品代码/资产 delta（bundle sha256 不变），只合报告可不部署；若仍按流程发布，从合并后的 main 头构建并核对 sha256。

## 8. 部署后回测清单

| # | 区域 | 操作 | 期望 |
|---|---|---|---|
| 1 | 入口 | 打开首页，Network 看入口 | `/` 200；唯一 module 入口 `wave3-app-DqWKKpuX.js` 200；25 个闭包 chunk 全 200 |
| 2 | bundle | 对比发布头与 `build-wave3-release.sh --check` | fresh；sha256=`4adcfbc…8f56` |
| 3 | 窄屏 | 320/390/540 逐档：抽屉、new-task、删除确认/取消/撤销、Ctrl+K、右面板、模型菜单 | 无横向溢出；均在视口内；0 console/page error |
| 4 | 删除确认 | 行菜单删除→取消→确认→撤销 | 首击只确认；取消保留；确认有 toast；撤销恢复 |
| 5 | 金库 | 首页/`/lab`/live bundle 搜 `金库`、`解锁金库`、`VaultUnlock`、`VAULT_LOCKED` | 全为 0；无解锁步骤 |
| 6 | 接口 | `/api/logs/health`；query 无 key/带 key | health 200 且 d1/kv true；401 / 200 |
| 7 | 回滚 | 出横向溢出、无二次确认、金库文案回归、console error | 回滚上一版本 |

## 9. 新问题

1. **任务前提过期（非产品缺陷，影响提升方式）**：背景称 `main=666b198`、beta-only=75、可 FF；实际 `main=3a8c244`（已 merge beta@e158376），beta-only=1 且 main-only=1，**FF 不可行**。影响：按旧计划 `--ff-only` 会失败。建议：改用 §7 的 merge/cherry-pick，不要 reset main。
2. **窄屏 DOM 未在本环境复跑**：无 chromium/playwright。已用树等价证明证据仍成立；如需现场复跑，需在带浏览器的环境执行 320/390/540 脚本。

除上述外，无新的产品/闭包/金库问题。

## 10. 结论

- FF 整提：**NO-GO**（main 非 beta 祖先）。
- 内容提升：**GO**（clean merge，仅 1 个 docs 报告，无冲突、无产品 delta）。
- 闭包 25/25、金库 0 残留、窄屏证据因树等价仍成立、build fresh、真 HTTP 关键页全 200、全量 693 项 0 fail。

## 11. 分支自核

checkpoint 推送后 `git ls-remote origin refs/heads/fix/oa-beta-promote-preflight2-20261219` 自核本支头；最终头以 lane done 消息所附输出为准。
