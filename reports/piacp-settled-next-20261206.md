# bridge pi-acp settled 抑制修复 — 下一块接力（rebase / 锚点 / 定向测试）

Status: IN-PROGRESS（检查点 2：rebase + 锚点 + 语法检查已收口，测试段随后）
Lane: fresh relay（前任 lane conv 3584 因租约迁移中断；本 lane 不复用旧会话、不 resume）
Remote（显式，未从租约文件推断）: `https://github.com/stickland1101/bridge.git`
Branch: `merge/piacp-settled-mergeprep-20261206`（分支-only：不合 main、不部署、不动 pin）

## 0. Gate0（本 lane 实测）

- 凭据：`/work/credstage/.git-credentials` -> `~/.config/git/credentials`，`chmod 0600`
  （`stat` 600，397 bytes），`git config --global credential.helper store`。
  凭据值未打印、未写入任何报告或仓库文件。
- `git ls-remote https://github.com/stickland1101/bridge.git` -> **rc=0**。
- 取仓：独占目录 `/tmp/piacp-next-relay`，`git init` + `remote add origin <显式 URL>` +
  `sparse-checkout init --no-cone` + `fetch --filter=tree:0 --no-tags origin main <prep>`（无 checkout）。
  未用 raw 全量 clone、未用 `blob:none`、未用 `fetch --all`。
- 回读头：

| ref | sha |
|---|---|
| `refs/heads/main` | `f0f697a16d4da83d03f7e14d63e65c1c700774bb`（f0f697a） |
| `refs/heads/merge/piacp-settled-mergeprep-20261206` | `b10aa82d2c291d8bb86baa063a7f9d34d608ecb0`（b10aa82） |
| prep merge-base(main, prep) | `f0f697a16d4da83d03f7e14d63e65c1c700774bb` |

- 骨架检查点：`1dafbd53017b836a2900946ed29546c8a411f3a8`（1dafbd5）
  `docs(piacp-settled-next): skeleton checkpoint`；push 后 `ls-remote` 回读一致。
- 既有报告：`reports/piacp-settled-mergeprep-20261206.md`（f66368a/896cd27 落盘版本）已读；
  本 lane 在其结论上续推，不重做已落地提交（f66368a、69bf93f、896cd27、b10aa82 保持原样）。

## 1. rebase 到当前 main

- `git rebase origin/main` -> `Current branch work is up to date.` rc=0。
- 判定：prep 的 merge-base 就是当前 main 头 `f0f697a`，**main 未漂移**，因此
  无需也不得复用旧 main 的 merge-tree 结果——本块没有产生新的 merge-tree 结论；
  旧结果（`merge-tree` tree `8ae41e6f...`，0 冲突）仅在 main 保持 `f0f697a` 时有效，
  实际合入 lane 必须在当时的 main 重跑。
- rebase 后分支头（rebase 无改写）：`1dafbd5`；其上端口提交仍是
  `69bf93f`（dist，+113/-2）与 `b10aa82`（保留 `turnEmpty` 字段行），SHA 未变。

## 2. settled 锚点复核（含 turnEmpty 复位行）

脚本化核对（正则 + 行号 + 区块结构），对 **main f0f697a** 与 **rebase 后 prep 头** 双侧跑：

| # | anchor | main f0f697a | prep head |
|---|---|---|---|
| A1 | `var SESSION_STATS_TIMEOUT_MS = 1e3;`（:93） | OK | OK |
| A2 | 字段区 `turnError = null;` -> `turnEmpty = false;` -> `pendingTurn = null;`（顺序+唯一） | OK | OK |
| A3 | `async settleTurn() {`（:1147） | OK | OK |
| A4 | `case "auto_retry_start": {`（:1510） | OK | OK |
| A5 | `case "agent_end": {`（:1583） | OK | OK |
| R1 | `turnEmpty` 字段初始化 `turnEmpty = false;` 唯一（:945） | OK | OK |
| R2 | `startTurn` 内 `this.turnEmpty = false;` 唯一（:1257） | OK | OK |
| R3 | `settleTurn` 读 `this.turnEmpty` 决定 `"empty"` reason（:1200） | OK | OK |
| R4 | `turn_end` 用 `stopReason === "empty"` 写 `this.turnEmpty`（:1573） | OK | OK |
| R5 | R2 位于 `startTurn` 内且在 `pendingTurn` 赋值之前 | OK | OK |
| R6 | `settleTurn` 在 reason 计算前不覆写 `turnEmpty` | OK | OK |

- 结论：**11/11 双侧一致**。turnEmpty 复位行（字段初始化 + 每回合 startTurn 复位）
  在端口后完整保留，settle 语义链 `turn_end 置位 -> startTurn 复位 -> settleTurn 读值` 未断。
- 说明：mergeprep 报告里 anchor #2 在纯 `turnError/pendingTurn` 定义下对 main 是 0/1
  （main 新增 `turnEmpty` 行）；本 lane 的 anchor #2 定义已含 `turnEmpty`，故 main 侧也 5/5。

## 3. 端口语义与语法检查

- `node --check` 对 `deploy/docker/pi-acp-mcp-patched-dist.js`：
  - main f0f697a：rc=0
  - prep head：**rc=0**
- 端口语义静态核对（prep head）：**6/6**
  S1 `agent_end` 的 `willRetry` 守卫先于 `inAgentLoop=false` 并 break；
  S2 `agent_settled` 先清 `retryPending`+取消看门狗再 `settleTurn`；
  S3 `settleTurn` 首行取消看门狗；S4 `auto_retry_end` 失败置 `retryExhausted`；
  S5 `auto_retry_start` 置 `retryPending` 并 arm 看门狗；
  S6 耗尽路径发可见错误（`_meta.piAcp.error.kind="auto_retry_exhausted"`）并 `resolve("error")`。
  同一脚本对 main 仅 1/6（控制组，证明这些是端口新增面）。

| 文件 | blob | sha256 |
|---|---|---|
| main `f0f697a` dist | `f35d23833ff37be8ba43a99ca5fc2241648fe21e` | `795a8624673e5b691ff658f7201cb9712db6959fee06a2cbf6e223adb99c8af5` |
| prep head dist | `05c823a0b0d7cf9317b4f0966a36f57bce22d65c` | `081e5c7d1cad92c50b92f1522be414d7871303f0ceea43201a3d5e17ddef947c` |

- 注意：mergeprep 报告里的 `7e4903c5...` 是 **未含 `turnEmpty` 行**的端口版本；
  `b10aa82` 补回该行后 dist 身份为 `081e5c7d...`，后续合入/pin 以它为准。
