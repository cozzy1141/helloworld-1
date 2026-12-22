# COLAB-KAGGLE-AUTOSTART-VERIFY-20261222：beta/main 自启修复核验 + 冷启真冒烟

- 分支：`fix/colab-kaggle-autostart-verify-20261222`
- 基线：`origin/main = b553320`（merge PR #17 from beta），`origin/beta = d6f88f8`
- 标志：`COLAB-KAGGLE-AUTOSTART-VERIFY-DONE`
- 结论：**当前 beta 与 main 都已含 Kaggle 控制器自启修复**（同一棵树，无缺项）；本支**纯报告**，不改运行时代码、不合 main、不部署、只推本支。
- 范围：祖先/头证据、登记面逐项核、冲突面与 7834 shaping、双写/schema、容器冷启与进程重启真冒烟。

## 0. Gate0 正面核

| 条件 | 实测 | 结论 |
| --- | --- | --- |
| 主机名不是控制面 `hcss-ecs-47d5` | `hostname` → `9e9df5eaa5ca`；`workspace_info.control_host=hcss-ecs-47d5`，`remote_root=/work/colab-lab` | 通过（不是控制面孔） |
| `/work` 存在且目标仓为 git 仓 | `/work` 存在；`/work/colab-lab` 为 git worktree | 通过 |
| remote 经 `insteadOf` 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；全局 `insteadOf` 覆盖 `https://github.com/`、`git@github.com:`、`cnb.cool` | 通过 |
| `df` 充足 | `df -h /work` → overlay `108G`，`107G avail`（2%） | 通过 |
| checkout | 隔离 worktree：`git worktree add -b fix/colab-kaggle-autostart-verify-20261222 /work/colab-lab-ka-verify-20261222 origin/main`，`RC=0` | 通过 |

- 未匿名直连 `github.com` 私仓；未读取/回显/提交任何凭据；未使用 `--no-filter`/`--unshallow`/`--find-object`/批量 blob 比对。
- 会话临时目录：`/tmp/lane-ka-*`（冒烟进程与 `/app` 临时符号链接均在 `trap` 中清理，检查无残留）。

## 1. beta / main 是否已含自启修复（头与祖先证据）

远端头（`git ls-remote origin refs/heads/main refs/heads/beta`）：

```
d6f88f8ef63c7cc921dcaa2fe63f6af290274d67	refs/heads/beta
b5533208f8d407ac266155ce8aafab73e4428897	refs/heads/main
```

- `main` 头 `b553320` 是 merge commit；原始 commit 对象的两个父提交为：
  - `9af86124c9705bd07076aa38851394d3dedfccd3`
  - `d6f88f8ef63c7cc921dcaa2fe63f6af290274d67`（即 `origin/beta` 头）
- `git diff --stat origin/main origin/beta` 输出为空、`RC=0`；两 ref 的 tree 都是 `cc9f334993b8639878134f60d25ff30d33825015`，即 **main 与 beta 内容一致**。
- beta 历史（已 fetch 后核对）包含以下自启/续修提交（`git merge-base --is-ancestor <c> origin/beta` 均为 `YES`）：
  - `d4248bc` `fix(kaggle): autostart lease controller with stale alert and backoff`（`harness/kaggle_autostart.py` 初版、`harness/keepalive.sh` 接线、`harness/__main__.py` 注册、`tests/test_kaggle_autostart.py`、`docs/DEPLOY.md`）
  - `65cfcf5` `fix(kaggle): pass lease/state paths to controller and unblock 0->1 bring-up`
  - `b8ff14e` `fix(kaggle): keep successor push backoff during 0->1 cold start`
  - `c3bafba` `fix(kaggle): let 0->1 through shaping and log every round decision`
  - `dca0d5a` `fix(kaggle): count successor push failures toward attempts/backoff`
  - `ea42bfb` `docs(reports): kaggle verify7 ...`

`origin/main` 与 `origin/beta` 关键 blob 完全相同（`git rev-parse <ref>:<path>`）：

