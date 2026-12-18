# 模型/通道健康与故障转移（独立层）— fix/channel-health-failover-20261219

- 分支：`fix/channel-health-failover-20261219`（基于 main `9e5fba8638b73503afca37e5c48ae944168c5c5c`）
- marker：`CHANNEL-HEALTH-FAILOVER-DONE`
- 结论：新增独立 `internal/channelhealth` 包与 `bridge channel-health status|probe|decide` CLI，实现可配置通道清单、chat+tool-call 双探与分类、`closed/open/half_open` 熔断、任务级转移判定、状态原子落盘、lane-inbox 状态迁移事件、keeper 一条命令读全通道健康 JSON。未改队列/派发调度、未改密钥存储、未读/打任何真实密钥值、未合并 main/beta、未部署。

## Gate0 / 分支与 ls-remote

Gate0 已在隔离 clone `/work/channel-health-failover-46134` 前通过：

```
hostname: afa54bd423cc
pwd: /work/bridge
/work/bridge/.git exists; origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git
insteadOf: github.com / git@github.com / cnb.cool / git@cnb.cool -> https://code.stickland.top/...
```

Gate0 `git -C /work/bridge ls-remote origin main beta` 原文：

```
9e5fba8638b73503afca37e5c48ae944168c5c5c	refs/heads/main
b9a5a8d88174b85485e80ffb2959cf1d2df5c82a	refs/heads/beta
```

隔离分支 checkpoint 推送后 `ls-remote` 原文（当时代码 commit `d5c11e4bbe852129c96ed521f7f4dc0a72308209`）：

```
b9a5a8d88174b85485e80ffb2959cf1d2df5c82a	refs/heads/beta
d5c11e4bbe852129c96ed521f7f4dc0a72308209	refs/heads/fix/channel-health-failover-20261219
9e5fba8638b73503afca37e5c48ae944168c5c5c	refs/heads/main
```

（本报告随后的提交推送后，最终分支 head 以结算回复里的 `ls-remote` 原文为准；main/beta 未变。）

## 落点选择与依据

选择：**独立状态文件 + 原子写**（默认 `<BRIDGE_STATE_DIR 或 ~/.local/state/bridge>/channel-health.json`，权限 `0600`，`flock` 串行 + 同目录临时文件 `fsync` + `rename`），状态迁移事件复用现有 **lane-inbox** 目录/原子追加约定（`<root>/<lane_id>/<seq>-milestone-<ts>.json`，payload `v=1`）。**未新增 brigedb 表/迁移**，未改队列、派发、密钥库。

依据：
1. 现有仓内 provider-status 以 `<dir>/<provider>.json` 为 dash 权威读路径，unified DB 只是可选镜像；通道健康作为独立层采用状态文件与现有 keeper 只读消费方式一致，缺库/缺状态文件自然退化为空态。
2. 统一 DB 迁移在 `internal/bridgedb/schema.go` 是集中式版本列表，且 DB 6241（密钥库并入）在飞；本 lane 不碰 schema 可避免迁移冲突与无关耦合，满足“只做与队列判定无关的独立层，优先新文件”。
3. `lane-inbox` 已有原子写/权限/序列号/防符号链接逃逸惯例；复用事件格式即可入账，不引入新事件系统。

## 默认通道、配置与禁区

- 默认三通道占位（`DefaultConfig`，代码不写死真实密钥）：
  - `DS`：provider `gptload`，base `https://gptload.stickland.top/v1`，model `deepseek-v4.1-flash`，`api_key_ref="$BRIDGE_CHANNEL_DS_API_KEY"`，`paid=true`。
  - `subq`：base/model/`api_key_ref` 均为 `$BRIDGE_CHANNEL_SUBQ_*` 占位环境引用，`paid=false`。
  - `TEMP_MODEL`：base/model/`api_key_ref` 均为 `$BRIDGE_CHANNEL_TEMP_MODEL_*` 占位环境引用，`paid=false`。
