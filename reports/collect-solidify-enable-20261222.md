# collect 固化启用（systemd user timer 优先 + cron 回退 + 去重迁移）

Marker: `COLLECT-SOLIDIFY-ENABLE-DONE`

- repo: `bridge`
- branch: `fix/collect-solidify-enable-20261222`
- base: `origin/main @ 29099487`（`beta @ da744932` 是其祖先；本支只推自己，未合 beta/main，未部署）
- code: `ffa5ba6a` checkpoint（systemd/cron/迁移实现 + 失败夹具）
- docs/registration: `dbcdf4fd`
- settlement: 本报告提交（见 `git log`）

结论：生产 enable 接线已补成单一入口 `deploy/collect-dash-cron/deploy-ensure.sh`：
systemd user timer 优先，用户管理器不可用才安装仓内 `/etc/cron.d` cron 文件；
安装/激活/校验失败一律非零（部署脚本 `set -e` 直接停）。手装 crontab 只做
告警，显式 `--adopt-crontab` 才在备份后删除同命令行。freshness 继续用 DB 里
已有的 `source_observations`（dash 读）与 `pool_watermark`（keeper 读），
`verify-collect-cron-freshness.py` 现在同时校验两者。未新增 schema。

## Gate0（正面核对）

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname 不是控制面 `hcss-ecs-47d5` | `9ab6c235d2ed`（12 位 hex 本身不单独证明沙箱） | PASS |
| `/work` 存在且目标仓是 git 仓 | `/work` 存在；`/work/collect-solidify-enable-20261222` 为 git worktree（`git rev-parse --is-inside-work-tree` = `true`） | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；`url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` 覆盖 `https://github.com/` 与 `git@github.com:` | PASS |
| df 充足 | `overlay 108G 3.3G 105G 4% /` | PASS |
| 凭据 | 未读取/输出/复制任何凭据值；git 凭据由 broker helper 提供 | PASS |

## 三支载荷在 beta/main 哪头

| 载荷 | 提交 | 在 beta `da744932` | 在 main `29099487` |
|---|---|---|---|
| 7799 collect-dash-cron-solidify | `0f65e094` + `516ad1ca` | YES | YES |
| 7808 collect-cron-ensure-wire | `516ad1ca` | YES | YES |
| 7814 collect-install-fail-loud | `f5205c0b` + 结算 `aa629fd9` | YES | YES |
| 7841 beta 批合并 | `a473cb8b` | YES | YES |

`git merge-base --is-ancestor <commit> da744932/29099487` 全部 rc=0。三支都已结算，
本支不重复它们的安装器语义。

## run-control --enable 欠账原文（基线）

`git show origin/main:deploy/docker/run-control-compose.sh`：

```text
# collect-dash 由 /etc/cron.d 单文件管理；--ensure 对已一致目标静默、缺失时新建、
# 内容不同则报冲突且不覆盖（先审计 diff，再用 --enable 显式接管）。
log "=== 2b. collect-dash cron（幂等安装）==="
$SUDO bash deploy/collect-dash-cron/install.sh --ensure --log "$STATE/collect-dash.cron.log"
...
log "=== 4b. collect-dash cron + dash DB 只读检查 ==="
if $SUDO bash deploy/collect-dash-cron/install.sh --check; then
  log "  collect-dash cron + dash DB read OK"
else
  log "  WARN: collect-dash check 失败（不阻断部署；首次部署 DB 可能尚未建立）"
fi
```

欠账：只有 cron 文件，没有 systemd user timer；没有“定时器真的 active”的证明；
4b 检查失败只 WARN；手装 crontab 与受管 cron 可能双跑，没有去重迁移步骤。

## 先失败夹具（改动前只加测试）

```text
$ python3 deploy/test_collect_dash_cron_install.py
FAILED (failures=7)
```