| 文件 | main blob | beta blob |
| --- | --- | --- |
| `docker/entrypoint.sh` | `b81d8bfb672f00637dba81911d4aa31ea7a096ab` | 同左 |
| `harness/kaggle_autostart.py` | `f9d55c2c097086b59b5f48ed6a8a34573713a357` | 同左 |
| `harness/keepalive.sh` | `70503d08d54bbd5f96ee38c79e5347e9dc4d3461` | 同左 |
| `tests/test_kaggle_autostart.py` | `c8d6518ccc219b9d8d2ae2eae895d6e3e647bef4` | 同左 |
| `docs/DEPLOY.md` | `8dcc1339a9d6ddc42463a42f5b9a9893498f497a` | 同左 |
| `Dockerfile` | `8f8fad30d14ae71d7d27b4f477755b82213f6cb5` | 同左 |
| `harness/__main__.py` | `825fe073f800473d5c56d0181d92cbac304fdb7d` | 同左 |

> 说明：本地共享 clone 为 shallow，未使用 `--unshallow`；main 祖先链用 merge commit 原始 parent 对象、beta 祖先核对和全树/blob 相等共同证明。

代码落点：

- 容器入口：`docker/entrypoint.sh:15-35` 读 `COLAB_LAB_KAGGLE_AUTOSTART` / `KAGGLE_LEASE_FILE` / `COLAB_LAB_STATE` / `KAGGLE_AUTOSTART_INTERVAL_S`，在 `admin` 且需要时 `nohup python3 -m harness kaggle-autostart --loop ...`；`Dockerfile:95,99-100,112-113` 打包 `harness/`、`kaggle/`、entrypoint 并作为 `ENTRYPOINT`。
- 统一入口登记：`harness/__main__.py:38` `"kaggle-autostart": "kaggle_autostart"`。
- 看门狗：`harness/kaggle_autostart.py:164-186` 生成控制器命令并透传 `--lease-file`/`--state-dir`/`--accounts-file`；`:512-530,656-676` flock 单实例锁，loop 常驻；缺失/陈旧 >15min 告警拉起/回收、60/120/300/600/900s 退避、不关闭错峰。
- 遗留 cron 兼容：`harness/keepalive.sh:205-218` 调同一脚本并带 `9>&-`。

结论：**无需补代码**；“缺则最小补齐”分支不触发。

## 2. 真冒烟（纯报告分支未改运行时代码，但按要求真跑）

### 2.1 容器 entrypoint 冷启（真实入口 + 真 loop + 真控制器子进程）

准备（隔离 HOME/state/lease/accounts；accounts 仅 disabled 账号，避免触网/推 kernel；临时起诉 `admin --help` 让 entrypoint 走完 `exec`，`/app` 临时指向隔离 worktree）：

```
REPO=/work/colab-lab-ka-verify-20261222
T=/tmp/lane-ka-entry-4761
# temp stale kaggle-lease.json + disabled accounts.json，ln -s "$REPO" /app
HOME="$T" COLAB_LAB_STATE="$T/state" KAGGLE_LEASE_FILE="$T/kaggle-lease.json" \
  KAGGLE_ACCOUNTS_FILE="$T/accounts.json" COLAB_LAB_KAGGLE_AUTOSTART=auto \
  timeout 30 bash "$REPO/docker/entrypoint.sh" admin --help
```

结果原文（`ENTRY_RC=0`）：

```
ENTRY_RC=0
PID=4771 CMD=python3 -m harness kaggle-autostart --loop --root /app --lease-file /tmp/lane-ka-entry-4761/kaggle-lease.json --state-dir /tmp/lane-ka-entry-4761/state --log /tmp/lane-ka-entry-4761/state/logs/kaggle-controller.log --interval 60
PID=4772 CMD=/usr/bin/python3 -u -m harness kaggle-lease --config /tmp/lane-ka-entry-4761/accounts.json --lease-file /tmp/lane-ka-entry-4761/kaggle-lease.json --state-dir /tmp/lane-ka-entry-4761/state run --interval 60
--- autostart state ---
{"last_action": "launched", "last_alert_at": 1797918742.1082597, "last_alert_kind": "controller_missing,lease_stale", "last_launch_at": 1797918742.1082597, "last_pid": 4772, "launch_streak": 1, "version": 1}
--- autostart out ---
[kaggle-autostart 2026-12-22T05:52:22Z] ALERT controller_missing,lease_stale action=launched controller_pids=none lease=stale lease_age_s=220081942 threshold_s=900 streak=1 child_pid=4772
[kaggle-autostart] action=launched child_pid=4772 lease_reason=stale streak=1
--- lease file ---
-rw------- 1 root root 59 Dec 22 05:52 /tmp/lane-ka-entry-4761/kaggle-lease.json
{"version": 1, "updated": 1797918742, "leases": []}
```

