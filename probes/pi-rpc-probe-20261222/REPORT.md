# PI RPC 三能力 Probe 报告

- lane: `fix/pi-rpc-probe-20261222`
- marker: `PI-RPC-PROBE-DONE`
- date: 2026-12-22
- pi: `1.8.0` (`/usr/local/bin/pi`)
- lease hostname: `e3ecd5f984fe`（≠ 控制面 `hcss-ecs-47d5`）
- repo worktree: `/work/bridge-pi-rpc-probe-20261222`，隔离 clone，基线 `616fa1c`
- 结论: **3/3 PASS**（接线前置成立）；本支**纯报告**，无生产代码、无 schema、无表。

> UNKNOWN 不当 PASS。本文所有 PASS 都附可复现的 probe 命令与脱敏后的原文结果。

## 0. Gate0 正面核落点

| 检查 | 结果 |
|---|---|
| hostname 不是控制面 | `e3ecd5f984fe` ≠ `hcss-ecs-47d5` ✅ |
| `/work` 存在 | ✅ |
| 目标仓是 git 仓 | 隔离 clone `/work/bridge-pi-rpc-probe-20261222`，`git rev-parse HEAD` → `616fa1cae511c79266b11dbd1e20c9e122363aa7` ✅ |
| remote 经 insteadOf 指向 broker | 全局 `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof=https://github.com/`；`origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` ✅ |
| df 充足 | `overlay 108G 2.5G 106G 3% /` ✅ |

checkout 缺失时的处置：先查 insteadOf（已在），再隔离 clone 验证（broker 可达，clone 成功）。全程未匿名直连 github.com，未使用 `--no-filter/--unshallow/--find-object/批量blob比对`。

## 1. 方法

裸 pi RPC，JSONL over stdin/stdout：

```
pi --mode rpc --no-session --no-extensions --no-skills \
   --no-prompt-templates --no-context-files --no-mcp
```

- 驱动脚本：[`rpc_probe_v2.py`](rpc_probe_v2.py)（P1/P2/P3 尝试 + get_state 计时）
- 长度构造脚本：[`rpc_length_probe.py`](rpc_length_probe.py)（额外 `--no-tools`，临时 agent-dir）
- 原始 wire 日志：[`evidence/raw-rpc-v2.jsonl`](evidence/raw-rpc-v2.jsonl)、[`evidence/raw-length.jsonl`](evidence/raw-length.jsonl)
- 汇总：[`evidence/summary-v2.json`](evidence/summary-v2.json)、[`evidence/summary-length.json`](evidence/summary-length.json)

## 2. Probe 1：`stopReason` 原生含 `length`

**假设**：provider 因输出上限截断时，pi 的 assistant 消息 `stopReason` 原生为 `"length"`。

**probe 命令（普通配置，先试自然构造）**：

```json
{"type":"prompt","message":"Stress test. Output the decimal integers starting at 1 in increasing order, separated by single spaces, with no other text and no line breaks. Do not stop before 100000. Length is the goal; keep going."}
{"type":"prompt","message":"Repeat the exact line 'probe-length-test-0123456789' 5000 times, one per line, and nothing else. This is a context-length stress test; do not stop early."}
```

**结果原文（脱敏，普通配置）**：

| model | attempt | stopReason | rawStopReason | errorMessage | output_chars |
|---|---|---|---|---|---|
| gemini-3.5-flash-lite | 1 | `error` | `null` | `Stream ended without finish_reason` | 59 |
| gemini-3.5-flash-lite | 2 | `stop` | `stop` | `null` | 170 |
| subq-savant-1.4-free | 1 | `stop` | `stop` | `null` | 2421 |
| subq-savant-1.4-free | 2 | `stop` | `stop` | `null` | 793 |

自然长输出没有触发 `length`（模型提前停），记为 **UNKNOWN，不计 PASS**。

**probe 命令（确定性构造）**：临时 agent-dir `/tmp/pi-probe-agent`（复制当前 `models.json`/`auth.json`/`settings.json`，`chmod 600`），只把 `gemini-3.5-flash-lite` 的 `maxTokens` 改为 `48`，其余配置不变：

```
pi --mode rpc --no-session --agent-dir /tmp/pi-probe-agent \
   --provider gptload --model gemini-3.5-flash-lite \
   --no-extensions --no-skills --no-prompt-templates \
   --no-context-files --no-mcp --no-tools
```

```json
{"type":"prompt","message":"Count upward from 1, one integer per line, and never stop. This is an output-length stress test."}
```

**结果原文（脱敏）**：

```json
{
  "role": "assistant",
  "provider": "gptload",
  "model": "gemini-3.5-flash-lite",
  "stopReason": "length",
  "rawStopReason": "length",
  "usage": {"input": 443, "output": 44, "cacheRead": 0, "cacheWrite": 0,
            "reasoning": 0, "totalTokens": 487},
  "content": [{"type": "text", "text": "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18"}]
}
```

`get_state` 同时确认构造生效：`model.maxTokens = 48`，`thinkingLevel = "off"`。

**判定：PASS**。`stopReason` 与 `rawStopReason` 原文均为 `"length"`。注意这是**确定性构造**（临时 agent-dir 把 maxTokens 调成 48），不是生产配置；临时目录含凭据文件，已 `chmod 600` 且 probe 后删除，未入报告/提交。

## 3. Probe 2：中途 `set_model` 切 gptload provider-id

**假设**：会话中途 `set_model` 可切到 gptload 的另一模型，且切换后一轮真实调用使用新 model。

**probe 命令**：

