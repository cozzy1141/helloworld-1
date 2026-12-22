# Kaggle 供给切面核查：autostart / 退避(cooldown) / 告警（2026-12-23）

分支：`fix/kaggle-supply-check-20261223`　marker：`KAGGLE-SUPPLY-CHECK-DONE`
隔离目录：`/work/colab-kagglechk-20261223-202074fa`（会话专属，唯一后缀）
会话临时目录：`/tmp/kagglechk-*`

## 1. Gate0 正面条件

| 条件 | 证据 | 结论 |
| --- | --- | --- |
| 落租约宿主 | `hostname` = `07b3821ddae3`；workspace_info control_host=`hcss-ecs-47d5`, remote_root=`/work/colab-lab` | 通过（12 位 hex 主机名不单独作为沙箱证据，结合 workspace_info 路径映射判定） |
| `/work/colab-lab` 是 git 仓 | `git branch --show-current` = `main`，`git remote -v` 有 origin | 通过 |
| remote 经 insteadOf 指向 broker | `git config --get-regexp insteadOf`：`https://github.com/` → `https://code.stickland.top/v1/cred/v1/git/git/github/`（cnb 同理） | 通过 |
| `df >= 20G` | `df -h /work`：overlay 108G，Avail 105G | 通过（105G） |

未触发 blocked 分支；隔离 worktree 由 `git worktree add` 从 `origin/main` 建立，
不使用共享 checkout。

## 2. 核查切面（只核一个）

Kaggle 租约控制器自启看门狗 `harness/kaggle_autostart.py`：
进程缺失/租约陈旧 → 告警 + 拉起；拉起失败/立即又挂 → 指数退避
（60/120/300/600/900s）；恢复健康后清零。接线面：`docker/entrypoint.sh`
（容器 loop）、`harness/keepalive.sh`（cron 遗留）、`harness/__main__.py`
（`kaggle-autostart` registry）。水位告警取同切面的 `kaggle_lease`
后继 lead horizon 告警（`_alert_lead_horizon` / `successor_lead_alert_s`）。

基线回归（隔离 worktree，未改代码）：

```
$ python3 -m pytest -q tests/test_kaggle_autostart.py tests/test_kaggle_autostart_deploy_20261222.py
24 passed in 10.74s
```

## 3. 发现与修复

### 3.1 已修复：zombie 被当存活 → 回收路径假报 `terminate_failed`

`_pid_alive` 只用 `os.kill(pid, 0)`：子进程收到 SIGTERM 退出后、父进程尚未
`wait` 时是 zombie，`kill(pid, 0)` 仍成功，于是 `_terminate_pid` 在
SIGTERM+SIGKILL 等待后返回 False，`run_once` 记 `terminate_failed`、当轮不
拉起新控制器并打误导告警。真进程复现（修复前）：

```
pid 56595 alive_before True
terminate_returned False
proc_state Z
```

修复：`_pid_alive` 先 `os.waitpid(pid, os.WNOHANG)` 回收自己的子进程
（非子进程 `ChildProcessError` 时继续 `kill` 探测），并拒绝 `pid <= 0`。
回归测试真起子进程，修复前 `2 failed`、修复后通过（见冒烟节）。

### 3.2 未修复（新问题）：陈旧阈值 900s 与 Kaggle CLI 单次超时 900s 相等

- `harness/kaggle_autostart.py:43` `DEFAULT_STALE_AFTER_S = 15 * 60`（900s）。
- `harness/kaggle_lease.py:1643` `CliKaggleApi(timeout_s=900)`；`push`
  （`:1660`）、`datasets_create`（`:1707`）、`datasets_version`（`:1710`）
  都用这个默认超时。
- 一个 tick 内还可能有 `dataset_ready_timeout_s=300`、dataset settle 10–30s、
  失败清理 `datasets delete` 120s。

即：单次 CLI 调用打满 900s 就已达阈值，任何一次慢 push/上传（外加同 tick
其它工作）都会让 `kaggle-lease.json` mtime 老化 >900s，看门狗把**正在工作**
的控制器 SIGTERM/SIGKILL 掉；退避后重启又从头上传，可能反复杀在同一个慢操作
上，直接损失供给并留下半成品 kernel/dataset。建议：在每次 Kaggle CLI 调用前
心跳 lease mtime（至少 `datasets_create/version` 之间与 push 前），或把
`--stale-after` 调到大于最坏 tick（当前最坏约 52min）；二者取其一再保留
“进程在但租约陈旧”的回收语义。

### 3.3 未修复（轻微）：告警抑制只按 kind，`terminate_failed` 可能完全静默

`emit_alert` 的抑制键是 `last_alert_kind`（15min），`terminate_failed` 分支
在告警被抑制时既不打印 message 行也不额外输出（`spawn_failed` 分支会另打印
一行）。建议抑制键带上 action，或该分支始终打印 message 行。

