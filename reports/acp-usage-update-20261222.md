# ACP `usage_update` 上报修复结算报告（ACP-USAGE-UPDATE-20261222）

- 任务 marker：`ACP-USAGE-UPDATE-20261222`
- 分支：`fix/acp-usage-update-20261222`（基于 `origin/beta` `63610e48`，仅推 beta）
- 日期：2026-12-22

## 1. 结论与根因

**根因不是事件未转发，而是旧适配层的统计 RPC 超时 + 静默吞错。**

`pi-acp@0.0.35` 补丁 dist（`deploy/docker/pi-acp-mcp-patched-dist.js`）在每个 turn 收尾的
`settleTurn()` 里确实调用了 `publishContextUsage()`，但其旧实现只有一条路径：
`getSessionStats()` → `get_session_stats` RPC，超时为硬编码
`SESSION_STATS_TIMEOUT_MS = 1000`，异常被 `publishContextUsage()` 的空 `catch {}` 吞掉。
真实 pi 1.8.0 的 `get_session_stats` 会遍历全部 session entries（含被压缩历史）：

- 946452B / 131 messages 会话：**4.885s**（tokens 72501/128000）
- 1639986B / 204 messages 会话：**6.714s**（tokens 101596/128000）
- 热缓存 973303B 副本：0.97s（tokens 79369/128000）

因此大会话中每个 turn 的 `get_session_stats` 都超过 1s 被丢弃，只剩 `session/new` 后那次
同样超时的启动上报（或旧路径发出的 `used=0/size=128000`），此后长期为 0；`used>size`
来自旧消息/估算与模型窗口不一致时仍原样上报。

**修复落在**：`bridge` 仓库的 pi-acp 适配层补丁源：
- 组件：`deploy/docker/pi-acp-mcp-patched-dist.js`（pi-acp@0.0.35 patched dist）
- 由 `scripts/build-pi-acp-pkg.sh` 生成 `pi-acp-pkg.cjs`（esbuild 0.28.2）
- 线上运行副本：`/work/pi-acp-pkg.cjs`（`~/.config/bridge/remote-agents.yaml` 的 `pi-remote` adapter）
- 部署形态：两条都接
  1. **随 bridge 镜像**：`deploy/docker/Dockerfile` 的 `ARG PI_ACP_PATCHED_DIST_SHA256=40ca1cef...`
     复制 patched dist 到 `/opt/bridge/pi-acp-pkg/dist/index.js` 并 sha256sum/marker 门禁；
  2. **独立产物更新**：bundle+sidecar 发布到 `bridge-artifacts` main，再由
     `deploy/pi-acp-dist-sync.json` 的 5 个 consumer pins / colab artifact 安装到执行器 `/work/pi-acp-pkg.cjs`。
- 旧容器升级：重建 bridge 镜像并滚动替换容器，或先发布 `bridge-artifacts` bundle+sidecar，
  `sync_pi_acp_dist.py sync --require-published` 更新 executor/colab pins，重新下发
  `/work/pi-acp-pkg.cjs` 并重启 `pi-remote` resident 适配器（文件校验必须先于 bridge
  registry pin 生效，否则旧 URL 内容会导致 checksum 失败）。

### 修复内容

1. **首选快路径**：在每个 ACP turn 结束时用 `turn_end` 携带的 assistant `message.usage`
   计算真实上下文占用（与 pi `compaction.calculateContextTokens` 同规则：优先 `totalTokens`，
   否则 input+output+cacheRead+cacheWrite），`size` 取当前模型 `contextWindow`
   （`get_state`/`set_model`/`get_session_stats` 动态记录，**不写死**；DS=128000、subq=1000000）。
2. **回退路径**：没有本地 assistant usage（启动/load/model change 等）才调用
   `get_session_stats`，超时放宽到默认 15s，可用 `PI_ACP_SESSION_STATS_TIMEOUT_MS` 调整。
