# TUNNEL-TRUNCATE-R2 结算（工具结果隧道回传瘦身）

分支：`fix/tunnel-tool-truncate-r2-20261223`（从 bridge main `880dd98` 切出）
Marker：`TUNNEL-TRUNCATE-R2-DONE`
目标：只推分支，合 beta，不直推 main；本次不部署、不重启任何容器/控制器。
Worktree：`/tmp/wt-tunnel-truncate-r2-20261223`（隔离，控制面 checkout 未动）。

## 0. 前路接续核对

- `git ls-remote` 两个远端（github 直连经 cred 代理 / broker）匹配
  `refs/heads/fix/tunnel-tool-truncate*`：均为空。前路同主题支不存在，
  无“基于其头续跑”的对象，本路从 main 新开，未重做任何前路工作。
- 前路 8358 为 19:36 磁盘 P0 TERM cancelled（通路环境失败，非模型失败）；
  本路按新支名 `fix/tunnel-tool-truncate-r2-20261223` 执行。

## 1. Gate0

| 检查 | 结果 |
|---|---|
| hostname | `ace6c1a5dd13`（非控制面 `hcss-ecs-47d5`） |
| `/work` | 存在 |
| `df` 可用 | 107G（≥20G，放行） |
| 结论 | 放行（执行端环境，允许在隔离目录写） |

远端：`origin.url=https://github.com/stickland1101/bridge.git`
（环境 `insteadOf` 到凭据代理，fetch 语义仍是 github 直连），
`origin.pushurl=broker`（`code.stickland.top/...`），未把 broker 写成 origin。

## 2. 量化：工具结果在转录/回传中的占比

脚本：`scripts/toolresult-share.py`（只读抽样，按 role / toolName / content 类型拆字节）。
样本：执行端 `/tmp/.pi/agent/sessions/*.jsonl`（3 个真实会话，抽样时仍在写入）。

```
$ python3 scripts/toolresult-share.py --dir /tmp/.pi/agent/sessions --top 8
files=3 total_bytes=1619130
role_bytes: {'system': 26250, 'user': 6321, 'assistant': 571675, 'toolResult': 994483}
role_count: {'system': 3, 'user': 3, 'assistant': 150, 'toolResult': 199}
toolResult_share_of_transcript=61.4%
toolResult_bytes_by_tool: {'bash': 692222, 'read': 164521, 'write': 859, 'edit': 786}
toolResult_count_by_tool: {'bash': 176, 'read': 10, 'write': 7, 'edit': 6}
toolResult_block_bytes_by_type: {'text': 858388}
toolResult_block_count_by_type: {'text': 199}
image_blocks=0
blocks>=16384B_by_type: {'text': 7}
tool_results>=16384B: 7 of 199
top8:
      55047  read     2026-12-23T11-54-13-425Z_01a2a2c0-...
      36944  bash     2026-12-23T11-56-45-856Z_01a2a2c2-...
      22488  read     2026-12-23T11-51-39-471Z_01a2a2be-...
      21776  read     2026-12-23T11-56-45-856Z_01a2a2c2-...
      17385  bash     2026-12-23T11-51-39-471Z_01a2a2be-...
      16715  read     2026-12-23T11-54-13-425Z_01a2a2c0-...
      16486  read     2026-12-23T11-54-13-425Z_01a2a2c0-...
      15083  bash     2026-12-23T11-56-45-856Z_01a2a2c2-...
```

结论：工具结果占转录 61.4%（另一次更早抽样为 72.5%，样本随会话增长变化），
其中命令输出（bash）与文件读（read）是绝对大头；本次样本没有图片 base64，
图片路径由单测覆盖。≥16KiB 的工具结果 7/199，长尾明显。

## 3. Fail-first 复现（先证全量回传，再改）

`internal/sessionclient/resultcap_repro_test.go`，改前在 main 语义上失败：

```
--- FAIL: TestToolResultReturnCapRepro
    return bytes: in=1048804 out=1048804
--- FAIL: TestUsageUpdateReturnRepro
    usage_update lines returned: 200/200
```

改后：

```
$ go test ./internal/sessionclient -run 'Repro' -v -count=1
=== RUN   TestToolResultReturnCapRepro
    return bytes: in=1048804 out=65766
--- PASS: TestToolResultReturnCapRepro
=== RUN   TestUsageUpdateReturnRepro
    usage_update lines returned: 1/200
--- PASS: TestUsageUpdateReturnRepro
```

回传字节前后对比：**1,048,804 B → 65,766 B（-93.7%）**；纯 usage 突发
**200 条 → 1 条**（突发结束/收尾时补发最后一条，见下）。

## 4. 落地内容

### 4.1 `internal/sessionclient/resultcap.go`（新）

- 工具结果文本 / `content.text` / 图片 base64 / `rawOutput` 超过阈值时：
  - 截断为「头 60% + 摘要 + 尾 40%」，按 UTF-8 边界切；
  - 摘要含 `kind`、原始字节数、`sha256`、落盘路径；
  - 原文完整落盘（0600，目录 0700），图片尽量解码成二进制落盘；
  - 落盘失败不阻塞：仍截断，摘要保留 sha256 与长度，只是没有可回取路径。
- 图片超限时替换成文本摘要（不再回传 base64）。
- 阈值默认 **64KiB**：3 个真实会话样本里 119/120（早期样本）条结果完全不受
  影响，只截最大的长尾；64KiB≈16K tokens，单条工具结果再大对模型收益递减。
