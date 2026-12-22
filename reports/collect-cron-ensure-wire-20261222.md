# 7803 collect-dash cron --ensure 接线欠账

Marker: COLLECT-CRON-ENSURE-WIRE-DONE

- repo: bridge
- branch: fix/collect-cron-ensure-wire-20261222
- base: beta 5b00853fdad9（冻结待部署；本 lane 不合入 beta，也不部署）
- checkpoint commit: 7a55e840f4b1b4023fb9ff444c96982f9ace724f（本结算报告随后同支追加）

## Gate0（正面核对）

- `hostname` = `69e772100f62`，不是控制面 `hcss-ecs-47d5`。
- `/work` 存在；`/work/bridge` 是 git worktree（`git rev-parse --is-inside-work-tree` = true）。
- `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；`insteadOf` 已把 `https://github.com/` 与 `git@github.com:` 重写到 broker。
- `df -h /work`：108G 总量，107G 可用。
- 12 位 hex 主机名不作为沙箱证明；以上为可核对事实。

## 先失败夹具

改动前只改测试、未改脚本时：

```
$ python3 deploy/test_collect_dash_cron_install.py
FAIL: test_deploy_scripts_and_makefile_wire_collect_cron
AssertionError: 'deploy/collect-dash-cron/install.sh --ensure' not found in '#!/usr/bin/env bash ...'
Ran 11 tests
FAILED (failures=1)
RC=1
```

同一测试已覆盖 `--ensure` 语义（既有 7799 夹具）：缺失时新建；已一致时静默且不写（mtime 不变）；内容冲突时 rc=1 且 sha256 不变、不覆盖；`BRIDGE_COLLECT_DASH_CRON_DISABLED=1` 删除目标且第二次静默；`--enable` 也受禁用开关压制；`0/off` 会重新安装。

修复后：

```
$ python3 deploy/test_collect_dash_cron_install.py
............
Ran 11 tests in 0.470s
OK
RC=0
```

## 修改

- `deploy/docker/run-control-compose.sh:113`：`--enable` → `--ensure`；同时修正注释（旧注释错误宣称会覆盖并接管手装文件，`--ensure` 实际是冲突不覆盖）。
- `deploy/docker/run-control-docker.sh:134`：`--enable` → `--ensure`。
- `deploy/test_collect_dash_cron_install.py`：断言两个部署脚本使用 `--ensure` 且无 collect-dash `--enable` 残留；Makefile 入口断言为 `--ensure`。

## 其他 --enable 调用方逐处判定（不改）

- `deploy/collect-dash-cron/install.sh` 用法注释与 `enable` 分支：保留。`--enable` 是审计后的显式接管/覆盖路径；`--ensure` 是部署入口。
- `deploy/cron/bridge-collect-dash.cron` 注释：保留，说明显式 adopt/overwrite。
- `scripts/acceptance-collect-cron-solidify-20261220.sh`、`deploy/test_collect_dash_cron_install.py`：测试夹具，故意覆盖 enable 幂等/接管路径，保留。
- `scripts/acceptance-dash-collect-postdeploy-20261221.sh:83`：drift 提示重跑 `--enable`；这是人工审计后的显式接管提示，不是自动部署接线。运维应先看 diff（`--ensure` 遇冲突会拒绝），故不改脚本。
- `reports/*`：历史证据，不是可执行接线。
- `Makefile:58`：已是 `--ensure`。
- `deploy/docker/*`：修复后无 collect-dash `--enable` 残留（grep 无输出）。

## 登记面

- `docs/lifecycle-registry.md`：7799 已登记的行已核对：env 行（58）、`collect-dash-per-minute-cron`（84）、kill-switch `collect-dash-cron-disabled`（193）。本改动未改 `install.sh`，行号不漂移，无需更新。
- `BRIDGE_COLLECT_DASH_CRON_DISABLED`：不变（不新增、不改名、不改默认值）。
- 双写：`/etc/cron.d/bridge-collect-dash` 由安装器单文件管理；宿主机手装 crontab 同命令条目在部署后删除，owner=keeper。本沙箱无该 crontab/目标文件，未做删除。
- schema：无。

## 与在飞 7805/7806/7807 的冲突面

- 已查本仓文件与 `git ls-remote` 分支名：没有 7805/7806/7807 的文件清单或同名分支可映射（全环境搜索只命中本任务会话文本）。
- 因此重叠性 = UNKNOWN，不是 PASS。本 lane 只碰 `deploy/docker/run-control-compose.sh`、`deploy/docker/run-control-docker.sh`、`deploy/test_collect_dash_cron_install.py` 与本报告；无证据显示重叠，但不能正面证明不重叠。

