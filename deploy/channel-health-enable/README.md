# channel-health 启用真行准备（PLAN §2.2，combined22 合 beta 后）

代码已合（ticker 进程内、router 真消费、decision log 真行），缺的是生产启用
接线与验收工具——本包补齐，主会话发车部署后照单执行，不靠 cron。

## 启用（主会话，部署含 combined22 的镜像后）

1. 放 config：`channel-health.example.json` 改 `state_path` 为生产路径后落盘
   （或不放文件、dash env 只设 `BRIDGE_CHANNEL_HEALTH_TICKER=1` 走内置默认渠道）。
   各 `$BRIDGE_CHANNEL_*` 由 cred 注入 env，明文不入 config/backends。
2. dash 容器 env 注入 `BRIDGE_CHANNEL_HEALTH_CONFIG=<config 路径>`（注入即开
   进程内 ticker，2m < freshness 5m），重启 dash，日志应见
   `channel-health ticker: 已启动`。
3. backends 注入（先 shadow 12h 出口，后 enforce）：
   `python3 enable.py --backends <backends.json> --config <config 路径> --mode shadow`
   dry-run 核对后加 `--apply`（自动备份、幂等、shadow 重跑不滚动 cutover）。
   后端条目 `channel_id` 与 channel id 同名自动映射，未映射默认 allow（UNKNOWN 不误杀）。
4. shadow 期满自动 enforce（cutover 缺失/超 24h 代码侧立即 enforce，无滚动延期）。

## 验收（真行，L2+L3）

`python3 verify.py --decision-log <state同目录>/channel-health-decisions.jsonl --db <bridge.db>`
- PASS(0)：summary 行新鲜 checked>=1 + 最新 tick 新鲜且 results>=1。
- UNKNOWN(3)：文件/表/行缺失 = 未启用或未真消费，不得报 PASS。
- FAIL(1)：过期（ticker 停/router 不消费）或坏行。
辅证：`bridge channel-health decide -config <config>` 输出 channel/reason；
`bridge status` 中 open 渠道后端被过滤（enforce 期）。

## 回滚

backends 拷回 `.bak-<ts>` + dash env 去 `BRIDGE_CHANNEL_HEALTH_CONFIG/TICKER`
重启 dash。decision log/DB 行保留作证据，不删。

## 本地回测

`python3 test_enable_verify.py`（明文密钥拒绝、wanai-1214 不误杀、cutover
不滚动、apply 幂等+备份、verify PASS/UNKNOWN/FAIL 三态）。

## 2148 补强（假 PASS 面封堵 + canary/rollback 脚本化）

- verify: summary reason 非空（config_error/state_error，router 照写
  summary）=FAIL；generated_at_ms 缺失/未来=FAIL；DB tick 未来=FAIL、
  results 表缺失=UNKNOWN 不崩栈；--expect-mode shadow 时 cutover 已过
  =FAIL（实际已 enforce）。
- enable: --apply 拒绝 config 缺失未校验（--allow-missing-config 显式
  放行）与零后端映射（--allow-unmapped 显式放行）；打印映射覆盖
  mapped/unmapped；channel_health 块写死 decision_log_path；
  既有 shadow cutover 已过期打印 WARN。shadow 默认、dry-run 默认不变。
- canary.py: 双快照（默认间隔 240s=2 ticker 周期）verify 均 PASS 且
  summary ts/tick finished 严格递增才 PASS，旧行重读=FAIL。
  部署+30min 内 shadow 真行: `python3 canary.py --decision-log <path>
  --db <bridge.db> --expect-mode shadow`；cutover+30min 内 enforce
  真行同命令换 --expect-mode enforce，另须 deny 真行一例（channel/
  classification/reason 齐 + 被 deny channel 不入候选，verify 查字段）。
- rollback.py: dry-run 默认，--apply 拷回最新 .bak-<ts>（先另存
  .pre-rollback-<ts>），打印 dash env 去注入步骤；无备份 UNKNOWN rc3。
- 回测: `python3 test_enable_verify.py && python3 test_acceptance_2148.py`
  （17 测）。go 接线测合并树补跑（本机无 go 工具链）:
  `go test -p=1 -parallel=1 ./cmd/bridge/ -run TestAcceptChannelHealthTickerEnvWiring -count=1`
