# OA-VERIFY50-DONE — one-agent TaskPanel / 任务账本构图接线修复

- **Task**: `fix/oa-verify50-20261222` · marker `OA-VERIFY50-DONE` · repo `one-agent`
- **Branch**: `fix/oa-verify50-20261222`（从 `origin/beta` @ `630ccd9` 切出；只推本分支，未写 `beta`/`main`，未删分支）
- **Baseline**: beta `630ccd9eb622422662e787e0daf3276356fec54c`；main `0fda30a1` 未改
- **Host**: `fc7f381feb06`（12 位 hex 主机名不单独证明沙箱）
- **Checkout**: 隔离 clone `/work/oa-v50-1797939562-26842`；session-private tmp `/tmp/oa-v50-1797939562-26842`
- **范围**: 只做 verify 系列下一个未覆盖表面（任务账本 / `TaskPanel`），不合 beta/main、不部署

## 0. Gate0 正面核对

| 检查项 | 实际结果 | 判定 |
|---|---|---|
| hostname / 隔离 | `fc7f381feb06`；独立 clone 后缀 `1797939562-26842`；独立 `/tmp` 子目录 | PASS |
| `/work` 磁盘 | `df -h /work` 可用 ~104G（≥20G） | PASS |
| 目标仓 | `/work/one-agent` 为 git repo；独立 clone 可用 | PASS |
| insteadOf | `https://github.com/`、`git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`（另有 cnb 两条） | PASS |
| remote | broker 路径 `.../stickland1101/one-agent.git`（fetch `[blob:none]`） | PASS |
| 凭据 | 由 capability broker 注入；未读取、未回显、未写入日志/报告/提交 | PASS |

早期对 verify47/48 分支的 `git fetch --filter=blob:none` 曾遇 broker `502`；重试后 fetch
成功（`fix/oa-verify47-20261222` = `2fbebd8`、`fix/oa-verify48-20261222` = `15d84cd`），
未阻塞。未做 `--no-filter` / `--unshallow` / `--find-object` 全量比较。

## 1. 表面清单（verify 系列覆盖登记）

对仓库已有 verify 报告做关键词/目录核对，并核对当前在途分支文件清单：

| 表面 | 现有覆盖 | 本 lane 登记 |
|---|---|---|
| 剪贴板复制反馈 | `fix/oa-verify47-20261222`（`src/app/clipboard.ts` + `wave3-app.tsx` + test/runner） | 已被 47 覆盖，跳过 |
| 全局搜索 snippet | `fix/oa-verify48-20261222`（`src/app/globalSearch.ts` + test/runner） | 已被 48 覆盖，跳过 |
| 会话刷新 / 未命名会话 | verify42 报告与测试 | 已覆盖 |
| thinking level 链 / 未配 key 提示 / 模型目录来源 / 窄屏 | verify37 / verify41 报告 | 已覆盖 |
| **任务账本 / TaskPanel 构图接线** | verify4..42 报告关键词扫描无专门覆盖；现有测试仅 SSR 挂载字符串检查 | **本 lane 选择为 VERIFY50 表面** |
| 其余低覆盖候选（DiffPreview、BudgetGate、ErrorToast、export 等） | 本 lane 未展开 | 留在后续 verify backlog |

冲突面登记：`src/app/wave3-app.tsx` 与 verify47 有文件级重叠，但 verify47 在
clipboard/CodeCard 路径，本 lane 在 `createWave3Services` 的 store 接线与高级面板
`TaskPanel` mount；无 report/test/runner 重名或重叠。未合入/改写其他分支报告。

## 2. 根因

`Wave3App` 构图里任务账本表面接错了三处：

1. `createWave3Services` 用 `createMemoryTaskPersistence()` 打开 `TaskStore`，刷新即丢；
2. `TaskPanel` 没有收到当前 active branch 上最新 compaction entry 的 `summary`，
   `## Progress` 与任务账本漂移在 UI 上不可见；
3. `TaskPanel` 没有收到写锁状态（`readOnly`），第二标签页即使丢掉 workspace writer
   lease 也不显示只读横幅，且 `TaskStore` 不拒绝写入。

## 3. 修复（最小）

`src/app/wave3-app.tsx`：

- 改用文档化的 `createLocalStorageTaskPersistence()`（storage 不可用时自动降级内存），
  并把 `TaskStore.open` 移到 VFS 写锁获取之后，传入 `lease: vfsLease`；
- 从 `manager.activeBranch()` 取最新 `compaction` entry 的 `summary`；
- 挂载 `<TaskPanel store={taskStore} readOnly={taskStore.isReadOnly} summary={compactionSummary} />`。

同时按发布脚本重建当前 live wave3 bundle（`public/index.html` + 新 hashed assets），
使真 Worker 冒烟运行的是包含本修复的 bundle，并让 `build-wave3-release.sh --check`
重新回到 fresh。

