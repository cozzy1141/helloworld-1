# OA-BETA-VERIFY35 — one-agent beta 复验（主题持久化 / 系统偏好跟随 + live 入口新鲜度）

- 任务分支：`fix/oa-beta-verify35-20261221`
- marker：`OA-BETA-VERIFY35-DONE`
- 判定：**PASS（主题行为 12/12）；发现并修复 1 个发布入口落后缺陷**
- 隔离工作区：`/work/one-agent-v35-010704-40208`（唯一后缀 `010704-40208`，git worktree）
- 本会话 tmp：`/tmp/lane-OA-BETA-VERIFY35-DONE`
- 执行主机：`bc0f764fe060`（12 位 hex，仅现场记录，**不作为沙箱证明**）

## 0. Gate0

| 检查 | 实际结果 | 判定 |
| --- | --- | --- |
| hostname | `bc0f764fe060`，不是 `hcss-ecs-47d5` | 不把 12-hex 当沙箱证明，继续正验证 |
| 目标仓库 | `/work/one-agent/.git` 存在（真实 checkout） | PASS（Gate0 条件满足） |
| 磁盘 | `df -h /work` → overlay 108G，可用 **105G** ≥ 20G | PASS |
| broker rewrite | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` 覆盖 `https://github.com/` 与 `git@github.com:`（另有 cnb 两条） | PASS，未改动 |
| credential helper | `credential.helper=!cred-git-helper` | PASS，未读取/回显凭据 |
| 取仓库方式 | 从既有 lease checkout `git worktree add` 到唯一后缀目录；未匿名 clone 私有仓库 | PASS |
| 推送范围 | 只推 `fix/oa-beta-verify35-20261221`；未推 `main`/`beta` | PASS |

## 1. beta 头与 main 祖先方向

`git ls-remote origin refs/heads/main refs/heads/beta`：

```text
d5cd4fdb717b970af22fd780bc1bad3b1e564619	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

在 `origin/beta` = `d5cd4fd` 上：

```text
$ git merge-base origin/main origin/beta
3a8c24422b27be5cdafda9020de4a05da7d85845
$ git merge-base --is-ancestor origin/main origin/beta; echo rc=$?
rc=0
$ git merge-base --is-ancestor origin/beta origin/main; echo rc=$?
rc=1
$ git rev-list --left-right --count origin/main...origin/beta
0	1032
$ git diff --stat origin/main origin/beta | tail -1
241 files changed, 24638 insertions(+), 11 deletions(-)
```

结论：**main 是 beta 的祖先**，beta 领先 main 1032 个提交。若把 beta 提升到 main，是 main 的 fast-forward；反向不成立。本 lane 未推送、未合并 `main`/`beta`。

## 2. 本轮选择的未覆盖面

- verify34 在飞（`7386`），其声明范围为：真浏览器/无头渲染关键页（含 390px 窄屏）、金库入口缺失、删除二次确认、未配置 key 提示。本轮**不重做**这些项。
- 主题此前只在 verify12 做过一次 `light→dark→light` 往返；**跨 reload 持久化、无存储值时跟随系统偏好及实时变化、显式选择后忽略系统变化、非法存储值回退**均未在真浏览器验证。
- 本轮因此选 **主题选择机制** 作为下一个未验证 UI/功能项；另在真实构建中发现 live 入口落后缺陷并修复。

## 3. 真实构建

```text
$ npm ci --no-audit --no-fund
added 271 packages in 21s                          rc=0
$ npm run typecheck:app
tsc -p tsconfig.app.json                           rc=0
$ npm run build:wave3
✓ built in 31.72s                                  rc=0
```

初次 `bash scripts/build-wave3-release.sh --check`：

```text
STALE committed bundle: public/index.html -> /assets/wave3-app-B76kEYzI.js (sha256=268bab176a2ca41c7ae1e4823e90dbd064cf63096b2d76027ddfcc29387f8461)
  source build entry: /assets/wave3-app-BxlQfTNA.js (sha256=bad25670f9a325faf522063dcfb8d3bb1fd2c23ade53b1beac9ebe65151f9e08)
  run 'bash scripts/build-wave3-release.sh' and commit the rebuilt bundle
