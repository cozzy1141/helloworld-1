# capguard：默认值无有限帽不变式守卫（PLAN §4.1）

分支：`fix/capguard-no-finite-caps-20261224`（基线 beta `c3fb279f`）
Marker：`CAPGUARD-NO-FINITE-CAPS-DONE`

## 背景

kaggle 帽 2/2 卡死 6 路、dynconc 18 帽刚清零合 beta，但都是单点修复，
没有跨注入点守卫：flag 默认、policy 默认、deploy 模板、dash enroll
表单任何一处再写进一个正数默认，就会重新给自己上帽。现存同型帽：
`internal/dash/page.go` enroll 弹窗 `devConc value="2" min="1" max="64"`，
经 `:3321` 写 `max_concurrent`，UI 入册的执行端默认全被帽在 2。

不变式：bridge 自设的并发/容量上限默认值必须为 0（0=不限）；正数上限
只允许来自运维显式配置或实测外部硬限。

## 改动文件（5 处）

1. `internal/capguard/capguard.go`（新）：包文档 + allowlist（每条带理由
   与复审触发）。
2. `internal/capguard/capguard_test.go`（新）：守卫测试，四部分：
   - 语义注册表 `TestRegistryDefaultsZero`：表驱动断言默认=0 ——
     `dynconc.DefaultPolicy` HardMax/UserMax；`lanequeue.DefaultSlotPolicy`
     HardMax + `DefaultHardMaxSlots`；`sched.DefaultPolicy` Local
     MaxLocalCLI/MaxLocalMB/MaxLocalAdapters/MaxLocalCPUCores、
     Dynamic.Capacity（nil 或 0）、Colab/Kaggle/ModelScope 三池
     ReserveSlots；`relay.DefaultMaxConns`；`executor.PlanOnboard`
     零值入参产出 `Policy.MaxConcurrent=0` 且 `Sessions.Max=0`
     （API 可用，未走 AST 兜底）。
   - AST 源扫 `TestFlagDefaultsZero`：`go/parser` 扫 `cmd/`+`internal/`
     非测试 .go 的 flag 定义（Int/Int64/Uint/Uint64 及 Var 变体），
     flag 名匹配 `max-(jobs|sessions|concurrent|conns|batch)|^cap$|sync-max-mb`
     时默认必须字面 0；非字面表达式同样红，逼显式 0 或走 allowlist。
   - 模板扫 `TestDeployTemplatesZero`：扫 `deploy/` 下 `*.example` 与
     entrypoint/install 脚本，`BRIDGE_MAX_*=[1-9]`、`max_concurrent[:=] *[1-9]`
     即红。
   - `TestDashDevConcDefaultZero`：`internal/dash/page.go` devConc 输入
     的 `value` 必须为 0（不假设属性顺序；找不到输入也红，防表单搬家
     后守卫静默失效）。
   - 仓根定位用 `runtime.Caller` 相对路径；无网络。单次运行约 7.5s
     （AST 全树 parse 约 4s），在 merge-gate 30m 相超时内无压力。
3. `internal/dash/page.go:3154`（仅 devConc 一行）：
   `并发<input … min="1" max="64" value="2">` →
   `并发(0=不限)<input … min="0" value="0">`。同行一并去掉 `max="64"`
   （UI 层有限帽，0=不限后仍会挡显式填 >64）；无二级说明标签。
4. `scripts/merge-gate.sh`：新增 capguard 相
   （`go test ./internal/capguard/...`），与 build/vet 同级：同
   PASS/RED/UNKNOWN 分类（`phase_class`）、输出
   `MERGE_GATE_CAPGUARD_RC/CLASS`（build 超时时 `…_SKIPPED` 且
   CLASS=UNKNOWN）、红包列表与 tail 含 capguard、RED 时 exit 1、
   UNKNOWN 时 exit 2；头注释/usage/escape 日志同步更新。
5. 本报告。

## Fail-first（先只写 capguard 包、未改 page.go）

```
$ go test ./internal/capguard/...
--- FAIL: TestDashDevConcDefaultZero (0.00s)
    capguard_test.go:267: internal/dash/page.go: devConc=2, want devConc=0 (0 = unlimited; a positive shipped default caps every UI-enrolled executor)
FAIL	github.com/stickland1101/bridge/internal/capguard	8.309s
RC=1
```

唯一红因即存量帽 devConc=2，其余三部分（注册表/AST/模板）在基线
beta 上即绿——说明此前清帽成果与守卫口径一致。改 page.go +
merge-gate 后：

```
ok  	github.com/stickland1101/bridge/internal/capguard	7.186s
RC=0
```

## 变异验证（三处各一次，红→还原）

1. serve flag：`cmd/bridge/serve.go:72` `-max-sessions` 默认 0→2：
   ```
   --- FAIL: TestFlagDefaultsZero (4.21s)
       capguard_test.go:165: cmd/bridge/serve.go:72: capacity flag -max-sessions default = 2, want 0 (0 = unlimited)
   RC=1
   ```
2. dynconc 注册表：`internal/dynconc/policy.go:83` HardMax 0→18：
   ```
   --- FAIL: TestRegistryDefaultsZero (0.01s)
       capguard_test.go:68: dynconc.DefaultPolicy.HardMax = 18, want 0 (0 = unlimited; a positive default is a self-imposed finite cap)
   RC=1
   ```
3. devConc：value 0→2：
   ```
   --- FAIL: TestDashDevConcDefaultZero (0.00s)
       capguard_test.go:267: internal/dash/page.go: devConc=2, want devConc=0 (…)
   RC=1
   ```
三处还原（备份文件 cp 回，逐行 grep 核对原值）后复跑绿：
`ok …/internal/capguard 7.570s RC=0`。

