# OA-VERIFY42-UNNAMED-DUP-DONE — one-agent 未命名会话刷新重复修复

- **Task**: `fix/oa-verify42-unnamed-dup-20261222` · marker `OA-VERIFY42-UNNAMED-DUP-DONE` · repo `one-agent`
- **Branch**: `fix/oa-verify42-unnamed-dup-20261222`（从 `origin/beta` @ `b8a5bda` 切出；只推本分支，未写 `beta`/`main`）
- **Baseline**: beta `b8a5bda`（任务书基线；`ls-remote` 自核一致）
- **Defect**: VERIFY42-NEW-01（来源 `fix/oa-verify-next-20261222` @ `8f6998d` 真验 D1）: 未命名会话刷新后 1 -> 2 重复
- **Checkout**: `/work/one-agent`（Gate0 已正面核对）
- **Host**: `eed517d485b1`（12 位 hex 主机名**不**单独证明沙箱；≠ 控制面 `hcss-ecs-47d5`）
- **范围**: 只修此缺陷；不合 beta/main、不部署

## 0. Gate0 正面核对

**PASS**（无 blocked 触发，无零写停）

| 检查项 | 实际结果 | 判定 |
|---|---|---|
| hostname | `eed517d485b1` ≠ `hcss-ecs-47d5` | N/A（不单独作证明） |
| `/work` | 存在；`/work/one-agent` | PASS |
| 目标仓 | `git rev-parse --is-inside-work-tree` = `true` | PASS |
| insteadOf | `https://github.com/`、`git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`（另有 cnb 两条） | PASS |
| remote | `origin = https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| 磁盘 | `df -h /work`：overlay 108G，可用 102G | PASS |

凭据由 capability broker 注入；本 lane 未读取、未回显、未写入日志/报告/提交。

## 1. 根因（持久化 / 恢复 / id 生成）

`Wave3App` 每次启动都会用一个新的随机 session id
（`createWave3Services` → `crypto.randomUUID()`）。挂载 effect 把这个 boot 会话写进
localStorage mirror 时只调用了 `sessionStore.save(record)`，**没有**
`sessionStore.writeActiveId(...)`。于是下一次刷新：

1. `readActiveId()` 为空 → boot-register 块再次执行，用**新的**随机 id 再存一条未命名记录；
2. 恢复分支因 `lastId` 为空被跳过，上一次的 boot 行永远不再打开。

结果就是每次刷新多一条死的未命名 mirror 记录（1→2→3…）。按标题去重是错的
（多个未命名会话本身合法），根因是 boot 会话的 active id 没有落盘。

## 2. 修复（最小）

`src/app/wave3-app.tsx` boot-register 块，在 mirror save 后一行：

```ts
sessionStore.writeActiveId(activeSessionId);
```

下一次启动会复用/恢复同一行，而不是再生成一条。未改 durable 层语义：
未命名空 boot 会话仍然只进 mirror，首次真实 turn 或「新建任务」才走 durable。

## 3. 先失败复现（等价夹具）

新增 `tests/oa_verify42_unnamed_dup_20261222.test.tsx`：真 `Wave3App` + jsdom 真
`localStorage`（无 IndexedDB，走文档化的 localStorage history fallback），
unmount 后用**新的** `createWave3Services()` 重新 mount（= 浏览器刷新的
新 boot id + 同一存储），不 stub 会话持久化路径。

```console
$ bash tests/run_oa_verify42_unnamed_dup_20261222.sh   # 修复前
not ok 1 - real DOM: an untouched unnamed session is restored, not duplicated, across reloads (VERIFY42-NEW-01)
    reload must not accumulate unnamed sessions (before=1 after=2)
    2 !== 1
# fail 1
repro-before-fix-rc=1
```

修复后：

```console
$ bash tests/run_oa_verify42_unnamed_dup_20261222.sh
ok 1 - real DOM: an untouched unnamed session is restored, not duplicated, across reloads (VERIFY42-NEW-01)
# tests 1
# pass 1
# fail 0
focused-rc=0
```

原始日志：`evidence/repro-before-fix.log`、`evidence/focused-after-fix.log`。

## 4. 类型检查 / 构建

```console
$ npm run typecheck:app
> tsc -p tsconfig.app.json
typecheck-rc=0
```

修复使已提交 bundle 与源码不一致（预期），先记录失败再重建：

```console
$ bash scripts/build-wave3-release.sh --check      # 重建前
STALE committed bundle: public/index.html -> /assets/wave3-app-Bv3O2v3X.js (sha256=01b8515f…64bf)
  source build entry: /assets/wave3-app-D5n1JqOd.js (sha256=4cb7c73d…64bf)
build-check-rc=1

$ bash scripts/build-wave3-release.sh               # 重建并切换入口
entry: wave3-app-Bv3O2v3X.js -> wave3-app-D5n1JqOd.js
wave3 release entry: /assets/wave3-app-D5n1JqOd.js
wave3 release sha256: 4cb7c73de58877552c765ba87fa15a088479b3e5f30efec6c130f415392664bf
build-release-rc=0

$ bash scripts/build-wave3-release.sh --check      # 重建后
wave3 bundle fresh: /assets/wave3-app-D5n1JqOd.js
wave3 bundle sha256: 4cb7c73de58877552c765ba87fa15a088479b3e5f30efec6c130f415392664bf
build-check-rc=0
```

原始日志：`evidence/build-check-before.log`、`evidence/build-release.log`、`evidence/build-check-after.log`。

## 5. 整树测试（rc 原文）

```console
$ OUT=/tmp/oa-verify42-full bash tests/run_oa_wave3_full_suite.sh
1..698
# tests 698
# suites 0
# pass 697
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 244000.170051
full-suite-rc=0
```

698 = 既有 697 + 本 lane 新增回归 1；1 skipped 为仓库既有跳过项。完整输出：`evidence/full-suite.log`。

## 6. 真浏览器冒烟（真 Worker + 真 Chromium）

确切命令：

```console
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/oa-verify42-wrangler --file schema.sql -y
d1-rc=0
$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8846 \
    --persist-to /tmp/oa-verify42-wrangler
