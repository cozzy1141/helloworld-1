# channel-health 切流后回测判据（PLAN §2.2）

切流（shadow→enforce）与逃生回滚后的真行回测，只读、纯 Python 标准库。
与 `deploy/channel-health-enable/` 的 verify/canary 同格式同语义，本包补
canary 未覆盖的 enforce deny 真过滤一例与逃生负例，并把四项判据收成
一个入口。合并≠部署≠启用：本工具只判给定快照证据，PASS 不证明生产
已启用；生产真行现况以实际运行输出为准，未跑即 UNKNOWN。

## 格式对齐（不造新格式）

decision log JSONL：`action=summary|deny|shadow_would_deny`，时间戳
`generated_at_ms`，summary 含 `checked/denied/mode/cutover_at_ms/reason`，
deny 行含 `channel/classification/reason/generated_at_ms`。
现有格式无 `selected/filtered`：出现时才校验（selected 不含被 deny
channel、filtered 含全部被 deny channel），缺席时以 enforce 期
`action=deny`（shadow 期只写 `shadow_would_deny`）+ summary
`denied>=1` 为真过滤据。probe 为 DB 表
`channel_probe_ticks/channel_probe_results`（只读 sqlite），或导出
JSONL（行含 `tick_id/finished_at_ms`）。

## 四项判据

| # | mode | 判据 |
|---|---|---|
| ① | shadow | decision log 双快照行数严格递增 + 新 summary ts 严格递增且新鲜（默认 ≤10min、非未来）+ checked>=1 + reason 空 + mode=shadow 且 cutover 未过 + 新 deny/shadow_would_deny 行字段齐 |
| ② | enforce | 新鲜 summary mode=enforce、denied>=1 + 新鲜 action=deny 真行一例字段齐（selected/filtered 若有须自洽）；只有 shadow_would_deny=FAIL，无 deny 例且 denied=0=UNKNOWN |
| ③ | shadow/enforce 内含 | probe 双窗 ticks/results 计数与 max(finished_at_ms) 严格递增且新鲜、最新 tick results>=1 |
| ④ | escape | 停 ticker / env 关后双快照 decision log 与 probe 均无新行=PASS，仍增长=FAIL（回滚负例） |

防假 PASS：旧行重读（计数/ts 不递增）、计数回退、双快照前缀被替换、
陈旧/未来 ts、summary reason 非空（config_error/state_error 时 router
照写 summary）一律 FAIL rc=1；缺文件/缺表/缺行 UNKNOWN rc=3，计数
不填 0（打印 `?`）。PASS rc=0。窗口内勿轮转/截断 decision log，
前缀不一致按 FAIL 处理。

## 用法（主会话，部署+启用后）

```sh
# shadow 期（部署+30min 内，双快照默认间隔 240s=2 ticker 周期）
python3 backtest.py --mode shadow \
  --decision-log <state同目录>/channel-health-decisions.jsonl --db <bridge.db>
# enforce 期（cutover 后先 enable.py --mode enforce --apply 翻块）
python3 backtest.py --mode enforce \
  --decision-log <...> --db <bridge.db>
# 只查 deny 一例（判据不完整，汇报须注明跳过 probe）
python3 backtest.py --mode enforce --decision-log <...> \
  --interval-s 0 --skip-probe
# 逃生回滚负例（rollback.py --apply + dash env 去注入重启后）
python3 backtest.py --mode escape \
  --decision-log <...> --db <bridge.db>
# probe 用导出 JSONL 代替 DB：--probe-jsonl <export.jsonl>
# 回放已捕获快照对（--now-ms 注入捕获时刻，否则按真实 now 判陈旧）
python3 backtest.py --mode shadow --before-log a.jsonl --after-log b.jsonl \
  --before-db a.db --after-db b.db --now-ms <捕获时刻ms>
```

## 本地回测

`python3 test_backtest.py`（37 测：四项判据 PASS/FAIL/UNKNOWN 三态、
旧行重读/回退/前缀替换/陈旧/未来、selected/filtered 自洽、CLI rc）。
fail-first 红→绿日志见包外 `red.log`/`green.log`。
