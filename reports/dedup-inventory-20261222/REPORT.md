# bridge 存量重复代码盘点 + 模块化分批建议（20261222 复核）

- 分支: `fix/dup-code-inventory-bridge-20261222`（只推本报告分支；不合 beta/main，不删支）
- 基线: `origin/beta` @ `cec4f8de24b6230154a155206e754dbb1725b6db`（盘点前 `git ls-remote` 实核）
- 对照基线: 20261221 报告基于 `beta` @ `e7ce9f6363b4f52dbc1f25ea5dc19583cb436829`
- 线上 main（只读实核，不碰）: `0de6d2bce5f1d8269c5f0a3917db0638d08abcbc`
- 性质: **纯调查/文档报告，只读源码，不改产品代码，无产品冒烟**
- 证据脚本: `reports/dedup-inventory-20261222/inventory.sh`（只读 rg 索引，与 20261221 同口径）
- 证据输出: `reports/dedup-inventory-20261222/inventory-output.txt`（1326 行，路径/计数）
- 精确函数体扫描输出: `reports/dedup-inventory-20261222/dup-funcs-output.txt`（仅非测试 Go 函数，去除空行/注释后逐字比对）
- 前序报告: `reports/dedup-inventory-20261221/REPORT.md`（已在当前 beta 树内；本报告全部数字在当前基线重跑）

---

## 0. Gate0 / 隔离 / 登记面清单

### 0.1 Gate0（放行证据）

