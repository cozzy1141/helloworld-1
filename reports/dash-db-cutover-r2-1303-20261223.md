# dash DB cutover r2 1303（checkpoint 草稿）

- lane: 1303
- branch: `fix/dash-db-cutover-r2-1303-20261223`
- marker: `DASH-DB-CUTOVER-R2-1303-DONE`（未结算，当前仅 checkpoint）
- 基线：`origin/beta@75851e64`
- 隔离目录：`/work/bridge-dashcut1303-1303-20261223-a1b2`，会话 tmp：`/tmp/dashcut1303-1303-20261223-a1b2`

## diff 归因表草稿（待验收/修复后补实测）

| 池 | 指标 | legacy（现网形态） | DB 侧（beta 代码行为） | 归因 | 处理 |
|---|---|---|---|---|---|
| colab | components_online | 5（legacy 探活/provider 健康口径） | 10（`dashcollect.ReadComponents` 把 backends.json 中所有配置后端固定写 `State="active"`，`backendFromComponent` 以 `State=="active"` 判 OK） | DB 采集侧只读静态配置，没有摄入 provider-status/探活健康态，把“已配置”误当“在线” | 计划修复 DB 采集侧健康态来源，使 DB online 与 legacy 同口径；不得靠改验收口径或把 diff 藏成 0 |
| kaggle | components_online | 0（provider-status 全部 health_ok=false/offline） | 7（同上，全部 `active`） | 同上 | 同上 |
| colab/kaggle | components_total | 10 / 7 | 10 / 7 | 总数一致，差异仅在 online 口径 | 保留 match 断言 |
| 三池 | applied | `false`（观察期/缺证据/未满足三条件） | 报告仅 observe-only；`applyDBReadCutoverState` 是唯一置 true 点 | 现网 diff 未收敛时 applied 必须保持 false；缺失/未观测必须 UNKNOWN 不落 0 | 写入 fail-first 验收脚本覆盖 |

### 冲突面（8271 / 8261 dash-busy）

- 8271 = `fix/dash-applied-fix-r2-1233-20261223`，8261 = `fix/dash-busy-next-1218-20261223`（包含 8271 同源提交并追加 busy 修复）。
- 两分支已触及/重叠文件（本 lane 避开不改）：
  - `cmd/bridge/dash_deploy_db_read_test.go`
  - `deploy/dash-keepalive.sh`
  - `deploy/docker/control.env.example`
  - `deploy/docker/run-control-docker.sh`
  - `deploy/systemd/bridge-dash.service`
  - `docs/lifecycle-registry.md`
  - `reports/dash-applied-check-0848-20261223.md`
  - `reports/dash-applied-next-1103-20261223.md`
  - `scripts/dash-db-read-cutover-status.sh`
  - `scripts/lib/dash_db_read_evidence.py`
  - `scripts/verify-collect-dash-timer-solidify.sh`
  - `scripts/verify-dash-canary-evidence.sh`
  - `scripts/verify-dash-shadow-diff-convergence.sh`
- 8261 额外触及：`internal/bridgedb/sqlite_busy.go`、`internal/dashcollect/collect.go`、`internal/dashcollect/collect_test.go`。
- 本 lane 计划只新增文件并改非重叠读侧/采集新文件；若最终确需改 `internal/dashcollect/collect.go`，须先标注并做合并冲突预检（当前草稿阶段不改）。

## 登记面清单（草稿，待修复后补齐）

| 面 | 核对结果 | 理由 |
|---|---|---|
| registry | 待定（当前无） | 尚未改读/写开关；若新增 provider-status 采集路径需评估 registry 项 |
| env | 待定（当前无） | 尚未新增 env；计划复用已有 provider-status 发现目录/显式参数（待定） |
| 双写面 | 待定（当前无） | 当前仅调查，未新增写路径；修复后需列明 components 写入字段与 legacy 双写关系 |
| 冲突面 | 8271/8261 已核 | 见上；避免与两分支 13+3 文件冲突 |
| schema | 无 | 当前不改 SQLite schema；`backends.state` CHECK 仅 active/draining/disabled，健康态需另定表示（待修复设计） |

## 验收/冒烟/结算

- 尚未执行；checkpoint 仅用于先推送 diff 归因表草稿，后续继续补 fail-first 输出、修复、PASS_TO_PASS、build+vet、真实冒烟与 lane_notify done。