证明：容器冷启路径真的拉起了唯一 autostart loop，loop 真拉起了控制器子进程，控制器写回 lease 文件且权限 0600；日志无 token。

### 2.2 控制器被 kill 后真自动重启

命令（隔离目录，`--backoff 1 --interval 1` 仅用于压缩冒烟等待；生产默认不变）：

```
cd /work/colab-lab-ka-verify-20261222
python3 -m harness kaggle-autostart --loop --interval 1 --backoff 1 \
  --root /work/colab-lab-ka-verify-20261222 \
  --lease-file "$T/kaggle-lease.json" --state-dir "$T/state" \
  --accounts-file "$T/accounts.json" \
  --log "$T/state/logs/kaggle-controller.log" >"$T/auto.out" 2>"$T/auto.err" &
# 等首个控制器 PID，kill -TERM 后再等新 PID
```

结果原文：

```
LOOP_PID=4830 PID1=4857 PID2=4885
CMD1=/usr/bin/python3 -u -m harness kaggle-lease --config /tmp/lane-ka-restart-4824/accounts.json --lease-file /tmp/lane-ka-restart-4824/kaggle-lease.json --state-dir /tmp/lane-ka-restart-4824/state run --interval 1
CMD2=/usr/bin/python3 -u -m harness kaggle-lease --config /tmp/lane-ka-restart-4824/accounts.json --lease-file /tmp/lane-ka-restart-4824/kaggle-lease.json --state-dir /tmp/lane-ka-restart-4824/state run --interval 1
--- state ---
{"last_action": "launched", "last_alert_at": 1797918752.4051127, "last_alert_kind": "controller_missing,lease_stale", "last_launch_at": 1797918753.4107099, "last_pid": 4885, "launch_streak": 2, "version": 1}
--- stderr ---
[kaggle-autostart 2026-12-22T05:52:32Z] ALERT controller_missing,lease_stale action=launched controller_pids=none lease=stale lease_age_s=220081952 threshold_s=900 streak=1 child_pid=4857
[kaggle-autostart] action=launched child_pid=4857 lease_reason=stale streak=1
[kaggle-autostart] action=launched child_pid=4885 lease_reason=stale streak=2
RESTART_OK=true
```

### 2.3 现有 verify7 真 CLI 入口复跑（复用现成模块，未复制）

```
cd /work/colab-lab-ka-verify-20261222
TMPDIR=/tmp/lane-ka-verify-20261222 timeout 300 python3 reports/kaggle-verify7-20261221.py
```

结果原文（`RC=0`）：

```
KAGGLE_VERIFY7 cli_round_rc=0 cold_start_started=1 push_fail_attempts=1 backoff_s=30 same_tick_pushes=1 window_pushes=0 autostart_action=launched lease_arg_passed=True state_arg_passed=True child_reaped=True
SMOKE RC=0
```

### 2.4 回归测试与语法