| 项 | 实核 | 结论 |
|---|---|---|
| 落点租约 | `/work/bridge` 存在且 git remote 为 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` | PASS |
| 控制面 | codeg workspace info `control_host=hcss-ecs-47d5`，`/work/bridge` 映射到 `/home/collin/bridge` | PASS |
| 隔离 worktree | `/work/bridge-fix-dup-code-inventory-bridge-20261222`（lane/branch 名派生，基于 `origin/beta`） | PASS |
| 专属 TMP | `/tmp/lane-fix-dup-code-inventory-bridge-20261222` | PASS |
| 写面 | 仅 `reports/dedup-inventory-20261222/**`；未改产品代码/配置/部署/数据库 | PASS |

### 0.2 登记面清单（逐项核，无则明写）

| 登记面 | 核查结果 |
|---|---|
| registry | **无**。不新增生命周期能力/影子/开关，不改 `docs/lifecycle-registry.md`；`python3 scripts/validate-lifecycle-registry.py --self-test` 仅作现状校验 rc=0（输出中的 RED 是该自测脚本预期的反例，GREEN 正例通过）。未发现需要登记本报告文件的中央清单。 |
| env | **无**。不新增/修改环境变量，不改 `deploy/*.env.example`、`deploy/*.json`。 |
| 双写 | **无**。没有 runtime 写入路径，也没有 dual-write 行为变更。 |
| schema | **无**。不改 `internal/bridgedb/schema.go`、`internal/credevents/schema.go` 或数据库迁移；不触碰 `schema_migrations` / `cred_schema_migrations`。 |
| 冲突面 | **无**。新目录 `reports/dedup-inventory-20261222/` 在基线上不存在；盘点时 `ls-remote` 无同名报告分支（仅见无关的 `fix/bridge-dedup-registry-structure-20261221`）；与 20261221 报告目录分离，不改其文件。 |

### 0.3 与 20261221 的基线漂移（结论必须带此口径读）

- `e7ce9f6` → `cec4f8de`：**194 commits，337 files，+54,394/−904（全仓）**；Go 子集 **169 files，+17,527/−754**。
- 主要新增/扩张：`internal/lanelledger/reconcile.go`(+763)、`internal/lanelledger/materialize.go`(+501)、`internal/bridgedb/pipeline.go`(+810)、`retention.go`(+490)、`migration_ledger.go`(+261)、`schema_verify.go`(+220)、`internal/credbroker/delete_merged.go`(+664)、`promote.go`(+365)、`cmd/acp-remote/session_checkpoint.go`(+502)、`internal/diskalert/diskalert.go`(+477)、`internal/dash/db_read_shadow.go`(+497)、`cmd/bridge-schema/main.go`(+250)、`cmd/bridge/reconciler_owner.go`(+352)。
- 这些新代码已在 beta 树内，但本报告**只做重复代码结构盘点**，不把 reconciler/schema reform/上线行为当作已审安全结论。

---

## 1. 假设与证据口径

| # | 假设/口径 | 依据 | 置信 |
|---|---|---|---|
| A1 | 盘点基线是 `origin/beta` @ `cec4f8de24b6` | `git fetch` + `git ls-remote origin refs/heads/beta` | 高 |
| A2 | “重复”按行为/结构判定，不按同名判定 | 同名不同义的反例单列 §4 | - |
| A3 | 计数是下界，不是完备集 | rg 只覆盖直接写法；接口调用、生成物、build tag 分支可能漏 | 高 |
| A4 | 非测试与测试分开计数 | 当前 649/1156 个 Go 文件是测试；混在一起会夸大产品重复 | 高 |
| A5 | 未读凭据内容；报告不含 token/密钥/环境转储 | 仅源码/文档/计数 | 高 |
| A6 | 20261221 报告已在基线内并作为对照 | 当前 beta 树存在该目录；本报告全部数字重新实跑 | 高 |

### 1.1 可复跑证据

```sh
# 在 worktree 根目录，专属 TMPDIR
TMPDIR=/tmp/lane-fix-dup-code-inventory-bridge-20261222 \
  bash reports/dedup-inventory-20261222/inventory.sh \
  > reports/dedup-inventory-20261222/inventory-output.txt 2>&1
echo $?   # rc=0，输出 1326 行
```

- 脚本只读：`rg -c` / `rg -l` / `wc -l` / `git rev-parse` / `git ls-remote`，不写产品文件。
- `dup-funcs-output.txt` 为 AST 函数体扫描结果：仅 `*_test.go` 之外、去除空白/纯注释行、函数体 ≥12 行，按规范化正文 sha256 分组。

### 1.2 当前仓库规模（同一基线）

| 指标 | 值 | 20261221 对照 |
|---|---|---|
| Go 文件 | 1156（非测试 507，测试 649） | 1089（483/606） |
| Go 行数 | 343,164 | 326,391 |
| Go 包目录 | 105 | 100 |
| 最大包 | `cmd/acp-remote` 43,277；`internal/dash` 38,703；`cmd/bridge` 29,811；`internal/credbroker` 28,953；`internal/sched` 27,501；`internal/bridgedb` 13,591 | — |

排除口径：`.git/`、`vendor/`、`node_modules/`、`reports/` 历史归档（本目录除外）、`docs/` 说明、生成物、二进制、`go.sum`。

---

## 2. 逐族量化

> LOC 是“可删重复行”粗估，不是精确 diff；“非测试”均显式加 `!*_test.go`。括号内为相对 20261221 的变化。

### F1 git 操作 / 凭据 git 执行

| 项 | 当前 | 20261221 |
|---|---|---|
| `exec(..., git...)` 全仓 | 52 处 / 31 文件 | 51 / 30 |
| 非测试 git exec 调用点 | **15 处 / 11 文件** | 14 / 10 |
| 重复 `runGit` 实现 | 2 个（`credbroker/bundle.go:685`、`gitrelay.go:1261`，另有 `runGitTimeout:1269`） | 同 |
| `ls-remote` 全仓 | 32 / 16 文件 | 27 / 14 |
| `clone` / `fetch` / `merge-base|--is-ancestor` 全仓 | 46/26、77/35、23/10 | 37/22、74/33、19/8 |

非测试 git exec 位置：`cmd/acp-remote/session_sync.go:460`、`main.go:1099`、`cred_repo_binding.go:270`、`internal/credtools/doctor.go:598`、`githelper.go:315,329,345`、`internal/credgate/gate.go:459`、`internal/dash/executor_install_import.go:595`、`internal/lanelledger/reconcile.go:735`、`settle.go:296,301`、`internal/credbroker/bundle.go:686`、`gitrelay.go:1149,1275`。**新增点**是 `lanelledger/reconcile.go:735` 手写 `exec.CommandContext(... "git", "ls-remote" ...)`，没有复用现成 git exec 原语。

**判定**：
- `bundle.runGit` 与 `gitrelay.runGitTimeout` 仍是**真同骨架 + 显式语义开关**（stderr 是否进 output/error、是否有 per-op timeout）。合并必须保留这两开关。
- 新 `credbroker/delete_merged.go:590` 的 `proveDeleteMergedAncestor` 与 `promote.go:337` 的 `ancestor` 共享“cacheRepo→appendAlternate→fetch→`merge-base --is-ancestor`→按 exit code 区分 known/unknown”的祖先证明骨架；但 fetch 策略与 unknown 语义不同（delete_merged 逐 target fetch ref，promote 按 OID fetch 两头）。**只适合抽 merge-base/exit-code 原语，不适合合并两个证明流程**。
- `delete_merged.go:575` 新增一份 `GIT_TERMINAL_PROMPT=0 / GIT_ASKPASS=` 环境块；该字面组合在 `bundle.go:397,568,691`、`gitrelay.go:524,1151,1280` 等已多处重复。可作为未来 git exec 原语的显式 env 参数。
- 4 个测试 git helper 仍近同（`branchcleanup_test.go:608`、`cmd/bridge/branch_precheck_test.go:13`、`cmd/acp-remote/session_git_snapshot_test.go:60` 等）；`ls-remote` 单点惯用法仍不值得单独造抽象。

### F2 cred capability / deny / 开关解析

| 项 | 当前 | 20261221 |
|---|---|---|
| `Capability`/binding 定义 | 仍单一来源 | 同 |
| `deny(...)` 实现 | **6 处 / 6 文件**（新增 `delete_merged.go:196`、`promote.go:139`） | 4 |
| JSON 错误 writer | 3（`airelay.go:439`、`apirelay.go:397`、`server.go:577`） | 同 |
| on/off 真值表解析点 | **至少 9 文件 / 10+ 处**：`config/config.go:494`、`credtools/lease.go:62`、`acp-remote/cred_dispatch.go:325,337`、`cred_refresh.go:76`、`noalt_suspend.go:34`、`credgate/gate.go:394`、`dashcollect/supply.go:52`、`credbroker/leasebootstrap.go:1195`、`credbroker/promote.go:130`、`delete_merged.go:166` | 报告列 4 个主变体 |
| `writeJSON` 定义 | 12 / 11 文件 | 同 |

**判定**：
- 类型仍已共享，重复的是**开关解析与拒绝路径**。
- 新 `promoteSwitchOn` 默认 false，只认 `1/true/yes/on`；新 `deleteMergedSwitchOn` 默认 **true**，只把 `off/0/false/no/disabled` 判 false；`acp-remote.envOff` 还多 `disable/disabled` 词，空串策略也各异。因此**不能用一个无参数 `parseBool` 直接替换**；可抽“纯真值表 + 显式默认值/词表/错误策略”。
- deny 实现从 4 增到 6，说明新管理面继续复制“audit→deny响应”骨架；可抽 deny 上下文的公共部分，但保留各 handler 的 audit 字段与 status 映射。

### F3 probe 探活

| 项 | 当前 |
|---|---|
| `client.Health` 调用 | 5 处：`preflight/preflight.go:1149`、`router/router.go:360`、`dash/executors.go:332`、`cmd/bridge/shim.go:541`、`cmd/acp-remote/session_sync.go:604` |
| 手写执行端 `/v1/health` | 1 处真重复：`internal/executor/onboard.go:639 probeSessions`（`:623` 调用） |
| broker healthz | `credtools/doctor.go:676 probeBroker` |
| 模型 API 探活 | `channelhealth` 的分类探活 |

**判定**：与 20261221 结论一致。5 个执行端探活已共享 `client.Health`；唯一真同仍是 `executor.probeSessions`（约 25 行）。`probeBroker`（broker healthz）和 `channelhealth`（401/429/5xx/超时分类）是表面相似、行为不同，不合并。

### F4 SQLite 打开 / DSN / migration

| 项 | 当前 | 20261221 |
|---|---|---|
| `sql.Open` 非测试 | **20 处 / 13 文件** | 16 / 7 包 |
| `sql.Open` 全仓 | 56 / 36 | 48 / 30 |
| 命名 DSN 函数 | 4：`bridgedb/store.go:475`、`lanequeue/store.go:325`、`credevents/schema.go:175`、`laneqsink/spawn.go:57` | 4 |
| 内联手写 DSN | **7 处**：`lanelledger/queue.go:75`、`lanelledger/reconcile.go:368`（新增）、`lanelledger/backfill.go:102`、`dynconc/demand.go:156`、`supplyread/supplyread.go:~290`、`credbroker/trainresolve.go:52`（新增）、`bridgedb/store.go:270-295` passive 读 | 4 |
| migration 实现 | 2：`bridgedb/migration_ledger.go:130 applyMigrations`（配套 `store.go`、`schema_verify.go`、`migration_id.go`）与 `credevents/schema.go:402+` | 2 |
| migration 表 DDL | 2：`bridgedb/schema.go:1163`、`credevents/schema.go:248` | 同 |

**判定**：
- 仍是**真同录音结构、不同 profile**：`bridgedb` = WAL/NORMAL/foreign_keys/cache_size(−4096)/txlock immediate；`credevents` = NORMAL + 其它；`lanequeue` = `synchronous(FULL)`；`supplyread` = `immutable=1`；`laneqsink` 只读 busy_timeout 1000；`dynconc` 只读 busy_timeout 2000。新增的 `lanelledger/reconcile.go:368` 与 `queue.go:75` 是逐字同的 `file:<escaped>?mode=ro` 打开；`credbroker/trainresolve.go:52` 是未转义的 `file:<path>?mode=ro`，且未设 `SetMaxOpenConns(1)`/busy_timeout。
- **20261222 新变化**：`bridgedb` 的迁移逻辑在 20261221→20261222 期间扩展成 ledger/timestamp-id/只读校验体系（`migration_ledger.go` + `schema_verify.go`），与 `credevents` 的老 runner 共同点变少、行为差异变多。因此 B3 的“合并 runner”风险比上次报告更高，建议拆成“先共享 checksum/DDL/只读校验小原语，runner 等 reform 稳定后再谈”。

### F5 HTTP 辅助

| 项 | 当前 | 20261221 |
|---|---|---|
| `http.NewRequest` 全仓 | 79 / 44 文件 | 同 |
| `http.Client{}` 字面量全仓 | 31 / 25 文件 | 同 |
| 有界读 `io.LimitReader((resp|r).Body, …)` | 59 / 33 文件 | 同 |
| `writeJSON*` 定义 | 12 / 11 文件（含 4 个 `writeJSONAtomic`） | 同 |
| `writeJSONAtomic` 非测试 | 4：`relayctl/relayctl.go:327`、`execstate/reporter.go:289`、`cmd/acp-remote/session_git_snapshot.go:686`、`executor/apply.go:505` | 同 |

**判定**：同 20261221。请求构造/客户端字面量大多是表面相似；`writeJSON` 的 header/status 是契约差异（dash 带 `charset`+`no-store`，credbroker 带 status，server/stateowner 更简，`cmd/bridge/tasks.go` 收 `io.Writer`）。只有编码骨架可参数化；`writeJSONAtomic` 的 mode/sync/临时名是安全策略，不能统一默认值。

### F6 重试退避 / AIMD / 熔断

| 项 | 当前 | 20261221 |
|---|---|---|
| full-jitter 实现 | 2：`session/backoff.go:38`、`executorlink/executorlink.go:334` | 同 |
| breaker 文件 | 2 个实现文件 + 2 个测试：`cmd/acp-remote/spawn_breaker.go`（533 行）、`artifact_breaker.go`（207 行） | 同（文件未变） |
| AIMD 提及（全仓 rg） | 56 / 14 文件 | 48 / 13 |
| half-open（全仓 rg） | 101 / 21 文件 | 100 / 20 |

**判定**：同 20261221。full-jitter 数学可抽纯函数；breaker 状态文件读写/prune 可抽 store（策略不可合并）；AIMD/half-open 分属 dynconc 调度并发与 channelhealth/preflight 健康状态机，不是重复。新增代码没有改变 breaker 两文件的骨架。

### F7 日志

| 项 | 当前 |
|---|---|
| `internal/logx` 导入 | 7 文件（全仓） |
| 标准库 `log` 导入（非测试） | 17 文件 |
| `log.Printf/Println/Fatalf`（非测试） | 131 处 / 18 文件 |
| `log/slog` | 9 文件 |

**判定**：仍是有意分阶段迁移（`logx.go` 包注释说明旧调用逐步迁），不作为新重复问题，不在去重 lane 顺手大改。注释里的“约 60 处”仍是旧快照。

### F8 配置加载（env / JSON / settings）

| 项 | 当前 | 20261221 |
|---|---|---|
| `os.Getenv`/`LookupEnv` 非测试 | **242 处 / 106 文件** | — |
| `os.Getenv`/`LookupEnv` 全仓 | **326 处 / 139 文件** | 322 / 137 |
| `internal/config` 导入者（非测试） | 仍 2：`cmd/bridge/configcheck.go`、`internal/agents/config.go` | 2 |
| JSON config loader | 4：`router/router.go:230`、`channelhealth/config.go:218`、`credbroker/config.go:276`、`diskalert/diskalert.go:123 ReadConfig` | 3 + 调用方 |
| 新增解析变体 | `cmd/acp-remote/session_checkpoint.go:28 checkpointPushIntervalFromEnv`（支持 `0/off/false/disabled/none`、Go duration、纯秒数，非法回退默认） | 新增 |

**判定**：结构性落差仍在：`internal/config` 文档称唯一入口，但主服务仍用 `cmd/bridge/serve.go:273-310` 本地 helper。新增 checkpoint 间隔解析器与既有 `envSeconds`/开关解析语义不同；只建议抽中立的 env 基础类型与纯 on/off 真值表，不建议把 242 个非测试 env 读取一次性迁进 config。

### F9 派发 / 队列 / reconciler 共用判定

| 项 | 当前非测试 | 当前全仓 |
|---|---|---|
| reconciler 入口函数 | 34 / 12 文件 | 73 / 27（20261221: 43 / 16） |
| PID starttime 相关 | 8 文件 / 34 命中 | 同实现仍在 `sched/probe.go:323,353,390` 与 `taskqueue/taskqueue.go:326,344,332` |
| stale prune 函数 | 5 文件 / 6 命中 | — |
| claim/lease 状态迁移 | 14 文件 / 57 命中 | — |

**判定**：
- reconciler 数量显著上升（新 `lanelledger/reconcile.go`、`materialize.go`、`cmd/bridge/reconciler_owner.go` 等），但各域存储/锁/判定条件仍不同；**不能合成一个万能 reconciler**。本次只检查了新代码中的原语复制（raw DSN、git ls-remote、`firstNonEmpty` 等），未做完整语义审计，见 §5 UNKNOWN。
- 唯一真同仍是 PID starttime 存活判断（约 50 行，含 `/proc/<pid>/stat` 解析），`procutil.Alive` 只有 kill(0) 不能替代。
- 新 `lanelledger/reconcile.go:735` 的手写 `git ls-remote` 与 `settle.go:296,301` 同类；可归入 git exec 原语，而不是新建 reconciler 模块。

### F10 冒烟 / 测试夹具

| 项 | 当前 | 20261221 |
|---|---|---|
| `httptest.NewServer` 全仓 | 275 / 127 文件 | 273 / 125 |
| `t.TempDir()` 全仓 | 1332 / 399 文件 | 1252 / 374 |
| fixture/store 命名 helper | 50 / 41 文件 | 46 / 37 |
| fake backend/exec/lease/session server | 32 / 10 文件 | 32 / 10 |
| 测试 Go 文件 | 649 | 606 |

**判定**：`/v1/health` 假服务器仍有多份（如 `cmd/acp-remote/main_test.go:156`、`internal/preflight/preflight_test.go:223,237`、`router_test.go:21`、`internal/client/fallback_test.go:11` 等），字段各包略有差异；只能抽 `internal/testutil` 小工具并逐字迁移相同部分，风险低但 churn 随测试数继续增大。

### F11 dash 前后端辅助

| 项 | 当前 |
|---|---|
| `internal/dash/page.go` 内联 JS 函数 | 141（仍集中在单文件，文件 4602 行） |
| `DataSourceEnvelope` 相关（dash 非测试） | 46 |
| `dash` vs `dashcollect` 同名函数 | 仍无证据支持大量重复 |

**判定**：同 20261221。抽查 `render`/`renderGrid`/`renderTaskRows`/`pageSlice`/`decorateTables`/`offlineGroupHtml` 仍各 1 个定义；之前看到的“×2”来自 `deploy/docker/pi-acp-mcp-patched-dist.js` 或测试。新 `internal/dash/db_read_shadow.go` 未发现 `sql.Open`/`CreateTemp`/`writeJSON` 新造轮子。唯一小重复仍是 `writeJSON`/`writeJSONStatus` 头部。

### F12 原子文件写（真同度最高的原语）

| 项 | 当前 | 20261221 |
|---|---|---|
| 非测试文件同时含 `CreateTemp` + `os.Rename` | **44** | 44 |
| 其中 `Chmod` + `Sync` + `Rename` 全有 | **25** | 25 |
| 有 `Chmod` 无 `Sync` | **15** | 15 |
| 无 `Chmod` | **4** | 4 |
| `os.CreateTemp` / `os.Rename` 全仓 | 52 / 79 | 52 / 77 |

**判定**：44 个文件集合与 20261221 **完全一致**（无新增/移除/分类变化）。仍是同一套“同目录临时文件→chmod→write→fsync（可选）→close→rename→失败清理”。差异是显式策略：mode（0600/0644）、是否 fsync、目录权限、临时名前缀、是否 fsync 目录。代表点：`relayctl/relayctl.go:327`、`execstate/reporter.go:289,297`、`executor/apply.go:505`、`cmd/acp-remote/session_git_snapshot.go:686`、`sched/policy.go`、`sched/lease.go`、`sched/leaseparams.go:267`、`sched/affinity.go`、`placement/placement.go`、`providerstatus/providerstatus.go:178`、`taskqueue/taskqueue.go`、`spawn_breaker.go:68`、`artifact_breaker.go:63`、`agents/config.go:137`、`dash/settings.go:523`、`laneqsink/settings.go:30`。**不该合并的反例**：`a2a/artifact.go`（流式大对象）、`archive/tar.go`（归档解包）。

### F13 完全相同的函数体（AST 逐字扫描）

仅统计非测试 Go 函数、去除空行/纯注释、函数体 ≥12 行。共 **5 组 / 可删重复 97 行**；与 20261221 基线完全相同的 5 组，只是行号漂移，194 个提交未产生新的“逐字相同函数体”组。

| 行数 | 位置 A | 位置 B | 备注 |
|---|---|---|---|
| 29 | `internal/dash/provider_status.go:164 defaultProviderStatusDirs` | `internal/providerstatus/providerstatus.go:52 DefaultDirs` | 逐字相同；已在各自注释中互称 mirror，可直接共享 |
| 20 | `internal/bridgedb/store.go:1701 newUUID` | `internal/mailbox/mailbox.go:214 newUUID` | 逐字相同 UUIDv4 生成 |
| 19 | `internal/channelhealth/events.go:169 ensureInboxContained` | `internal/laneinbox/writer.go:196 ensureContained` | 逐字相同；顺带注意 `laneinbox` 还有 `rejectSymlink` |
| 15 | `internal/sessionclient/pump.go:333 hasStandaloneCode` | `internal/tasklog/tasklog.go:589 hasStandaloneCode` | 逐字相同“独立数字码”判定 |
| 14 | `internal/credgate/gate.go:352 gitConfigForEnv` | `internal/credtools/install.go:130 installGitConfigPath` | 逐字相同 GIT_CONFIG_GLOBAL/HOME 解析 |

### F14 本次 delta 中新增/扩大的结构重复簇

| 簇 | 新证据 | 归属批次 |
|---|---|---|
| credbroker 管理面开关解析 | `promote.go:130`、`delete_merged.go:166` | B8（带显式默认值/词表，不可无脑合并） |
| 只读 SQLite 手写 DSN | `lanelledger/reconcile.go:368`（复制 `queue.go:75`）、`credbroker/trainresolve.go:52`（未转义） | B2 |
| reconciler 内手写 `git ls-remote` | `lanelledger/reconcile.go:735` | B6/F1 |
| 管理面 deny handler | `credbroker/delete_merged.go:196`、`promote.go:139`（deny 从 4→6） | B6 |
| 祖先证明骨架 | `delete_merged.go:590` vs `promote.go:337` | B6（只抽 `merge-base`/exit-code 原语） |
| `firstNonEmpty` 家族继续分裂 | 非测试共 **12 个定义/12 文件**（含 `nonEmpty`、`firstNonEmptyStr/ID/Line/String`、`lanelledger/reconcile.go:631`） | B11（语义多，只可逐份核对，不自动合并） |
| bridgedb migration ledger 扩张 | `migration_ledger.go`、`schema_verify.go`、`migration_id.go`（新增 700+ 行相关代码） | B3（风险上调，先不合并 runner） |

---

## 3. 已有共享模块与未复用原因（更新）

| 模块 | 现状/采用 | 未复用原因（当前证据） | 可补接口 |
|---|---|---|---|
| `internal/client` | `Health` 5 个执行端调用点 | `executor.onboard.probeSessions` 唯一真重复仍手写 GET；`doctor.probeBroker` 打 broker healthz、`channelhealth` 要模型 API 分类 | 复用 `client.Health` 到 executor；不要造万能 probe |
| `internal/bridgedb` | 32+ 非测试导入；新增 migration ledger/verify | `sqliteDSN` 未导出且各域 pragma 不同；迁移 ledger 与 credevents runner 已明显分化 | 导出 DSN profile/Open 原语；迁移只抽 checksum/DDL/只读校验 |
| `internal/procutil` | 现有 `Alive` 仅 kill(0) | `sched`/`taskqueue` 都要 starttime 防 PID 复用 | `StartTicks`/`AliveWithStart` |
| `internal/session` | full-jitter 状态机 | `executorlink` 需要 per-backend attempt map + 可注入 RNG | 纯 `FullJitter(...)` |
| `internal/logx` | 7 个导入者 | 有意分阶段，不在本批 | 暂无 |
| `internal/config` | 2 个非测试导入者 | 主服务仍用本地 env helper；新 checkpoint 解析又另成一套 | 中立 on/off 真值表 + env 基础类型 |
| `internal/fslock` | 27+ 非测试导入者 | 已成功共享；缺配套原子写原语 | 与 `fsutil` 组合 |
| `internal/credbroker` | Capability/Grant/audit 类型单一来源 | 新 promote/delete_merged 又复制 deny/env/git env 骨架；类型本身没重复 | B6/B8 小批抽象 |
| `internal/lanequeue` / `internal/dash` | 各自读侧 | 不同 DB/不同写者；`DataSourceEnvelope` 仅 dash，无跨包副本 | 仅共享 DSN/原子写原语 |

**小结**：与 20261221 一致——不是缺共享模块，而是**导出面不够**（DSN/migration/starttime/纯退避）加上**策略差异被误当重复**（pragma、writeJSON 头、probe 分类、开关默认值）。当前 beta 的新增代码主要继续复制这些边界原语，而没有新增“逐字相同函数体”。

---

## 4. 模块化分批建议（20261222 重排）

排序口径：`收益 ≈ 可删重复行 × 复用点`，`风险 ≈ 数据安全 × 回归面`。每批独立可回滚，不混做。**本报告只给计划，未改产品代码、未跑产品测试。**

| 序 | 批次 | 目标 | 当前点数 | 粗估删除/新增 | 风险 | 相比 20261221 |
|---|---|---|---|---|---|---|
| 1 | B1 原子文件写 | `internal/fsutil` | 44 文件（首批 12） | ~500-700 / ~100 | 中 | 不变 |
| 2 | B2 SQLite DSN/Open | `internal/sqliteutil` | 20 open + 4 命名 DSN + 7 内联 | ~180 / ~90 | 中高 | 点数上升（+new raw open） |
| 3 | B3 migration 共享原语 | `internal/dbschema`（先 checksum/DDL/只读校验） | 2 runner / 2 DDL + ledger 校验 | ~60 / ~70 | 中高 | **风险上调；不建议直接合并 runner** |
| 4 | B4 breaker 状态文件 | `internal/breakerfile` | 2 文件 / 约 171 公共行 | ~120 / ~70 | 中 | 不变 |
| 5 | B5 PID starttime 存活 | `internal/procstat` 或 procutil | 2 实现 | ~50 / ~45 | 中 | 不变 |
| 6 | B6 credbroker git exec + deny/audit | `credbroker/gitexec.go`、`audit_event.go` | 2 runGit + 6 deny + 祖先证明骨架 + git env | ~100 / ~70 | 中 | 点数上升（delete_merged/promote） |
| 7 | B7 full-jitter 纯函数 | `internal/backoff` | 2 调用者 | ~10 / ~10 | 低 | 不变 |
| 8 | B8 开关解析真值表 | `internal/toggle`（或 credenv 扩展） | 至少 9 文件 / 10+ 解析点 | ~50 / ~25 | 低-中 | 点数上升（两个新开关，默认值不同） |
| 9 | B9 executor probe 复用 client.Health | `internal/executor` | 1 | ~25 / ~5 | 低 | 不变 |
| 10 | B10 测试夹具工具 | `internal/testutil` | 4 git + 多份 health fake | ~100 / ~40 | 低（churn 大） | 测试数继续涨 |
| 11 | B11 微工具 / 日志（延后） | `internal/strutil` 等 | firstNonEmpty 12 定义等 | ~60 / ~30 | 低收益/语义杂 | 变体继续增加 |
| 12 | B12 精确重复函数体（可选插队） | 见 F13 | 5 组 / 97 行 | ~97 / ~20 | 低 | 新发现清单；可与 B1/B4 并行小批 |

### 各批关键约束/验收/冒烟（摘要）

- **B1 原子写**：`WriteFileAtomic(path, data, AtomicOptions{Mode, Sync, SyncDir, DirMode, TempPattern})`；invar：最终字节/mode/临时文件清理/`write→chmod→sync→close→rename` 顺序不变，不吞 rename 错误。验收：旧/新写同一 fixture 比较 bytes/mode/残留临时文件；failing-first：默认 mode 不能把 `relayctl` 的 0644 变成 0600。建议回归：`go test ./internal/fsutil ./internal/relayctl ./internal/execstate ./internal/executor ./internal/sched ./internal/placement ./internal/providerstatus ./internal/taskqueue ./cmd/acp-remote`。
- **B2 DSN/Open**：`Profile` 显式列出 ReadOnly/Immutable/BusyTimeout/Synchronous/CacheSizeKB/MmapSize/ForeignKeys/TxLockImmediate；逐项保持现状 pragma 多重集，尤其 `lanequeue` FULL、`credevents` NORMAL、`supplyread` immutable=1、`bridgedb` cache_size(-4096)。验收：golden DSN 表 + 临时库 PRAGMA 断言 + immutable 不建 sidecar。**新注意**：`lanelledger/queue.go:75` 与 `reconcile.go:368` 已转义 `?`，`backfill.go:102` 和 `credbroker/trainresolve.go:52` 未转义；统一转义必须作为显式行为修复单独声明，不能静默改变含 `?` 路径行为。回归：`go test ./internal/bridgedb ./internal/lanequeue ./internal/credevents ./internal/laneqsink ./internal/lanelledger ./internal/supplyread ./internal/dynconc ./cmd/bridge`。
- **B3 migration**：先只共享 `migrationChecksum`/ledger row 扫描/`schema_migrations` DDL 等纯 helper；**不要**在本批合并 bridgedb 的新 ledger/timestamp 流程与 credevents 老流程。验收：双跑 fixture migration 比较表行、ledger 内容、`PRAGMA user_version`、错误类型；先只对新增共享 helper 做 golden。回归：`go test ./internal/bridgedb ./internal/credevents ./cmd/bridge -run 'DB|Schema|Migrat|Canary'`。
- **B4 breaker**：泛型 entry 保留字段集（spawn 有 failures/error_code，artifact 最小字段），`Open` 仍不加锁读，`Update` 加锁→prune→fn→原子写；mode 0600、目录 0755、锁文件 `<path>.lock` 不变。验收：旧实现 golden 文件语义 JSON 相等 + 并发 Update 不丢条目。回归：`go test ./cmd/acp-remote -run 'Breaker|Spawn|Artifact'`。
- **B5 PID starttime**：抽 `StartTicks/StartTicksAt/AliveWithStart`，解析从最后一个 `)` 后取第 22 字段；合成 `/proc/<pid>/stat` 表驱动（comm 含空格/`)`/短行/非数字/缺失）。回归：`go test ./internal/sched ./internal/taskqueue ./internal/procutil ./cmd/acp-remote ./internal/server`。
- **B6 credbroker git/deny**：包内 `gitExec` 原语显式保留 `StderrInOutput`/`StderrInError`/timeout；deny 抽公共 audit/respond 但保留各 handler 字段与 status 映射；祖先证明只抽 `merge-base --is-ancestor` exit-code 解释（0=true,1=false,其他=unknown），**不合并** delete_merged 与 promote 的 fetch 流程（一个按 ref、一个按 OID，unknown 语义不同）。验收：假 git 脚本成功/exit1/sleep 超时对比返回字节与错误串；内存 audit 比较 allow/deny Event 字段。回归：`go test ./internal/credbroker -run 'Git|Bundle|Deny|Audit|Relay|Capability|Promote|DeleteMerged|Train'`。
- **B7 full-jitter**：`FullJitter(attempt, base, max, factor, randInt63n)`；bound<=0 不调 RNG，`+Inf` 取 max。回归：`go test ./internal/session ./internal/executorlink ./internal/sessionclient ./cmd/acp-remote`。
- **B8 开关**：纯真值表 `ParseSwitch(raw, spec{OnWords, OffWords, Default, EmptyPolicy})`；必须显式保留 `promoteSwitchOn` 默认 false、`deleteMergedSwitchOn` 默认 true、`envOff` 额外词、空串在不同调用点的 false/default/error 策略。验收：把当前 10+ 解析点列表做成矩阵表比对 `(bool, err)`。回归：`go test ./internal/credtools ./internal/credgate ./internal/config ./internal/credbroker ./internal/dashcollect ./cmd/acp-remote ./cmd/cred-lease`。
- **B9 probe**：`executor.probeSessions` → `client.Health`，保留 2s 超时与“HTTP 200 即使 `ok:false` 也返回 sessions,true”。回归：`go test ./internal/executor -run 'Probe|Session|Onboard'`。
- **B10 测试夹具**：只迁逐字相同 helper（RunGit/HealthServer），显式保留 env/trim/路径策略。回归：对应包 `go test`。
- **B11 微工具/日志**：延后；`firstNonEmpty` 从 5 定义增到 12 定义，先逐份标注语义（原值/trim/判空/单字符串取行），无参数合并会改空白行为。日志迁移仍按原计划不在本 lane。
- **B12 精确重复函数体**：F13 五组逐字相同（如 `newUUID`、`ensureContained`、`hasStandaloneCode`），可优先做成独立小提交；每组先确认调用方是否同包/可导出、是否涉及安全边界（`ensureInboxContained` 与路径逃逸相关，抽共享前补同样测试）。

---

## 5. 不该合并的反例（更新）

| 对象 | 为什么不能合并 |
|---|---|
| `events` 表：`bridgedb/schema.go` vs `lanequeue/store.go` | 同名不同义，分属两个 DB，列语义不同 |
| `credbroker.Capability` vs `dispatch.CapabilityCheck/Failure` | 凭据授权 vs 调度容量校验 |
| `firstNonEmpty`（现 12 定义） | 返回原值/trim 值/只判空/取行语义不同；`nonEmpty(s, fallback)` 也是另一种签名 |
| `supplyread.fresh` vs `bridgedb.supplyFresh` vs `dynconc.freshness` | 前两者真同（含 −60s 未来偏移）；`dynconc` 负年龄 clamp/秒粒度/阈值不同 |
| `channelhealth.runProbe` vs `client.Health` | 模型 API 401/429/5xx/超时分类 vs 执行端健康 JSON |
| `credtools.probeBroker` vs `client.Health` | broker `/healthz` vs 执行端 `/v1/health` |
| `writeJSON` 12 定义 | header/status/writer 类型契约不同 |
| `writeJSONAtomic` 4 定义 | mode 0600/0644、sync 与否、临时名策略不同 |
| `session.Backoff` vs `executorlink.nextBackoff` | 单流状态机 vs per-backend map；只共享纯公式 |
| `spawnBreaker` vs `artifactBreaker` | 策略不同（failures/error code/retry backoff vs 短 TTL 短路）；只共享 store |
| `procutil.Alive` vs starttime 存活 | kill(0) 不防 PID 复用 |
| `promoteSwitchOn` vs `deleteMergedSwitchOn` | 默认值相反：promote 默认关，delete_merged 默认开（off 词表才关） |
| `deleteMerged` vs `promote` 祖先证明 | fetch 策略、参数、unknown 回退都不同；只共享 `merge-base --is-ancestor` 退出码解释 |
| `a2a/artifact.go` / `archive/tar.go` rename | 流式大对象/归档解包，不是单文件 JSON 原子写 |
| `page.go` 内联 JS vs `deploy/docker/pi-acp-mcp-patched-dist.js` | 不同 bundle；不要据假重复合并 |

---

## 6. 冒烟/回归（本 lane 纯调查）

本 lane 只新增 `reports/dedup-inventory-20261222/**`，**没有修改任何产品模块**，因此不适用“启动/关键路径/接口”产品冒烟；按任务要求在此明示纯调查，并附实际执行的证据/登记面命令：

| 模块 | 命令 | rc | 说明 |
|---|---|---|---|
| 证据脚本（只读） | `TMPDIR=/tmp/lane-fix-dup-code-inventory-bridge-20261222 bash reports/dedup-inventory-20261222/inventory.sh > reports/dedup-inventory-20261222/inventory-output.txt 2>&1` | **0** | 输出 1326 行；含 baseline/全部族计数 |
| 登记面 registry 自测 | `python3 scripts/validate-lifecycle-registry.py --self-test` | **0** | 反例 RED/正例 GREEN 为该脚本预期；未改 registry |
| 工作树只读边界 | `git status --short` / `git diff --name-only origin/beta...HEAD` | **0** | 仅 `reports/dedup-inventory-20261222/` 新增文件 |
| 变更分支边界 | `git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/dup-code-inventory-bridge-20261222` | **0** | 只推报告分支；beta/main 未动 |

未跑 `go test` 全量/产品启动：本 lane 无产品代码改动；且基线本身存在与本报告无关的在飞工作，全量测试应在实现批次里按批次执行（见 §4 每批回归命令）。

---

## 7. 新问题 / UNKNOWN（缺失 ≠ 0）

- **新问题（非阻塞）**：
  1. 新 `credbroker/trainresolve.go:52` 只读打开 `bridge.db` 时未转义路径中的 `?` 且未设置 busy_timeout/单连接；与 `lanelledger/queue.go:75` 的转义写法不一致。这是 B2 统一 DSN 时必须显式决定的行为点，不是本次阻塞故障。
  2. `lanelledger/reconcile.go:368` 复制了 `queue.go:75` 的 raw DSN 打开，`reconcile.go:735` 又手写 `git ls-remote`，说明新 reconciler 在扩张时没有复用底层原语；建议在后续实现批次优先收敛。
  3. `bridgedb` migration ledger 在 20261222 基线上已与 `credevents` runner 明显分化；此前 B3“合并 runner”建议风险上调，改为只抽共享小原语。
  4. 上述均为结构/可维护性问题，未发现阻塞主线的事故级新问题；不发 `blocked`，结算发 `done`。
- **UNKNOWN**：
  - beta 在盘点后仍会移动；本报告只对 `cec4f8de24b6` 树有效，之后提交未审。
  - 新 reconciler/materialize/pipeline/retention/migration ledger 等大文件只做了重复模式扫描，未做完整行为/安全审计。
  - `rg` 下界：接口/方法调用、反射、生成代码、Windows build tag 分支可能漏计。
  - `dup-funcs-output.txt` 只覆盖 ≥12 行的非测试函数体；短 helper、近似但非逐字相同的骨架未纳入该文件，仍由 F1-F12 人工归类。
  - Windows 侧实现未验证。
  - B1-B12 的测试/冒烟是计划中的验收集，不是本 lane 已执行结果。
  - 44 个原子写点/20 个 sql.Open 点中，哪些在真实热路径、哪些是淘汰路径未逐个运行时确认。

---

## 8. 结算

- 分支：`fix/dup-code-inventory-bridge-20261222`（只推该分支；未推 beta/main，未删任何分支）。
- 交付物：`reports/dedup-inventory-20261222/REPORT.md`、`inventory.sh`、`inventory-output.txt`、`dup-funcs-output.txt`。
- 推送前 checkpoint 分支头：`8a5a4cdfb3d899b319898cc9184b6164d6470986`
- `ls-remote` 实核（结算前）：
  - `refs/heads/beta` = `cec4f8de24b6230154a155206e754dbb1725b6db`
  - `refs/heads/main` = `0de6d2bce5f1d8269c5f0a3917db0638d08abcbc`
  - `refs/heads/fix/dup-code-inventory-bridge-20261222` = 最终提交头（见推送后通知/远端实核）
- 登记面：registry/env/双写/schema/冲突面均 **无**（详见 §0.2）。
- 冒烟：纯调查无产品模块改动；证据脚本/只读边界/registry 自测见 §6，rc 均 0。
- marker：`DUP-CODE-INVENTORY-BRIDGE-DONE`