rc=1
```

## 4. 缺陷与修复（单一机制）

**缺陷**：beta 的 `public/index.html` 仍指向旧 live bundle `wave3-app-B76kEYzI.js`，与当前 beta 源码构建不一致。`.github/workflows/deploy.yml` 与 `.cnb.yml` 的部署流程把 `build-wave3-release.sh --check` 作为**硬失败步骤**，因此按当前头部署会直接失败；同时线上入口缺少后续合入的源码改动。

**修复**：按脚本自带指引执行 `bash scripts/build-wave3-release.sh`（构建 → 复制新 bundle → 原子切换 `public/index.html` 入口）。结果：

```text
entry: wave3-app-B76kEYzI.js -> wave3-app-BxlQfTNA.js
wave3 release entry: /assets/wave3-app-BxlQfTNA.js
wave3 release sha256: bad25670f9a325faf522063dcfb8d3bb1fd2c23ade53b1beac9ebe65151f9e08
rc=0
```

修复后复跑 `--check`：

```text
wave3 bundle fresh: /assets/wave3-app-BxlQfTNA.js
wave3 bundle sha256: bad25670f9a325faf522063dcfb8d3bb1fd2c23ade53b1beac9ebe65151f9e08
rc=0
```

## 5. Smoke（真实浏览器 + live 入口）

- 模块：`ThemeToggle` / `useOaTheme`（`src/ui/ThemeToggle.tsx`、`src/ui/theme.ts`）+ `public/index.html` 启动前内联主题脚本。
- 启动：`python3 -m http.server 8935` 服务隔离工作区的 `public/`；Chromium（Playwright 1.65.1，headless，1280x800）真实点击、真实 `reload()`、真实 `emulateMedia({colorScheme})`。
- 确切命令与结果：

```bash
cd /tmp/lane-OA-BETA-VERIFY35-DONE
PLAYWRIGHT_BROWSERS_PATH=/tmp/.cache/ms-playwright node smoke-theme.mjs
# rc=0
# SUMMARY 12/12 pass, 0 fail
```

关键断言（修复前 live 入口 `B76kEYzI` 与修复后 `BxlQfTNA` 各跑一次，均 12/12）：

- 无存储、系统 light：`html[data-theme]=light`，`localStorage['oa-theme']=null`，按钮 `data-theme-value=light` / `data-target-theme=dark` / `aria-label=切换到深色主题`。
- 点击：`data-theme=dark`，存储写 `dark`，`color-scheme=dark`，按钮目标/aria 同步反向。
- reload（系统仍 light）：保持 `dark`，**已存选择优先于系统偏好**。
- 显式选 light 后系统切 dark：保持 `light`（显式选择后忽略系统变化）。
- 无存储、系统 dark 启动：`dark`；系统切 light 后实时跟随为 `light`。
- 无存储、系统 light 启动：系统切 dark 后实时跟随为 `dark`。
- 非法存储值 `blue` + 系统 dark：回退为 `dark`。
- 四个上下文均 `console error=[]`、`pageerror=[]`。

## 6. 新问题

- 无新的阻断问题。
- 已修复：live 入口落后（第 4 节），修复后 `--check` rc=0。
- 非阻断观察：主题的单元测试（`tests/oa_darkmode_20261205.test.tsx`）已覆盖纯函数，但真浏览器跨 reload/系统偏好跟随此前无复验记录；本轮补齐。verify34 仍在飞，本轮按其声明范围避让，未读取、未重做其结论。

## 7. 结算

- 分支：`fix/oa-beta-verify35-20261221`（仅此分支）
- marker：`OA-BETA-VERIFY35-DONE`
- 分支头：以 `lane_notify done` 携带的 commit 为准（本报告提交后）
- 未推送 `main`/`beta`，未部署。
