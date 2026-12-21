# OA-NARROW3B-20261221 — beta 窄屏布局复验与小组件修复

**OA-NARROW3B-DONE**

- **Task lane**: `fix/oa-narrow3b-20261221` · marker `OA-NARROW3B-DONE` · repo `one-agent`
- **Baseline**: `origin/beta` = `4dfb11f5fb5d433f9abc5d02cabad5c82df036da`（不是 `main`；未写 `main`/`beta`）
- **Isolated worktree**: `/work/one-agent-narrow3b-20261220-2341`（唯一后缀）
- **Session tmp**: `/tmp/lane-oa-narrow3b-2341/`（npm cache、Playwright 浏览器、构建站点、证据均在其下）
- **Host**: `05cfc6ffb7b1`（12 位 hex 名称**不**单独作沙箱证明；已正面核对 `/work` 与 broker 通路）
- **Scope**: 只做窄屏布局。未重做 verify31/32/33 的范围（会话导入导出、MCP 配置等），也未触碰其代码。

## 0. Gate0

| 检查 | 要求 | 实测 |
| --- | --- | --- |
| hostname | 不是控制面 `hcss-ecs-47d5` | `05cfc6ffb7b1`（仅现场记录）✅ |
| `/work` | 存在且可写 | 存在、可写 ✅ |
| 磁盘 | ≥ 20G | overlay 108G，可用 103G ✅ |
| git rewrite | GitHub → broker | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb）✅ |
| remote | broker，非匿名 GitHub | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` ✅ |

未读取、未回显任何凭据值。基线由 `git fetch origin beta` 得到，工作分支从 `origin/beta` 切出。

## 1. 方法

1. `npm ci --no-audit --no-fund`（rc=0），`npm run build:wave3`。
   源码改动前构建入口与 beta live 入口一致：`wave3-app-oImO4-4a.js`；
   修复后构建产物为 `wave3-app-Dksdo_lC.js`（仅用于本地验证，构建产物不提交）。
2. 静态服务构建后的 `public/`（`http://127.0.0.1:8943/`，`/api/logs/ingest` 返回 204）。
3. Playwright + Chromium Headless Shell 161，视口 **390×844** 与 **320×568**，
   `isMobile=true`、`hasTouch=true`，预置 5 条会话（含 3 条同名未命名会话与 1 条长标题）。
4. 逐状态回读 DOM 几何：空态、侧栏抽屉、新建任务 toast、设置底部 sheet、模型菜单、
   全局搜索、删除撤销 toast。每个状态都核对
   `innerWidth / documentElement.scrollWidth / body.scrollWidth`。

## 2. 复验结论（四项）

| 检查项 | 结论 |
| --- | --- |
| **no secondary description/labels** | 窄屏默认可见的次要文字只有功能性标签：分组「最近」、相对时间、模型 chip、设置状态行、开发者模式「已开启/已关闭」。没有解释性段落。beta 已把 composer placeholder 收敛为中性「输入任务」，禁用原因只由下方一行承担，未再重复。 |
| **layout explains** | 层级为 header → 消息区 → sticky composer；抽屉内是「新建任务 / 最近」；设置是底部 sheet，分段标题承担结构。无需额外说明文字。 |
| **no overflow/overlap** | 两个视口所有状态均 `scrollWidth == innerWidth`（390/390、320/320），无横向溢出。修复前存在下方 §3 的 toast 遮挡；修复后为 0。 |
| **key flows reachable** | 抽屉打开、新建任务、设置 sheet 开关、模型菜单、全局搜索均在真实浏览器中点击可达；无 console/page error。 |

## 3. 修复前发现并修复的小布局缺陷

| ID | 位置 | 修复前实测 | 处理 |
| --- | --- | --- | --- |
| N1 | 删除撤销 toast | 390：压住模型 chip `72×28`、原因行 `166×12`；320：压住模型 chip `104×28`、原因行 `160×17.2` | 窄屏把 toast 抬到 sticky composer 之上 |
| N2 | 新建任务 toast | 390：压住模型 chip `23×28`；320：`58×28` | 同上 |
| N3 | 顶部错误 toast | 窄屏 `top:56px`，与 header 底边（y=62）重叠 6px | 窄屏改为 `top:66px` |
| N4 | 触控目标 | header 图标 `30×32`、会话行 `⋯` `22×32` | 窄屏改为 44×44（仅触屏宽度断点内） |

**修改模块**：`src/app/wave3-app.tsx`（仅 CSS，无逻辑改动）。

未改的已知项（不是本轮的小 CSS 缺陷）：模型菜单作为底部锚定弹层会盖住 textarea（既有设计，改动涉及放置逻辑）；
模型 chip 长标签省略号（有意）；多条「未命名会话」可见文本相同（需要产品层面的副标题/短 id，非纯布局）。

## 4. Smoke（真实页面渲染）

- **Module**: `src/app/wave3-app.tsx`（构建为 `public/assets/wave3-app-Dksdo_lC.js`）
- **Script**: `reports/oa-narrow3b-20261221/smoke.mjs`
- **Exact command**:

```console
$ PLAYWRIGHT_MODULE=/tmp/lane-oa-narrow3b-2341/browser-tools/node_modules/playwright/index.mjs \
  PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oa-narrow3b-2341/ms-playwright \
  node reports/oa-narrow3b-20261221/smoke.mjs
```

- **Result**: `SMOKE PASS`，**rc=0**。390×844 与 320×568 共 30 项检查全部 PASS：
  无横向溢出；错误 toast 不压 header；抽屉可开；图标/行 ⋯ 触控目标均 ≥44；
  删除撤销 toast 与新建任务 toast 均不压模型 chip、不压原因行；设置、模型菜单、全局搜索可达；
  两档均无 page/console error。原始输出：`reports/oa-narrow3b-20261221/smoke-output.txt`。

配套静态/回归（不是 smoke 的替代）：

```console
$ npm run typecheck:app                 # rc=0
$ OUT=/tmp/lane-oa-narrow3b-2341/ui-residual bash tests/run_oa_ui_residual_20261214.sh   # 4/4 pass, rc=0
$ OUT=/tmp/lane-oa-narrow3b-2341/wave3-app bash tests/run_oa_wave3_app_backtest.sh       # 7/7 pass, rc=0
```

## 5. 新问题

**无新增问题。** N1–N4 是此前窄屏复验已暴露的遗留小缺陷，本轮已修复；
剩余项（模型菜单遮挡 textarea、未命名会话不可区分）已在 §3 记录，建议另开 lane 处理，
本 lane 不扩大改动面。

## 6. 分支

- 代码检查点：`90de229`（本报告随后提交；最终 tip 以远端为准）
- 只推本分支，可核：`git ls-remote origin refs/heads/fix/oa-narrow3b-20261221`
