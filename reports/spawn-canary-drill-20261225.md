# SPAWN-CANARY-DRILL-DONE

§1.1 canary 一键采集演练二值包（2026-12-25，术语 session）。

- 演练件 `scripts/spawn-canary-drill.py`：fixture db 四例演练 spawn-canary-handle 判读三态，证据 `reports/spawn-canary-drill-evidence-20261225.json`（binary=PASS）。
- 三态：PASS（agents>0+external+双快照字节增长+streak=20）、UNKNOWN（agents=0 无分母不填 0；streak=7 起算中）、FAIL（agents>0 无 external）。
- 红→绿：演练件缺失 rc=2 → `--selftest` 四例全对 rc=0。
- 依赖：同目录 `spawn-canary-handle.py`（canaryhandle 包 dffe88e5 已出，本包不重复夹带）。
- 演练不算真行；S7 待 agents>0 供给恢复后一键采集判读，双口径 20 零 cancelled+successor 新 external。
- 合并≠部署≠启用，未改 push-queue。