## 4. 登记面清单

| 面 | 结果 | 证据/理由 |
| --- | --- | --- |
| registry | 无缺口 | `harness/__main__.py:38` 注册 `kaggle-autostart` → `kaggle_autostart`；`docker/entrypoint.sh:29` 容器 loop；`harness/keepalive.sh:212` cron 遗留路径。本支未新增命令/服务。 |
| env | 无新增/漂移 | 沿用 `COLAB_LAB_KAGGLE_AUTOSTART`（auto/1/0）、`KAGGLE_AUTOSTART_INTERVAL_S`、`KAGGLE_LEASE_FILE`、`KAGGLE_ACCOUNTS_FILE`、`COLAB_LAB_STATE`。冒烟全部用隔离值，未读真实 token/账号。 |
| 双写面 | 无新增双写 | 既有两个自启入口（容器 loop / cron）共写 `kaggle-autostart.json`、`kaggle-controller.log`，由 `kaggle-autostart.lock` flock 串行化（前提是两者 `COLAB_LAB_STATE` 指向同一挂载）；控制器只接收一组 `--lease-file`/`--state-dir`。本支 `waitpid` 只回收进程，不写新文件。 |
| 冲突面 | 无代码冲突 | 本支只改 `harness/kaggle_autostart.py`、`tests/test_kaggle_autostart.py` 与本报告；未触 shaping/stagger 参数。`test_stagger_defaults_not_regressed_for_single_account_five_slots` 与部署形态 24 项回归通过。 |
| schema | 无 | 未改状态/租约/账号 schema；`kaggle-autostart.json` 仍 `version: 1`，无迁移、无新增持久化字段。 |

## 5. 冒烟

| 模块 | 确切命令 | 结果原文（脱敏） |
| --- | --- | --- |
| autostart CLI dry-run | `HOME=$S/home COLAB_LAB_STATE=$S/state python3 -m harness kaggle-autostart --root $ISO --lease-file $S/kaggle-lease.json --state-dir $S/state --log $S/logs/kaggle-controller.log --proc-root $S/proc --now 1800000000 --dry-run --json` | `"action": "would_launch"`；`ALERT controller_missing,lease_stale action=would_launch ... threshold_s=900`；`DRYRUN_RC=0` |
| autostart 真拉起控制器 | `HOME=$S/home COLAB_LAB_STATE=$S/state python3 -m harness kaggle-autostart --root $ISO --lease-file $S/kaggle-lease.json --state-dir $S/state --log $S/logs/kaggle-controller.log --accounts-file $S/accounts.json --interval 1 --backoff 1 --json`（accounts 仅一个 `enabled:false`，不触网） | `"action": "launched"`；`child_pid=63929`；`ONESHOT_RC=0`；3s 后 `LEASE_MTIME_AGE_S=1`；`STATE_MODE=600 LOG_MODE=600`；TERM 后 `PID_GONE=true` |
| 回归（修复后） | `python3 -m pytest -q tests/test_kaggle_autostart.py tests/test_kaggle_autostart_deploy_20261222.py` | `26 passed in 10.83s` |
| 先失败夹具（修复前） | 临时 `git checkout -- harness/kaggle_autostart.py` 后 `python3 -m pytest -q tests/test_kaggle_autostart.py -k 'pid_alive or terminate_pid'`，随后恢复修复 | `2 failed, 17 deselected in 1.92s` |
| 水位告警 | `python3 -m pytest -q tests/test_kaggle_lead_stagger_20261215.py -k 'lead_horizon or horizon_alert'` | `3 passed, 8 deselected in 2.12s` |

未做：真实 Kaggle 慢 push 复现（需要线上 token/长上传，本 lane 不读凭据）；
3.2 的证据为代码常量与调用路径推导，不改运行时代码。

## 6. 新问题

1. **stale 阈值 900s 等于 Kaggle CLI 单次超时 900s**（未修复，见 3.2）：
   慢 push/上传会被看门狗误杀，影响供给。
2. **`terminate_failed` 告警可能被同 kind 抑制而完全静默**（未修复，轻微，
   见 3.3）。
3. 已修复的 zombie 误判（3.1）不算遗留新问题。

## 7. 结算

- 已核切面：autostart 拉起/回收、退避、告警抑制、水位(lead horizon)告警接线。
- 已修复：`_pid_alive` zombie 误判；真进程回归红→绿。
- 已报告未修：stale 阈值 vs CLI 超时、terminate_failed 静默。
- 未做：真实慢 push 场景、镜像重建/部署、beta 合并（待 merge lane）。
- 标记：`KAGGLE-SUPPLY-CHECK-DONE`（已结算待合，合并后才算完成）。