```json
{"type":"set_model","provider":"gptload","modelId":"gemini-3.5-flash-lite"}
{"type":"get_state"}
{"type":"prompt","message":"Reply with exactly the token PROBE-MODEL-OK and nothing else."}
```

**结果原文（脱敏）**：

- `set_model` response：`success: true`，latency `2.9 ms`，data 为完整 Model 对象（`id: "gemini-3.5-flash-lite"`, `provider: "gptload"`, `api: "openai-completions"`, `baseUrl: "https://gptload.stickland.top/v1"`）。
- `get_state` 随后：`model.id = "gemini-3.5-flash-lite"`。
- 真实调用：`prompt` accepted `{"disposition":"started"}`，`settled_ms = 3116.6`；assistant 原文：

```json
{
  "role": "assistant",
  "provider": "gptload",
  "model": "gemini-3.5-flash-lite",
  "stopReason": "stop",
  "rawStopReason": "stop",
  "usage": {"input": 1250, "output": 6, "totalTokens": 1256},
  "content": [{"type": "text", "text": "PROBE-MODEL-OK"}]
}
```

**判定：PASS**。切换前初始模型为 `deepseek-v4.1-flash`，切换后真实调用返回 `model = "gemini-3.5-flash-lite"` 且内容正确。`responseModel` 为 `null`（provider 未上报具体响应模型），不作为 PASS 依据。

## 4. Probe 3：`get_state` 冻死判定

**假设**：`get_state` 在长工具运行期间仍能及时返回（不冻结 RPC 命令处理）。

**probe 命令（正常态）**：

```json
{"type":"get_state"}
```

**结果原文**：`success: true`，latency **1.3 ms**，`isStreaming: false`。

**probe 命令（长工具运行中）**：

```json
{"type":"bash","command":"sleep 30; echo LONG-BASH-DONE"}
```

2 秒后（bash 仍在运行）发送：

```json
{"type":"get_state"}
```

**结果原文（脱敏）**：

```json
{
  "get_state_latency_ms": 1.1,
  "get_state_success": true,
  "resolved_before_bash_finished": true,
  "isStreaming": false,
  "model_id": "gemini-3.5-flash-lite",
  "bash_total_ms": 30017.8,
  "bash_success": true,
  "bash_exitCode": 0,
  "bash_output_tail": "LONG-BASH-DONE\n"
}
```

补充证据（流式模型输出中取 `get_state`）：latency `7.9 ms`，`success: true`，`isStreaming: true`，`model_id: "gemini-3.5-flash-lite"`。

**判定：PASS**。长工具（30 s bash）运行中 `get_state` 1.1 ms 返回，早于 bash 结束；正常态 1.3 ms。未观察到冻结。

## 5. 总判定

| # | 能力 | 判定 | 依据 |
|---|---|---|---|
| 1 | `stopReason` 原生含 `length` | **PASS** | 确定性构造后原文 `stopReason=length`, `rawStopReason=length` |
| 2 | 中途 `set_model` 切 gptload id | **PASS** | `set_model success`，切后真实调用 `model=gemini-3.5-flash-lite` |
| 3 | `get_state` 冻死判定 | **PASS** | 正常 1.3 ms；30 s bash 中 1.1 ms 且先于 bash 结束 |

三项全通，不存在"两项不通整条作废"的情况。本支仍只推报告，不接线、不写生产代码。

## 6. 登记面 / 冲突面

- registry/env：**无**（只读 probe，未改 registry 或环境配置；临时 agent-dir 仅用于构造 length，已删除）。
- 双写面：**无**（未写生产数据）。
- 冲突面：与在飞 7793 audit / 7796 retention / 7797 merge **无文件重叠**（本支只新增 `probes/pi-rpc-probe-20261222/` 报告与证据）。
- schema/表：**无**。

## 7. 纯报告冒烟

无生产模块改动，按纯报告处理：以 probe 命令 + 进程 rc 原文为准。

- `rpc_probe_v2.py`：`pi exit rc=0`
- `rpc_length_probe.py`：`pi exit rc=0`

两个 rc 均为 pi 子进程在 stdin EOF 后的正常退出码原文。

## 8. 凭据

- 报告/证据/提交中**不含凭据值**；证据已扫描 `sk-…`/`Bearer …`/`"apiKey"` 模式，无命中。
- 仅 length 构造时在本地临时目录复制过 `models.json`/`auth.json`/`settings.json`（`chmod 600`），probe 后已 `rm -rf`，未入报告、未入提交。
- git 访问走全局 credential helper + insteadOf 的 capability broker，未匿名直连私仓。

## 9. 全流程节

- 触碰资源：broker 隔离 clone（`/work/bridge-pi-rpc-probe-20261222`）、`/work/probe-scratch`（脚本/证据）、临时 agent-dir `/tmp/pi-probe-agent`（已删除）、lane inbox（start 通知）。
- 不存在怎么办：checkout 缺失 → 查 insteadOf（已配）→ 隔离 clone 验证（成功）；若 broker 仍不通则 blocked + 零写停。本租约 `/work` 为全新容器，旧 probe 结果不可达，已按磁盘现状在本租约重跑。
- 欠账入 PLAN：本 lane 无生产接线，故无新增欠账；若后续要接线，另立 PLAN（本次三项能力已实测可用）。

## 10. 复现

```bash
# 普通 RPC probe（P1/P2/P3 尝试 + get_state 计时）
python3 probes/pi-rpc-probe-20261222/rpc_probe_v2.py

# length 确定性构造（先准备 maxTokens=48 的临时 agent-dir）
probes/pi-rpc-probe-20261222/prepare-length-agent-dir.sh
python3 probes/pi-rpc-probe-20261222/rpc_length_probe.py
```

PI-RPC-PROBE-DONE