Ready on http://127.0.0.1:8846
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-verify42-browser/browsers \
    node /tmp/oa-verify42-browser/smoke.mjs
browser-rc=0
SUMMARY {"PASS":8}
```

脚本随证据提交：`evidence/browser-smoke.mjs`；结构化结果 `evidence/browser-results.json`；
原始输出 `evidence/browser.log`；截图 `evidence/desktop-boot.png`、`evidence/narrow-*.png`。
Chromium 161.0.8219.4 装在 `/tmp`（未污染仓库）；Worker 页面先经 HTTP 自核：

```console
GET /                  -> 200
GET /logs.html         -> 200
GET /api/logs/health   -> 200
```

| 模块/路径 | 真操作与结果原文（摘要） | 结果 |
|---|---|---|
| 主页面真启动 | `A0`：http=200，title=`one-agent`，`#boot` 已移除，console/pageerror `[]` | PASS |
| **VERIFY42-NEW-01** | `D1`：刷新前 `["c7c5cabb-…"]`，刷新后 `["c7c5cabb-…"]`（同一 id，1 行）；修复前浏览器真验是 before=1 after=2 | **PASS** |
| 桌面错误面 | `A1`：console/page errors `[]` | PASS |
| 新建任务关键路径 | `B1`：行数 1→2；刷新后仍 2；active id `f969c4dc-…` 刷新前后一致 | PASS |
| 新建任务错误面 | `B2`：errors `[]` | PASS |
| 窄屏 390×844 | `C-390x844`：`innerWidth=390=scrollWidth`；composer `{12,678.5,366,77.5}` 在视口内；drawer open→close `true→false`；errors `[]` | PASS |
| 窄屏 320×568 | `C-320x568`：`innerWidth=320=scrollWidth`；composer `{12,402.5,296,77.5}` 在视口内；drawer open→close `true→false`；errors `[]` | PASS |
| 日志台真启动 | `E1`：`GET /logs.html` = 200，title=`one agent · 日志台` | PASS |

## 7. 冒烟节（修改模块）

| 模块/路径 | 确切命令 | rc / 结果原文 |
|---|---|---|
| 会话恢复（`src/app/wave3-app.tsx`） | `bash tests/run_oa_verify42_unnamed_dup_20261222.sh` | `focused-rc=0`；`# pass 1 # fail 0` |
| 真 Worker 启动 + 关键页 | `wrangler dev … --port 8846`；`curl /`、`/logs.html`、`/api/logs/health` | `Ready`；`200`、`200`、`200` |
| 真浏览器关键路径 | `PLAYWRIGHT_BROWSERS_PATH=… node …/smoke.mjs` | `browser-rc=0`；`SUMMARY {"PASS":8}` |
| 窄屏 | 同上（390×844、320×568） | 无横向溢出；composer 在视口内；drawer 开/关正常 |

## 8. 全流程节（资源 / 缺失怎么办 / 欠账）

**本 lane 碰的资源**

- `/work/one-agent`：Gate0 通过的 git 仓（broker insteadOf）。
- `node_modules`：`npm ci`（本地 npm cache）。
- `/tmp/oa-verify42-wrangler`：本地 D1 state + `wrangler dev` 日志。
- `/tmp/oa-verify42-browser`：隔离安装的 Playwright 1.66.1 + Chromium headless shell、冒烟脚本与截图。
- `/tmp/oa-verify42-full`：整树测试编译产物。
- 本分支 `public/assets/wave3-app-D5n1JqOd.js`（+ 其 chunk）+ `public/index.html`。
- `reports/oa-verify42-unnamed-dup-20261222/`：PLAN、report、evidence。

**资源不存在/失败时怎么办**

- checkout 缺失：先查 insteadOf；缺则补 GitHub→broker rewrite 后隔离 clone；仍不通 → blocked 零写停。
- npm registry 不可用：如实 blocked，不伪造 PASS。
- Chromium/CDN 不可用：记 UNKNOWN，不换算成 PASS（本 lane 已实际安装成功并真跑）。
- 本地 D1 建表失败：先修本地环境，不当作产品缺陷。
- Worker 起不来：检查端口/依赖后重试；仍失败如实记录。

**欠账（入 PLAN）**

1. 合入 beta/main、部署：范围外，未做（UNKNOWN）。
2. canary/backpressure：范围外（UNKNOWN）。
3. 已存在的历史未命名 mirror 行不会自动清理（本修复只止血，不再新增）；是否需要一次性清理需单独评估。

## 9. 新问题

- 本 lane 未发现新的产品缺陷。
- 环境观察：会话迁移多次把 `/work/one-agent` 恢复到旧快照（main/`3a8c244`），已按磁盘现状重建分支并重跑；不是产品问题，也未把 UNKNOWN 当 PASS。

## 10. 推送范围与自核

| 项 | 实际 |
|---|---|
| 推送范围 | 只推 `fix/oa-verify42-unnamed-dup-20261222` |
| `beta` | 未写，基线 `b8a5bda` |
| `main` | 未写 |
| 部署 | 无 |
| 自核 | 推送后 `git ls-remote origin refs/heads/fix/oa-verify42-unnamed-dup-20261222` 与本分支 HEAD 一致；HEAD ≠ `b8a5bda`；`git rev-list --count origin/beta..HEAD` > 0 |

**OA-VERIFY42-UNNAMED-DUP-DONE**