3. **不再静默**：`get_session_stats` 失败写 `lastUsageError`、stderr 日志，并通过
   `_meta.piAcp.usageError` 暴露；本地快路径成功则清除。
4. **compaction 联动**：`auto_compaction_end` 与 slash `/compact` 成功后清空本地
   `lastAssistantUsage`，下个 turn 重新取真实上下文；**未改动任何 compaction 配置**。
5. **Shadow 开关**：`PI_ACP_USAGE_UPDATE_MODE=shadow` 只计算并打印
   `[pi-acp][usage-shadow] {...}`，仍走旧 legacy 1s `session_stats` 路径；
   `off` 完全回滚 legacy；默认 `active`。

## 2. 涉及面清单

| 面 | 说明 |
|---|---|
| registry 登记 | `internal/artifact/agents.json` 的 `pi-acp-pkg` pin 更新为 `3a806950...`（URL/dest `/work/pi-acp-pkg.cjs` 不变）；`~/.config/bridge/remote-agents.yaml` 的 `pi-remote` 仍指向 `/work/pi-acp-pkg.cjs`，无新增 agent。colab 5-pin 需由发布流程同步（见部署接线）。 |
| env / 配置项 | 新增 `PI_ACP_USAGE_UPDATE_MODE`（`active` 默认 / `shadow` / `off`）；新增 `PI_ACP_SESSION_STATS_TIMEOUT_MS`（默认 15000，仅影响 stats 回退 RPC）；既有 `PI_ACP_RETRY_WATCHDOG_MS`/`PI_ACP_PI_COMMAND` 未改；`settings.json` compaction 配置未改。 |
| 双写路径 | ACP `usage_update`（`used`/`size`）每 turn 结算发出；同帧 `_meta.piAcp.usage` 与 `session/prompt` 结果 `_meta.piAcp.usage` 携带 per-turn 账本字段（input/output/cacheRead/cacheWrite/reasoning/totalTokens/cost/llmCalls/lastAssistant，以及 `contextUsage`/`usageError`）。启动/turn 无本地 usage 时仍走 `session_stats` 回退；shadow 双写日志与 legacy 上报。 |
| schema 变更 | **无 DB schema 变更**：未新增表/列/迁移；仅在 ACP JSON-RPC `session/update` 与 `session/prompt result` 上追加向后兼容的 `_meta.piAcp` 字段。 |
| 与 7784 pipeline-wiring / 7788 lane-queue-rows 冲突面 | 新工作树隔离在 `/tmp/bridge-acp-usage-wt`（基于 `origin/beta`，未碰 `/work/bridge` 92 个 dirty 改动与 `/tmp/bridge-lanequeue-wt`）。本改动文件为 `deploy/docker/pi-acp-mcp-patched-dist.js`、`deploy/docker/Dockerfile`、`deploy/pi-acp-dist-sync.json`、`internal/artifact/agents.json`、`tests/fixtures/piacp_mock_pi.mjs`、`tests/piacp_acp_client.py`、新增 `tests/fixtures/piacp-usage/*`、`tests/test_piacp_usage_update.py`、本报告。与 lanequeue/lanelledger/pipeline 文件无重叠；潜在冲突点仅 `internal/artifact/agents.json` 相邻 JSON 条目或 `deploy/docker/Dockerfile` 的 ARG/COPY 段（如 7784 也改 registry/Dockerfile），以及 `tests/piacp_acp_client.py` 的追加 helper。 |
| 部署接线 | 1) bridge 镜像重建读取新 Dockerfile ARG/dist；2) `bridge-artifacts` main 发布 bundle+sidecar（sha `3a8069500dafd01fe4cdb20291a92967adbe2052f116901b206ea5a0f75f239d`）；3) `sync_pi_acp_dist.py publish --push` 后 `sync` 更新 `internal/artifact/agents.json`、`/work/colab-lab/harness/artifacts-colab.json`、`/work/colab-lab/harness/executor/manifests/artifacts/pi-acp-pkg.json`、`/work/colab-lab/harness/modelscope_lease.py::PI_ACP_PKG_SHA256`、`pi-acp-pkg.cjs.sha256`；4) 重启 `pi-remote` resident，旧容器按上节升级。本 lane 只推 bridge beta，未触发 bridge-artifacts/colab 外部发布。 |

