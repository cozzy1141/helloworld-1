# one-agent beta 提升前置审计（2026-12-18）

- marker：`ONE-AGENT-BETA-PREFLIGHT-20261218-DONE`
- 报告分支：`fix/one-agent-beta-preflight-20261218`（从 `beta` 切出，只新增本文件）
- 会话目录：`/tmp/lane-oa-preflight-20261218/`
- 隔离 clone：`/work/one-agent-preflight-20261218-oa61218`
- 提升本身不在本 lane 执行（不合并 beta/main、不提升、不部署）。

## 0. Gate0 与双头

Gate0 **PASS**：

- hostname=`d1a95a89c38f`（12 位 hex 本身不能证明沙箱，按要求正面核 `/work`）。
- `/work` 真实存在（含 `bridge`、`colab-lab`、`newapi` 等工作区）；`df -h /work` 可用 107G（≥20G）。
- `git config --global --get-regexp 'url\..*\.insteadof'` 已有 GitHub→broker rewrite：
  `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`。
- 隔离 clone 成功；`git ls-remote` 有头。

现场 `ls-remote` 双头（2026-12-18T03:14Z）：

```text
46df8ae981b464af436d56386ce0ed6280d8fe21	refs/heads/beta
666b198c2d2197ab50b5240587656652a3708f05	refs/heads/main
```

- beta = `46df8ae981b464af436d56386ce0ed6280d8fe21`
- main = `666b198c2d2197ab50b5240587656652a3708f05`

## 1. 结论

**GO（无阻塞项）。** 四项审计均未发现阻止 beta 提升的问题；窄屏“真机”项诚实标为 UNKNOWN（见 §6）。

## 2. 四项证据

### (1) beta vs main 祖先关系 / beta-only 清单 / 能否 FF

命令与原文：

```console
$ MB=$(git merge-base origin/beta origin/main); echo $MB
666b198c2d2197ab50b5240587656652a3708f05
$ git merge-base --is-ancestor origin/main origin/beta && echo YES
YES
$ git merge-base --is-ancestor origin/beta origin/main && echo YES || echo NO
NO
$ echo "beta-only: $(git rev-list --count origin/main..origin/beta)  main-only: $(git rev-list --count origin/beta..origin/main)"
beta-only: 55  main-only: 0
```

- merge-base 就是 main 头：main 是 beta 的祖先。
- beta-only = 55 个提交；main-only = 0。
- **能否 FF：能。** `main → beta` 可 fast-forward（在 main 上 `git merge --ff-only beta` 即可）；反方向 `beta → main` 不是 FF（因为 beta 多 55 个提交），但提升方向是 main 前进到 beta，所以是 FF 路径。
- 55 个 beta-only 提交完整清单见附录 A（含 eval-nowrite、release-entry、stale-bundle、delete-confirm、vault 移除等）。

### (2) 金库移除是否真落地

结论：**已落地**。源码/worker/scripts 无本地金库入口，只剩解释历史错误码的注释；主入口 bundle 无金库残留。

证据：

```console
$ rg -n -i 'vault' src worker scripts
src/app/error-plain.ts:5:  * (`生成失败：credential resolution failed: VAULT_LOCKED`). New failures already
src/app/error-plain.ts:18: *   - Pure functions: no network, no vault, no secret access.

$ rg -n '金库|解锁金库' src worker public scripts
（0 行）

$ rg -n -i 'vault' public
public/assets/wave3-app-anthropic-messages-rfWHXdxR.js  # 第三方 SDK 的远端 /v1/vaults/... API 路径
public/assets/wave3-app-anthropic-messages-BJMb0E30.js  # 回滚闭包中的同一 SDK 代码
public/assets/wave3-app-openai-prompt-cache-BmLgioFH.js # 第三方 SDK 的 /vaults/... API 路径
```

