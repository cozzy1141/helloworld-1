# COLAB-KAGGLE-AUTOSTART-CHECK-20261222：部署形态真起 + 冷启真行回归

- 分支：`fix/colab-kaggle-autostart-check-20261222`
- 基线：`origin/beta = 55ef46a`（merge batch 1403）
- 标志：`COLAB-KAGGLE-AUTOSTART-CHECK-DONE`
- 结论：**当前 beta 的自启接线可用**。新增真执行入口脚本的回归夹具（entrypoint / compose 默认 CMD / cron 段），并先在生产旧头 `ed4611f^ = 2f16d16` 上验证夹具会红；当前 beta 绿。真进程冷启与控制器被杀后重启均 `rc=0`。
- 只推本 fix 支；不推 `main`/`beta`，不删除任何分支；合并到 beta 由 merge lane 完成。

## 0. Gate0 正面核

| 条件 | 实测 | 结论 |
| --- | --- | --- |
| 租约宿主 | `hostname` → `8b78e84c5112`（12 位 hex **不能单独证明沙箱**）；`workspace_info` 显示 `control_host=hcss-ecs-47d5`、`remote_root=/work/colab-lab`；本进程 cwd `/work/colab-lab` | 通过（不是控制面主机名） |
| `/work/colab-lab` 是 git 仓 | `test -d /work/colab-lab/.git` → 成功 | 通过 |
| remote 经 `insteadOf` 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`insteadOf` 覆盖 `https://github.com/`、`git@github.com:`、`cnb.cool` | 通过 |
| 磁盘 | `df -h /work` → overlay `108G`，`106G avail`（3%） | 通过（≥20G） |
| 隔离 checkout | 新 clone：`/work/colab-kaggle-check-20261222-124703-17072`（唯一后缀）；会话临时目录 `/tmp/colab-kaggle-check-20261222-124703-17072` | 通过，未复用共享 checkout |

未匿名直连 `github.com` 私仓；未读取/回显/提交任何凭据；未使用 `--no-filter` / `--unshallow` / `--find-object`。

## 1. 部署形态与落点

| 形态 | 实际入口 | 本次证据 |
| --- | --- | --- |
| entrypoint | `docker/entrypoint.sh`，显式 `admin ...` | 隔离 `HOME`/state/lease + `python3` stub 真跑原脚本；恰好 1 条 `kaggle-autostart --loop`，lease/state/log 路径一致 |
| compose | 镜像 `ENTRYPOINT` + 默认 `CMD`（compose 不写 `command`） | 同一夹具无参数运行：admin 默认命令 + 1 条 autostart；`Dockerfile` 的 `ENTRYPOINT`/`CMD` 契约被测试钉住。**本工作区无 docker/compose 可执行，未做真实 compose up** |
| cron（遗留） | `harness/keepalive.sh` Kaggle 段 | 静态契约 + 隔离 `HOME` 真跑 keepalive：日志出现 `action=launched child_pid=...` |

## 2. 先失败夹具（红）→ 当前 beta（绿）

新增 `tests/test_kaggle_autostart_deploy_20261222.py`。先在 `ed4611f^`（即生产旧头 `2f16d16`，entrypoint 尚无自启段）的隔离 worktree 里跑同文件：

```text
$ git worktree add --detach "$TMPD/red-ed4611f-parent" ed4611f^
Preparing worktree (detached HEAD 2f16d16)
$ python3 -m pytest -q -p no:cacheprovider tests/test_kaggle_autostart_deploy_20261222.py \
    -k 'entrypoint_admin_form or compose_default_cmd'
FF                                                                       [100%]
E       AssertionError: ['-m harness admin --help']
E       assert 0 == 1
E        +  where 0 = len([])
FAILED tests/test_kaggle_autostart_deploy_20261222.py::test_entrypoint_admin_form_starts_exactly_one_loop_with_shared_paths
FAILED tests/test_kaggle_autostart_deploy_20261222.py::test_entrypoint_compose_default_cmd_form_starts_autostart
2 failed, 5 deselected in 10.20s
RED_PYTEST_RC=1
```

同一文件在当前 beta + 本支改动上：

