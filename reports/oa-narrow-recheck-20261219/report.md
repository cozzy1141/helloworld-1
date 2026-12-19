# one-agent 窄屏/金库复验准备（2026-12-19）

- marker：`OA-NARROW-RECHECK-DONE`
- 分支：`fix/oa-narrow-recheck-20261219`（从 `origin/beta` 切出）
- 会话目录：`/tmp/lane-narrow-recheck-0433/`
- 隔离 clone：`/work/one-agent-narrow-recheck-0433`（唯一后缀；未共用 `/work/one-agent` 的 checkout）
- 性质：**报告 + 本地真启动冒烟**；不部署、不合并/提升 `main`/`beta`、不改产品代码。本支只新增本报告。

## 0. Gate0

**PASS。** 本机 hostname=`b962a90fc880`；12 位 hex 不作为沙箱证据，以下为正面核验：

```console
$ ls -ld /work
drwxr-xr-x 13 root root 4096 Dec 18 20:44 /work
$ df -h /work | tail -1
overlay         108G  6.5G  102G   7% /          # ≥20G
$ cd /work/one-agent && git rev-parse --is-inside-work-tree
true
$ git remote -v
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (fetch)
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (push)
$ git config --get-regexp 'url\..*\.insteadof'
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
$ git config --get-all credential.helper
!cred-git-helper
$ command -v cred-git-helper
/usr/local/bin/cred-git-helper
```

隔离 clone 直接使用 broker remote（未匿名直连 GitHub 私仓）：

```console
$ git clone --branch beta https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git /work/one-agent-narrow-recheck-0433
Cloning into '/work/one-agent-narrow-recheck-0433'...
rc=0
```

## 1. 基线与远端头

`git ls-remote origin`（2026-12-18T21:09:34Z）：

```text
e158376f8538e55df7c85e4b5a76ccac1ad6c445	refs/heads/beta
e158376f8538e55df7c85e4b5a76ccac1ad6c445	refs/heads/fix/oa-narrow-recheck-20261219   # checkpoint 自核
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

- 本地复验基线：`origin/beta` = `e158376`（clone 后 `git rev-parse HEAD` 同值）。
- 现场事实：`origin/beta` 是 `origin/main` 的祖先（`beta-ancestor-of-main rc=0`，beta-only=0，main-only=1）；任务背景里的 `main=666b198` 是旧快照。本 lane 未合并/提升任何一支。

## 2. 本地真启动

在隔离 clone 内安装依赖并真启动 Worker：

```console
$ npm ci --no-audit --no-fund
added 271 packages in 34s
$ printf 'LOG_QUERY_KEY=local-backtest-key-0123456789\n' > .dev.vars
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local --file=schema.sql -y
...
"success": true
$ ./node_modules/.bin/wrangler dev --local --port 8787
...
[wrangler:info] Ready on http://localhost:8787
$ curl -sS -o /dev/null -w 'root %{http_code} %{size_download}\n' http://127.0.0.1:8787/
root 200 3249
```

关键页：

| 路径 | 结果 |
|---|---|
| `/` | HTTP 200, bytes=3249 |
| `/lab` | HTTP 200（真浏览器加载，见 §3） |
| `/assets/wave3-app-DqWKKpuX.js`（live 入口） | HTTP 200 |
| `/api/logs/health` | HTTP 200，`{"ok":true,"service":"one-agent-logs",...,"d1":true,"kv":true,"query_key_required":true}` |
| `/api/logs/query?limit=2` 无 key | HTTP 401，`{"ok":false,"error":"log key required"}` |
| `/api/logs/query?limit=2` + `x-log-key` | HTTP 200，`{"ok":true,...,"total":14,...}` |

## 3. 窄屏真浏览器复验

用 Playwright + Chromium headless（`/tmp/lane-narrow-recheck-0433/pw-browsers`）对本地 8787 真渲染，视口 **320x568 / 390x844 / 540x800** 各跑同一脚本。每档 36 项检查，**三档均为 36/36 pass、0 fail**，`consoleErrors=[]`、`pageErrors=[]`。

逐项覆盖结果（三档一致）：

- `/`、`/lab` 均 HTTP 200；两页 body 均无 `金库` / `解锁金库` / `VaultUnlock` / `VAULT_LOCKED` 文案。
- 文档无横向溢出：`scrollWidth == clientWidth == vw`（根页初始、抽屉打开、删除确认、全局搜索、右面板、模型菜单、`/lab` 各状态均如此）。
- 汉堡按钮显示；点击后 `data-drawer-open=true`；侧栏抽屉在视口内（390 档实测 `x=0,y=0,w=320,h=844`）；抽屉内 `new-task` 可见。
- 点 `new-task` 后抽屉关闭（`data-drawer-open=false`），真实创建会话行 `recent-task-0`。
- 行菜单删除先出现 `确认删除` / `取消`，二者均在视口内（390 档：确认 `x=123,y=184.8,w=176,h=35`；取消 `x=123,y=219.8,w=176,h=34.1`）；取消后会话仍在。
- 确认删除后 toast 出现：`已删除会话「未命名会话」 撤销`；toast 在视口内（390 档 `x=112,y=781.9,w=166,h=48`）；点撤销后会话行恢复。
- `Ctrl+K` 全局搜索打开且在视口内；Esc 可关。
- 右面板在窄屏为底部 sheet：390 档 `x=0,y=388.25,w=390,h=455.75`（视口 844），无溢出。
- 模型选择菜单在视口内：390 档 `x=10,y=471.5,w=360,h=316.5`（视口 390）。
- 全流程无 console error / page error。

## 4. 构建、类型与全量测试

```console
$ bash scripts/build-wave3-release.sh --check
✓ built in 50.38s
wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js
wave3 bundle sha256: 4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
rc=0

