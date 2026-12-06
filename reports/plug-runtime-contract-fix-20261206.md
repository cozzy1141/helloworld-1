# plug-runtime 复验 FAIL 项修复（Item 5/6，20261206，分支-only）

状态：分段回填中（骨架 `b497e3d` → 代码段 `2e2127f` 已推并回读；双侧回测与终稿标记见 §4/文末，骨架/分段阶段不作终局结论）

## 身份与边界

- 任务：修复独立复验 3723 `PLUG-RUNTIME-REVERIFY` 的 Item 5（partial FAIL）、Item 6（partial FAIL）；Item 1–4、7 PASS 不回改。
- 被验基线：`feat/plug-runtime-20261206` @ `a80587072554593b0202a6e37d392738b54bc927`
- 修复分支：`fix/plug-runtime-contract-20261206`（分支-only；不合 main、不部署、不重启任何容器/进程）
- 显式远端（唯一认）：`https://github.com/stickland1101/bridge.git`（不从租约文件推断远端）
- 实际后端与主机名：执行端原生工具面 hostname `fb4f7d79cbca`（root，独占克隆目录 `/work/plug-runtime-contract-20261206`）；控制面 `hcss-ecs-47d5` 仅作 workspace_info 查询，未在控制面构建/打包。Go 工具链（执行端）：`/tmp/gosdk/bin/go` go1.27.4 linux/amd64，全程 `GOMAXPROCS=2`。
- 当前 `main` 写者为移动端合入刀 3753：本 lane 不碰其文件面（dash 移动端 CSS 面）；交叉处登记串行处置（见 §5）。
- 构建只走执行端或 GitHub Actions；本 lane 全部构建/测试在执行端，禁控制面构建、禁本地打包镜像，未触发。

## Gate0（先行，通过）

- 凭据：`mkdir -p ~/.config/git` 后从 `/work/credstage/.git-credentials` 复制为 `~/.config/git/credentials`（源在执行端 `/work/credstage` 可达，397 字节，值未回显；双路径任一可达即过）。
- `git ls-remote https://github.com/stickland1101/bridge.git …` rc=0，Gate0 时点读回：
  - `HEAD` = `main` = `2a109960c59f6e5456ea19dbe7f885e2dfb61d81`
  - `feat/plug-runtime-20261206` = `a80587072554593b0202a6e37d392738b54bc927`
  - `verify/plug-runtime-20261206` = `2ff966bf9c1f86897c3718670e53f1ce59fee816`
  - `fix/plug-runtime-contract-20261206`：Gate0 时不存在（本 lane 新建）
  - 对照（只读）：`feat/plug-ui-20261206` = `9b7ad891617b8dacd38b34c233878f01bcc4f578`
- 独占克隆：`git clone --filter=tree:0 --no-checkout <显式URL> /work/plug-runtime-contract-20261206` rc=0；随后 fetch `feat`/`verify`/`main`，自 `feat` 头建 `fix/plug-runtime-contract-20261206`。
- 骨架先推：骨架提交 `b497e3d21af14dabd4effb625808e37694430852` 已 push，`ls-remote` 回读同头一致，再实施修复。
- 代码段推送回读：`2e2127fc9aa0255d518d09a783c46f7d460c3ee6`（`fix/...`）；同次回读 `main` 已被 3753 推进为 `87f21e581b4745e5c82e2e170d02419c9220309c`（双侧回测以回测时 ls-remote/main 头为准，见 §4）。

## 1. 复验报告回读（3723）与源码定位

复验报告：`verify/plug-runtime-20261206` @ `2ff966b` 的 `reports/plug-runtime-reverify-20261206.md`（219 行）。Item 1–4、7 PASS；Item 5/6 partial FAIL 的原文要点：

- Item 5：对象字段正确；生产接线 `cmd/bridge/relaygroups.go:106` 用标准 `log.Printf` 给 JSON 行加时间戳前缀，破坏行首纯 JSON；dash 解析器（plug-ui `internal/dash/logparse.go`，不在被验基线/main）把真实 registration 行与 legacy `REGISTER OK name=prized` 行误判 `provider=colab, inferred=true`。复验归因 (a) 接线、`（b）` 解析器可选增补前缀剥离/`name=` 提取。
- Item 6 对照表（复验 §6，逐字转录裁决输入）：

  | 位置 | plug-runtime（被验） | colab-lab publish |
  | --- | --- | --- |
  | top.updated_at | string RFC3339 | int 秒（另有同值旧键 `updated`） |
  | backends[].health_ok/load/mem_pct/sessions/lease | 有（resident lease=null） | 无 |
  | backends[].balance | `{amount,currency,runway_h}` 或 null | `{amount,runway_h}` 对象（无余额子字段 null），无 currency |
  | backends[] 额外键 | 无 | `provider,kind,profile,exec_endpoint` 镜像键 |
  | events[] | `{ts:string,event,backend,detail}` | `{ts:int,kind,note}` |
  | top 额外键 | 无 | `version,updated,name,profile,state,balance,runway_h,amount,instance_id,region,size,exec_endpoint`（旧扁平镜像） |

  复验判定：核心键一致，但 events 子字段无交集、ts/updated_at 与 dash（plug-ui int64）类型分裂、health 缺席，故 FAIL（partial）；建议 ts/updated_at 统一 int 秒、events 统一 `{ts,event,backend,detail}`、colab 旧扁平镜像保留为兼容额外键。

