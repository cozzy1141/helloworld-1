# 右侧面板默认收起 + 空态去重 + 导入收进 ⋯ 菜单（OA-PANEL-DEFAULT-20261214）

- 分支：`fix/one-agent-panel-default-20261214`（**已 rebase 到 `origin/beta` `829fb25`**，**未合入** beta/main）
- 原基线：`705c692`（克隆时）；rebase 后与 beta 上的 `OA-UI-RESIDUAL-20261214`（`59d4e83`）叠加
- 隔离克隆：`/work/one-agent-panel-default-20261214-r2`（未使用共享 `/work/one-agent`）
- 临时产物：`/tmp/lane-oa-panel-default/`
- marker：`OA-PANEL-DEFAULT-20261214-DONE`

## 0. Gate0（写入前落点确认）

| 检查 | 实测 | 结论 |
|---|---|---|
| hostname ≠ `hcss-ecs-47d5` | `63f6b3cca5a8` | 通过 |
| `/work` 存在 | 是（`one-agent`、`gitcred-stage` 等） | 通过 |
| 磁盘可用 > 20G | `overlay 108G，可用 103G` | 通过 |

克隆用 staged 凭据（无匿名克隆）：

```
git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' \
    clone https://github.com/stickland1101/one-agent.git /work/one-agent-panel-default-20261214-r2
git fetch origin beta && git checkout -b fix/one-agent-panel-default-20261214 origin/beta
```

> 说明：本 lane 跨过一次运行环境迁移（原容器租约中断），代码与回测均在新容器内从头重跑并重新取证，证据文件时间戳以本目录为准。

## 1. 现场复核（先讲清与上一轮的差异）

线上 `agent.stickland.top` 至今仍跑旧 bundle，不是 beta 源码的产物：

| 证据 | 实测 |
|---|---|
| 线上入口 | `index.html` → `assets/wave3-app-DnlQ1-1E.js` |
| 线上仍有三步卡 | 该 bundle 命中 `onboarding-task`×1、`1 新建任务`×1、`oa-empty-state`×6 |
| 线上没有 ⋯ 菜单 | 该 bundle 中 `sidebar-overflow` 出现 **0** 次 |
| 仓库入口也未切换 | `origin/beta:public/index.html` 仍指向 `assets/index-5285dcbc10.js`（`wave3-app` 出现 0 次） |

结论：上一轮 `OA-PANEL-SIMPLIFY`（beta `1038949`）的源码改动**没有发布到线上**，所以现场仍是「面板默认展开 / 空态三步卡 / 导入占主侧栏」。且上一轮把右栏默认值推导成「未配置就自动展开」，即便发布也不满足本轮要求 —— 本轮直接改默认值。

> 本 lane 不做生产切换：切入口要跑 `scripts/build-wave3-release.sh`（改写 `public/index.html`）再 `scripts/deploy.sh` 上 Cloudflare，需要生产凭据与发布批准，不属于本分支写入范围。线上真机验证因此用**本分支构建产物 + 真 Chromium** 完成（见 §3.3）。

## 2. 改动

### 2.1 右侧面板默认收起，只认用户偏好

`src/app/ui-prefs.ts:58`、`src/app/wave3-app.tsx:1691-1700`

```
用户点过展开/收起（oa-ui-right-panel-v1 = open|closed） → 听用户的
没点过（含刷新后）                                     → 收起
```

- `resolveRightPanelOpen(preference)` 去掉 `setupComplete` 形参，不再由「是否已配置」推导默认值；未配置首屏也不再自动弹开。
- 随之删除只为「刷新后保持收起」而存在的隐形状态 `oa-ui-setup-done-v1`（`SETUP_DONE_KEY` / `markSetupDone` / `isSetupMarkedDone` 及 `composerReady` 副作用整块移除）。
- 所有「打开设置」入口统一走 `setRightPanelOpen(true)`（会落偏好）：顶栏设置按钮、右栏 `收起`、空态入口、错误 toast 的 settings 动作、凭证引导「去填写」（原来 toast / 凭证引导用的是不落偏好的 `setRightOpen`）。
- 说明文字删繁：开发者模式那行由「会话 ID、会话树、JSONL 导入导出与调试面板只在这里露出。普通使用无需开启。」缩为「会话 ID、会话树与调试面板只在这里露出。」（导入已不是调试面，见 §2.3）。

### 2.2 空态：一句引导 + 真正缺的那一步

`src/app/wave3-app.tsx:2418-2440`