$ npm run typecheck:app
> tsc -p tsconfig.app.json
rc=0

$ OUT=/tmp/lane-narrow-recheck-0433/build-full bash tests/run_oa_wave3_full_suite.sh
1..693
# tests 693
# pass 692
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 392846
rc=0
```

定向回归：

| 测试 | 结果 |
|---|---|
| `tests/oneagent_vault_removal_regression_20261218.test.ts` | 3/3 pass（金库模块不存在、源码无金库 UI/`VAULT_LOCKED`、live bundle 无残留） |
| `tests/oa_delete_confirm_20261218.test.tsx` | 1/1 pass（首击只确认、取消保留、确认删除并给反馈） |
| `tests/oa_new_entry_20261215.test.tsx` | 2/2 pass（唯一新建入口；窄屏抽屉可达并真建会话） |

## 5. 冒烟节

无产品代码修改；以下为**真实启动/关键路径/接口真调用**冒烟（不是 unit/build/vet/typecheck）：

| 模块 | 确切命令 | 结果原文（脱敏） |
|---|---|---|
| Worker 启动 + 静态页 | `./node_modules/.bin/wrangler dev --local --port 8787` 后 `curl http://127.0.0.1:8787/` | Ready on http://localhost:8787；`HTTP 200` bytes=3249 |
| `/lab` 页面 | Chromium `page.goto('http://127.0.0.1:8787/lab')` | `status=200`；无横向溢出；无 console/page error |
| 日志接口 health | `curl http://127.0.0.1:8787/api/logs/health` | `HTTP 200`；`ok=true, d1=true, kv=true` |
| 日志接口鉴权 | `curl '.../api/logs/query?limit=2'`；再带 `x-log-key` | 无 key `HTTP 401 log key required`；带 key `HTTP 200 ok=true total=14` |
| 窄屏 UI 关键路径 | `VW=<320|390|540> node /tmp/lane-narrow-recheck-0433/narrow-check.mjs` | 三档均 `SUMMARY 36/36 pass, 0 fail`；删除确认/撤销、抽屉、搜索、右面板、模型菜单均实测 |

## 6. 部署后回测清单

1. **发布头核对**：线上版本/提交与本次批准的头一致；`/api/logs/health` 200 且 `rows` 递增。
2. **入口与 bundle**：`/` 200；`public/index.html` 唯一 module 入口仍为 `wave3-app-DqWKKpuX.js`；该资产 200；跑一次 `build-wave3-release.sh --check` 确认不落后。
3. **窄屏 320/390/540**：无横向溢出；汉堡开抽屉、`new-task` 可建会话并关抽屉；右面板为底部 sheet；模型菜单、全局搜索、toast 均在视口内。
4. **删除确认**：行菜单首击只显示 `确认删除/取消`；取消保留会话；确认后出现 `已删除会话` toast；撤销可恢复。
5. **金库/解锁**：页面与 live bundle 中 `金库`、`解锁金库`、`VaultUnlockPanel`、`VAULT_LOCKED` 均为 0；缺 key 时只出现普通配置提示，不得出现解锁步骤。
6. **错误面**：全程 console/page error 为 0；`/lab` 窄屏可加载。
7. **接口回归**：无 key 查询 401；带 `x-log-key` 查询 200。
8. **回滚判据**：出现横向溢出、删除无二次确认、金库/解锁文案回归、或 console error，即回滚上一版本。

## 7. 确凿小修

**无。** 本轮未发现可复现的窄屏/金库缺陷，因此没有代码修改（不做无证据的“顺手改”）。本支仅新增本报告。

## 8. 新问题

**无。** 未发现新的阻断项；三档窄屏真浏览器、金库守卫、删除确认、全量测试与接口调用均通过。

## 9. 结论

**DONE（GO for deployment recheck）。** beta `e158376` 在隔离 clone 中真启动通过：窄屏 320/390/540 各 36/36、693 项全量测试 0 fail、live bundle fresh、金库/解锁入口 0 残留、删除确认与撤销正常、日志接口鉴权符合预期。本 lane 只推本支，未合并 `main`/`beta`，未部署。

## 10. 分支自核

报告提交前的 checkpoint 自核（`git ls-remote origin refs/heads/fix/oa-narrow-recheck-20261219`）：

```text
e158376f8538e55df7c85e4b5a76ccac1ad6c445	refs/heads/fix/oa-narrow-recheck-20261219
```

本报告提交并推送后，最终分支头以 lane done 消息所附的 `ls-remote` 输出为准。