## 冒烟（真跑安装器，确切命令 + rc 原文）

在临时目录 `--cron-dir/--log` 上真跑（不碰宿主 `/etc/cron.d`）：

```
$ bash deploy/collect-dash-cron/install.sh --ensure --dry-run --cron-dir $T/cron.d --log $T/state/collect-dash.cron.log
[dry-run] would create: $T/cron.d/bridge-collect-dash
rc=0

$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir $T/cron.d --log $T/state/collect-dash.cron.log   # pass1
已确保（新建）：$T/cron.d/bridge-collect-dash
* * * * * root /usr/bin/flock -n /tmp/bridge-collect-dash.lock /usr/bin/docker exec bridge-dash /usr/local/bin/bridge db collect-dash -once >> /home/collin/.local/state/bridge/collect-dash.cron.log 2>&1
日志：$T/state/collect-dash.cron.log
rc=0

$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir $T/cron.d --log $T/state/collect-dash.cron.log   # pass2（幂等）
rc=0

sha256 target = 8f5e1d3f6ea4238df2e2807b364e1da807fc8a39e54336b3d75a380bf77922a2
sha256 source = 8f5e1d3f6ea4238df2e2807b364e1da807fc8a39e54336b3d75a380bf77922a2

$ bash deploy/collect-dash-cron/install.sh --ensure --cron-dir $T/cron.d --log $T/state/collect-dash.cron.log   # 冲突
冲突：$T/cron.d/bridge-collect-dash 已存在且与仓库源不同；ensure 不覆盖。先审计 diff，再用 --enable 显式接管，或 --disable 后重跑。
rc=1
conflict_sha_unchanged=yes

$ BRIDGE_COLLECT_DASH_CRON_DISABLED=1 bash deploy/collect-dash-cron/install.sh --ensure --cron-dir $T/cron.d --log $T/state/collect-dash.cron.log
已禁用（BRIDGE_COLLECT_DASH_CRON_DISABLED）：已移除 $T/cron.d/bridge-collect-dash
rc=0
target_removed=yes

$ BRIDGE_COLLECT_DASH_CRON_DISABLED=1 bash deploy/collect-dash-cron/install.sh --ensure --cron-dir $T/cron.d --log $T/state/collect-dash.cron.log   # 第二次
rc=0
```

整树门：

```
$ go build ./...
go_build_rc=0
$ go vet ./...
go_vet_rc=0
$ bash -n deploy/docker/run-control-compose.sh
compose_syntax_rc=0
$ bash -n deploy/docker/run-control-docker.sh
docker_syntax_rc=0
$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=105 cap=42 dead-code=7 dual-write=13 kill-switch=21 shadow=14 workaround=8
registry_validate_rc=0
```

## 全流程

碰的资源：

- 仓库文件（3 个，见上）＋本报告：存在；已提交到本支。
- 远端本支：不存在 → 本次新建并推 checkpoint。
- beta `5b00853fdad9`：远端存在；只作基线，未合入、未部署。
- `/etc/cron.d/bridge-collect-dash`：本沙箱不存在 → 部署时由 `--ensure` 创建；若宿主已存在不同内容则冲突，须先审计再用 `--enable`。
- 宿主手装 crontab collect-dash 条目：本沙箱不存在 → 部署后由 keeper 删除（双写退出）。
- `docs/lifecycle-registry.md`：存在；已校验，未改。
- `BRIDGE_COLLECT_DASH_CRON_DISABLED`：保持不变。
- schema：无资源。

不存在的资源没有被当成已完成：部署与宿主 crontab 清理不在本 lane 执行，明确入 PLAN：

1. 部署 run-control 脚本到控制面，并确认 collect cron 走 `--ensure`。
2. 部署后删除手装 crontab 条目（owner=keeper）。
3. 补齐 7805/7806/7807 的文件清单，关闭冲突面 UNKNOWN。
4. 部署后核对 `/etc/cron.d/bridge-collect-dash` 与仓库源一致；冲突则审计后显式 `--enable`。

## 新问题

- 7805/7806/7807 文件集不可得，冲突面只能记 UNKNOWN（不等于 PASS）。
- 旧注释错误描述了 `--enable` 的覆盖行为；已随本次改为 `--ensure` 的真实语义。
- 无其他新问题。

## 自核

- checkpoint 已推：`git ls-remote origin refs/heads/fix/collect-cron-ensure-wire-20261222` = `7a55e840f4b1b4023fb9ff444c96982f9ace724f`。
- beta head = `5b00853fdad984a7f59050650d58a02a8170c3cb`；本支头 ≠ beta，独有提交 > 0。
- 本报告提交为同支最终结算提交；不合并 main/beta，不部署。
