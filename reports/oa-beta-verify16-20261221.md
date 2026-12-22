# OA-BETA-VERIFY16 — one-agent beta 线上复验（2026-12-21）

- **Task**: `fix/oa-beta-verify16-20261221` · marker `OA-BETA-VERIFY16-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify16-20261221`（纯报告；基线为远端 `beta`，不写 `main`/`beta`）
- **Isolated checkout**: `/work/one-agent-verify16-0205`（唯一后缀 `0205`；经 broker `insteadOf` 克隆，非共享 checkout）
- **Session tmp**: `/tmp/lane-0205-beta-verify16/`（构建、wrangler state、浏览器与日志均在其下）
- **Host**: `e45883165c6d`（12 位 hex 名称**不**单独作沙箱证明；`/work`、checkout、broker remote、insteadOf、凭据通路均已正面核对）
- **Verified beta head**: `b682f7d3919a5979adf5dd4c8952eb6def186cef`（`git ls-remote origin refs/heads/beta`，复验前后一致）
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`

## 0. Gate0

**PASS.**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | exists; isolated target `/work/one-agent-verify16-0205` | PASS |
| Target repo | isolated clone is a git repo (`git rev-parse --show-toplevel` = `/work/one-agent-verify16-0205`) | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` / `git@github.com:` → `code.stickland.top` broker（另有 cnb rewrite） | PASS |
| Credentials | `credential.helper=!cred-git-helper`，能力经 broker；凭据值未读取、未记录、未回显 | PASS |
| Disk | `df -h /work`: overlay 108G，**104G available**（≥20G） | PASS |
| hostname | `e45883165c6d`；仅作现场记录，不作沙箱证明 | N/A |

无阻塞门禁，未触发零写停止。

## 1. Beta head

进入 lane 时远端不存在 `fix/oa-beta-verify16-20261221`，按任务从 `origin/beta` 新建；`beta` 头为 `b682f7d`：

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
b682f7d3919a5979adf5dd4c8952eb6def186cef	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

复验结束前再次 `ls-remote`，`beta` 仍为 `b682f7d`（未前进）。本 lane 未改业务源码，报告基线即该头。

> 迁移说明：上一轮会话因网关错误迁移，控制面快照记录该分支 `head=b682f7d`、`dirty=false`、`work.patch` 0 字节；按 `.bridge-preserve/f8841e28/manifest.json` 重建隔离 checkout 后 HEAD 与快照一致，无代码丢失。

## 2. 定向回归测试

```console
$ mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)
$ ./node_modules/.bin/tsc "${SRC[@]}" /tmp/lane-0205-beta-verify16/jsdom-shim.d.ts \
    tests/oneagent_vault_removal_regression_20261218.test.ts \
    tests/oa_delete_confirm_20261218.test.tsx \
    tests/oa_ui_residual_20261214.test.tsx \
    tests/oa_sidebar_labels_20261215.test.tsx \
    tests/oa_wave3_app_backtest.test.tsx \
    tests/oa_header_brand_20261215.test.tsx \
    tests/model_picker_clip_v2_20261214.test.ts \
    --outDir /tmp/lane-0205-beta-verify16/targeted-build --rootDir . \
    --target ES2022 --module ESNext --moduleResolution Bundler --jsx react-jsx \
    --strict --skipLibCheck --rewriteRelativeImportExtensions --types node \
    --lib ES2022,DOM,DOM.Iterable
(tsc rc=0)

$ OA_REPO_ROOT=/tmp/lane-0205-beta-verify16/targeted-build node --test \
    /tmp/lane-0205-beta-verify16/targeted-build/tests/oneagent_vault_removal_regression_20261218.test.js \
    /tmp/lane-0205-beta-verify16/targeted-build/tests/oa_delete_confirm_20261218.test.js \
    /tmp/lane-0205-beta-verify16/targeted-build/tests/oa_ui_residual_20261214.test.js \
    /tmp/lane-0205-beta-verify16/targeted-build/tests/oa_sidebar_labels_20261215.test.js \
    /tmp/lane-0205-beta-verify16/targeted-build/tests/oa_wave3_app_backtest.test.js \
    /tmp/lane-0205-beta-verify16/targeted-build/tests/oa_header_brand_20261215.test.js \
    /tmp/lane-0205-beta-verify16/targeted-build/tests/model_picker_clip_v2_20261214.test.js
(node --test rc=0)
```

原文摘要：

```text
# tests 30
# suites 0
# pass 30
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

其中 `oneagent_vault_removal_regression_20261218` 断言 `src` 无金库 UI 文案/`VAULT_LOCKED` 分支，且 live 入口唯一、bundle 无金库残留。

## 3. 真浏览器冒烟（beta 提交的 live assets）

**模块**: `one-agent` Wave3 Web 应用 + 侧栏会话删除流 + 窄屏布局（侧栏抽屉 / 右侧设置面板 / composer）。
**运行方式**: 真实 Worker（`wrangler dev --local`）提供 beta 已提交的 `public/`；Playwright Chromium headless，桌面 1280×800 与窄屏 390×844；不新增任何说明标签/副标题。

Setup：

```console
$ git clone https://github.com/stickland1101/one-agent.git /work/one-agent-verify16-0205
$ cd /work/one-agent-verify16-0205 && git checkout -b fix/oa-beta-verify16-20261221 origin/beta
$ npm ci --no-audit --no-fund
(rc=0)