- `src/app/error-plain.ts:5` 只是把**历史已存**的 `VAULT_LOCKED` 原文映射成中文一行；`:18` 是“无 vault、无 secret 访问”的注释。`src/providers/settings.ts:1-8`、`:202` 说明 API key 直接存浏览器站点存储，无 passphrase、无 unlock。
- `public/` 中 3 处 `vault` 是供应商 SDK 的远端 API 路径字符串（`/v1/vaults/${id}/credentials`），不是本地金库/解锁入口；live 主入口 `wave3-app-CHuEiZOY.js` 与回滚入口 `wave3-app-CQfSJAWS.js` 的 `grep -c -i vault` 均为 **0**。
- beta 中含移除提交 `46e4246 fix(vault): 移除本地金库...` 及其合并 `04e4c9c`。
- 回归守卫 `tests/oneagent_vault_removal_regression_20261218.test.ts`（`REMOVED_FILES:25`、`FORBIDDEN_UI_TOKENS:38`、`FORBIDDEN_RUNTIME_TOKEN:39`）按仓内 tsc→node 方式真跑：

```console
$ ./node_modules/.bin/tsc tests/oneagent_vault_removal_regression_20261218.test.ts --outDir /tmp/lane-oa-preflight-20261218/vaulttest --rootDir . --target ES2022 --module ESNext --moduleResolution Bundler --strict --skipLibCheck --rewriteRelativeImportExtensions --types node --lib ES2022,DOM,DOM.Iterable
tsc rc=0
$ node --test /tmp/lane-oa-preflight-20261218/vaulttest/tests/oneagent_vault_removal_regression_20261218.test.js
# tests 3
# pass 3
# fail 0
```

### (3) bundle/release 入口：仓内 bundle 是否落后源码、选 bundle 是否仍会选陈旧 wave3

结论：**不落后；选择逻辑不会再静默选陈旧 wave3。**

- live 入口：`public/index.html:42` → `<script type="module" ... src="/assets/wave3-app-CHuEiZOY.js">`。
- release 脚本已改为先构建到一次性临时目录，再从**该目录**选入口（`scripts/build-wave3-release.sh:6-16`），不再从 `public/assets` 全量挑：

```bash
build_dir=$(mktemp -d "${TMPDIR:-/tmp}/oa-wave3-release.XXXXXX")   # :9
npm run build:wave3 -- --outDir "$build_dir"                       # :13
entry=$(python3 scripts/wave3_entry.py select --dir "$build_dir/assets")  # :14
```

- `scripts/wave3_entry.py:73-95` 的 `select` 要求“恰好一个含 marker 的 `wave3-app-*.js`”，0 个或多个都退出 1。
- 本次真构建（`npm run build:wave3 -- --outDir /tmp/lane-oa-preflight-20261218/build`，rc=0）后：

```console
$ python3 scripts/wave3_entry.py select --dir /tmp/lane-oa-preflight-20261218/build/assets
wave3-app-CHuEiZOY.js
$ sha256sum /tmp/lane-oa-preflight-20261218/build/assets/wave3-app-CHuEiZOY.js public/assets/wave3-app-CHuEiZOY.js
46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629  /tmp/lane-oa-preflight-20261218/build/assets/wave3-app-CHuEiZOY.js
46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629  public/assets/wave3-app-CHuEiZOY.js
```

  即：仓内 live bundle 与当前源码重建结果**逐字节一致**（同 hash），不存在“bundle 落后源码”。
- 5902 NO-GO 根因复核：把 live 与回滚两个含 marker 的 bundle 同时放进一个目录，`select` 会拒绝而不是任选：

```console
$ python3 scripts/wave3_entry.py select --dir /tmp/lane-oa-preflight-20261218/mixed
expected exactly one wave3-app bundle containing 'mcp-server-retry' in /tmp/lane-oa-preflight-20261218/mixed, found 2: wave3-app-CHuEiZOY.js, wave3-app-CQfSJAWS.js
rc=1
```

