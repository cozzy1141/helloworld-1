# OA-BETA-VERIFY14 — one-agent beta 线上复验（窄屏增量）

- **Task**: `fix/oa-beta-verify14-20261221` · marker `OA-BETA-VERIFY14-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify14-20261221`（纯报告 + 浏览器/测试证据；基线为远端 `beta`，不写 `main`/`beta`）
- **Isolated checkout**: `/work/one-agent-verify14-0018`（唯一后缀；经 broker `insteadOf` 克隆，非共享 `/work/one-agent` checkout）
- **Session tmp**: `/tmp/oa-verify14-0018/`（TMPDIR、wrangler state、Playwright 浏览器、截图与日志均在其下）
- **Host**: `45735683bf64`（12 位 hex 名称**不**单独作沙箱证明；`/work`、broker remote、insteadOf、凭据通路均已正面核对）
- **Verified beta head**: `f88fc86dd4a80d94477a0e1aa75b95564d2babc3`（`git ls-remote origin refs/heads/beta`，复验前后一致，末次核对 `2026-12-20T16:48:15Z`）
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`

## 0. Gate0

**PASS。**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | exists；隔离目标 `/work/one-agent-verify14-0018` | PASS |
| Target repo | `/work/one-agent` 是 git 仓（`git rev-parse --show-toplevel`） | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` / `git@github.com:` → `code.stickland.top` broker（另有 cnb rewrite） | PASS |
| Credentials | `credential.helper=!cred-git-helper`；能力经 broker，凭据值未读取、未记录、未回显 | PASS |
| Disk | `df -h /work`: overlay 108G，**104G available**（复核时；起始 107G），≥20G | PASS |
| hostname | `45735683bf64`；仅作现场记录，不作沙箱证明 | N/A |

无阻塞门禁，未触发零写停止。

## 1. 去重：verify13（PR 7184）已验结论

verify13 报告分支 `fix/oa-beta-verify13-20261220`（head `b1742cf8022f7c37b5552e6e458cc1c2e29db080`，PR 7184）已在同一 beta 头 `f88fc86` 上给出以下结论：

| 项目 | verify13 结论 | 本 lane 处理 |
|---|---|---|
| 金库入口 | PASS（已移除：无 `金库` 文案/节点，`/vault` 等 404，live bundle grep 全 0） | **不重复验**，引用 verify13 |
| 删除二次确认 + 撤销 | PASS（确认/取消/toast 撤销/行恢复） | **不重复验**，引用 verify13；本 lane 窄屏冒烟顺带覆盖其窄屏形态，不作桌面结论复验 |
| 模型目录来源时间 | PASS（`catalog 2026-12-20` 与 `_meta.json` 一致，396 个模型） | **不重复验**，引用 verify13 |
| 未配 key 提示 | PASS（composer 内可见 blocker 恰好 1 处，`去配置` 落到 api-key） | **不重复验**，引用 verify13 |

因此本轮只验**新增/未验项：窄屏（≤767px 抽屉与底部 sheet、无横向溢出、关键操作可点）**。

## 2. 真浏览器冒烟（beta 提交的 live assets）

**模块**: `one-agent` Wave3 Web 应用（`/` 与 `/lab`）在窄屏视口下的侧栏抽屉、会话删除流、全局搜索、设置底部 sheet、模型菜单。

**运行方式**: 真实 Worker（`wrangler dev --local`，`4.162.0`）提供 beta 已提交的 `public/`；Playwright Chromium headless（Chrome Headless Shell 161）真实渲染。不新增任何说明标签/副标题。

Setup 命令：

```console
$ git clone https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git /work/one-agent-verify14-0018
$ cd /work/one-agent-verify14-0018 && git checkout -B beta origin/beta
$ npm ci --no-audit --no-fund
(npm-ci rc=0)

$ printf 'LOG_QUERY_KEY=local-backtest-key-0123456789\n' > .dev.vars
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/oa-verify14-0018/wrangler-state --file schema.sql -y
(rc=0)

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8796 \
    --persist-to /tmp/oa-verify14-0018/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8796
$ curl -sS -o /dev/null -w '%{http_code} %{size_download}\n' http://127.0.0.1:8796/
200 3249
```

Playwright 只装在会话 tmp（`/tmp/oa-verify14-0018/ms-playwright`），未写入仓库。

确切冒烟命令与 rc：

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-verify14-0018/ms-playwright \
    node /tmp/oa-verify14-0018/smoke.mjs