源码面定位（实测确认）：

- Item 5：`cmd/bridge/relaygroups.go:106`（多 group 生产接线，现已改）；同类裸奔面 `cmd/bridge/relay.go` 单 relay 路径未设 `LifecycleLogf`、回落标准 log（本次一并接纯通道，属同根）；`internal/relay/relay.go` `logLifecycle` 生成行本身与回落语义；`internal/relay/lifecycle_test.go` 用纯捕获函数测不出生产前缀。
- Item 6：`internal/executor/lifecycle.go` 的 `StatusSnapshot.UpdatedAt string`、`StatusEvent.TS string`、三发射面 `LifecycleLog.TS string`（executor/relay/sched 各一份同形类型）；唯一写 `Status.UpdatedAt` 的命令面 `cmd/bridge/executor_onboard.go:193`。dash 消费契约在 plug-ui 分支 `internal/dash/provider_status.go`（`UpdatedAt int64`、`ProviderEvent.TS int64`、events `{ts,event,backend,detail}`、`ProviderBalance{amount,currency,runway_h}`、health 系全字段）与 `logparse.go`（`LogEntry.TS int64`、JSON ts 支持 int 与 RFC3339 双形态）。**旧 string 类型是实质 break：Go typed 消费端 unmarshal 整份失败，`loadProviderStatuses` 跳过整文件。**

## 2. Item 5 修复（已实施，代码段 `2e2127f`）

方案选定：**去时间戳前缀（flags=0 的 logger 直写同一 stderr 通道）**，不是改走新结构化通道。理由：

1. JSON 行自带 `ts`，标准 log 前缀纯重复；且 dash 结构化路径的前提是行首 `{`，任何前缀（时间戳或 `relay[<id>]`）都必然 fallthrough 到 legacy 解析——已由 §2 探针实测证伪/证实（见下）。
2. flags=0 logger 与既有文本日志同落 stderr、同一进程生命周期，无新通道/新文件面，改动面最小（一个 helper 两处接线）；旧文本 relay 日志（`REGISTER OK`/`DISCONNECT` 等，Logf 通道带时间戳前缀）逐字保留，监控依赖的文本格式不受影响。
3. 用 `log.Print`（非 `Printf`）：行内 `%` 按字面输出，不作格式串解释（有回归断言护栏）。

实施：

- `cmd/bridge/relaygroups.go`：新增 `pureJSONLifecycleLogf(out io.Writer)`（`log.New(out, "", 0)`），多 group 接线由 `log.Printf("%s", line)` 改为 `pureJSONLifecycleLogf(os.Stderr)`（原 :106 行）。
- `cmd/bridge/relay.go`（单 relay 生产路径，原未设 `LifecycleLogf` 回落标准 log）：补同一 helper 接线；`Provider` 仍留空（该路径无策略组厂商语义，dash 按 backend 已知映射补齐，不冒充）。

回归单测（提交内）：`cmd/bridge/relaygroups_test.go:TestPureJSONLifecycleLogfRealRegisterLine` —— 以真实注册行样本 `{"ts":1796523600,"level":"info","provider":"prized","backend":"prized","kind":"resident","event":"register","msg":"tunnel registered from 127.0.0.1:42328 mux=v2"}` 喂生产接线 helper，断言输出逐字纯 JSON（行首 `{`、无 `relay[`、无标准 log 日期前缀）、字段 prized/prized/resident/register、ts 为 number，及含 `%s %d` 的行原样输出。定向运行：PASS（见 §4 前置定向记录）。

dash 解析器侧同步核对（真探针，未提交、未改 plug-ui 代码）：在执行端以 detached worktree `/tmp/plugui-probe` @ plug-ui `9b7ad891...` 临时加探针单测（用毕已 `git worktree remove --force` 删除），喂 `parseLogLine`（known maps：prized→prized/resident）：