改前（beta 源码）：标题 `从一个想法开始` + 引导句 + 示例按钮 + 「还差一步：填上网关与 API key」，而发送区下方同时还有「未配置网关地址和 API key · 去配置」——同一件事说两遍，且金库锁定时指向的还是错的步骤。

改后（同一块只有 1 个入口，未新增任何说明文字）：

| 状态 | 空态内容 |
|---|---|
| 能发送 | `描述你要做的事，one-agent 会自己规划并执行。` + 一行示例（点击填入输入框） |
| 金库锁定 | 只有 `解锁金库`（点开侧栏金库解锁） |
| 缺网关/key | 只有 `填上网关与 API key`（点开右栏） |

即：不再重复「新建任务」「发送消息」，也不会在 vault 部署里指错下一步；未配置时只留一个 CTA，发送区那行解释已由 `send-disabled-reason` 单点承担。`h2` 与 `.oa-empty-setup` 的样式一并删除。

### 2.3 导入会话 JSONL 收进 ⋯ 菜单

`src/app/wave3-app.tsx:2160-2230`

- 侧栏品牌行 `⋯`（`sidebar-overflow`）不再被 `devMode` 整块包住：默认壳里就有，菜单默认 `data-open=false`（`display:none`，不进 tab 序），点开才出现 `导入会话 JSONL`（`session-import`）。
- 菜单之外没有任何导入按钮（旧的全宽 `.oa-session-import` 行早已删除）。
- `导出当前会话` 与行内 `导出 JSONL` 仍只在开发者模式（内部格式，`OA-HIDE-DEBUG` 语义保留），行内导出/删除保持上一轮的位置不动。

## 3. 回测

### 3.1 门禁

| 项 | 命令 | 结果 |
|---|---|---|
| typecheck | `npm run typecheck:app` | 通过（无输出） |
| build | `npm run build:wave3` | 通过，入口 `public/assets/wave3-app-Di-GaI-7.js` |
| 全量套件 | `bash tests/run_oa_wave3_full_suite.sh` | 776 项：773 通过 / 1 失败（既有，见 §3.4）/ 2 跳过 |

### 3.2 定向用例

| 套件 | 结果 |
|---|---|
| `bash tests/run_oa_panel_simplify_20261214.sh` | 13/13（本 lane 的核心锁：默认收起 / 空态恰好一个 CTA / 导入只在 ⋯ 内 / 导出仍限 dev） |
| `tests/oa_hide_debug_devmode_20261214.test.tsx`（同 harness 手工编译） | 2/2（`session-import` 从「默认不得有」改为「默认在 ⋯ 菜单内可达，且不是主界面按钮」） |
| `bash tests/run_oa_gap_q6_session_actions.sh` | 25/25 |
| `bash tests/run_oa_vault_flow_ux_20261214.sh` | 4/4 |
| `bash tests/run_oa_ui_residual_20261214.sh`（beta 上同文件叠加的 lane） | 4/4 |
| `bash tests/run_oa_wave3_app_backtest.sh` | 7/7 |

用例都是在断言新契约，没有放宽成「什么都不查」；`oa_panel_simplify` 新增了 `data-right-open="false"`、空态「恰好一个 CTA」、以及 `session-export-current` 仅开发者模式存在。

### 3.3 真机浏览器（真 Chromium 160，桌面 1440×900 + 窄屏 540×900）

构建产物 + 切换后的 `index.html` 本地静态服务；`python3 reports/oa-panel-default-20261214/browser-backtest.py` → **38/38 断言通过**（`assertions.json`，截图同目录）。

首屏计算样式（`dom-evidence.json`）：

| 视口 | `aside.oa-right` | 侧栏 | 主区 | 点开后 |
|---|---|---|---|---|
| 1440×900 | `display: none`，`0×0` | `0..280` | `x=280 w=1160` | `flex`，`x=1060 w=380`，`pref=open` |
| 540×900 | `display: none`，`0×0` | 抽屉 `x=-320 w=320` | `x=0 w=540` | 底部抽屉 `y=414 h=486`，`pref=open` |