## 3. 冒烟测试与证据（实际执行）

### 3.1 适配层对比（mock pi：get_session_stats 延迟 2500ms，3 个 turn）

- 旧 bundle `/work/pi-acp-pkg.cjs`：3 个 prompt 全部 `end_turn`，**usage_updates = []**
  （复现 1s 超时静默丢弃）。
- 新 bundle `dist/pi-acp-pkg.cjs`：3 个 prompt 全部 `end_turn`，
  `usage_updates = [(12000,128000), (24000,128000), (36000,128000)]`，source=`assistant_usage`。
- 新测试 `tests/test_piacp_usage_update.py`：4/4 OK（128k 三 turn 序列、1M 模型窗口
  `size=1000000`、shadow 只打日志不发射、off 回滚 legacy 出现 `timed out after 1000ms`）。
- 既有回归 `tests/test_piacp_retry_settled.py`：10 OK / 1 skipped（可选旧 bundle 对照）。

### 3.2 真实 pi 1.8.0 端到端（本地 OpenAI 兼容 stub，非 mock pi）

真实 `pi --mode rpc --no-themes --approve` + 新 `pi-acp-pkg.cjs`，三轮 prompt：

```json
{
  "responses": ["end_turn", "end_turn", "end_turn"],
  "usage_updates": [
    {"used": 1317, "size": 128000, "source": "session_stats"},
    {"used": 13000, "size": 128000, "source": "assistant_usage"},
    {"used": 25500, "size": 128000, "source": "assistant_usage"},
    {"used": 38000, "size": 128000, "source": "assistant_usage"}
  ]
}
```

- 条数 4 ≥ turn 数 3（含 1 条启动 stats + 3 条每 turn 快路径）；`used` 全非 0 且随轮次递增。
- 每条 `assistant_usage` 同时带 `_meta.piAcp.usage`
  （如首轮 `{input:3000, output:1000, cacheRead:9000, totalTokens:13000, llmCalls:1}`）。
- 真实 pi 1M 模型窗口复测：`usage_updates` 为
  `(1315,1000000)` / `(13000,1000000)` / `(25500,1000000)`，证明 `size` 取自当前模型而非写死。

### 3.3 校验命令

- `node --check deploy/docker/pi-acp-mcp-patched-dist.js`、`node --check dist/pi-acp-pkg.cjs`
- `python3 scripts/sync_pi_acp_dist.py check --repo-root /tmp/bridge-acp-usage-wt`
  → `PASS source: dist_sha256=40ca1cef... max_tokens=4 five_pins=5`
- `sha256sum`：dist `40ca1cefb779784808cb62314ff29455b9c562a508f96088a3eadf0e91bf26e9`；
  bundle `3a8069500dafd01fe4cdb20291a92967adbe2052f116901b206ea5a0f75f239d`（621358B）。

## 4. 任务 2（per-turn 账本供数）选择与状态

**选择 (a) 为主**：适配层同时上报 input/output/cache，供 `token_usage_turn` 使用。

理由：适配层已经在每个 turn 结算点持有 pi `turn_end` 的真实 assistant usage（含
cacheRead/cacheWrite/reasoning/cost），在 `session/prompt` 结果与 `usage_update` 的
`_meta.piAcp.usage` 中直接交付，无需 codeg 再解析 pi session 文件格式，且能覆盖多
assistant 消息（tool loop 累加、`llmCalls` 计数）；同时保留 (b) 作为备选：
若 codeg 只读文件，可改读 `session/*.jsonl` 中 assistant `message.usage`（按 turn 边界求和），
该值与本修复同源。