| 输入 | 解析结果（探针实测） |
| --- | --- |
| 修复后纯 JSON 真实注册行（int ts） | `provider=prized backend=prized kind=resident event=register TS=1796523600 inferred=false` ✓ |
| 修复前形态（`2026/12/06 02:20:00 ` 前缀 + 纯 JSON） | `provider=colab backend="" kind="" event=register inferred=true`（复现复验误判，证明接线修复是生效点） |
| legacy 行 `relay[18883] REGISTER OK name=prized …` | `provider=colab inferred=true`（仍误判，处置见下登记） |

legacy `name=` 行的处置（裁决）：**解析器侧串行登记 plug-ui lane**，本 lane 不改 legacy 文本行格式——`DISCONNECT name=` 等文本格式被监控计数依赖（`internal/relay/death_test.go` 明示「格式变了（监控依赖它）」），改 producer 文本面风险远超收益。建议 plug-ui 在 `parseTextLogLine` 增 `name=` 提取为 backend 并剥离行首时间戳/`relay[<id>]` 前缀，再走 `finishLogEntry` 已知映射；结构化 register 行自本修复起已不再依赖该路径。propagated 风险登记见 §5。

## 3. Item 6 修复（已实施，代码段 `2e2127f`）

统一口径：**ts/updated_at 一律 Unix 秒 int64**（status 快照与三发射面生命周期日志同改），与 dash `ProviderStatus.UpdatedAt int64`、`ProviderEvent.TS int64`、`LogEntry.TS int64` 及 colab publish int 秒一致。逐字段裁决表（以复验对照表为绳）：

| # | 位置 | 裁决 | 理由 |
| --- | --- | --- | --- |
| 1 | top.updated_at 类型 | **改实现**：string RFC3339 → int64 Unix 秒 | dash typed 消费端 int64，string 使整份 unmarshal 失败、discovery 整文件被跳过（真实 break，非风格差异）；colab 同为 int |
| 2 | events[].ts 类型 | **改实现**：string → int64 | 同 #1；复验建议口径 |
| 3 | 生命周期日志 ts（三发射面） | **改实现**：string → int64 | 与 snapshot 同一 schema 家族统一 int 秒（复验「统一 int 秒」建议）；dash logparse 本就以 int 为规范示例且双形态兼容，不 break |
| 4 | events 子字段名 | **保持 `{ts,event,backend,detail}`（改契约登记 colab 映射）** | dash `ProviderEvent` 冻结字段即此四键，改名 `{kind,note}` 会使 dash event 恒空归 info；`kind→event`、`note→detail` 的映射由 colab publish 侧串行迁移（§5），本 producer 不双写别名字段 |
| 5 | balance.currency | **保持（改契约登记：可选键）** | dash `ProviderBalance.Currency` 契约字段（plug-ui fixture 即带 USD）、§8.1 冻结面；colab 无 currency 属其可选差异，by-name 消费者忽略额外键；无数据源时 balance 恒 null 键存在，currency 仅在非 null 对象内出现 |
| 6 | health 系字段（health_ok/load/mem_pct/sessions/lease） | **保持（改契约登记 colab 可选补齐）** | dash 卡片/供给视图的承重字段（healthy 判定、槽位、租约明细皆依赖）；colab 缺席由其消费者按零值容忍，不得为对齐缺席面而删本 producer 的契约字段 |
| 7 | backends[] 额外镜像键（provider/kind/profile/exec_endpoint） | **不采纳（改契约登记为 colab 兼容额外键）** | top 层已有 provider/kind；profile/exec_endpoint 本 producer 无数据源，填空即捏造；消费者须忽略未知键（Go unmarshal 默认语义） |
| 8 | top 旧扁平镜像键（version/updated/name/…） | **不采纳（同 #7 登记）** | 与嵌套契约重复的旧镜像；保留即双写漂移面。colab 侧保留为兼容额外键不影响本 producer 键集 |

实施面：

- `internal/executor/lifecycle.go`：`StatusSnapshot.UpdatedAt int64`、`StatusEvent.TS int64`、`LifecycleLog.TS int64`；`NewLifecycleLog`/`NewStatusEvent`/`StatusSnapshotFor` 均取 `.Unix()`；删 `rfc3339` helper；头注释更新契约口径。
- `internal/relay/relay.go`：`lifecycleLog.TS int64`，`logLifecycle` 取 `time.Now().Unix()`。
- `internal/sched/lifecycle.go`：`LifecycleLog.TS int64`，`emitLifecycle` 取 `time.Now().Unix()`。
- `cmd/bridge/executor_onboard.go:193`：`plan.Status.UpdatedAt = now.Unix()`。

