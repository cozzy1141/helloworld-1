# OA-BETA-VERIFY13 — one-agent beta 线上复验（2026-12-20）

- **Task**: `fix/oa-beta-verify13-20261220` · marker `OA-BETA-VERIFY13-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify13-20261220`（纯报告；基线为远端 `beta`，不写 `main`/`beta`）
- **Isolated checkout**: `/work/oa-verify13-2344`（唯一后缀；经 broker `insteadOf` 克隆，非共享 checkout）
- **Session tmp**: `/tmp/lane-oa-verify13-2344/`（TMPDIR、wrangler state、浏览器与日志均在其下）
- **Host**: `50f599bddf0e`（12 位 hex 名称**不**单独作沙箱证明；`/work`、broker remote、insteadOf、凭据通路均已正面核对）
- **Verified beta head**: `f88fc86dd4a80d94477a0e1aa75b95564d2babc3`（`git ls-remote origin refs/heads/beta`，复验前后一致）
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`

## 0. Gate0

**PASS.**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | exists; isolated target `/work/oa-verify13-2344` | PASS |
| Target repo | `/work/one-agent` is a git repo (`git rev-parse --show-toplevel`) | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` / `git@github.com:` → `code.stickland.top` broker（另有 cnb rewrite） | PASS |
| Credentials | `credential.helper=!cred-git-helper`，能力经 broker；凭据值未读取、未记录、未回显 | PASS |
| Disk | `df -h /work`: overlay 108G，**103G available**（≥20G） | PASS |
| hostname | `50f599bddf0e`；仅作现场记录，不作沙箱证明 | N/A |

无阻塞门禁，未触发零写停止。

## 1. Beta head

进入 lane 时 `beta=da81f48`；验证期间远端前进到 `f88fc86`（`fix/merge-oa-batch-bz-20261220`）。两者差异只有 3 个报告文件：

```console
$ git diff --stat da81f48..f88fc86
 reports/merge-oa-batch-bx-20261220/report.md | 95 ++++++++++++++++++++++++++++
 reports/merge-oa-batch-by-20261220/report.md | 98 ++++++++++++++++++++++++++++
 reports/merge-oa-batch-bz-20261220/report.md | 93 +++++++++++++++++++++++++++
 3 files changed, 286 insertions(+)
```

`src/`、`public/`、`tests/` 零差异，故将本分支重置到最终头 `f88fc86` 后重跑浏览器冒烟，证据均取自该头。

## 2. 真浏览器冒烟（beta 提交的 live assets）

**模块**: `one-agent` Wave3 Web 应用 + 设置/高级调试面板 + 侧栏会话删除流。
**运行方式**: 真实 Worker（`wrangler dev --local`）提供 beta 已提交的 `public/`；浏览器 Playwright Chromium headless，视口 1280×800；不新增任何说明标签/副标题。

Setup 命令：

```console
$ git clone https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git /work/oa-verify13-2344
$ cd /work/oa-verify13-2344 && git checkout -b fix/oa-beta-verify13-20261220 origin/beta
$ npm ci --no-audit --no-fund
(rc=0)

$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-oa-verify13-2344/wrangler-state --file schema.sql -y
(rc=0)

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8794 \
    --persist-to /tmp/lane-oa-verify13-2344/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8794
```

浏览器工具只装在会话 tmp（`/tmp/lane-oa-verify13-2344/browser-tools` + `ms-playwright`），未写入仓库。

确切冒烟命令与 rc：

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-verify13-2344/ms-playwright \
    node /tmp/lane-oa-verify13-2344/browser-tools/smoke.mjs