- 配置支持 JSON 覆盖 `channels/chains/state_path/inbox_root/lane_id/freshness_s/auth_cooldown_s/short_cooldown_s/max_cooldown_s/probe_timeout_s`。
- 凭据引用只接受环境引用 `$VAR` / `${VAR}` / `{env:VAR}` / `env:VAR`；拒绝裸密钥（非引用）配置。探测时通过 `Lookup`/`os.LookupEnv` 注入 Bearer，不写入状态、日志、报告、事件。
- `deepseek-v4.1-flash-1214` 双保险拒绝：`LoadConfig` 校验出现即报错并给 `warnings`（含前缀如 `gptload/deepseek-v4.1-flash-1214` 也拒）；`Decide` 对手工注入的通道 model/chain 项再次拒绝并置 `alert=true`、记录 `forbidden_model`。gpt/codex 不在默认链。
- `auth_cooldown_s` 校验不得小于 6h（默认 6h），除非代码/配置变更逻辑重置。

## Probe 与分类

- 每通道一轮先 **chat**（`POST <base>/chat/completions`，断言 `choices[0].message.role=assistant` 且 content 非空），成功后再 **tool-call**（同一端点，带 `tools` 定义 `bridge_health_probe`（required `ping`）+ `tool_choice`，断言返回 `tool_calls[0].type=function`、name 匹配、arguments 为含非空 `ping` 的 JSON 对象）。
- 请求头按仓内网关惯例：`User-Agent: pi/1.0`、`x-opencode-session: <默认 UUID/可配置>`、`Authorization: Bearer <注入凭据>`。
- 分类仅：`ok / auth_disabled / rate_limited / upstream_down / timeout / malformed`；401/403、body 含 `api_key_disabled` 归 `auth_disabled`；429 归 `rate_limited`；5xx 归 `upstream_down`；超时归 `timeout`；非 200/形状不符/JSON 不符归 `malformed`。只提取并保存短错误 code（如 `API_KEY_DISABLED`），不保存/回显响应 body。

## 熔断状态机与事件

- 状态：`closed`（正常）/`open`（熔断冷却）/`half_open`（半开单探）；缺失或未探测为 `no_data`，不是健康。
- 失败：`auth_disabled` 长冷却（默认/最小 6h，配置引用/模型/base 等非密钥配置 hash 变更时提前转 `half_open` 重探）；其余失败短冷却 `base * 2^(failures-1)`（默认 30s 起，封顶默认 15m；配置可覆盖），下次到期转 `half_open` 做且仅做一轮 probe（状态锁覆盖整轮，避免并发重复半开探）；成功回 `closed` 并清零失败计数。
- 绑定/凭据引用未解析记为 `no_data`，不误触发上游熔断。
- 每次状态迁移写 lane-inbox 事件：`v=1,lane_id,external_id,seq,kind=milestone,summary,ts,ts_compact,host,branch,commit,channel,classification,from_state,to_state,cooldown_until,cooldown_until_ms,reason`；不含密钥/响应 body。`open` 迁移带冷却到时；`open->half_open` 标 `cooldown_elapsed` 或 `config_changed`；`half_open->closed` 标 `probe_ok`。

## 判定规则表

| 条件/任务级 | 候选链 | 输出 | 告警/降级 |
|---|---|---|---|
| `p0` 全部健康 | `DS -> subq -> TEMP_MODEL` | `dispatch DS`，`p0_primary_ok` | 无 |
| `p0` DS 不可用 | 顺延链 | DS 健康时永远优先 DS；DS 死才降级到下一健康通道，`alert=true, degraded=true` | 告警 |
| `p0` 全死 | 无 | `no_dispatch`，`alert=true` | 告警 |
| `normal` 健康 | `TEMP_MODEL -> subq -> DS` | `dispatch TEMP_MODEL`，`normal_primary_ok` | 无 |
| `normal` TEMP_MODEL 失败 | 顺延 | `dispatch subq`，`temp_model_failed_fallback_subq`，`degraded=true` | 降级 |
| `volume` 有健康免费通道 | `subq -> TEMP_MODEL -> DS`（DS 标 paid） | 选首个健康免费通道（如 `subq`，失败用 `TEMP_MODEL`） | 降级按实际 |
| `volume` 免费通道全死、付费 DS 健康 | 拒绝 `paid`/DS 候选 | `no_dispatch`，`reason=volume_no_healthy_free_channel_paid_suppressed`，`rejected` 含 `DS:paid_fallback_suppressed`，绝不自动转付费 DS | 告警 |
| 任意出现 `-1214` | 配置校验/判定双拒 | 配置报错+warning；判定拒绝并不选择 | 告警 |
| 状态过期（超 `freshness`）、`open`、`no_data`、绑定未解析、配置 hash 变更未重探 | 不健康 | 不可用于派发 | — |

