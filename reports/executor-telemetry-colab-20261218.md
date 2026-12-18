# executor-telemetry colab 生产端补齐（EXECUTOR-TELEMETRY-COLAB-DONE）

## Gate0（正面证据）

- 主机：`41c86643c6a5`（非 `hcss-ecs-47d5`）；会话 PWD=`/tmp`。
- `/work` 存在，`df -h /`：可用 `100G`（>=20G，拒绝重活阈值未触发）。
- `git config --global --get-regexp 'url\..*insteadof|credential'`：
  - `credential.helper !cred-git-helper`
  - 4 条 insteadOf rewrite：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` → `https://code.stickland.top/v1/cred/v1/git/git/...`
- 隔离 clone（仅此 checkout）：`/work/colab-lab-lane-telemetry-colab`，分支 `fix/executor-telemetry-colab-20261218`，会话目录 `/tmp/lane-telemetry-colab/`；未共用其它 checkout。
- `clone --branch beta --single-branch` 经 broker rewrite 成功（RC=0），无匿名直连私仓。

## 旧租约迁移损失报告（任务开始时要求）

- 上个执行主机只能确认做过只读检查与 `git fetch`，没有已确认的提交/推送；旧 `/tmp/lane-telemetry-colab/` 与旧 checkout 的未提交内容无法核实是否仍存在。
- 本会话按“旧临时内容可能已丢失”处理：不假设旧工作仍在、不重做已验证项；从干净隔离 clone 重新核对远端与分支后继续。未发现旧分支已有本轮新增代码的证据。

## 基线与远端 ancestry

- 会话基线：`beta`=`e0dcb76`（任务时）；本轮起点 `origin/beta`=`859647e`、`origin/main`=`d61da98`。
- 已合入既有 producer 分支内容：`origin/fix/executor-telemetry-colab-producer-20261218`=`2b5f17a` → 合并提交 `a2534d2`（含 `reports/executor-telemetry-colab-producer-20261218.md`、缺失 no_data 修复）。
- `git merge-base --is-ancestor` 验证（均为 `rc=0`）：
  - `859647e`（beta）⊂ HEAD
  - `2b5f17a`（producer 修复）⊂ HEAD
  - `f9b2616`（既有 `feat/executor-telemetry-colab-20261218` 遥测解析）⊂ HEAD
- 本轮实现提交：`7486ead executor-telemetry: colab overflow/lease lifecycle/alive producer + JSONL store`（已推个人分支；未 force，未直推 main/beta，未删分支）。
- 报告/收口提交随后追加到同一分支并推到远端。

## 改前失败验收（原文摘要）

改前在 `a2534d2` 实跑 producer 路径（临时 state，`mem_rejected=true` + memory limit）：

```text
backend.lease = {"expires_at": 1800001800, "remaining_s": 1800, "role": "active"}
events = [onboard..., health...]
overflow_event_present = False
alive_s_present = False
reclaim_reason_present = False
telemetry_cli_rc: 0   # 模块无 CLI，仅静默退出
rc=0
```

基线测试当时通过但不覆盖缺口：`25 passed in 8.16s`。完整原文见 `/tmp/lane-telemetry-colab/precheck.txt`。

## 本轮实现（对齐 bridge 49d8eff / schemaV6）

- `harness/executor_telemetry.py`
  - 新增 `detect_overflow`（内存/负载 admit 拒接显式信号；缺失=非溢出，不伪造事件）。
  - 新增 `lease_lifecycle`：`activated_at` / `reclaimed_at` / `reclaim_reason` / `alive_s`（已回收=reclaimed-activated；运行中=now-activated；旧记录缺失不伪造）。
  - 新增 JSONL store：`build_record`（core 字段对齐 bridge `executor_telemetry_current/history` V6 CHECK：nullable、source 枚举、synthetic bool/0-1、int64 `observed_at_ms`）、`validate_record`、`append_record(s)`（自动 mkdir state dir/文件）、`load_records`（缺文件空态）、`default_store_path`（`COLAB_LAB_EXECUTOR_TELEMETRY_PATH` > `config.state_dir()`）。
  - 新增真实 CLI：`emit`（health JSON/缺失文件→missing、可选 lease JSON、`--no-write`）、`show` / `validate`（缺文件空态 `rc=0`）。
- `harness/executor_lease.py`
  - provider-status colab backend lease 扩展生命周期字段（含 active/reclaimed 的 `alive_s`、`reclaim_reason`）。
  - 溢出事件：进入/持续（按 `HEALTH_EVENT_ROLLUP_S=300s` 节流）生成 `overflow` event（带 `instance_id`/detail），同时 append 到 survival JSONL；恢复后遥测 `overflow.active=false`，历史事件保留。
  - 每次发布把每条 backend 的完整 telemetry 记录落 JSONL（standalone 自动建目录；写失败不阻断 provider-status/租约；隔离测试落点在 provider-status 同级 state dir，不污染 `provider-status/` 只放 `<provider>.json` 的既有契约）。
  - `EVENT_ALIVE` 落 `{activated_at, alive_s}`（不再为空 `{}`）。
