# tool result 16KiB 截断：阈值登记与复审触发

- 作用面：`acp-remote` pump 写出下游之前的 `session/update` 行（模型面与同一行转录）。
- 实现：`internal/sessionclient/{resultcap,toolresult,toolartifact}.go`。
- 登记日期：2026-12-24；支线 `fix/tool-result-truncate-16k-r2-20261224`。

## 阈值表（来源 / 复审触发）

| 阈值 | 值 | 来源 | 复审触发 |
| --- | --- | --- | --- |
| 默认工具结果 cap | 16KiB (`16<<10`) | 任务单 `fix/tool-result-truncate-16k-20261224` 明确要求 16KB；动机是回传流量实测（relay/cloudflared 转录与工具回传突发 250-334MB/min，见 `resultcap.go` 文件头）。这是规格值，不是代码估算。 | 1) 任一信封超过对应 cap（验收/现场）；2) artifact 写入或取回失败 >0；3) 工具回传占隧道流量比例重新实测且明显变化；4) 任一 env/JSON 覆盖生效时，以该显式配置为来源并按其值复审；5) beta 的 sourced-limit 校验拒绝无来源 cap。 |
| search 类工具 | 8KiB | 由默认 cap 派生：`16KiB / 2`。搜索结果按行/命中计数，信封保留命中总数。 | 同上。 |
| read 类工具 | 16KiB | 等于默认 cap。 | 同上。 |
| read 显式 range | 64KiB | 由默认 cap 派生：`16KiB * 4`。`rawInput` 出现 `offset/limit/range/start/end/...` 时，调用方已给出有界切片。 | 同上。 |
| head 占比 | 60% | 默认切分（头 60% / 尾 40%），可调 1-99。 | 头尾信息缺失或 marker/error/SHA/verdict 抽取漏检时。 |
| JSON 形状限值 | depth 6 / array 20 / string 2KiB | 只作用于“已经被 cap 的信封内部”，是形状剪枝，不是额外流量帽。 | JSON 结果占截断计数多数、或剪枝后仍超 cap 时。 |
| usage_update 降频 | 1s | UI 平滑用；usage 不是判活信号，心跳保持原节拍。 | UI 明显滞后或 usage 突发重新实测。 |

“无估算帽”：代码里所有硬 cap 要么是任务单给定的 16KiB，要么是它的精确派生（/2、*4）。
env/JSON 覆盖属于运维显式配置，来源记为对应 `env:...` / `file:...`，不再叠加代码估算值。

## env / 配置登记

- `BRIDGE_ACP_TOOL_RESULT_CAP`：kill switch，`off/0/false/no/disabled` 时整行不改写。
- `BRIDGE_ACP_TOOL_RESULT_MAX_BYTES`、`BRIDGE_ACP_TOOL_RESULT_SEARCH_BYTES`、
  `BRIDGE_ACP_TOOL_RESULT_READ_BYTES`、`BRIDGE_ACP_TOOL_RESULT_READ_EXEMPT_BYTES`：
  字节数（支持 `16384`/`16KB`/`16KiB`）。
- `BRIDGE_ACP_TOOL_RESULT_HEAD_PERCENT`：1-99。
- `BRIDGE_ACP_USAGE_MIN_INTERVAL`：Go duration，默认 `1s`。
- `BRIDGE_ACP_TOOL_SPOOL_DIR`、`BRIDGE_ACP_TOOL_ARTIFACT_TTL`（默认 24h，0=随会话清理）。
- `BRIDGE_ACP_TOOL_RESULT_CONFIG`：热调 JSON 文件（字段同上 camel/snake 见代码）。

## artifact 生命周期

`<spool root>/<session>/artifacts/<sha256>.bin`（0600）+ `<sha256>.json` 索引。
同一 sha256 只写一次（原子 rename）；每次写入后按 TTL 清理本会话过期项；
取回时校验 session_id 与 sha256，跨会话拒绝；会话临时目录/租约结束时整体删除。