(smoke rc=0)
```

结果原文（脱敏，无凭据）：

```text
GET /: HTTP 200
title: one-agent
vault body text hits: []
vault nodes: []
vault routes status: {"/vault":404,"/invite":404,"/library":404}
hint: {"placeholder":"输入任务","textareaAria":"Message","reasonText":"未配置网关地址和 API key · 去配置","reasonAria":"未配置网关地址和 API key","composerUnconfiguredTexts":["未配置网关地址和 API key","未配置网关地址和 API key"],"composerUnconfiguredCount":2}
hint both missing, panel open: {"placeholder":"输入任务","reasonText":"未配置网关地址和 API key · 去配置","reasonAria":"未配置网关地址和 API key","visibleComposerUnconfigured":["未配置网关地址和 API key · 去配置"],"visibleComposerCount":1}
hint gateway set, key missing: {"placeholder":"输入任务","reasonText":"未配置 API key · 去配置","reasonAria":"未配置 API key","visibleComposerUnconfigured":["未配置 API key · 去配置"],"visibleComposerCount":1}
hint both set: {"placeholder":"输入任务，Enter 发送，Shift+Enter 换行","reasonText":null,"reasonAria":null,"visibleComposerUnconfigured":[],"visibleComposerCount":0}
hint key set, gateway missing: {"placeholder":"输入任务","reasonText":"未配置网关地址 · 去配置","reasonAria":"未配置网关地址","visibleComposerUnconfigured":["未配置网关地址 · 去配置"],"visibleComposerCount":1}
去配置 activeElement: {"tag":"INPUT","testid":"api-key","placeholder":"粘贴你的 API key"}
session row id: d9e2e781-894f-44d9-9bd8-3dd4ed371343
delete step1: {"confirmShown":1,"cancelShown":1,"rowStillPresent":1}
delete cancel: {"confirmGone":true,"rowStillPresent":true}
delete confirm: {"toastText":"已删除会话「未命名会话」 撤销","undoShown":1,"rowGone":true}
delete undo: {"rowRestored":true}
catalog ui: {"generationUsage":"usage in=0 out=0 cost=$0.000000 (none) · session in=0 out=0cost=$0.000000 (catalog 2026-12-20)","providerStatus":"注册表：anthropic✓ · openai✓ · google✓ · openrouter✓ · deepseek✓； 目录快照模型 396 个","settingsStatus":"未配置网关地址和 API key"}
catalog meta: {"fetchDate":"2026-12-20","fetchedAt":"2026-12-20T12:14:11.532Z","modelCount":396}
console errors: []
```

### 2.1 四项复验

| # | 项目 | 实测 | 判定 |
|---|---|---|---|
| 1 | 金库入口 | 页面正文无 `金库`/`解锁金库`/`设置金库`；`[data-testid*=vault]`/`a[href*=vault]` 节点 0；`/vault`、`/invite`、`/library` 均 404；live 主入口 `wave3-app-oImO4-4a.js`（6,728,798 bytes）对 `VAULT_LOCKED`/`解锁金库`/`设置金库`/`VaultUnlockPanel`/`secret-vault` 的 `grep -c` 全为 `0` | **PASS（已移除）** |
| 2 | 删除二次确认 | 第一次点「删除会话」只出现 `确认删除`/`取消`，会话仍在；取消后确认步消失且会话保留；确认后 6s 撤销 toast「已删除会话「未命名会话」 撤销」，行移除；点「撤销」会话恢复 | **PASS** |
| 3 | models.dev 目录来源时间 | 高级/调试面板显示 `(catalog 2026-12-20)`，与 `src/providers/_meta.json` 的 `fetchDate=2026-12-20`（`fetchedAt=2026-12-20T12:14:11.532Z`）一致；`目录快照模型 396 个` 与 `modelCount=396` 一致；未出现过期警告 | **PASS** |
| 4 | 未配 key 提示重复 | composer 占位符为中性 `输入任务`（不再是 blocker 句）；`.oa-composer-shell` 内可见 blocker 句**恰好 1 处**（`未配置网关地址和 API key · 去配置`）；仅网关缺失、仅 key 缺失时同样各 1 处；reason 行的 `aria-label` 是同一句的可访问名称，不是第二个可见提示；点「去配置」落到 `INPUT[data-testid="api-key"]` | **PASS** |

补充说明（非新问题）：

- 设置面板打开时，`settings-status` 会复述同一条件（`未配置网关地址和 API key`）。这是面板自身状态，不属于 composer 的第二个提示；verify11 已按此口径判定。
- 目录来源时间位于开发者模式下的「高级 / 调试」面板；默认界面不显示内部实现细节，符合既有前端守则。

## 3. 定向回归测试

按仓库常规 tsc 参数只编译相关测试（`@types/jsdom` 未安装，用一行 ambient shim）：

```console
$ mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)
$ ./node_modules/.bin/tsc "${SRC[@]}" /tmp/lane-oa-verify13-2344/jsdom-shim.d.ts \
    tests/oneagent_vault_removal_regression_20261218.test.ts \
    tests/oa_delete_confirm_20261218.test.tsx \
    tests/providers_catalog.test.ts \
    tests/oa_ui_residual_20261214.test.tsx \
    tests/oa_error_toast_v2_20261214.test.tsx \
    tests/oa_wave3_app_backtest.test.tsx \
    --outDir /tmp/lane-oa-verify13-2344/targeted-build --rootDir . \
    --target ES2022 --module ESNext --moduleResolution Bundler --jsx react-jsx \
    --strict --skipLibCheck --rewriteRelativeImportExtensions --types node \
    --lib ES2022,DOM,DOM.Iterable
