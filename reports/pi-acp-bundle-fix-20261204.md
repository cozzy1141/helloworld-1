# pi-acp bundle fix for pi 1.8.0 completion events (段0 检查点)

Date: 2026-12-04
Branch: `fix/pi-acp-180-bundle-20261204` (叠 `feat/pi-180-upgrade-20261204` @ `3464200`)
Remote: `https://github.com/stickland1101/colab-lab.git`
Status: 段0 证据检查点（复现矩阵 + settle 路径分析）；修复与实测在后续提交。

## Gate0

凭据自 `/work/credstage/.git-credentials` 落 `~/.config/git/credentials`（0600），
`credential.helper=store`。`git ls-remote https://github.com/stickland1101/colab-lab.git HEAD`
rc=0，远端 HEAD `fb149d8a193d82524cb031b013185a65538039f6`。克隆 `--filter=tree:0`，
分支骨架已推送（头 `3464200`）。

## 构建管线与来源追溯

- 清单 `harness/artifacts-colab.json` 条目 `pi-acp-pkg`：kind=file，
  url `https://raw.githubusercontent.com/stickland1101/bridge-artifacts/main/pi-acp-pkg.cjs`，
  sha256 `c3834966465803081d543f184d1ed3aaf1fc11e6a767e29dda733a42f57f9602`，
  dest `/work/pi-acp-pkg.cjs`。
- 同源同 sha 的第二引用：`harness/modelscope_lease.py:628-637`
  （`PI_ACP_PKG_URL` / `PI_ACP_PKG_SHA256` / `PI_ACP_PKG_CJS` / `PI_ACP_PKG_MJS`），
  由 modelscope bootstrap 双文件安装（`.cjs` 原样 + `.mjs` createRequire 包装）。
- 本地实物 `/work/pi-acp-pkg.cjs` sha256 复核与清单一致；`node --check` rc=0。
- bundle 为 esbuild CJS 产物（607679 字节），内嵌 pi-acp 适配器：以
  `PI_ACP_PI_COMMAND` 选 pi 可执行文件，`--mode rpc --no-themes --approve`，
  **纯 NDJSON 行协议**（非 Content-Length 帧；对 bundle 发 Content-Length 帧会被
  `Failed to parse JSON message` 吞掉——驱动侧必须发 NDJSON）。

## 复现矩阵（实测，驱动均带外层硬超时 + 日志落盘）

ACP 驱动：`initialize` → `session/new` → `session/prompt`（NDJSON），
`PI_ACP_PI_COMMAND` 指向对应版本 pi，`PI_AGENT_DIR=/tmp/.pi/agent`。

| 版本 | 裸 prompt | 工具调用 prompt | 同会话第二轮 | 结果 |
|---|---|---|---|---|
| 1.5.2 | end_turn | — | — | 正常收尾 |
| 1.8.0 | end_turn | end_turn | end_turn | 正常收尾 |

补充：1.5.2 两次裸 prompt 均 `{"stopReason":"end_turn"}`；1.8.0 裸 prompt 两次、
工具调用（bash `printf`）一次、同会话第二轮一次，全部 end_turn。

直连 RPC 事件流抓取（`--mode rpc`，NDJSON 命令 `{type,id,...}`）：
1.5.2 与 1.8.0 事件序列逐事件一致（agent_start, turn_start, message_*,
message_update, message_end, turn_end, agent_end, **agent_settled**），
`agent_settled {"aborted":false}` 两版本均在 agent_end 之后到达。
pi 侧源码核对：`pi-agent-core` AgentEvent 类型集合 1.5.2/1.8.0 diff 为空；
`modes/rpc/json-event.js` 两版本逐字节一致。

## settle 路径分析（收尾错位定位）

bundle 内 `PiAcpSession` 收尾链：`handlePiEvent` 的 `case "agent_settled"` 是
**唯一**触发 `settleTurn()` 的入口；`settleTurn` = `publishContextUsage()`（含
`get_session_stats` 1s 超时 + `flushEmits`）→ `pendingTurn.resolve(stopReason)`。

脆弱点（单点依赖证据）：

- 若 `agent_settled` 丢失 / 乱序 / 被某个未知事件处理器同步抛错打断事件分发，
  `session/prompt` 将永远挂起——与升级报告中 1.8.0 侧"收到完整助手文本和
  usage 更新但无 stopReason"的症状一致（usage 更新来自 message_update 或
  publishContextUsage 之前的路径，不代表 settle 已发生）。
- `agent_end` / `turn_end` 在 bundle 中只做标志位（`inAgentLoop`），不参与收尾，
  没有兜底。
- 修复方向：`agent_settled` 保持主收尾；新增 `agent_end` 空闲兜底
  （宽限期内无 `agent_start`/`turn_start` 即 settle），并加防重复 settle 保护，
  保证 1.5.2 / 1.8.0 双版本都正确收尾。

## 段0 结论

