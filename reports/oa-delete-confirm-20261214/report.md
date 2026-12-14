# OA-DELETE-CONFIRM-20261214 · 删会话加撤销确认

分支：`fix/one-agent-delete-confirm-20261214`
基线：`origin/beta`（开工时 `666b198`；执行中发现 beta 前进到 `47496a8`，已 rebase 到最新 beta 并在新基线上重跑全部验证）
隔离克隆：`/work/one-agent-delete-confirm-20261214-r3`
临时目录：`/tmp/lane-oa-delete-confirm/`

## 1. 问题与取舍

删除侧栏里的自建会话时没有任何确认，点错即永久丢会话（历史层 payload 一并删除，刷新也回不来）。
两种低成本方案里选了**撤销 toast**而不是阻塞式确认框：不打断正常删除、不新增需要阅读的说明文字，
误删后 6 秒内一键恢复；文案只带会话标题，符合“文案带会话标题、只动删除路径”的要求。

## 2. Gate0

| 检查 | 结果 |
| --- | --- |
| `/work` 可写 | 通过（隔离克隆创建成功） |
| staged 凭据 `/work/gitcred-stage/.git-credentials` | 存在，`npm ci` / fetch 均走该凭据 |
| 磁盘可用 | 99G（> 10G） |

零写入前完成，未触碰共享目录 `/work/one-agent`。

## 3. 改动（仅 `src/app/wave3-app.tsx`）

1. **删除前捕获记录**：`deleteSession` 先读 `sessionStore.get(id)`（镜像层），读不到再用
   `gateway.restore(id)` 取持久层记录；两层都读不到就恢复列表并中止删除，不制造“删了但无法撤销”。
2. **乐观移除只动列表 state**：`setSessions(sessions.filter(...))`，不再先 `sessionStore.remove(id)`。
   这是本轮实测发现的关键点：旧写法会让 `gateway.delete` 在镜像层看到 NOT_FOUND，撤销 toast 根本不会出现。
3. **成功后 6s 撤销 toast**：`已删除会话「<标题>」` + `撤销`按钮；`notify(text, action, 6000)` 扩展为
   可选单动作，原有 1.8s 普通 toast 行为不变。
4. **撤销恢复两层**：`restoreDeletedSession` 用原 `StoredSession`（保留 `updatedAt`）写回 `sessionStore` 与
   `history.save`，提示 `已恢复会话「<标题>」`；若删的是当前会话，恢复后重新打开它。
5. **保留已修行为**：删当前会话仍落到已有会话或真空态，不自动新建、不弹「已新建任务」。
6. toast 渲染加 `span.oa-toast-text` / `button.oa-toast-action`（`data-testid="toast-undo"`），CSS 加 flex
   布局与 `max-width: min(560px, calc(100% - 24px))`，窄屏不溢出；卸载时清理 toast 定时器。

未改其他删除路径之外的逻辑，未新增说明文字。

## 4. 验证

### 4.1 静态与构建（以 `package.json` 为准）

```
npm run typecheck:app   # 通过
npm run build:wave3     # 通过，1m 18s
```

产物：`public/assets/wave3-app-JSSUFu5x.js`（6,766.42 kB，gzip 2,831.60 kB）
sha256：`6cd921a2393d404646814a6cafc10b68a1cdccbd5e729b3e68ae6cc1426ec705`
（构建产物不入库，仓库只跟踪源码与本报告；入口切换用 `scripts/wave3_entry.py`。）

### 4.2 真机浏览器回测（真实 Chromium，本地静态服务）

`reports/oa-delete-confirm-20261214/browser-backtest.py`，用 `python3 -m http.server 8899` 服务本轮
bundle 的 `public/` 副本，真实点击 ⋯ → 删除、toast 撤销按钮，只操作种子里的自建测试会话。

- 桌面 1440×900：通过
- 窄屏 540×900：通过（侧栏抽屉内操作，toast 完整落在视口内）
- 合计 **46/46** 项断言通过（`assertions.json`），无 page error

覆盖的行为：

| 用例 | 结果 |
| --- | --- |
| 删非当前会话：行立即消失，toast 文案含会话标题与「撤销」 | 通过 |
| 撤销：行回到原位，提示「已恢复会话「…」」，刷新后仍在 | 通过 |
| 6s 不操作：toast 消失，刷新后被删会话不再出现 | 通过 |
| 删当前会话：落到已有会话并成为 active，无「已新建任务」、无「未命名会话」 | 通过 |
| 删最后一个会话：真空态，仍可撤销；撤销后恢复并重新打开 | 通过 |
| 两种视口下 toast 均在视口内、撤销按钮可点 | 通过 |

截图（`shots/`）：两种视口各 6 张，覆盖基线、撤销 toast、已恢复、删当前会话、真空态、恢复最后一条。

### 4.3 既有回归

```
bash tests/run_oa_history_live_paths_20261203.sh   # 2/2 通过
```

该用例覆盖历史层列表/恢复/删除三条真实路径，确认本轮改动未破坏“删后刷新不复活”。

### 4.4 说明与边界

- 验证对象是本分支源码构建出的 bundle，在本地真实 Chromium（headless shell 160）中运行，不是线上部署环境。
- 基线在施工期间从 `666b198` 前进到 `47496a8`（合入 error-plain / vault-actions 两条线）。本分支已 rebase
  到 `47496a8`，`wave3-app.tsx` 的上游改动与本轮改动无冲突，rebase 后在**新基线**上重新跑了上述
  typecheck、build、46 项浏览器断言与既有回归，全部通过。
- 未推 beta / main，未删除任何分支；只推本分支。

## 5. 分支头

修复提交（源码 + 本报告 + 全部证据）：

```
ee135f3   fix(ui): 删会话给 6s 撤销 toast，带会话标题（OA-DELETE-CONFIRM-20261214）
```

若之后还有只改 `reports/oa-delete-confirm-20261214/` 的文档提交，以 `ls-remote` 的最终值为准：

```
git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/fix/one-agent-delete-confirm-20261214
```

OA-DELETE-CONFIRM-20261214-DONE