## 健康 JSON（keeper 一条命令）

- 命令：`bridge channel-health status`（默认输出 JSON；`-config FILE` / `-state FILE`，`-json` 兼容显式开关）。
- 全通道 JSON 含：`ok, version, generated_at, generated_at_ms, state_path, state_missing, freshness_ttl_s, freshness_ttl_ms, channels[], no_data_channels[], summary, warnings/errors`。
- 每通道含：`id, provider, model, paid, state, healthy, classification, fresh, stale, last_probe_at_ms/last_probe_at, age_ms/age_s, last_ok_at, cooldown_until_ms/cooldown_until, consecutive_failures, last_error, config_hash, last_event_path` 等。
- 状态文件缺失：`state_missing=true`，全部通道 `state=no_data, healthy=false`，`summary.no_data=3`，`ok=true` 但绝不等于健康；状态文件损坏会写入 `errors` 并仍按 no_data 输出/非 0 退出。

## 冒烟（真跑本地假上游，禁打真上游）

确切命令（在隔离 clone 内执行）：

```bash
cd /work/channel-health-failover-46134
go test ./internal/channelhealth -count=1 -v
go build -o /tmp/channel-health-failover-46134-tmp/bridge ./cmd/bridge
bash test/channel_health_smoke.sh /tmp/channel-health-failover-46134-tmp/bridge
```

本地假上游 `test/channel_health_fake_upstream.py` 只监听 `127.0.0.1` 随机端口；脚本用临时环境变量提供 dummy dummy key，未打印、未写入任何产物；401 假上游故意在响应 body 回显 bearer 和 `RAW_BODY_LEAK_MARKER`，用于验证不落盘/不回显。冒烟输出原文断言摘要（无密钥）：

```
=== 1. missing state => no_data (not healthy) ===
SMOKE ASSERT OK: missing state no_data
=== 2. all ok => chat+tool probe, closed, decisions P0 DS / normal TEMP / volume subq ===
SMOKE ASSERT OK: probe ok chat+tool
SMOKE ASSERT OK: decide rules all healthy
=== 3. classifications: 401 API_KEY_DISABLED / 429 / 503 + breaker open + cooldown ===
SMOKE ASSERT OK: 401/429/503 classification + open + cooldown
SMOKE ASSERT OK: P0 all channels open => no_dispatch alert
=== 4. timeout via local slow upstream (fresh state) ===
SMOKE ASSERT OK: timeout classification
=== 5. cooldown skip, half-open single probe, recovery, P0 degrade + alert ===
SMOKE ASSERT OK: inside cooldown skipped with zero requests
SMOKE ASSERT OK: half-open recovery subq/temp; DS still auth cooldown skipped
SMOKE ASSERT OK: transition events contain open->half_open->closed with cooldown
SMOKE ASSERT OK: P0 DS dead => degrade to subq with alert
=== 6. TEMP_MODEL failure => normal falls back to subq ===
SMOKE ASSERT OK: TEMP_MODEL failed fallback subq
=== 7. volume: paid DS healthy but free channels dead => no_dispatch, never paid ===
SMOKE ASSERT OK: volume no paid fallback
=== 8. forbidden model deepseek-v4.1-flash-1214 rejected at config validation + warning ===
SMOKE ASSERT OK: forbidden 1214 rejected + warning
=== 9. keeper health JSON freshness ===
SMOKE ASSERT OK: status JSON freshness
=== 10. no secret/raw response body in outputs, state, or inbox events ===
SMOKE ASSERT OK: no secret or raw body leaked; all smoke checks passed
```