(tsc rc=0)

$ OA_REPO_ROOT=/tmp/lane-oa-verify13-2344/targeted-build node --test \
    /tmp/lane-oa-verify13-2344/targeted-build/tests/oneagent_vault_removal_regression_20261218.test.js \
    /tmp/lane-oa-verify13-2344/targeted-build/tests/oa_delete_confirm_20261218.test.js \
    /tmp/lane-oa-verify13-2344/targeted-build/tests/providers_catalog.test.js \
    /tmp/lane-oa-verify13-2344/targeted-build/tests/oa_ui_residual_20261214.test.js \
    /tmp/lane-oa-verify13-2344/targeted-build/tests/oa_error_toast_v2_20261214.test.js \
    /tmp/lane-oa-verify13-2344/targeted-build/tests/oa_wave3_app_backtest.test.js
(node --test rc=0)
```

原文摘要：

```text
# tests 25
# pass 25
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

models.dev 快照契约（`.mts` 直接跑）：

```console
$ node --test tests/vendor_models_dev.test.mts
(rc=0)
# tests 3 / # pass 3 / # fail 0
```

catalog 韧性回测（文档示例夹具 `index-907c42b0c2.js` 在本仓不存在；改用仓库已有的 `tests/fixtures/legacy-index/index-01cb5d1829.js`，非失败）：

```console
$ python3 tests/catalog_resilience_v28_backtest.py --js tests/fixtures/legacy-index/index-01cb5d1829.js
(rc=0)
RESULT 11/11
FINAL: ALL PASS
```

## 4. 构建 / 类型检查

```console
$ npm run typecheck:app
> tsc -p tsconfig.app.json
(rc=0)

$ bash scripts/build-wave3-release.sh --check
✓ built in 25.75s
wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js
wave3 bundle sha256: a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3
(rc=0)
```

## 5. 新问题

**无。** 本轮未发现新的产品问题；四项复验均通过。未改业务源码（纯报告）。

## 6. 结论

- **Beta head**: PASS（`f88fc86dd4a80d94477a0e1aa75b95564d2babc3`，冒烟前后 `ls-remote` 一致）。
- **四项复验**: PASS（金库入口已移除 / 删除二次确认+撤销 / 目录来源时间与快照一致 / 未配 key 提示单处可见）。
- **冒烟**: PASS（真实 Worker + 真浏览器关键页与关键操作，rc=0，console errors `[]`）。
- **测试/构建**: PASS（定向 25/25、vendor 3/3、catalog 韧性 11/11、typecheck rc=0、release `--check` rc=0）。
- **Merge**: N/A in this lane；本报告分支只是已结算待合，合并后才算完成。

OA-BETA-VERIFY13-DONE