失败项：`test_deploy_scripts_and_makefile_wire_collect_cron`、
`test_systemd_ensure_twice_installs_one_timer_and_no_duplicate`、
`test_systemd_activation_failure_is_loud`、
`test_systemd_check_fails_when_timer_is_not_active`、
`test_systemd_check_rejects_cron_dual_scheduler`、
`test_adopt_crontab_requires_installed_target_and_keeps_unrelated`、
`test_deploy_ensure_prefers_systemd_then_falls_back_to_cron`。

修复后：

```text
$ python3 deploy/test_collect_dash_cron_install.py
...................
Ran 19 tests
OK
RC=0
```

## 改动

| 文件 | 内容 |
|---|---|
| `deploy/systemd/bridge-collect-dash.service` | 与 cron 同一 collect 命令的 oneshot unit |
| `deploy/systemd/bridge-collect-dash.timer` | 每 60s，`Unit=bridge-collect-dash.service` |
| `deploy/collect-dash-cron/install.sh` | `--systemd-dir` 模式（ensure/enable/check/status/disable）、激活失败即非零、双调度拒绝、`--adopt-crontab` 备份后只删同命令行、`check_dash_db` 复用 |
| `deploy/collect-dash-cron/deploy-ensure.sh` | 单一部署入口：user timer 优先，仅管理器不可用时回退 cron；timer 证明 active 后才移除旧 cron；手装 crontab 只告警 |
| `deploy/docker/run-control-compose.sh` / `run-control-docker.sh` | 改调 `deploy-ensure.sh`；4b 结构检查失败即部署失败，DB freshness 单独告警（首次部署可无 DB） |
| `deploy/test_collect_dash_cron_install.py` | 19 项回归，含 systemd 幂等/激活失败/双调度、adopt 备份与保留无关行、部署入口优先级/回退 |
| `scripts/verify-collect-cron-freshness.py` | 增加 keeper 侧 `pool_watermark` freshness，和 dash 侧 `source_observations` 一起作为通过条件 |
| `Makefile` | `collect-cron-ensure` / `collect-cron-systemd` / `collect-cron-adopt` |
| `docs/collect-dash-cron.md`、`docs/lifecycle-registry.md` | 迁移顺序与登记面 |

## 登记面清单（逐项）

- **schema**：无新表、无 migration、无版本变更。复用 `source_observations`
  （dash 读，`internal/dash/db_read_shadow.go`）与 `pool_watermark`
  （keeper 读，`internal/keepersnap/keepersnap.go:collectSupply`）。因此不需要
  7849/7828 的 `internal/dash` 读侧改动。
- **registry**：更新 3 行（env `BRIDGE_COLLECT_DASH_CRON_DISABLED`、
  workaround `collect-dash-per-minute-cron`、kill-switch
  `collect-dash-cron-disabled`）。`python3 scripts/validate-lifecycle-registry.py`
  → `GREEN registry=docs/lifecycle-registry.md rows=105 cap=42 dead-code=7 dual-write=13 kill-switch=21 shadow=14 workaround=8`，rc=0。
- **env**：未新增变量。只有既有 `BRIDGE_COLLECT_DASH_CRON_DISABLED`
  （1/true/yes/on 关闭；0/false/no/off/unset 保持开启），cron/unit 文件本身不读 env，
  由安装器在部署时应用。
- **双写**：受管 timer 与受管 cron 文件同时存在时 `--check` 失败
  （`双调度`）；手装 crontab 与受管调度同时存在时 ensure 告警、check 失败，
  `--adopt-crontab` 是唯一删除路径（先备份，且只删 active collect-dash 行）。
- **冲突面**：见下节；本支不改 `internal/dash`、`internal/client`、`internal/bridgedb`。

## 冲突面（7849 / 7828）

任务书只给编号，精确编号到分支的映射按分支名/报告标题推断，**映射本身 UNKNOWN**：

| 在飞分支 | 头 | 是否已入 main | 改动文件 |
|---|---|---|---|
| `fix/dash-readside-registry-empty-20261222`（对应 7849 的推断） | `1198d426` | 否（in flight） | `internal/client/*`、`internal/dash/*`、报告 |
| `fix/dash-collect-incomplete-20261222`（对应 7828 的推断） | `5784f49d` | 否（in flight） | `internal/dash/*`、报告 |

