NOALT-TTL-SPLIT-DONE

# 迁移/hibernate env 语义冲突：BRIDGE_SESSION_SUSPEND_TTL 双义拆分（D 路，2026-12-24）

## 问题

同一 `BRIDGE_SESSION_SUSPEND_TTL` 双义：
- 执行端（`cmd/bridge/serve.go:75,112`）：冻结 TTL，`0`=不冻结（宽限期到即销毁），env `off` 解析失败被忽略回默认 2h；
- acp-remote（旧 `cmd/acp-remote/noalt_suspend.go`）：no-alt park 上限，`0/off`=不限时 park。

运维设 `=0` 想关冻结，意外得到无限 park（挂起窗口 100 年锚点，见 `migrate.go` unlimitedSuspendWindow）。

## 改动（仅 2 文件）

1. `cmd/acp-remote/noalt_suspend.go`（唯一生产改动）
   - 新 env `BRIDGE_NOALT_SUSPEND_TTL` 最高优先级：正值=park 上限，`0/off`（含 false/no/disable/disabled）=不限 park，非法值不猜测、继续回退；
   - legacy `BRIDGE_SESSION_SUSPEND_TTL` 仅正值作 park 上限回退，`0/off/非法`一律回默认 2h，绝不再解释为不限；
   - 关闭 park 仍走既有 `BRIDGE_SESSION_NOALT_SUSPEND=0/off`（优先级最高，`suspendCap=total` 旧语义不变）；
   - 文件头与函数注释同步新语义，标注 NOALT-TTL-SPLIT。
2. `cmd/acp-remote/migrate_noalt_suspend_test.go`（`TestNoAltSuspendEnvMappingAndCapRegistry`）
   - 删除旧断言「legacy=0 表示不限」；新增：legacy `0`→2h、legacy `off`→2h、新 env `30m` 覆盖 legacy `2h`、新 env `off`→0 不限、新 env `0`→0 不限；测试开头清空 `BRIDGE_NOALT_SUSPEND_TTL` 防环境污染。

未改：`cmd/bridge/serve.go` 执行端冻结语义、`migrate.go` suspendCap 消费端（0=不限、disabled→total 均不变）。

## Fail-first 红证据

先加断言、未改生产代码跑（rc=1）：

```
=== RUN   TestNoAltSuspendEnvMappingAndCapRegistry
    migrate_noalt_suspend_test.go:385: legacy SUSPEND_TTL=0 不得表示不限 park，应回默认 2h，得到 0s
    migrate_noalt_suspend_test.go:389: legacy SUSPEND_TTL=off 不得表示不限 park，应回默认 2h，得到 0s
    migrate_noalt_suspend_test.go:394: BRIDGE_NOALT_SUSPEND_TTL=30m 应覆盖 legacy=2h，得到 2h0m0s
    migrate_noalt_suspend_test.go:398: BRIDGE_NOALT_SUSPEND_TTL=off 应表示不限 park（0），得到 2h0m0s
    migrate_noalt_suspend_test.go:402: BRIDGE_NOALT_SUSPEND_TTL=0 应表示不限 park（0），得到 2h0m0s
--- FAIL: TestNoAltSuspendEnvMappingAndCapRegistry (0.04s)
FAIL github.com/stickland1101/bridge/cmd/acp-remote 0.924s
```

（注：首跑因 /tmp tmpfs 512M 满 `no space left on device` 编译失败，改 GOTMPDIR/TMPDIR 指向本目录 gotmp/ 后重跑得上红；非代码问题。）

## 绿证据

环境：go1.27.5（`~/workspace/tmp-capsfix/go/bin/go`，本机 PATH 无 go），
`GOCACHE/GOPATH/GOTMPDIR` 在 `~/workspace/tmp-spawn11-d/`，`GOMODCACHE` 复用 tmp-capsfix、`GOPROXY=off GOFLAGS=-p=2`。

```
go vet ./cmd/acp-remote/        # vet_rc=0
go test ./cmd/acp-remote/ -run 'NoAltSuspend|MigCool|CredDeployHold|SmokeNoAltTTLMatrix' -count=1 -v
# test_rc=0，25 个 --- PASS（含 NoAltSuspend×4、MigCool×20、冒烟×1），
# ok github.com/stickland1101/bridge/cmd/acp-remote 35.588s
# CredDeployHold 在此副本无匹配测试（grep 0 命中），未实际覆盖，勿报已验。
gofmt -l 两改动文件              # 无输出，rc=0
```

## 冒烟：env 矩阵打印 suspend_cap（临时测试跑完已删，日志留存 green.log）

经 `migrationConfigFromEnv()` 真读（total 默认 10m）：

```
SMOKE legacy0_want_2h                legacy="0"  noalt=""    disable="1"   suspend_cap=2h0m0s
SMOKE legacy_off_want_2h             legacy="off" noalt=""   disable="1"   suspend_cap=2h0m0s
SMOKE legacy3h_want_3h               legacy="3h" noalt=""    disable="1"   suspend_cap=3h0m0s
SMOKE noalt30m_over_legacy2h_want_30m legacy="2h" noalt="30m" disable="1" suspend_cap=30m0s
SMOKE noalt_off_want_0_unlimited     legacy="2h" noalt="off" disable="1"   suspend_cap=0s
SMOKE noalt0_want_0_unlimited        legacy=""   noalt="0"   disable="1"   suspend_cap=0s
SMOKE disabled_want_total            legacy="3h" noalt="off" disable="off" suspend_cap=10m0s (=total)
SMOKE none_want_2h                  legacy=""   noalt=""    disable="1"   suspend_cap=2h0m0s
```

三档齐：默认/legacy 回退 2h、新 env 正值覆盖、无限仅新 env 显式；关闭开关仍压过一切。

## 风险 / 合并前必查（交主会话）

- **现网若靠 legacy `BRIDGE_SESSION_SUSPEND_TTL=0/off` 获得无限 park，合并部署后会变成 2h 上限**（行为收紧，park 到期走 structured blocked，不丢会话但不再无限等）。合并前须 grep 部署 env（控制面/租约 env、compose、systemd unit）确认该变量实际取值；若确需无限 park，改设 `BRIDGE_NOALT_SUSPEND_TTL=off` 后再部署。本路未 SSH、未查现网，UNKNOWN。
- legacy 正值（如 3h）行为不变；执行端冻结语义未动，`=0` 关冻结不再副作用无限 park——正是本修目的。
- 新 env 非法值（如 `abc`）回退 legacy 正值/默认，不报错；与既有 env 容错风格一致。
- 其它测试仍设 legacy 正值/空值（2h/5m/""），不受影响；全仓 grep 无第二处读 legacy 作 park 上限（`migrate.go:80` 注释仍写「仅由 BRIDGE_SESSION_SUSPEND_TTL 配置」，合并时建议顺手更新该注释，本路按「只改 noalt_suspend.go」未动）。

## 回滚

单文件 revert `cmd/acp-remote/noalt_suspend.go`（测试文件同步 revert 否则红）；无 schema/数据迁移，env 新变量不设即旧正值行为。
