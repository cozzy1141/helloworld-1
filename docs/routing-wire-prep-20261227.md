# routing-wire-prep 2026-12-27

术语 session，禁 SSH。基线 routing-decision-truerow-20261227.md（无真行二值）。
真行 Δ0，不冒充；本包为接线执行件，successor 入 beta 队列 merge 持 beta 锁推合。

## 件
- `scripts/routing-decision-wire.py` 三子命令：
  - writer `--sched sched.json [--binary bridge]`：核 routing.dynamic_pools 非空 + 二进制含 dynamic_pools/DYN-APPLIED/DYN-ROUTE 字符串；缺字段 FAIL、不可读 UNKNOWN。
  - reader `--log bridge.log`：DYN-APPLIED/DYN-ROUTE 计数+最近样本行；任一缺 FAIL NOT_WRITTEN。
  - reconcile `--log --pools colab --replay-rc N --windows 2`：single_pool_only（决策池 ⊆ dynamic_pools，溢出 FAIL）、replay rc0、双窗才 PASS，单窗/无 replay UNKNOWN 不填 0。
- exit PASS0/FAIL1/输入错2/UNKNOWN3。

## fail-first
- 红：脚本缺失 rc=2。
- 绿：`--selftest` 10/10 PASS rc=0（writer 3/reader 2/reconcile 5）；空日志 reader FAIL NOT_WRITTEN rc=1 与现网二值一致。

## 执行序（单写者/主会话，供给恢复后）
1. writer 核部署版+配置回读。
2. 真 session 派发后 reader 采集 DYN 行原文+session 句柄。
3. `bridge sched replay` rc 喂 reconcile，双窗 PASS 才销账；回滚删 dynamic_pools/恢复 .bak 或 BRIDGE_ROUTING_DYNAMIC=0。

未改 push-queue。合并≠部署≠启用。