- `harness/provider_status.py`
  - 可选 lease 生命周期扩展归一化保留（旧发布方/kaggle 无该字段时不改变精确字段集，PASS_TO_PASS 保持）。
  - 事件词表加入 `overflow`（bridge providerstatus 按 `provider_status.<event>` 滚动到 events/DB）。
- `harness/admin_pools.py`
  - `_card_from_backend` 透传 lease 生命周期到 `build_card`，discovered 卡片正确显示 `activated_at` / `reclaimed_at` / `reclaim_reason` / `alive_s`（旧记录仍 0/空/None，不伪造）。
- `harness/survival_log.py`
  - 新增 `EVENT_OVERFLOW="overflow"`；fold 增加 `alive_s` / `uptime_s` / `overflow_count` / `last_overflow_at`。
- 回归测试：`tests/test_executor_telemetry_colab_producer_20261218.py`（6 用例，含 CLI、缺文件空态 rc0、bridge schemaV6 精确 DDL 插库校验）。

## 改后测试与产物验证

```text
$ python3 -m pytest -q tests/test_executor_telemetry_colab_20261218.py tests/test_colab_provider_status_20261216.py tests/test_executor_telemetry_colab_producer_20261218.py tests/test_kaggle_provider_sessions_max_20261215.py tests/test_survival_log.py tests/test_lease_no_reclaim_record_times_20261215.py tests/test_rotation_executor_events.py
94 passed in 19.20s

$ python3 -m pytest -q tests/test_executor_lease.py tests/test_admin_leased_pools.py
223 passed, 23 subtests passed in 28.91s

$ python3 -m pytest -q tests/test_provider_status_tracking.py tests/test_plug_admin_ui.py
28 passed in 4.61s
```

产品记录示例（真实 LeaseManager 发布后从 JSONL 读出，schema_errors=[]）：

```json
{"acp_sessions":1,"backend":"colab-smoke","captured_at_ms":1799999999500,"lease":{"activated_at":1799999700,"alive_s":300,"reclaim_reason":"","reclaimed_at":0},"load1":0.0,"mem_avail_mb":384,"mem_total_mb":2048,"observed_at_ms":1800000000000,"overflow":{"active":true,"count":1,"detail":"admission rejected: memory (mem_rejected)","kind":"memory","reason":"mem_rejected","since":1800000000},"source":"measured","synthetic":false,"version":1}
```

bridge schema 校验：从只读 bridge 仓 `/work/bridge-lane-audit-true/internal/bridgedb/schema.go` 提取 `schemaV6` 原样 SQLite DDL，`executor_telemetry_current` 与 `executor_telemetry_history` 均成功插入上述记录并查出 `["colab-smoke","measured",0,2048,384,0.0,1]`（`rc=0`）。

## 冒烟（改动模块真跑，原文脱敏）

覆盖改动模块：`executor_telemetry`（真 CLI + JSONL store 自动建目录）、`executor_lease` + `provider_status`（真实 LeaseManager 发布 `colab.json` 与 overflow 事件）、`admin_pools`（真实 discovery 卡片投影）、`survival_log`（真实 append+fold）。

确切命令/结果原文（完整见 `/tmp/lane-telemetry-colab/smoke.txt`）：

```text
$ python3 harness/executor_telemetry.py --store-path /tmp/lane-telemetry-colab/smoke-missing.jsonl show
{"count": 0, "empty": true, "path": "/tmp/lane-telemetry-colab/smoke-missing.jsonl", "records": []}
rc=0

$ COLAB_LAB_STATE=/tmp/lane-telemetry-colab/smoke-state python3 harness/executor_telemetry.py emit --backend colab-smoke --health-file /tmp/lane-telemetry-colab/smoke-health.json --lease-json '{"activated_at":1799999700,"reclaimed_at":0,"reclaim_reason":"","status":"active"}' --now 1800000000
# 输出含 overflow.active=true / lease.alive_s=300 / source=measured / load1=0.0 / mem_total_mb=2048
rc=0

$ python3 harness/executor_telemetry.py --store-path /tmp/lane-telemetry-colab/smoke-state/executor-telemetry.jsonl validate
{"count": 1, "empty": false, "failures": [], "path": "/tmp/lane-telemetry-colab/smoke-state/executor-telemetry.jsonl", "valid": true}
rc=0

# smoke 4：真实 LeaseManager.publish_provider_status(force=True) + discovered_snapshot
rc=0 provider=colab updated_at=1800000000
lease={"activated_at": 1799999700, "alive_s": 300, "expires_at": 1800001800, "reclaim_reason": "", "reclaimed_at": 0, "remaining_s": 1800, "role": "active"}
events=[{"ts": 1800000000, "event": "overflow", "backend": "colab-smoke", "detail": "admission rejected: memory (mem_rejected)", "instance_id": "lease-smoke"}]
card_alive_s=300 card_reclaim_reason=''
jsonl_records=1 schema_errors=[]
rc=0

# smoke 5：bridge schemaV6 精确 DDL 插库
rc=0 bridge_schemaV6_insert_ok row=["colab-smoke", "measured", 0, 2048, 384, 0.0, 1]
rc=0
```

## 新问题

无新增阻塞/契约问题。既有“旧主机临时工作可能丢失”已按要求在任务开始时报告并按现状处理。

EXECUTOR-TELEMETRY-COLAB-DONE