## 4. 先失败夹具（red → green）

新增真 DOM 夹具 `tests/oa_verify50_task_ledger_20261222.test.tsx` + runner
`tests/run_oa_verify50_task_ledger_20261222.sh`（真 `Wave3App` + jsdom 真 localStorage，
不 stub 持久化路径）：

1. 预置 `oa.tasks.v1` → 挂载 → 任务必须渲染；新建任务落盘 → unmount 后全新
   `createWave3Services()` 再挂载，两条任务与进度都应保留；
2. active branch 追加 compaction entry（`## Progress` 写 Done，store 仍 open）→
   `TaskPanel` 必须显示 mismatch 文案与被点名任务。

修复前（原始日志 `evidence/repro-before-fix.log`）：

```console
$ OUT=... bash tests/run_oa_verify50_task_ledger_20261222.sh
not ok 1 - VERIFY50 task ledger: localStorage tasks load and survive a shell reload
  error: 'seeded task must render from localStorage'
  actual: '任务账本0/0 已完成 · 0%...暂无任务。'
not ok 2 - VERIFY50 task ledger: latest compaction summary is passed to TaskPanel
  error: 'TaskPanel must surface Progress/store drift from the latest compaction entry'
  actual: '任务账本0/1 已完成 · 0%...[ ]未完成任务task-...'
# tests 2
# pass 0
# fail 2
repro-before-fix-rc=1
```

修复后（原始日志 `evidence/focused-after-fix.log`）：

```console
$ OUT=... bash tests/run_oa_verify50_task_ledger_20261222.sh
ok 1 - VERIFY50 task ledger: localStorage tasks load and survive a shell reload
ok 2 - VERIFY50 task ledger: latest compaction summary is passed to TaskPanel
# tests 2
# pass 2
# fail 0
focused-rc=0
```

## 5. 类型检查 / 构建 / 整树测试

```console
$ npm run typecheck:app
> tsc -p tsconfig.app.json
typecheck-rc=0
```

构建前已存在基线 bundle 与源码不一致（red 前 `--check` 即 rc=1），重建后 fresh：

```console
$ bash scripts/build-wave3-release.sh
entry: wave3-app-BxAQuzNd.js -> wave3-app-peCENNad.js
wave3 release entry: /assets/wave3-app-peCENNad.js
wave3 release sha256: f3a8e3f7aaa586a2da5d8abfe01edaa21b34d0328ff14745f3c0bb477923fd4f
build-release-rc=0

$ bash scripts/build-wave3-release.sh --check
wave3 bundle fresh: /assets/wave3-app-peCENNad.js
wave3 bundle sha256: f3a8e3f7aaa586a2da5d8abfe01edaa21b34d0328ff14745f3c0bb477923fd4f
build-check-after-rc=0
```

整树测试（`evidence/full-suite.log`，首轮完整运行）：

```console
$ OUT=... bash tests/run_oa_wave3_full_suite.sh
1..705
# tests 705
# suites 0
# pass 704
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 220436.381112
```

705 = 既有 703 + 本 lane 新增 2 条；`fail 0`，1 skipped 为仓库既有跳过项。

## 6. 真浏览器冒烟（真 Worker + 真 Chromium）

模块：Cloudflare Worker `wrangler dev --local` 服务重建后的 `public/` bundle
（`/assets/wave3-app-peCENNad.js`）+ Playwright Chromium 161.0.8219.4（session-private 安装）。

确切命令与原始 rc：

```console
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/oa-v50-1797939562-26842/wrangler --file schema.sql -y
d1-rc=0
$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18850 \
    --persist-to /tmp/oa-v50-1797939562-26842/wrangler
Ready on http://127.0.0.1:18850
$ cd /tmp/oa-v50-1797939562-26842/browser && \
    BASE=http://127.0.0.1:18850 OUT=/tmp/oa-v50-1797939562-26842/browser/out \
    PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-v50-1797939562-26842/browser/browsers \
    node smoke.mjs
PASS  A0 real Worker + rebuilt bundle boot ...
PASS  T1 seeded localStorage task renders in TaskPanel ...
PASS  T2 task survives a real browser reload from localStorage ...
PASS  T3 updated localStorage status is reflected after reload ...
PASS  T4 second tab is read-only and TaskPanel shows the lease banner ...
PASS  T5 first tab keeps the writer lease ...
PASS  E1 console/page errors on desktop key path ...
SUMMARY {"PASS":7,"FAIL":0}
browser-rc=0
```

页面 HTTP 自核（`evidence/http.log`）：

```console
GET / -> 200
GET /logs.html -> 200
GET /api/logs/health -> 200
```

脚本随证据提交：`evidence/browser-smoke.mjs`；结构化结果 `evidence/browser-results.json`；
原始输出 `evidence/browser-smoke.txt`；截图 `evidence/task-panel.png`；
D1/wrangler 日志见 `evidence/d1.log`、`evidence/wrangler-dev.log`。