- 「模型与网关」文字两个视口首屏均不可见。
- 空态（未配置、vault 部署）：`<section data-testid="empty-state"><p class="oa-empty-hint"><button data-testid="empty-open-vault">解锁金库</button></p></section>` —— 无 `onboarding-*`、无 `h2`、无「新建任务 / 发送消息」，恰好 1 个入口且指向真正卡住发送的那一步。
- 空态（填了网关 + 任意 key 之后，`ready-state.json`）：一句引导 + 示例按钮，`send-disabled-reason` 计数归 0（不再双重提示）。
- 导入：`⋯` 点击前不可见；点击后 `data-open=true`、`导入会话 JSONL` 可见且 `el.closest('[data-testid="sidebar-overflow-menu"]')` 为真；菜单外导入按钮计数 0。窄屏需先开侧栏抽屉（`data-drawer-open=true`），与既有窄屏形态一致。
- 偏好记忆：点顶栏设置 → `oa-ui-right-panel-v1=open`，刷新后仍展开；点 `收起` → `closed`，刷新后仍收起（两视口各一遍）。
- 两视口均无 `pageerror`。

### 3.4 全量套件

```
# tests 776
# pass 773
# fail 1     ← not ok 402 "P5 no asset/build-surface rollback rode along with the relink"
# skipped 2
```

唯一的失败与本分支无关，可在纯 beta 上复现：`tests/oa_pyodide_lockin_57a.test.ts` 的 P5 断言 `public/index.html` 必须引用 `<script type="module" src="/assets/wave3-app-*.js">`，而 `origin/beta` 的入口仍是 `assets/index-5285dcbc10.js`（`git show origin/beta:public/index.html`，rebase 后该文件依旧未变）。复现方式：把该测试指向一份只有 `origin/beta` 的 `public/index.html` + `src` + `worker` 的目录 ——

```
$ OA_REPO_ROOT=/tmp/oa-beta-pristine2 node --test tests/oa_pyodide_lockin_57a.test.js
#   （该目录只有 origin/beta 的 public/index.html + src + worker）
not ok 5 - P5 no asset/build-surface rollback rode along with the relink
# tests 5   # pass 4   # fail 1
```

同时 `git diff origin/beta -- public/index.html` 为空（本分支没碰入口文件），与 §1 的「构建产物存在、发布切换未执行」是同一根因：入口切换属于 release 步骤，不在本 lane 范围内。

### 3.5 rebase 后与 OA-UI-RESIDUAL 的合流点

rebase 时 `src/app/wave3-app.tsx` 有三处语义冲突，处理方式是「保留 beta 更好的那半，去掉重复的那半」：

| 冲突点 | beta（OA-UI-RESIDUAL） | 本分支 | 合流结果 |
|---|---|---|---|
| toast 的 settings 动作 | `focusApiKey()`（开面板 + 滚动/聚焦/高亮 API key） | `setRightPanelOpen(true)`（会落偏好） | 用 `focusApiKey()` —— 它内部已走 `setRightPanelOpen`，偏好照样记住 |
| 空态入口 | `还差一步：去配置`（`focusApiKey`） | 单一入口（vault 锁定 → 解锁金库，否则 → 填网关与 API key） | 结构与文案取本分支，点击行为取 beta 的 `focusApiKey` |
| 凭证引导「去填写」 | `focusApiKey()` | `setRightPanelOpen(true)` | 用 `focusApiKey()` |

结果：面板默认收起（本分支）与「点开即定位到真正该填的那个输入框」（beta）同时成立，没有出现两套打开逻辑。

> beta 在本 lane 收尾期间又前进了一个 lane（`f765718` "OA-MERGE6 picker-clip"），其改动集中在
> `src/providers/modelPicker.ts`、`modelMenuPlacement.ts`、`composerModels.ts` 与对应测试，
> 与本分支触及的 `ui-prefs.ts` / `wave3-app.tsx`（面板默认值、空态、侧栏 ⋯ 菜单）不重叠；
> 合入顺序由合并方决定，本分支不为此再 rebase 一次。

## 4. 与上一轮报告的关系

`reports/panel-simplify-20261214/report.md` 写的默认规则是「未配置 → 展开」，本轮明确废止：默认一律收起，缺什么由空态那一个入口承担。该报告引用的 `oa-ui-setup-done-v1` 标记也随之删除；历史报告保留原文不改。

## 5. 分支头

```
fix/one-agent-panel-default-20261214
OA-PANEL-DEFAULT-20261214-DONE
```

收尾时 `ls-remote` 实测（代码 + 用例 + 证据 + 本报告，均在这一个提交里；落在 `origin/beta`
`829fb25` 之上）：

```
35ca094c3a1ec30fc661439842eddfbca69387fd
```

若该值之后又前进了若干提交，那些只改 `reports/oa-panel-default-20261214/`（文档同步，
`git diff 35ca094..HEAD --stat` 只会列出 reports/），评审以 `35ca094` 为准：

```
$ git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/fix/one-agent-panel-default-20261214
```

只推了本分支；beta / main 未动，其他分支未删。