```text
$ TMPDIR="$TMPD/pytest" python3 -m pytest -q -p no:cacheprovider \
    tests/test_kaggle_autostart.py tests/test_kaggle_autostart_deploy_20261222.py
........................                                                 [100%]
24 passed in 10.51s
PYTEST_RC=0
```

夹具矩阵：显式 admin 形态、compose 默认 CMD 形态、`auto` 无 lease 不启动、`0` 不启动、`1` 无 lease 启动、Dockerfile 组合契约、cron 段参数与 `9>&-`。

## 3. 真冒烟

### 3.1 entrypoint 冷启 + 控制器被杀后自动重启

命令（`/app` 临时指向隔离 clone；accounts 为空表，避免触网；`interval=1` 仅压缩等待）：

```text
$ ln -sfn "$ISO" /app
$ HOME="$T" COLAB_LAB_STATE="$T/state" KAGGLE_LEASE_FILE="$T/kaggle-lease.json" \
    KAGGLE_ACCOUNTS_FILE="$T/accounts.json" COLAB_LAB_KAGGLE_AUTOSTART=auto \
    KAGGLE_AUTOSTART_INTERVAL_S=1 \
    timeout 30 bash "$ISO/docker/entrypoint.sh" admin --help
ENTRY_RC=0
```

结果原文（截取）：

```text
PID1=37408
PID2=37514
RESTART_OK=true
--- state
{"last_action": "healthy", "last_alert_at": 1797943772.3691032, "last_alert_kind": "controller_missing", "last_launch_at": 1797943776.4599297, "last_pid": 37514, "launch_streak": 0, "version": 1}
--- autostart out tail
[kaggle-autostart 2026-12-22T12:49:32Z] ALERT controller_missing action=launched controller_pids=none lease=fresh lease_age_s=0 threshold_s=900 streak=1 child_pid=37408
[kaggle-autostart] action=launched child_pid=37408 lease_reason=fresh streak=1
[kaggle-autostart] action=launched child_pid=37514 lease_reason=fresh streak=1
--- lease
-rw------- 1 root root 59 Dec 22 12:49 .../kaggle-lease.json
LOOP_PID=37395
LEFTOVER=0
```

证明：真实 entrypoint 拉起 1 个 autostart loop + 1 个控制器；`kill -TERM` 控制器后 loop 在下一 tick 拉起新 PID（37408 → 37514）；lease 文件 `0600` 且被控制器刷新；清理后无残留。

### 3.2 cron/keepalive 形态

命令（隔离 `HOME`；临时 8790 HTTP 200 服务让 keepalive 跳过 admin 拉起；`BRIDGE_BIN=/bin/true` 避免额外副作用）：

```text
$ HOME="$T/home" KAGGLE_LEASE_FILE="$T/kaggle-lease.json" BRIDGE_BIN=/bin/true \
    COLAB_ENSURE_LEASES=off bash "$ISO/harness/keepalive.sh"
CRON_RC=0
```

结果原文（截取）：

```text
--- keepalive kaggle lines
[kaggle-autostart 2026-12-22T12:49:54Z] ALERT controller_missing action=launched controller_pids=none lease=fresh lease_age_s=0 threshold_s=900 streak=1 child_pid=38190
[kaggle-autostart] action=launched child_pid=38190 lease_reason=fresh streak=1
--- autostart state
{"last_action": "launched", "last_alert_at": 1797943794.0262716, "last_alert_kind": "controller_missing", "last_launch_at": 1797943794.0262716, "last_pid": 38190, "launch_streak": 1, "version": 1}
CONTROLLER_PID=38190
LEFTOVER=0
```

### 3.3 compose

本工作区 `docker`/`podman`/`docker.sock`/`crontab` 均不存在，**无法真实 `docker compose up`**；不伪造结果。仓内也没有 compose 文件（由控制面部署仓维护）。本次以 entrypoint 无参数形态 + Dockerfile `ENTRYPOINT`/`CMD` 契约测试覆盖；真实 compose 重建/重启演练仍需部署 lane 在控制面执行。

## 4. 登记面清单