| 命令 | 结果 |
| --- | --- |
| `TMPDIR=/tmp/lane-ka-verify-20261222 timeout 240 python3 -m pytest -q -p no:cacheprovider tests/test_kaggle_autostart.py` | `17 passed in 0.25s`，`RC=0` |
| `TMPDIR=/tmp/lane-ka-verify-20261222 timeout 120 python3 -m pytest -q -p no:cacheprovider tests/test_kaggle_shaping_conflict_20261218.py::test_shaping_param_contract tests/test_kaggle_shaping_conflict_20261218.py::test_lead_reserved_does_not_require_slot_before_lead_window` | `2 passed in 1.22s`，`RC=0` |
| `bash -n docker/entrypoint.sh` / `bash -n harness/keepalive.sh` | `entrypoint_syntax_rc=0` / `keepalive_syntax_rc=0` |
| entrypoint `COLAB_LAB_KAGGLE_AUTOSTART=0` 冷启（同隔离环境） | `ENTRY_OFF_RC=0 AUTOSTART_PROCS=0`（显式关闭生效） |

## 3. 登记面清单（逐项）

| 面 | 核验结果 | 证据/理由 |
| --- | --- | --- |
| **registry** | 已登记，无缺口 | `harness/__main__.py:38` 注册 `kaggle-autostart`；`Dockerfile:100,112` 安装 entrypoint 并 `ENTRYPOINT`；`docs/DEPLOY.md:203-251` 部署/演练清单；`tests/test_kaggle_autostart.py::test_entrypoint_wires_container_kaggle_autostart_loop`、`test_keepalive_wires_kaggle_autostart_guard` 钉住接线。仓内无额外中央服务注册表。 |
| **env** | 无新增/漂移；逐项核过 | `COLAB_LAB_KAGGLE_AUTOSTART`（默认 `auto`；`1/0` 强制开关，`docker/entrypoint.sh:15-24`）；`KAGGLE_LEASE_FILE`（默认 `~/.config/bridge/kaggle-lease.json`）；`COLAB_LAB_STATE`（默认 `~/.local/state/colab-lab`）；`KAGGLE_AUTOSTART_INTERVAL_S`（默认 60）；`KAGGLE_ACCOUNTS_FILE` 可选透传（`harness/kaggle_autostart.py:603`）。隔离冒烟实测 `auto` 启动、`0` 不启动；无 `.env` 文件在仓内被改，未落任何凭据。 |
| **systemd** | 无 systemd unit（不需要新增） | 仓内 `find` 无 Kaggle 控制器 `.service`/`.timer`；当前执行环境 `/etc/systemd/system` 下无 `*kaggle*` unit；`crontab` 命令不存在，当前无 `kaggle-autostart`/`kaggle-lease` 进程。生产自启是容器 entrypoint（Docker `ENTRYPOINT`/`CMD` 已由 `Dockerfile:112-113` 注册），宿主机 cron → `keepalive.sh` 仅遗留兼容路径；故系统级 systemd 登记面**无**。 |
| **双写** | **无** | 唯一状态/租约写入者由 `harness/kaggle_autostart.py:512-530,659-676` 的 `kaggle-autostart.lock` flock 串行化；容器 loop 与遗留 cron 即使并存也只一个真正执行。控制器命令只传一组 `--lease-file`/`--state-dir`（`:179-185`），不双写；keepalive 显式 `9>&-` 防 fd 继承（`harness/keepalive.sh:210-217`）。真冒烟观测到恰好 1 个 loop + 1 个控制器（PID 4771/4772）。 |
| **冲突面** | 无冲突（7834 shaping 核验） | 仓内与远端 heads 未命中字面 `7834`/`5838`；按 shaping 实际代码面核对：本支纯报告不改任何 shaping 文件，main/beta 的 shaping 相关文件无差异；`tests/test_kaggle_shaping_conflict_20261218.py` 两条契约测试 `2 passed`；`tests/test_kaggle_autostart.py::test_stagger_defaults_not_regressed_for_single_account_five_slots` 通过（4h 硬底/冷启不批量），`test_entrypoint_wires_container_kaggle_autostart_loop` 断言 entrypoint 不含 `KAGGLE_STAGGER`/`KAGGLE_PUSH`。`7834` 若为控制面 PLAN 编号，仓内不可定位；合入时以 shaping 文件与测试为准核对，无代码冲突面。 |
| **schema** | **无** | 未改任何 schema/配置格式；`harness/kaggle_autostart.py:191` 状态文件仍 `version: 1`，`harness/kaggle-accounts.json:2` 仍 `version: 1`；冒烟写出的 `kaggle-autostart.json` 为既有字段（`last_action/last_pid/launch_streak/version`），无迁移、无新增持久化结构。 |