关键原始 JSON 摘录（来自本次真跑，路径/时间/端口为临时本地值；输出中本就无 dummy key）：

```json
{
  "channel": "DS", "classification": "auth_disabled", "state": "open",
  "http_status": 401, "code": "API_KEY_DISABLED", "stage": "chat", "requests": 1,
  "cooldown_until_ms": 1797634378111, "cooldown_until": "2026-12-18T22:52:58.111Z"
}
```
```json
{
  "channel": "subq", "classification": "rate_limited", "state": "open",
  "http_status": 429, "code": "RATE_LIMITED", "stage": "chat", "requests": 1
}
```
```json
{
  "channel": "TEMP_MODEL", "classification": "upstream_down", "state": "open",
  "http_status": 503, "code": "UPSTREAM_UNAVAILABLE", "stage": "chat", "requests": 1
}
```
```json
{
  "ok": true, "state_path": "…/state/main.json", "results": [
    {"channel":"DS","classification":"timeout","state":"open","code":"timeout","stage":"chat","requests":1}
  ]
}
```
半开恢复/事件/P0 降级与量活拒付费、-1214 拒绝的判定原文：

```json
{
  "class": "p0", "action": "dispatch", "channel": "subq", "channel_state": "closed",
  "reason": "p0_primary_unhealthy_degraded_to_subq", "alert": true, "degraded": true,
  "rejected": ["DS:open:auth_disabled"], "alerts": ["P0 degraded from DS to subq"]
}
```
```json
{
  "class": "normal", "action": "dispatch", "channel": "subq",
  "reason": "temp_model_failed_fallback_subq", "degraded": true,
  "rejected": ["TEMP_MODEL:open:upstream_down"]
}
```
```json
{
  "class": "volume", "action": "no_dispatch",
  "reason": "volume_no_healthy_free_channel_paid_suppressed", "alert": true,
  "chain": ["subq","TEMP_MODEL","DS"],
  "rejected": ["subq:open:upstream_down","TEMP_MODEL:open:upstream_down","DS:paid_fallback_suppressed"]
}
```
```json
{
  "ok": false,
  "warnings": ["FORBIDDEN model deepseek-v4.1-flash-1214 rejected in channel DS"],
  "errors": ["channel-health config invalid: FORBIDDEN model deepseek-v4.1-flash-1214 rejected in channel DS"]
}
```
最终状态 JSON 摘要（真实原文节选）：`"state":"open","healthy":false,"classification":"auth_disabled","fresh":true`（DS）；`"state":"closed","healthy":true,"classification":"ok","fresh":true,"last_probe_at":"2026-12-18T16:53:04.76Z"`（subq/TEMP_MODEL）；`"summary":{"total":3,"healthy":2,"unhealthy":1,"no_data":0}`。

单测原文：`ok github.com/stickland1101/bridge/internal/channelhealth 0.330s`（覆盖 7 类分类、401/429/503/超时/malformed、冷却跳过、指数退避、半开恢复、6h 冷却与配置变更重置、状态缺失 no_data/过期、P0/普通/量活判定、-1214 双拒、无密钥/原 body 泄漏）。

## 改动文件清单

- `internal/channelhealth/types.go`（新）：类型/默认常量/通道解析结构。
- `internal/channelhealth/config.go`（新）：默认三通道占位、配置加载校验、环境引用解析、-1214 拒绝、配置 hash。
- `internal/channelhealth/state.go`（新）：状态文件加载/原子保存/锁/冷却退避。
- `internal/channelhealth/probe.go`（新）：chat+tool 双探、网关头、分类/响应形态断言、错误 code 提取、状态迁移应用。
- `internal/channelhealth/status.go`（新）：全通道健康 JSON + 新鲜度/缺失 no_data + 判定健康检查。
- `internal/channelhealth/decide.go`（新）：P0/普通/量活转移判定函数与规则表逻辑。
- `internal/channelhealth/events.go`（新）：复用 lane-inbox 格式的状态迁移 milestone 事件原子写入。
- `internal/channelhealth/channelhealth_test.go`（新）：单测（分类/熔断/半开/配置变更/判定/-1214/泄漏）。
- `cmd/bridge/channelhealth.go`（新）：`bridge channel-health status|probe|decide` CLI。
- `cmd/bridge/main.go`（改）：注册 `channel-health` 子命令与 usage 一行。
- `test/channel_health_fake_upstream.py`（新）：仅本地假上游。
- `test/channel_health_smoke.sh`（新）：本地假上游端到端冒烟脚本。
- `reports/channel-health-failover-20261219.md`（新）：本报告。