| 面 | 结果 | 证据 |
| --- | --- | --- |
| registry | 无缺口 | `harness/__main__.py:38` 注册 `kaggle-autostart`；`Dockerfile` 安装 entrypoint 并设 `ENTRYPOINT`；本支未新增服务 |
| env | 无新增/漂移 | 沿用 `COLAB_LAB_KAGGLE_AUTOSTART`、`KAGGLE_LEASE_FILE`、`COLAB_LAB_STATE`、`KAGGLE_AUTOSTART_INTERVAL_S`、可选 `KAGGLE_ACCOUNTS_FILE`；夹具逐项实测 `auto/0/1` |
| systemd | 无 | 仓内无 Kaggle 控制器 unit；生产走容器 entrypoint，cron/keepalive 为遗留兼容 |
| 双写 | 无 | `kaggle-autostart.lock` flock 串行化；控制器只接收一组 lease/state 参数；真冒烟恰好 1 loop + 1 控制器 |
| 冲突面 | 无 | 本支只改 `tests/test_kaggle_autostart_deploy_20261222.py` 与 `docs/DEPLOY.md`；未触达在飞 shaping 代码面 |
| schema | 无 | 未改状态文件/租约/账号 schema；`kaggle-autostart.json` 仍 `version: 1` |

## 5. 新问题

- 无新增代码问题。
- 环境限制（非新代码缺陷）：本工作区无 docker/compose/crontab，compose 真起与真实 cron 安装只能由部署 lane 在控制面复核；本次已给出仓内可执行的真进程证据。

## 6. 全流程资源与 PLAN 欠账

| 资源 | 用途 | 不存在/异常时 |
| --- | --- | --- |
| `/work/colab-lab` | Gate0 目标仓 | 缺失即 blocked；本次存在 |
| broker remote + `insteadOf` | clone/push | 本次直连 broker 成功，未匿名连 GitHub |
| `/work/colab-kaggle-check-20261222-124703-17072` | 隔离 checkout | 唯一后缀；不共享 |
| `/tmp/colab-kaggle-check-20261222-124703-17072` | 会话临时目录 | pytest/冒烟隔离 |
| `/app` | 仅冒烟期间临时符号链接 | 冒烟后已删除 |

PLAN 欠账：本支只完成仓内回归与真进程冒烟；镜像重建、compose 重启演练和线上 `pgrep`/lease mtime 验收仍需部署 lane。合并本支后按 PLAN 既有部署项闭环。

## 7. 冒烟节（结算）

| 模块 | 确切命令 | 结果原文（脱敏） |
| --- | --- | --- |
| entrypoint 冷启 + 控制器重启 | `HOME="$T" ... KAGGLE_AUTOSTART_INTERVAL_S=1 timeout 30 bash "$ISO/docker/entrypoint.sh" admin --help` | `ENTRY_RC=0`；`PID1=37408 PID2=37514 RESTART_OK=true`；lease `0600`；`LEFTOVER=0` |
| cron/keepalive | `HOME="$T/home" ... BRIDGE_BIN=/bin/true COLAB_ENSURE_LEASES=off bash "$ISO/harness/keepalive.sh"` | `CRON_RC=0`；`action=launched child_pid=38190`；`LEFTOVER=0` |
| compose | 无 docker/compose 可执行 | UNKNOWN（未伪造；entrypoint 无参数契约测试已覆盖） |
| 回归 | `python3 -m pytest -q tests/test_kaggle_autostart.py tests/test_kaggle_autostart_deploy_20261222.py` | `24 passed in 10.51s`；`PYTEST_RC=0` |
| 先失败夹具 | 在 `ed4611f^` 隔离 worktree 跑新测试 `-k 'entrypoint_admin_form or compose_default_cmd'` | `2 failed, 5 deselected in 10.20s`；`RED_PYTEST_RC=1` |

## 8. 结算

- 已核：entrypoint、compose 默认 CMD、cron 三种形态的自启契约；真进程冷启与控制器被杀后重启均通过。
- 已红后绿：生产旧头 `2f16d16` 上夹具 2 failed；当前 beta 上 24 passed。
- 未做：真实 compose up、镜像重建、beta 合并（待 merge lane）。
- 标记：`COLAB-KAGGLE-AUTOSTART-CHECK-DONE`