- `8c4d33a`（stale-bundle 清理报告）已经 `8d50807` 合入 beta；`d45ac7c`（选当前 wave3）与 `9ac1ef3`（重建并把 index 指到 CHuEiZOY）也在 beta 中。`public/assets` 中比本次新构建多出的 19 个 `wave3-app-*` 文件恰好是保留的一套回滚闭包（`CQfSJAWS` + 18 个 unique chunk，报告 `reports/one-agent-stale-bundle-cleanup-20261218/report.md` 已记录），不是无名陈旧文件。

### (4) 窄屏 540px

静态 CSS 核查（`src/app/wave3-app.tsx`）：

- `:3228 @media (max-width: 767px)`：侧栏变为 `position:fixed` 抽屉（`:3229-3236`，宽 `min(84vw,320px)`），汉堡按钮显示（`:3242`），composer dock 收窄（`:3249`），右面板变为底部 sheet（宽 100%、`62dvh`、`border-radius: 18px 18px 0 0`）。
- `:3440 @media (max-width: 767px)`：右面板 `54dvh`（全屏 `72dvh`），表单改单列（`:3451`），模型按钮上限 168px。
- `:3308 @media (max-width: 640px)`：全局搜索层 padding 收紧、结果区 56vh。
- `:3359` 模型菜单 `min-width: min(240px, calc(100vw - 20px))`；toast `max-width: min(560px, calc(100% - 24px))`——在 540px 下均不超宽。
- 主内容 `.oa-center`（`:3086`）为 `width:100%; max-width:935px`，composer（`:3120`）为 `min(935px, calc(100% - 24px))`，窄屏规则下无固定 `min-width`。

真实启动 + 540px 布局实测（Playwright + Chromium headless，本地 `python3 -m http.server 8123 --directory public`）：

```text
httpStatus 200
vw 540, scrollWidth 540, clientWidth 540, horizontalOverflow false
app 540x800; main 540x800; center 540x625; header 508x44 @x=16; composer 516x78 @x=12
sidebar 320 @x=-320（初始 off-canvas）
右面板打开后：position fixed, 540x432 @y=368, scrollWidth=540=clientWidth
侧栏抽屉打开后：x=0, w=320, transform=matrix(1,0,0,1,0,0)
consoleErrors []
```

即 540px 下无横向溢出，侧栏/右面板按窄屏规则变为抽屉/底部 sheet，且都在视口内。

## 3. 冒烟

| 模块 | 确切命令 | 结果原文（脱敏） |
|---|---|---|
| 构建 | `npm run build:wave3 -- --outDir /tmp/lane-oa-preflight-20261218/build` | rc=0；`✓ built in 18.09s`；入口 `wave3-app-CHuEiZOY.js` |
| 入口选择 | `python3 scripts/wave3_entry.py select --dir /tmp/lane-oa-preflight-20261218/build/assets` | rc=0；`wave3-app-CHuEiZOY.js` |
| bundle 一致性 | `sha256sum <fresh>/wave3-app-CHuEiZOY.js public/assets/wave3-app-CHuEiZOY.js` | 两者均为 `46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629` |
| 陈旧选择拒绝 | `python3 scripts/wave3_entry.py select --dir /tmp/lane-oa-preflight-20261218/mixed`（mixed = live + 回滚） | rc=1；`expected exactly one ... found 2` |
| 本地服务 | `python3 -m http.server 8123 --bind 127.0.0.1 --directory public` | 服务启动，访问见下 |
| 入口页 | `curl -s -o /dev/null -w '%{http_code} %{size_download}B %{content_type}' http://127.0.0.1:8123/` | `200 3249B text/html` |
| 主 JS | `curl ... /assets/wave3-app-CHuEiZOY.js` | `200 6726960B text/javascript` |
| 样式 | `curl ... /assets/index-7282b95bd7.css` | `200 55584B text/css` |
| 日志脚本 | `curl ... /assets/pi-logger-c5fd8d090d.js` | `200 7778B text/javascript` |
| 目录数据 | `curl ... /assets/catalog-data-v3.js` | `200 140285B text/javascript` |
| favicon | `curl ... /favicon.1e6bda1f.ico` | `200 139538B image/vnd.microsoft.icon` |
| 540px 真渲染 | Playwright Chromium，viewport 540x800，`page.goto('http://127.0.0.1:8123/')` + 交互测量 | HTTP 200；`horizontalOverflow=false`；console errors=[]；右面板/抽屉尺寸见 §2(4) |
| 金库回归守卫 | 见 §2(2) 的 tsc + `node --test` | `# tests 3 / # pass 3 / # fail 0` |