| 模块/路径 | 真操作与结果原文（摘要） | 结果 |
|---|---|---|
| 主页面真启动 | `A0`：http=200，title=`one-agent`，boot 已移除，入口 `/assets/wave3-app-peCENNad.js` | PASS |
| `TaskPanel` localStorage 载入 | `T1`：`浏览器持久化任务`、`0/1 已完成 · 0% · 1 进行中` | PASS |
| 刷新持久化 | `T2`：reload 后同任务仍渲染、仍 `0/1` | PASS |
| 状态更新载入 | `T3`：localStorage 置 done 后 reload → `1/1 已完成 · 100%` | PASS |
| 写锁只读横幅 | `T4`：同 context 第二个 tab 显示 `只读：另一标签页占用写锁。` 且 `vfs-readonly-banner=1`（`navigator.locks`/OPFS 均为 true） | PASS |
| 首 tab 写锁保持 | `T5`：首 tab 无只读横幅 | PASS |
| 错误面 | `E1`：两页 console/page errors `[]` | PASS |

## 7. 冒烟节（修改模块）

| 模块/路径 | 确切命令 | rc / 结果原文 |
|---|---|---|
| 任务账本构图（`src/app/wave3-app.tsx`） | `bash tests/run_oa_verify50_task_ledger_20261222.sh` | `focused-rc=0`；`# pass 2 # fail 0` |
| 类型检查 | `npm run typecheck:app` | `typecheck-rc=0` |
| 真 Worker + D1 | `wrangler d1 execute ...`；`wrangler dev --local --port 18850` | `d1-rc=0`；`Ready`；`/`=200、`/logs.html`=200、`/api/logs/health`=200 |
| 真 Chromium 关键路径 | `PLAYWRIGHT_BROWSERS_PATH=... node smoke.mjs` | `browser-rc=0`；`SUMMARY {"PASS":7,"FAIL":0}` |
| bundle fresh | `bash scripts/build-wave3-release.sh --check` | `build-check-after-rc=0`；sha256 `f3a8e3f7…fd4f` |

## 8. 全流程节（资源 / 缺失怎么办 / 欠账）

**本 lane 碰的资源**

- 隔离 clone `/work/oa-v50-1797939562-26842`（`node_modules` 在 clone 内本地安装）。
- session-private `/tmp/oa-v50-1797939562-26842/{build,evidence,wrangler,browser}`：
  编译输出、本地 D1 state、Playwright 1.66.1 + Chromium 161（未污染仓库）。
- 分支 `fix/oa-verify50-20261222`；重建的 `public/index.html` + 新 hashed assets。
- 报告目录 `reports/oa-verify50-task-ledger-20261222/`。

**资源不存在/失败时怎么办**

- checkout 缺失：先核对 `insteadOf`，缺失则补 GitHub→broker rewrite 后隔离 clone；仍不通则
  `lane_notify blocked` 零写停（本 lane 未触发）。
- broker promisor fetch 502：重试/隔离重 clone（本 lane 早期 502 重试成功）。
- npm/Chromium 不可用：如实记录，不伪造 PASS（本 lane 实际安装成功并真跑）。
- 推送失败：如遇 HTTP/2 broker 400，使用 `git -c http.version=HTTP/1.1 -c http.postBuffer=524288000 push`；不绕过 broker。
- 不改 `beta`/`main`、不删分支、不部署。

**欠账**

1. 合 beta/main、部署：范围外（UNKNOWN）。
2. 其他低覆盖表面（DiffPreview、BudgetGate、ErrorToast、export 等）：后续 verify 续。
3. 基线 bundle 在本次修改前已 stale（`build-check-before` rc=1），本 lane 为真冒烟重建；
   需与 bundle-guard lane 合入时注意 bundle 文件差异。

## 9. 新问题

- 本 lane 未发现新的产品缺陷（无 immediate blocked/milestone notify 触发）。
- 环境观察（非产品缺陷）：verify47/48 分支初次 promisor fetch 遇 broker 502，重试后成功；
  基线 bundle 在改动前已 stale，已按发布脚本记录前/后 rc。

## 10. 推送范围与自核

| 项 | 实际 |
|---|---|
| 推送范围 | 只推 `fix/oa-verify50-20261222` |
| `beta` | 未写，基线 `630ccd9e` |
| `main` | 未写（`0fda30a1` 保持） |
| 部署 | 无 |
| 分支删除 | 无 |
| 自核 | 推送后 `git ls-remote origin refs/heads/fix/oa-verify50-20261222` 与本分支 HEAD 一致；HEAD 不是 `630ccd9e`；`git rev-list --count origin/beta..HEAD` > 0 |

**OA-VERIFY50-DONE**