**验收阻塞**：`token_usage_turn` / `token_usage_sync` 属于 codeg 侧，当前容器
`/work/bridge`、`/work/colab-lab` 无 codeg 源码/二进制，`bridge.db` 也无 `token_usage*` 表，
无法在本容器内查询/验证账本新行。已交付适配层非零字段与真实 pi 证据，需 codeg owner
接线后补查 `token_usage_turn` 新行非零。

## 5. 任务 3（面板 0 值兜底）状态

**未实现（不可做，不阻塞任务 1/2）**：codeg 面板/API 源码与运行实例不在当前工作区/容器，
无法修改或实测 `used=0` 显示“—”与 `used>size` 百分比封顶。bridge 侧消费方
（`internal/sessionclient/turnretry.go`、`internal/lanequeue/settle.go`、`internal/dash/*`）
只把 `usage_update` 用于上下文 veto/tail 判定，不渲染百分比；适配层保留 `used` 原始真实值
与 `size`，未擅自截断以免伪造 pi 上下文计数。建议 codeg 面板补：会话已有 turn 且
`used==0` 显示“—”，`used>size` 时 percent 取 `min(100, used/size*100)`。

## 6. Shadow 切流、旧路径删除日期与 owner

- 初始发布：`PI_ACP_USAGE_UPDATE_MODE=shadow`（新值只写 stderr 日志，仍走 legacy 1s 上报）；
  观察 `[pi-acp][usage-shadow]` 的 `used/size/source` 与 pi session `message.usage` 一致，
  且不再出现 `get_session_stats failed`（或仅可解释的 timeouts）。
- 切流条件：≥24h / ≥20 个真实会话 shadow 日志中 `used` 非 0 且随轮次变化、`size` 等于当前
  `contextWindow`、无客户端/面板回归后，切 `active`（可热改 env 并重启 pi-remote resident）。
- 回滚：`PI_ACP_USAGE_UPDATE_MODE=off`（回到 legacy 1s `session_stats` 路径）。
- 旧路径删除：条件为 active 稳定运行 14 天且旧容器全部升级；删除日期 **2027-01-22**，
  owner：**bridge pi-remote maintainer（stickland1101）**。届时移除 shadow/off 兼容分支与
  legacy 1s timeout 常量，仅保留 `assistant_usage` 快路径 + 15s stats 回退。

## 7. 新问题节

1. **`token_usage_turn` 账本新行验收阻塞**：账本属 codeg 侧，容器内无 codeg 源码/二进制，
   `bridge.db` 无 `token_usage*` 表，无法验证新行非零；需 codeg 侧摄入
   `_meta.piAcp.usage`（或读 session `message.usage`）并补查。
2. **`bridge-artifacts` / colab 5-pin 尚未在 lane 内发布**：只推 bridge beta；bundle 新 sha
   `3a806950...` 已写入 bridge manifest/Dockerfile/`internal/artifact/agents.json`，但远端
   `bridge-artifacts` main 仍是旧 bundle。部署时必须先 publish bundle+sidecar，再同步
   colab pins，否则 executor 校验会失败。
3. **既有 bundle sha 漂移原因未解**：修复前 `deploy/pi-acp-dist-sync.json` 记录的旧 bundle
   sha 为 `58ab67b0...`，而线上/`agents.json` pin/实际 bundle 为 `1477fc85...`；本次未继续
   追查漂移来源，已在 manifest 中改为新构建的实际 sha。
4. **仓库缺少 `artifacts/piacp-bundle/pi-acp-pkg.cjs`**：`tests/test_piacp_retry_settled.py`
   与新增 usage 测试默认需要该路径，当前需 `PIACP_BUNDLE=dist/pi-acp-pkg.cjs` 运行；CI 打包
   路径需补齐或统一使用 `scripts/build-pi-acp-pkg.sh` 产物。
5. **codeg 面板兜底不可达**：`used=0` 显示“—”与 `used>size` 百分比封顶未在面板侧验证，
   需要 codeg UI/API 仓库接手。