## 接线点（本 lane 不接线队列/调度）

1. **keeper**：每轮把“手工 probe + 人工规则”替换为调用 `bridge channel-health probe -json`（可按需带 `-config/-state/-inbox-root`），再由 `bridge channel-health status`（一条命令读全通道健康 JSON）判断新鲜度/熔断；把 `decision.alert` 接入现有告警出口，把 `state.no_data_channels`/`stale` 当不可用而非健康。状态迁移事件已进入现有 lane-inbox 目录。
2. **队列 6240**：6240 判定任务级（P0/普通/量活）后，调用本层 `Decide(cfg, state, class, now, lookup)`（或 CLI `bridge channel-health decide -kind p0|normal|volume -json`）；仅当 `action=dispatch` 才按现有队列逻辑派发，`action=no_dispatch` 留在队列/按 6240 规则等待；P0 的 `alert=true/degraded=true` 必须上报告警；量活的 `rejected` 中 `DS:paid_fallback_suppressed` 不得被绕开。不得在队列侧自行重写熔断/paid 规则。
3. **provider-status/dash（可选后续）**：如需统一 DB/只读复合快照，可把本层 status JSON 作为独立字段/镜像接入 `bridge snapshot` 或 providerstatus，不改本层状态文件权威路径。
4. **凭据注入**：接线时把现有配置引用（包括 `cred://ENTRY` 若 keeper 侧已解析）解析后的值通过环境变量或 `ProbeOptions.Lookup` 注入本层；本层不直接访问 KeyStore/DB。

## 新问题 / 观察

1. 仓内原有 `go test ./cmd/bridge` 在本环境存在与本 lane 无关的既有失败：`TestRelayEntrypointFailsLoudWhenPolicyDirUnreadable`（脚本 Permission denied 导致断言失败），不是本次改动引起；本 lane 用 `go build ./cmd/bridge` 与 `go test ./internal/channelhealth` 验证。
2. 本 lane 采用独立状态文件而非 bridgedb 迁移，未触碰 6241 密钥库/统一 DB；若后续要求桥接 DB 表，应另开 lane 串行迁移。
3. 凭据引用当前支持环境变量引用（`$VAR`/`${VAR}`/`{env:VAR}`/`env:VAR`）；未实现 `cred://` 直读（受“不改密钥存储/不读密钥库”边界约束）。
4. `auth_disabled` 的长冷却在“同一 env 引用但底层密钥被轮换”时不会自动重置，需配置引用/base/model 变更或满 6h 重探；如 keeper 能提供显式 invalidate 接口可后续增强。

## UNKNOWN（如实标注）

- 未对真实 subq/TEMP_MODEL/DS 上游发起任何请求（按约束禁烧额度），真实网关对占位环境变量的实际绑定名、真实 401/429/503/超时表现未在线上验证；默认 `$BRIDGE_CHANNEL_*` 为占位引用名，接线时需映射到实际配置/环境或由现有 cred 解析层注入。
- 未执行全仓 `go test ./...` 完整通过性确认（依赖下全量编译/运行耗时与本 lane 无关的 cmd/bridge 既有失败）；仅完成本包单测、cmd/bridge 构建与本地假上游端到端冒烟。
- 未验证 keeper/队列 6240 实际接入后的联动行为（按边界本 lane 不改队列/调度，仅给接线点与纯函数/CLI）。