## 冒烟

环境：`go` = `~/workspace/tmp-capsfix/go/bin/go`，
`GOCACHE/GOPATH` = `~/workspace/tmp-capguard/{gocache,gopath}`，
`GOMODCACHE` 复用 tmp-capsfix 已有模块缓存、`GOPROXY=off`（无网络）。

- `gofmt -w internal/capguard/*.go`：已格式化。
- `go vet ./internal/capguard/...`：PASS。
- `bash -n scripts/merge-gate.sh`：PASS。
- `go test ./internal/lanequeue/...`：ok（29.099s）。
- `go test ./internal/sched/... -run 'Cap|NoSelf|Dynamic' -v`：全 PASS
  （含既有 `TestNoDefaultSelfImposedSchedCaps`；sched 全量长，按任务书
  限定运行并在此说明）。
- `go test ./internal/dynconc/...`：首跑 FAIL，红因
  `control_df_low`（fixture detail `df=0.1GiB`）——本机 `/tmp` 仅剩
  91M（83%）触发磁盘低水位降档，与本改无关（未触 dynconc 代码）。
  `TMPDIR` 指到宽裕文件系统后重跑失败用例
  `TestRunFixtures|TestRunTickHeavyKeepsDesiredAbove18`：ok（21.614s），
  证实为环境红、非存量代码红。
- 真跑 `scripts/merge-gate.sh -C .` 两次（PATH 带 go，
  `MERGE_GATE_TIMEOUT=20m`，cache/tmp/modcache 指上述目录）：
  - 第一次（`GOPROXY=off` + 复用 tmp-capsfix 模块缓存）：
    `MERGE_GATE_CAPGUARD_RC=0 / MERGE_GATE_CAPGUARD_CLASS=PASS`；
    build/vet `CLASS=UNKNOWN`，因缓存缺 a2a-go/grpc 模块
    （`module lookup disabled by GOPROXY=off`，红包仅
    cmd/a2a-server、internal/a2aserver、test/a2a/cmd/golden），
    整体 `MERGE_GATE=UNKNOWN` exit 2。环境因，非本改引入
    （未触 a2a 代码）。
  - 第二次（放开 GOPROXY、模块下载入 tmp-capguard gopath）：
    `go build ./...` 在多 session 并行编译争抢 1.5 CPU 下 20m
    相超时（`BUILD_RC=124 CLASS=UNKNOWN`），vet/capguard 按设计
    skipped，整体 UNKNOWN exit 2。无任何代码 RED。
  - 结论：capguard 相已在真 gate 中跑出 PASS；全树 build/vet
    PASS 在本机当前负载下未证实（UNKNOWN≠PASS），合并 session
    在正常负载/完整模块缓存下复跑 gate 即可。受影响包单独验证：
    `go build ./internal/dash/... ./internal/capguard/...` OK、
    `go vet` 同范围 OK、`go test ./internal/capguard/... -count=1`
    ok（18.473s，负载下）。

## Allowlist（均在 `internal/capguard/capguard.go`，带理由+复审触发）

- flag：`cmd/bridge/relay.go` `-max-conns` 默认是
  `int(envInt64("BRIDGE_RELAY_MAX_CONNS", relay.DefaultMaxConns))`
  非字面表达式；注册表断言 `relay.DefaultMaxConns == 0`，烘焙默认
  仍为不限、只有显式 env 才上帽。复审：改字面 0 后删此条；
  DefaultMaxConns 变正数时注册表先红。
- 模板变量：`BRIDGE_MAX_OUTPUT=8388608`（executor.env.example /
  install-binary.sh）是单命令输出字节预算，非并发/容量上限，
  字节帽不在守卫范围。复审：若它开始门控会话/任务准入则纳入。
- 模板路径：`deploy/canary/pi-unicom-probe.json` `max_concurrent: 4`
  是单个具名执行端的显式 canary 值，非发给所有执行端的默认。
  复审：若该文件变成新执行端模板则删除豁免。
- 扫描范围外（构造上不扫）：`scripts/acceptance-*` fixture 故意钉
  小容量测准入路径，属显式配置非出厂默认。
- 不入注册表：超时/重试/字节/显示条数不扫；水位
  dynconc Baseline=13/Min=8、lanequeue Target/Min/Desired 不截断、
  不是帽；外部实测限额 dynconc SubqLimit=10/DS2Limit=2 非自设帽。
  若任一变为自设截断，须登记进注册表并清零。

## 残余风险

- AST 扫只认字面 flag 名：动态拼名注册的容量 flag 扫不到（现仓无此
  写法）；新注入点若用新命名（如 `-limit`）不在正则内，靠注册表
  登记 + review 兜底。正则扩名时注意防误伤超时/字节类。
- 模板扫只覆盖 `deploy/` 的 `*.example` 与 entrypoint/install 脚本；
  compose/systemd unit 等其它出厂配置若写死 `BRIDGE_MAX_*` 正数
  目前扫不到（本轮 grep 全 deploy 仅上述三处命中，均已处置）。
- dash 守卫只钉 devConc 一个输入；其它 UI 表单若新增容量默认，
  需在 capguard 增钉。
- capguard 测试约 7.5s（AST 全树 parse）；树继续长大时 merge-gate
  相时长线性增长，暂无压力。
- devConc=0 后 enroll 写 `max_concurrent:0`，下游语义（0=不限）由
  既有 executor/enroll 链路承担，本轮未做 UI 端到端入册实测；
  合并后建议真机 enroll 一台验 `max_concurrent=0` 落盘。

## 新问题

无（dynconc 首跑红为本机 /tmp 空间环境因，已复跑证实，见冒烟节；
不属代码新问题）。

CAPGUARD-NO-FINITE-CAPS-DONE