## 4. UNKNOWN（单列，未冒充 OK）

- **真机窄屏**：无物理手机/平板，未验证真实设备上的字体度量、触摸、`env(safe-area-inset-bottom)`、iOS Safari 动态视口（`dvh` 行为）。目前只有 Chromium headless 540px 的真实布局引擎结果。待有真机/真浏览器的人补。
- **线上部署状态**：本 lane 不部署，也没有可核的线上 URL；生产入口是否已更新为 beta bundle 未核。待 supervisor/部署 lane 补。
- **全量回归套件**：本 lane 未跑 684 项全量套件（只跑了金库守卫 + 构建/入口/540px 冒烟）；不是失败，只是覆盖边界。待提升前主会话按需补。

## 5. 新问题

无。（`public/` 里 3 处第三方 SDK 的远端 `/vaults/...` API 字符串是供应商代码，不是本地金库入口，按信息记录，不阻塞。）

## 6. 阻塞项清单

无。

## 附录 A：beta-only 55 个提交（`origin/main..origin/beta`，旧→新）

```text
7f9734c fix(ui): 金库区去调试前缀 + 按状态只显一个适用动作（OA-VAULT-ACTIONS-20261214）
b1ab382 docs(report): 记录 OA-VAULT-ACTIONS-20261214 head 实测
e7d21f5 fix(ui): historical generation errors render as one Chinese line, closable and collapsed detail
f47d08f Merge remote-tracking branch 'origin/fix/one-agent-vault-actions-20261214' into beta
47496a8 Merge remote-tracking branch 'origin/fix/one-agent-error-plain-20261214' into beta
8c8054f ui: strip explainer copy, keep labels and placeholders (OA-STRIP-EXPLAINERS-20261214)
5a3a2b7 docs(strip-explainers): record beta drift during lane
ee135f3 fix(ui): 删会话给 6s 撤销 toast，带会话标题（OA-DELETE-CONFIRM-20261214）
46e4246 fix(vault): 移除本地金库，网关与 API key 直接存浏览器并即时可用
20ac907 docs(report): OA-REMOVE-VAULT-20261214 报告与浏览器证据
3998627 docs(report): OA-DELETE-CONFIRM-20261214 证据与结论
25b58a9 docs(report): 记录 OA-REMOVE-VAULT-20261214 分支 head
1eefc31 docs(report): 记录 beta 前进后的金库分支冲突解析口径
0a121dc docs(report): head 记录改为可复核口径
9075de9 Merge remote-tracking branch 'origin/fix/one-agent-strip-explainers-20261214' into beta
1a28702 Merge remote-tracking branch 'origin/fix/one-agent-delete-confirm-20261214' into beta
04e4c9c Merge remote-tracking branch 'origin/fix/one-agent-remove-vault-20261214' into beta
93d580f fix(ui): 删除“打开工作区”误导入口，设置只留标题栏入口（OA-WORKSPACE-LABEL-20261214）
9c3213f docs(report): 记录 OA-WORKSPACE-LABEL-20261214 分支 head
c0bd921 fix(ui): close global search on Escape regardless of focus (OA-SEARCH-ESC-20261214)
18a5222 fix(picker): pin Auto and Auto Router at the top of the model picker
ed84642 docs(report): OA-AUTO-PIN-20261214 evidence and browser backtest
451960a Merge remote-tracking branch 'origin/fix/one-agent-search-esc-20261214' into beta
664ab02 Merge remote-tracking branch 'origin/fix/one-agent-workspace-label-20261214' into beta
388c94a Merge remote-tracking branch 'origin/fix/one-agent-auto-pin-20261214' into beta
944e03f fix(sidebar): drop internal labels and sync collapse a11y name
af49a18 fix(picker): default-collapse model groups and dedupe recent shortcuts
6b293af docs: add OA-SIDEBAR-LABELS-20261215 report and browser evidence
65280a3 docs(report): OA-PICKER-FOLD-20261215 evidence and browser backtest
831c2c2 Merge branch 'fix/one-agent-sidebar-labels-20261215' into beta
c013075 Merge branch 'fix/one-agent-picker-fold-20261215' into beta
19f7ecd fix(one-agent): dedupe header brand and use icon-only theme toggle
45528ec Merge branch 'fix/one-agent-header-brand-20261215' into beta
6de4dc1 fix(oa): restore legacy index bundles for CI backtests
e4046c5 docs(report): OA-LEGACY-ASSETS-1106 B1 fix verification
c3cf5e7 Merge commit 'e4046c5af2c8ee82d25aed0115bf279cedb9cd8f' into beta
f478127 fix(one-agent): keep only sidebar new-task entry (OA-NEW-ENTRY-20261215)
22a7974 Merge branch 'fix/one-agent-new-entry-20261215' into beta
f104b82 fix(ui): confirm before deleting a session (OA-DELETE-CONFIRM-20261218)
fc5c66b docs(audit): beta promotion audit + vault removal regression guard (OA-BETA-PROMOTE-AUDIT-20261218)
fa06f09 test(ui): walk the delete confirmation in the residual session test (OA-DELETE-CONFIRM-20261218)
84427c5 docs(audit): record final suite count and marker (OA-BETA-PROMOTE-AUDIT-20261218)
8ae7f9e Merge remote-tracking branch 'origin/fix/one-agent-beta-promote-audit-20261218' into fix/one-agent-release-entry-20261218
6ebc7f3 Merge remote-tracking branch 'origin/fix/one-agent-delete-confirm-20261218' into fix/one-agent-release-entry-20261218
d45ac7c fix(one-agent): select current wave3 bundle in release build (OA-WAVE3-ENTRY-20261215)
9ac1ef3 build(release): rebuild wave3 bundle and point index at CHuEiZOY (OA-RELEASE-ENTRY-20261218)
4e2c01f fix(eval): add --no-write so runner runs keep the git tree clean (OA-EVAL-NOWRITE-20261218)
fbb914a docs(release): record FAIL_TO_PASS/smoke report and sync delete-confirm DOM regression (OA-RELEASE-ENTRY-20261218)
08e862d Merge commit 'fbb914a710e992e23c2c5669fb668c546c79e269' into merge/one-agent-batch-20261218-c6f8f7fc
c79c3fe docs(report): checkpoint stale bundle audit (OA-STALE-BUNDLE-20261218)
8c4d33a docs(report): complete stale bundle audit; keep current + one rollback closure (OA-STALE-BUNDLE-20261218)
8d50807 Merge branch 'fix/one-agent-stale-bundle-cleanup-20261218' (8c4d33a) into beta [batch-b]
b10a967 fix(eval): keep the repo clean by default in the eval runner (OA-EVAL-NOWRITE-20261218)
9c2badd Merge prior lane branch history; keep current default no-write implementation (OA-EVAL-NOWRITE-20261218)
46df8ae Merge branch 'fix/one-agent-eval-nowrite-20261218' (9c2badd) into beta [MERGE-ONE-AGENT-EVAL-20261218]
```