pi 1.8.0 直连 RPC 与 ACP 裸跑均正常发 `agent_settled`；事件面双版本一致。
问题为适配器收尾路径对单一事件的无兜底依赖。下一提交实施兜底修复并重建
bundle、更新 sha256 销钉（`harness/artifacts-colab.json` 与
`harness/modelscope_lease.py`，测试要求两者一致）。

## 段1 修复（已推送 `9a65f5d`）

- bundle 补丁（esbuild CJS 产物直接修补，`node --check` rc=0）：
  - `agent_settled` 仍为主收尾（`settleTurn`）；
  - 新增 `agent_end` 空闲兜底：2s 宽限期内无 `agent_start`/`turn_start` 即 settle；
  - `agent_start`/`turn_start` 取消兜底定时器，保护重试/压缩/排队续跑多段 turn；
  - `settleTurn` 入口加 `pendingTurn` 非空守卫 + 取消兜底，防重复 settle；
  - `startTurn` 重置兜底定时器。
- 重建产物部署到 `/work/pi-acp-pkg.cjs`（0755），新 sha256
  `a5d0223886245cfc848efdfd2057c275423e028fd4d13c914c00f6e19326630b`，
  销钉一致更新 `harness/artifacts-colab.json` 与 `harness/modelscope_lease.py`
  （`tests/test_modelscope_lease.py` 断言两者相等，52 passed）。

## 段2 双版本 ACP 实测矩阵（修复后 bundle，驱动外层硬超时 120s）

| 版本 | 场景 | prompt1 | prompt2（同会话第二轮） | thinking |
|---|---|---|---|---|
| 1.5.2 | 裸 prompt | end_turn | end_turn | 有 thought chunk |
| 1.5.2 | 工具调用（bash printf） | end_turn | end_turn | 有 |
| 1.8.0 | 裸 prompt | end_turn | end_turn | 有 |
| 1.8.0 | 工具调用（bash printf） | end_turn | end_turn | 有 |

日志：`/tmp/fix-acp-{152,180}-{plain,tool}.log`。

负向验证（收尾兜底有效性）：用包装脚本剥离 RPC 流中的 `agent_settled` 事件——
旧 bundle（sha c383…）`session/prompt` 超时无响应（复现上一轮失败模式）；
新 bundle（sha a5d0…）两轮 prompt 均 `end_turn` 收尾
（`/tmp/fix-acp-fallback.log` vs `/tmp/old-acp-fallback.log`）。

## 段3 全量测试对账（分支 vs main 基线）

同环境（Python 3.13.18 / pytest 8.4.2），命令
`python3 -m pytest -q --tb=no -p no:cacheprovider --junitxml=...`：

| Side | passed | failed |
|---|---:|---:|
| `fix/pi-acp-180-bundle-20261204` | 1174 | 25 |
| `main` @ `fb149d8` | 1174 | 25 |

失败 nodeid 排序后对称差为 0（only_branch=[], only_main=[]），
与升级报告的基线失败集一致（环境/可选依赖类，与本修复无关）。
JUnit XML 与日志：`/work/acpfix-test-results/{branch,main}.{xml,log}`。

## 结论

- 定位：适配器收尾单点依赖 `agent_settled`，缺乏兜底；pi 1.8.0 侧事件面与 1.5.2 一致，
  失败模式为 settle 事件丢失/错位时 `session/prompt` 永久挂起（负向实测可复现）。
- 修复：`agent_settled` 主收尾 + `agent_end` 2s 空闲兜底 + 防重复 settle；
  新 bundle sha256 `a5d0223886245cfc848efdfd2057c275423e028fd4d13c914c00f6e19326630b`，
  清单与 `modelscope_lease.py` 销钉一致更新。
- 实测：1.5.2 / 1.8.0 × 裸 prompt / 工具调用 × 两轮（resume），全部 end_turn，含 thinking。
- 对账：1174 passed / 25 failed，双侧对称差 0。
- 分支 `fix/pi-acp-180-bundle-20261204` 推送至远端，不合 main，不部署；生产仍 pin pi 1.5.2。

PI-ACP-BUNDLE-FIX-DONE

## 托管核验（bridge-artifacts，补齐于收尾回合）

- `https://github.com/stickland1101/bridge-artifacts.git` main 新头
  `04ac1ccf451fbd27224b7d901660be3b9e8710be`（提交信息注明 pi-acp bundle settle fallback a5d02238）。
- `main:pi-acp-pkg.cjs` 经 GitHub contents API（blob sha `c7a56da3…`）与
  raw 提交级 URL 双路核验，sha256 =
  `a5d0223886245cfc848efdfd2057c275423e028fd4d13c914c00f6e19326630b`（608639B），
  与本地 `/work/pi-acp-pkg.cjs` 一致。
- 与 colab-lab 两处销钉一致：`harness/artifacts-colab.json` 与
  `harness/modelscope_lease.py` 的 `pi-acp-pkg` sha256 均为 `a5d02238…`。
- 新租约 bootstrap 按清单拉取将通过 sha256 校验。