契约一致性单测（提交内）：`internal/executor/lifecycle_test.go:TestSnapshotContractAlignment` —— resident 与 leased 两形快照逐项断言：顶层键集恒 `{provider,kind,updated_at,backends,events}`、updated_at 为 int64 Unix 秒数值、backends[0] 键集恒含 health 系 11 键、sessions `{active,max}`、lease（resident null / leased `{role,remaining_s,expires_at}`）、balance null 键存在、balance 非 null 键面 `{amount,currency,runway_h}` 且 currency 值保留、events[0] 键集 `{ts,event,backend,detail}` 且 ts 为 int64、LifecycleLog 键面与 int ts；并以 dash 同形 int64 struct 反解码快照（旧 string 必失败的路径）。另 relay/sched 既有生命周期单测补 ts number 类型断言、executor 既有 schema 用例期望值同步为 int 秒。

dash 真加载探针（同 §2 探针 worktree）：修复后形态的 snapshot JSON（int updated_at/events.ts）经 plug-ui 真实 `loadProviderStatuses` 加载得到 1 个 provider，`UpdatedAt=1796522400`、events TS 与 health/session/lease 字段全部正确保留 ✓。

定向测试记录（执行端，`go1.27.4`，`GOMAXPROCS=2`，代码段提交前）：

```
executor: TestStatusSnapshotSchemaResident/HealthAndLease/TestLifecycleLogSchema/TestPlanStatusAndLogsAlignment/TestSnapshotContractAlignment PASS
relay:    TestLifecycleRegisterAndDisconnectLines/TestLogLifecycleKindMapping PASS
sched:    TestSchedLifecycleDrainLogs/TestSchedLifecycleKindLeased PASS
cmd/bridge: TestExecutorOnboardDryRunPrized/TestExecutorOnboardOffboardRoundTrip/TestPureJSONLifecycleLogfRealRegisterLine PASS
go vet ./internal/executor/ ./internal/relay/ ./internal/sched/ ./cmd/bridge/ rc=0
```

## 5. 交叉面与串行登记

- dash 移动端 CSS 面归 3753（main 写者）：本 lane 全程未触碰 `internal/dash/page.go` 等 CSS/前端面；本分支相对被验基线仅改发射面/接线/测试（文件清单见 §6）。main 在本 lane 期间由 3753 推进（`2a10996` → `87f21e5`，续见 §4 回读）——双侧回测的失败集对称差以回测时记录的 main 头为准；若差集中出现 dash 移动端面归因，登记串行、不越界修复。
- dash 日志解析面归 plug-ui lane（`logparse.go` 不在本基线）：legacy `name=`/前缀剥离补强登记其串行处置（建议见 §2），本 lane 不引入整份 plug-ui 代码、不与其分支制造同名文件冲突。
- colab-lab publish 侧（外部仓，不在本可改面）：events `{kind,note}` → `{event,detail}` 映射、health 系可选补齐、旧扁平镜像保留兼容，均登记为其 lane 串行收敛项（裁决表 #4/#6/#7/#8）；本 producer 侧口径已与 dash 冻结契约逐字段对齐。
- 生命周期日志 ts 由 RFC3339 改 int 秒属契约面变更：dash logparse 双形态兼容已实测；仓库内其余以字符串解析生命周期 ts 的消费面经全量回测核验（§4）。

## 4. 双侧回测（待回填，下一段）

- 候选（fix 分支头）vs main 同步重跑 `go test ./...`（执行端）；失败集逐名对称差 = 0 判定；flake 隔离复跑并逐字记录；所用 main 头以回测时 ls-remote 回读为准。

## 6. 改动文件（代码段 `2e2127f`，相对被验基线 `a805870`）

- `cmd/bridge/relaygroups.go`（pure JSON helper + 多 group 接线）、`cmd/bridge/relay.go`（单 relay 接线）、`cmd/bridge/executor_onboard.go`（UpdatedAt int64）
- `internal/executor/lifecycle.go`、`internal/relay/relay.go`、`internal/sched/lifecycle.go`（int64 ts 统一）
- 测试：`cmd/bridge/relaygroups_test.go`（新）、`internal/executor/lifecycle_test.go`、`internal/relay/lifecycle_test.go`、`internal/sched/lifecycle_test.go`
- 本报告：`reports/plug-runtime-contract-fix-20261206.md`

<!-- 终稿标记（回填双侧回测后启用）：PLUG-RUNTIME-CONTRACT-FIX-DONE -->