## 4. 全流程节

### 4.1 碰过的资源

- 隔离 worktree：`/work/colab-lab-ka-verify-20261222`（新分支 `fix/colab-kaggle-autostart-verify-20261222`；仅新增本报告文件）。
- 共享仓 `/work/colab-lab`：只做 `git fetch` 更新 `origin/beta`/浅层元数据，未改工作树、未切分支、未动 `main`/`beta`。
- 临时目录：`/tmp/lane-ka-entry-4761`、`/tmp/lane-ka-restart-4824`、`/tmp/lane-ka-entryoff-*`、`/tmp/lane-ka-verify-20261222`；冒烟用 `/app` 临时符号链接已删除，临时后台 loop/控制器进程已回收（`pgrep` 无残留）。
- 外部状态：未改生产 `/home/collin` / 真实 `~/.config/bridge` / 真实 `~/.local/state/colab-lab`；未构建/启动生产容器，未部署。
- 边界：只推本支；`lane_notify` 仅写本 lane 事件。

### 4.2 资源不存在时怎么办

- `/work` 或目标 git 仓缺失、或落到控制面 `hcss-ecs-47d5`：按 Gate0 直接 `BLOCKED` + `lane_notify blocked` + 零写停（本次不触发）。
- 隔离 worktree 缺失：先核对 `insteadOf` 指向 broker，再经 broker URL 隔离 clone 重建；不匿名直连 `github.com`，凭据只走 capability broker 且不入日志/报告/提交。
- 冒烟临时目录/`/app` 缺失：在 `/tmp` 新建隔离目录；`/app` 仅在冒烟期间临时符号链接到隔离 worktree，退出即删（本次已按此处理）。
- 真实生产容器/宿主 systemd/crontab 不可达：不伪造结果；本次登记面以仓库接线 + 隔离真进程冒烟为准，现网部署状态未越权探测。

### 4.3 欠账入 PLAN

- 无新增代码缺陷/新增债务；本次确认“当前 beta/main 已含自启修复”，因此不需要补丁。
- 既有欠账仍为控制面 `PLAN:5838` 的合并/部署落地（镜像重建/重启 admin 容器 + 重启演练），本支不合并、不部署，按任务约束留待 merge/deploy 批。
- 控制面编号 `7834`（shaping）在仓内无字面记录，无法直接写外部 PLAN 文件；本报告记录 shaping 冲突面已按仓内代码/测试核对为零，若合并批需要请据此登记。合并本报告后由合并批按 `PLAN:5838` 走部署完成闭环。

## 5. 新问题

- 无新增代码问题；本次为已有修复的核验与真冒烟。
- 备注：本仓 shallow clone 下对 `main` 做 `--is-ancestor` 会受 shallow 边界影响；本次以 merge commit 原始 parent、`origin/main`/`origin/beta` 同 tree、关键 blob 相等及 beta 祖先提交证明，未使用 `--unshallow`。

## 6. 结算

- 已核：`origin/main = b553320`（merge PR #17 from beta）与 `origin/beta = d6f88f8` 同 tree `cc9f334...`，均含 `d4248bc` 起的 Kaggle 控制器自启/续修；无需最小补齐。
- 已真跑：容器 entrypoint 冷启 `ENTRY_RC=0`、真拉起 loop+控制器并更新 lease；控制器 kill 后自动重启 `RESTART_OK=true`（PID 4857→4885）；verify7 真 CLI `RC=0`；回归 `17 passed` + shaping 契约 `2 passed`；`COLAB_LAB_KAGGLE_AUTOSTART=0` 不拉起。
- 登记面：registry 有、env 无漂移、systemd 无、双写无、冲突面无、schema 无。
- 标志：`COLAB-KAGGLE-AUTOSTART-VERIFY-DONE`
- 仅推本分支；不合 main、不部署。