$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-0205-beta-verify16/wrangler-state --file schema.sql -y
(rc=0)

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8795 \
    --persist-to /tmp/lane-0205-beta-verify16/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8795
```

冒烟命令：

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-0205-beta-verify16/ms-playwright \
    node /tmp/lane-0205-beta-verify16/browser-tools/smoke.mjs
(smoke rc=0)
```

结果原文（脱敏，无凭据）：

```json
{
  "title": "one-agent",
  "httpRoot": 200,
  "vaultBodyTextHits": [],
  "vaultNodes": 0,
  "vaultRoutes": {
    "/vault": 404,
    "/invite": 404,
    "/library": 404
  },
  "deleteStep1": {
    "confirmShown": 1,
    "cancelShown": 1,
    "rowStillPresent": 1
  },
  "deleteCancel": {
    "confirmGone": true,
    "rowStillPresent": true
  },
  "deleteConfirm": {
    "toastText": "已删除会话「未命名会话」撤销",
    "undoShown": 1,
    "rowGone": true
  },
  "deleteUndo": {
    "rowRestored": true
  },
  "narrowInitialMetrics": {
    "innerWidth": 390,
    "docScrollWidth": 390,
    "docClientWidth": 390,
    "bodyScrollWidth": 390
  },
  "narrowHamburgerVisible": true,
  "narrowDrawer": {
    "dataDrawerOpen": "true",
    "sidebarBox": {
      "x": 0,
      "y": 0,
      "width": 320,
      "height": 844
    },
    "sidebarBefore": {
      "x": -320,
      "y": 0,
      "width": 320,
      "height": 844
    },
    "backdropVisible": true,
    "metrics": {
      "innerWidth": 390,
      "docScrollWidth": 390,
      "docClientWidth": 390,
      "bodyScrollWidth": 390
    }
  },
  "narrowRight": {
    "box": {
      "x": 0,
      "y": 388.25,
      "width": 390,
      "height": 455.75
    },
    "styles": {
      "position": "fixed",
      "width": "390px",
      "height": "455.75px",
      "maxHeight": "455.76px"
    },
    "scrimVisible": true,
    "metrics": {
      "innerWidth": 390,
      "docScrollWidth": 390,
      "docClientWidth": 390,
      "bodyScrollWidth": 390
    }
  },
  "narrowNewText": {
    "header": [],
    "composer": [],
    "right": []
  },
  "narrowComposerBox": {
    "x": 12,
    "y": 678.5,
    "width": 366,
    "height": 151.5
  },
  "narrowMetricsAfter": {
    "innerWidth": 390,
    "docScrollWidth": 390,
    "docClientWidth": 390,
    "bodyScrollWidth": 390
  },
  "consoleErrors": []
}
```

### 3.1 三项复验

| # | 项目 | 实测 | 判定 |
|---|---|---|---|
| 1 | 金库入口 | 正文无 `金库`/`解锁金库`/`设置金库`；`[data-testid*=vault]`/`a[href*=vault]` 节点 0；`/vault`、`/invite`、`/library` 均 404；回归测试另证 live 入口唯一且 bundle 无残留 | **PASS（已移除）** |
| 2 | 删除确认撤销 | 首次点「删除会话」只出现 `确认删除`/`取消`，会话仍在；取消后确认步消失且会话保留；确认后出现 6s 撤销 toast「已删除会话「未命名会话」撤销」，行移除；点「撤销」会话恢复 | **PASS** |
| 3 | 窄屏布局 | 390×844：`docScrollWidth=docClientWidth=390`（无横向溢出，抽屉/右面板/composer 打开后仍一致）；汉堡可见，侧栏从 `x=-320` 滑入 `x=0` 宽 320，backdrop 可见；右侧面板为底部 sheet（`position:fixed`、宽 390、高 455.75px = 54dvh，非全屏接管），scrim 可见；composer 位于 12..378 内 | **PASS** |

前端守则核查：对比 1280×800 与 390×844 下 `.oa-chat-header`、`.oa-composer-shell`、`.oa-right` 的可见文本，窄屏**新增文本为空**（`narrowNewText` 三项均为 `[]`）——没有为窄屏新增副标题/说明标签，差异只来自布局。

## 4. 构建 / 类型检查

```console
$ npm run typecheck:app
> tsc -p tsconfig.app.json
(rc=0)

$ bash scripts/build-wave3-release.sh --check
✓ built in 19.48s
wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js
wave3 bundle sha256: a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3
(rc=0)
```

## 5. 新问题

**无。** 本轮未发现新的产品问题；三项复验与冒烟均通过。未改业务源码（纯报告），故无需修复推送。

## 6. 结论

- **Beta head**: PASS（`b682f7d3919a5979adf5dd4c8952eb6def186cef`，冒烟前后 `ls-remote` 一致）。
- **三项复验**: PASS（金库入口已移除 / 删除二次确认+取消+撤销 / 窄屏布局无溢出且无新增说明标签）。
- **冒烟**: PASS（真实 Worker + 真浏览器关键页与关键操作，rc=0，console errors `[]`）。
- **测试/构建**: PASS（定向 30/30、typecheck rc=0、release `--check` rc=0）。
- **Merge**: N/A in this lane；本报告分支只是已结算待合，合并后才算完成。

OA-BETA-VERIFY16-DONE