- `usage_update` 降频：同值丢弃；首条、首次满额、used 回退（新 turn）必发；
  其余最多每 1s 一条。被抑制的只保留最近一条，在下一条非 usage 行或 flush
  前补发，因此下游 TurnRetrier 仍能看到突发结束时的最后 used/size。
- 心跳不在此处：`proto.TypeHeartbeat` 仍按 `PingEvery`（默认 25s）原节拍，
  判活信号不降频。

### 4.2 `internal/sessionclient/termdisplay.go`

- `termDisplay` 接入 `resultCapper` / `usageThrottle`；
  `transformLine` 返回 `(line, drop)`，只有被合并的 usage 行会 drop，
  且 drop 时不再输出空行；`flush` 补发 pending usage 与半行。
- tool_call / tool_call_update 在原有 terminal 归一化之后做结果截断；
  `rawInput`（请求）不动。

### 4.3 `internal/sessionclient/pump.go`

- `termDisplayTransformer` 用 env 配置构造；落盘子目录按 `p.id` 会话隔离
  （临时目录回退到 `/tmp` 时不互踩）。

### 4.4 测试与脚本

- `resultcap_test.go`：文本/图片/rawOutput/小结果透传、权限、回取、
  usage 降频语义、env 覆盖与非法值回落。
- `resultcap_pump_test.go`：真实 pump + executor server 跑 `cat` 的端到端冒烟，
  验证回传瘦身、原文落盘可回取、摘要路径可达、usage 降频、工具结果行不丢。
- `resultcap_repro_test.go`：fail-first 复现。
- `scripts/toolresult-share.py`：可复跑的转录占比抽样。

## 5. 登记面清单（registry / env / schema）

| 面 | 是否碰 | 结算 |
|---|---|---|
| registry | 无 | 未改任何注册表/清单；ACP 侧只有 `deploy/promote-manifest-check.py` 跟踪 `BRIDGE_ACP_REMOTE_BIN`，本改动不涉及 |
| env | 有（新增 3 个只读可选旋钮） | `BRIDGE_ACP_TOOL_RESULT_MAX_BYTES`、`BRIDGE_ACP_USAGE_MIN_INTERVAL`、`BRIDGE_ACP_TOOL_SPOOL_DIR`。与既有 `BRIDGE_ACP_MAX_SILENCE` 同模式直接 `os.Getenv` 读取，不进部署清单；不设即默认 |
| schema | 无 | 未改 DB schema、proto、帧格式或 ACP 线协议；只是 update JSON 内部字段瘦身，旧字段形态保持 |

## 6. 全流程 / 资源清单（纯代码轻表）

流程：Gate0 → ls-remote 核前路 → worktree → 抽样量化 → fail-first →
实现 → 单测/端到端冒烟 → checkpoint 推送 → 结算 → done notify。

| 资源 | 存在时 | 不存在/失败时 |
|---|---|---|
| `BRIDGE_ACP_TOOL_RESULT_MAX_BYTES` | 用该字节阈值 | 默认 64KiB |
| `BRIDGE_ACP_USAGE_MIN_INTERVAL` | 用该间隔 | 默认 1s |
| `BRIDGE_ACP_TOOL_SPOOL_DIR` | 原文写该目录 | 回退 `BRIDGE_SESSION_TMP/bridge-tool-results` |
| `BRIDGE_SESSION_TMP` | 作为落盘基址（租约清理） | 回退 `os.TempDir()` |
| 落盘目录可写 | 摘要带可回取路径 | 仍截断回传，摘要保留 sha256+长度，不阻塞 |
| `used`/`size` 字段 | 按值降频 | 缺失按 0，仍按时间间隔降频 |
| 行不是合法 JSON / 非 session/update | 原样透传 | 不改写、不丢行 |
| content 非文本/图片类型 | 原样保留 | 不猜语义 |

## 7. 验证命令与结果

| 命令 | 结果 |
|---|---|
| `go test ./internal/sessionclient -count=1` | PASS（含既有 termdisplay/pump/turnretry 全部用例） |
| `go test ./internal/sessionclient -run 'Repro' -v -count=1` | PASS（1,048,804→65,766；usage 1/200） |
| `go test ./internal/sessionclient -run TestPumpCapsToolResultEndToEnd -v -count=1` | PASS（真实 pump+server+cat 端到端） |
| `go vet ./internal/sessionclient/` | 无输出 |
| `go build ./internal/sessionclient ./cmd/acp-remote` | 通过 |

## 8. 新问题节

无新增阻塞问题。两点观察（非缺陷，不需要 lane_notify）：

1. 抽样窗口内没有图片 base64 样本，图片路径只有单测证据；上线后若出现
   大图再复跑 `scripts/toolresult-share.py`。
2. 落盘原文位于执行端会话临时目录，随租约清理；可回取范围就是租约内，
   与任务要求的“留租约/对象引用”一致。

## 9. 回滚

- 代码：`git revert 961e7dca 1917d391`（或整支不合入）。
- 行为：不设新 env 即默认值；如需完全关闭，可把
  `BRIDGE_ACP_TOOL_RESULT_MAX_BYTES` 设得足够大（截断不触发），usage 间隔设 0
  也只影响降频。无需 schema/部署回滚。

TUNNEL-TRUNCATE-R2-DONE