本支只碰 `deploy/`、`docs/`、`Makefile`、`scripts/verify-collect-cron-freshness.py`、
`reports/`，与上述文件集无重叠。两支都还在飞，不是“已结算”；不能把无重叠当作
它们已验收。

## freshness 指标入 DB（dash/keeper）

没有造新指标表：一次真实 collect 已经在同一个事务里写
`source_observations`（components/leases/sessions/events，dash 读）并在同轮写
`pool_watermark`（supply，keeper 读）。本支把后者加入只读校验器的通过条件，
使“调度文件在”不再等于“采集在跑”：

```text
$ python3 scripts/verify-collect-cron-freshness.py --db $DB \
    --cron-file $T/cron.d/bridge-collect-dash --max-age 3600 --json
verify_rc=0
"supply": {"age_s": 0.961, "observed_at_ms": 1797924795374, "rows": 8,
           "status": "ok", "table": "pool_watermark"}
"ok": true
```

## 冒烟（隔离环境，真跑；确切命令 + rc 原文）

临时目录、真编译 `bridge`、真 SQLite；不碰宿主 `/etc/cron.d`/crontab：

```text
$ go build -o $T/bridge ./cmd/bridge
build_rc=0

$ $T/bridge db collect-dash -once -json -db $T/bridge.db \
    -backends $T/fixture/backends.json -leases $T/fixture/leases.json \
    -colab-lease $T/fixture/colab-lease.json \
    -kaggle-lease $T/fixture/kaggle-lease.json \
    -modelscope-lease $T/fixture/modelscope-lease.json \
    -modelscope-ai-lease $T/fixture/modelscope-ai-lease.json \
    -sessions $T/fixture/sessions.jsonl
collect_rc=0
{"ok":true,...,"leases":{"present":true,"rows":5,...}}
after1 backends=0 leases=5 sessions=0 events=0 source_observations=4 pool_watermark=4

# 第二次用多一个 colab lease 的 fixture（真实行增长）
$ ... -colab-lease $T/fixture/colab-lease-extra.json ...
collect_rc=0
{"ok":true,...,"leases":{"present":true,"rows":6,...}}
after2 backends=0 leases=6 sessions=0 events=0 source_observations=4 pool_watermark=8
observed: {'components': 0, 'leases': 6, 'sessions': 0, 'events': 0}
pool_watermark_max_observed_at_ms: 1797923578047

$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir $T/cron.d \
    --log $T/state/collect-dash.cron.log --crontab-check
已确保（新建）：$T/cron.d/bridge-collect-dash
* * * * * root /usr/bin/flock -n /tmp/bridge-collect-dash.lock /usr/bin/docker exec bridge-dash /usr/local/bin/bridge db collect-dash -once >> /home/collin/.local/state/bridge/collect-dash.cron.log 2>&1
ensure1_rc=0

$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir $T/cron.d \
    --log $T/state/collect-dash.cron.log --crontab-check
ensure2_rc=0          # 静默、单文件不重写
cron_files=1 schedule_lines=1

$ bash deploy/collect-dash-cron/install.sh --ensure --systemd-dir $T/systemd/user \
    --no-activate --log $T/state/collect-dash.cron.log
已确保（unit 已写入）：$T/systemd/user
sd1_rc=0
$ ... 同一命令第二遍
sd2_rc=0              # 静默
systemd_files=bridge-collect-dash.service bridge-collect-dash.timer
```

（沙箱没有可用的 user systemd 管理器，所以 systemd 冒烟用 `--no-activate`；
激活失败/成功路径由 fake `systemctl` 夹具覆盖。）

## 整树门