(smoke rc=0)
```

视口：`320x568 / 390x844 / 540x800 / 640x900 / 767x900 / 768x900`（767/768 为断点边界）。每个窄屏视口逐项检查：`/` 与 `/lab` HTTP 200、文档无横向溢出（初始/操作后）、汉堡可见且抽屉在视口内、`new-task` 真建会话并关抽屉、删除确认/取消均在视口内且取消保留会话、确认后 toast 在视口内且可撤销、全局搜索按钮打开面板在视口内且 Esc 可关、设置面板为底部 sheet（`position:fixed`，高度 ≤54dvh）、模型菜单在视口内、console/page error 为空；768 档检查汉堡隐藏、侧栏为内联布局。

结果原文（节选，脱敏；完整 103 行日志在 `/tmp/oa-verify14-0018/smoke-output.txt`）：

```text
PASS 320x568 drawer opens inside viewport :: {"open":"true","backdrop":true,"box":{"x":0,"y":0,"w":269,"h":568},"vw":320,"vh":568}
PASS 320x568 settings panel bottom sheet within viewport :: {"x":0,"y":261,"w":320,"h":307,"vw":320,"vh":568,"pos":"fixed"}
PASS 320x568 model menu in viewport :: {"x":10,"y":196,"w":300,"h":316,"vw":320,"vh":568}
PASS 390x844 drawer opens inside viewport :: {"open":"true","backdrop":true,"box":{"x":0,"y":0,"w":320,"h":844},"vw":390,"vh":844}
PASS 390x844 delete confirm+cancel in viewport :: {"confirm":{"x":123,"y":185,"w":176,"h":35},"cancel":{"x":123,"y":220,"w":176,"h":34},"vw":390,"vh":844}
PASS 390x844 delete toast in viewport :: {"x":112,"y":776,"w":166,"h":48,"vw":390,"vh":844}
PASS 390x844 delete toast has undo :: 已删除会话「未命名会话」 撤销
PASS 390x844 settings panel bottom sheet within viewport :: {"x":0,"y":388,"w":390,"h":456,"vw":390,"vh":844,"pos":"fixed"}
PASS 390x844 model menu in viewport :: {"x":10,"y":472,"w":360,"h":316,"vw":390,"vh":844}
PASS 640x900 no horizontal overflow (after ops) :: {"sw":640,"cw":640,"iw":640}
PASS 767x900 settings panel bottom sheet within viewport :: {"x":0,"y":414,"w":767,"h":486,"vw":767,"vh":900,"pos":"fixed"}
PASS 768x900 mobile hamburger hidden at >=768 :: visible=false
PASS 768x900 sidebar is inline at >=768 (not drawer) :: {"x":0,"w":280,"vw":768,"transform":"none"}
PASS 768x900 no horizontal overflow (/lab) :: {"sw":768,"iw":768}
SUMMARY checks=103 pass=103 fail=0
```

结论：6 档视口 **103/103 PASS，0 FAIL，rc=0**；无 console error / page error。截图证据（已随报告提交）：

- `reports/oa-beta-verify14-20261221-evidence/320x568-main.png`
- `reports/oa-beta-verify14-20261221-evidence/320x568-settings.png`
- `reports/oa-beta-verify14-20261221-evidence/390x844-main.png`
- `reports/oa-beta-verify14-20261221-evidence/767x900-settings.png`
- `reports/oa-beta-verify14-20261221-evidence/768x900-lab.png`

## 3. 定向回归测试

按仓库常规 tsc 参数编译 src + 四个相关测试（`@types/jsdom` 未安装，用一行 ambient shim）：

```console
$ mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)
$ ./node_modules/.bin/tsc "${SRC[@]}" /tmp/oa-verify14-0018/jsdom-shim.d.ts \
    tests/oa_ui_residual_20261214.test.tsx tests/oa_panel_simplify_20261214.test.tsx \
    tests/oa_delete_confirm_20261218.test.tsx tests/oa_wave3_app_backtest.test.tsx \
    --outDir /tmp/oa-verify14-0018/targeted-build --rootDir . \
    --target ES2022 --module ESNext --moduleResolution Bundler --jsx react-jsx \
    --strict --skipLibCheck --rewriteRelativeImportExtensions --types node \
    --lib ES2022,DOM,DOM.Iterable
(tsc rc=0)

$ cp -r src/. /tmp/oa-verify14-0018/targeted-build/src/   # 与 tests/run_oa_panel_simplify_20261214.sh 同形：源码级守卫读取 .tsx 原文
$ OA_REPO_ROOT=/tmp/oa-verify14-0018/targeted-build node --test \
    /tmp/oa-verify14-0018/targeted-build/tests/oa_ui_residual_20261214.test.js \
    /tmp/oa-verify14-0018/targeted-build/tests/oa_panel_simplify_20261214.test.js \
    /tmp/oa-verify14-0018/targeted-build/tests/oa_delete_confirm_20261218.test.js \
    /tmp/oa-verify14-0018/targeted-build/tests/oa_wave3_app_backtest.test.js
(node --test rc=0)
```

原文摘要：

```text
# tests 19
# pass 19
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

## 4. 类型检查 / 构建新鲜度

```console
$ npm run typecheck:app
> tsc -p tsconfig.app.json
(rc=0)

$ bash scripts/build-wave3-release.sh --check
✓ built in 16.44s
wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js
wave3 bundle sha256: a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3
(rc=0)
```

## 5. 新问题

**无。** 本轮未发现新的产品问题；窄屏 6 档视口全部通过。未改业务源码（报告 + 证据）。

## 6. 结论

- **Beta head**: PASS（`f88fc86dd4a80d94477a0e1aa75b95564d2babc3`，冒烟前后 `ls-remote` 一致）。
- **去重**: verify13（PR 7184）四项结论直接引用，未重复验证。
- **新增/未验项（窄屏）**: PASS（6 档视口 103/103，真 Worker + 真浏览器，rc=0）。
- **测试/构建**: PASS（定向 19/19、typecheck rc=0、release `--check` rc=0）。
- **Merge**: N/A in this lane；本报告分支只是已结算待合，合并后才算完成。

OA-BETA-VERIFY14-DONE
