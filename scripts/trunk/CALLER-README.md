# trunk caller：组合门 shadow + canary 的生产调用方（本地包）

术语 session。只本地：不 SSH、不推仓、不执行 git/FF/push/部署/enable。
补的是「没人调用」这一环：组合门（22/22）、canary（29/29）、shadow
runner（23/23）判定逻辑原样复用（单一真相，caller 不重写判定），
caller 只负责在两个时刻被调用、跑判定、把结果写回表。

## 两个调用点

| 时刻 | 入口 | 复用的 judge | 输入 |
|---|---|---|---|
| train 组候选时 | `handle_train_candidate(event)` / CLI `train` | `combination_gate.judge`；真实队列形态经 `shadow_runner.extract_train/run_shadow`（内部同一 gate） | `gate_input`（组合门 SPEC 形态），或 `push_queue`+`task_table`(+`evidence` overlay) 真实形态 |
| 部署后 | `handle_deploy_event(event)` / CLI `deploy` | `canary_probe.judge`（`canary_config` 时先 `collect` 探针再判） | `deployed_sha` + `signals`，或 `deployed_sha` + `canary_config` |

judge 路径默认按相对目录找上游三包，可用 `--gate/--shadow-runner/--canary`
（或函数参数）覆盖——接进 bridge 时指向仓内副本即可，判定不动。

## 开关（默认全关，fail-closed）

- `TRUNK_CALLER_ENABLED` 默认关：不跑判定、不写表，返回
  `UNKNOWN/SHADOW_HOLD/caller_disabled`（exit 3）。开 shadow 须显式
  `=1`（`1/true/yes/on`，垃圾值=关）。
- `TRUNK_CALLER_REAL` 默认关；**打开仍不真 FF/enable**（本包不做真
  FF）：本会 PASS 的降为 `UNKNOWN/SHADOW_HOLD`
  （`real_mode_not_implemented_fail_closed`），嵌套 gate/canary 原判
  定保留可查；FAIL 不降级。
- `applied/ff_executed/pushed/enable_executed` 恒 `false`。

## 写表（原子、对齐现有形态）

`write_results(result, task_table_path, push_queue_path)`：同目录
临时文件 + fsync + `os.replace`；按 `id`/`包名` upsert（重跑替换不
重复），保留其他行与顶层字段（beta_head/main_head 等）；两表先全
解析校验再写，坏表不覆盖、直接报错。caller 关闭的结果拒绝写。

- task-table 行：`id=trunk-caller:<event_id>`、`任务/状态/owner/截止/
  句柄/验收句柄/下一步/锁`（验收句柄为现表实字段，2026-12-25 对 keeper-state 实表核对） 对齐一表字段 + `shadow_verdict/action/reasons/
  candidate_count/missing_evidence/input_sha256/judge_sha256`。
  状态只用 `ready`（shadow PASS，≠done）/`blocked`。
- push-queue 条目：`包名/状态/repo/commit/head_sha/branch/session_id/
  owner/sha256/tgz/入队时刻/原因` 对齐现有条目 + eject/rebuild/ff_suggestion 等。
  状态是 `shadow_pass/shadow_fail/shadow_hold`，**永不写 `queued`**，
  现有消费者不会把 shadow 行捞去推。`sha256` 只放包 tgz sha，
  不冒充 head。
- UNKNOWN 不填 0：未知 count/sha/截止/锁一律 `null`；缺证据
  `SHADOW_HOLD` + `missing_evidence` 清单，不 eject、不给 FF 建议。
  句柄 `trunk-caller:<kind>:<event_id>:<input_sha256前12>` 可复查。

## CLI 冒烟

```bash
TRUNK_CALLER_ENABLED=1 python3 trunk_caller.py train \
  --event examples/train-event.json \
  --task-table-out /tmp/task-table.json --push-queue-out /tmp/push-queue.json
TRUNK_CALLER_ENABLED=1 python3 trunk_caller.py deploy \
  --event examples/deploy-event.json \
  --task-table-out /tmp/task-table.json --push-queue-out /tmp/push-queue.json
```

exit：PASS 0 / FAIL 1 / UNKNOWN 3。实跑记录见 `cli-smoke.txt`
（train PASS 写两表 → deploy canary PASS 同表追加 → 默认关 hold
不写 → REAL 开 fail-closed → 真实队列无证据 SHADOW_HOLD）。

## 文件与证据

- `trunk_caller.py` — caller 本体（stdlib only）
- `test_trunk_caller.py` — 22 测试；`fail-first-red.txt`（实现前
  ModuleNotFound 红）→ `test-green.txt`（22/22 OK）
- `examples/` — train gate_input / train 真实队列形态 / deploy signals
- `cli-smoke.txt` — 上述冒烟实跑

未做（最后一公里，不在本包假装）：keeper/bridge 侧在组 train 与
部署完成处真正调用本 caller 并设 `TRUNK_CALLER_ENABLED=1`；canary
真实源接线；真 FF/enable（REAL 打开也 fail-closed，须另包+认领单）。

## advance128-01 修订（2026-12-26）
- ENABLED 须同时 MODE=shadow，否则 fail-closed HOLD；hook `--env-file`
  真加载 env 文件（allowlist ENABLED/MODE，REAL 恒剥离）。
- event_id 命名空间 `train|deploy-YYYYMMDD-HHMM[SS]-<suffix>`，省略自动
  生成；写回 id/包名 `trunk-shadow:<kind>:<event_id>`，task 状态恒 blocked
  （ready 会被 keeper 派发），push 状态 shadow_* 永不 queued。
- 双表写回：文件锁 + CAS（--expect-sha256）+ 两阶段准备/失败回滚；
  拒绝覆盖非 shadow 同名行。
- shadow_runner 携带 queue 内六字段证据+provenance；owner≠session_id、
  commit≠head_sha；overlay 不得改身份；base 陈旧（beta_head 不一致）HOLD。
- 新增 evidence_audit.py / hold_check.py / accept_shadow.py（隔离验收）。