```text
$ go build ./...
BUILD_RC=0
$ go vet ./...
VET_RC=0
$ bash -n deploy/collect-dash-cron/{install,deploy-ensure}.sh \
    deploy/docker/run-control-{compose,docker}.sh
BASH_SYNTAX_RC=0
$ python3 -m py_compile scripts/verify-collect-cron-freshness.py \
    deploy/test_collect_dash_cron_install.py
PY_COMPILE_RC=0
$ python3 deploy/test_collect_dash_cron_install.py
Ran 19 tests ... OK
$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=105 cap=42 dead-code=7 dual-write=13 kill-switch=21 shadow=14 workaround=8
VALIDATOR_RC=0
$ bash scripts/acceptance-collect-cron-solidify-20261220.sh
ALL PASS
ACCEPTANCE_RC=0
```

`go test ./internal/dash` 有既有失败 `TestTwoPassiveDashboardsLeaveStateUntouched`
（30s 被动面板测试，relay 源被判定 stale）。在干净 `origin/main` 的临时
worktree 上同一测试同样失败（`BASE_RC=1`），与本支改动无关；根因 UNKNOWN，
未在本 lane 修。`./internal/keepersnap`、`./cmd/bridge` 通过。

## Enable 步骤（入结算；本 lane 未执行）

生产上按顺序执行，任一步失败即停，不得静默继续：

```bash
# 1. 安装并激活：systemd user timer 优先；无用户管理器才装 cron。
bash deploy/collect-dash-cron/deploy-ensure.sh

# 2. 先证新：调度结构 + DB freshness（source_observations + pool_watermark）。
bash deploy/collect-dash-cron/deploy-ensure.sh --check

# 3. 只有 2 通过后，才迁移手装 crontab（自动备份，只删同命令行）。
bash deploy/collect-dash-cron/install.sh --adopt-crontab
```

回滚：`install.sh --disable --systemd-dir ~/.config/systemd/user` 后
`systemctl --user daemon-reload`；cron 用 `install.sh --disable`；手装 crontab
用第 3 步打印的备份恢复。

## 全流程节

**碰的资源**：本 lane 分支与 worktree `/work/collect-solidify-enable-20261222`；
远端分支 `origin/fix/collect-solidify-enable-20261222`；`deploy/collect-dash-cron/*`、
`deploy/systemd/bridge-collect-dash.*`、`deploy/docker/run-control-*.sh`、
`deploy/test_collect_dash_cron_install.py`、`scripts/verify-collect-cron-freshness.py`、
`Makefile`、`docs/collect-dash-cron.md`、`docs/lifecycle-registry.md`、本报告。
**未碰**：生产 `/etc/cron.d`、生产 crontab、compose 运行栈、beta/main。

**不存在怎么办**：worktree 在会话迁移恢复中两次从磁盘消失；每次都从已推送的
checkpoint `ffa5ba6a` 重新建 worktree 再继续，未从头重做。若 `/work` 或目标仓
不存在，本应按任务书 BLOCKED（本次 Gate0 通过，未触发）。生产调度状态在沙箱里
不可见，标 UNKNOWN，不当作 PASS。

**欠账入 PLAN**：
1. 在生产控制面执行上面的 enable 三步并留 rc 原文；
2. timer active + freshness 通过后删除手装 crontab（keeper owner）；
3. 本支并入 beta/main 的批量合并（本 lane 不做）；
4. 部署与生产 compose 验证（本 lane 不做）；
5. 既有 `internal/dash` 测试失败另行定位。

## 新问题

1. **会话迁移丢 worktree**：两次网关错误后磁盘上的工作树消失；靠已推送
   checkpoint 恢复。不是代码问题，但说明未推送内容会丢，checkpoint 必须及时推。
2. **既有 dash 测试失败**：`TestTwoPassiveDashboardsLeaveStateUntouched` 在干净
   `origin/main` 也失败；与本支无关，根因 UNKNOWN，未修。
3. **生产现状 UNKNOWN**：本沙箱没有 `/etc/cron.d`/crontab 视图，无法核实 14:31
   手装 cron 是否仍在跑；只能确认仓内接线已 fail-loud 且可迁移。
