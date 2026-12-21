# Kaggle autostart 复验 #4（2026-12-21）

- 任务支线：`fix/kaggle-autostart-verify4-20261221`
- 基线：`origin/beta` = `418b1f4`（本 worktree HEAD）
- 本地 `main`：`d1fe1e0`（grafted shallow clone）
- 标记：`KAGGLE-AUTOSTART-VERIFY4-DONE`
- 范围：复验全 lost 首台放行、attempt 计数、首台阻塞规则文件:行；本环境无法向 kaggle.com 真 push，故以“真 CLI 子进程调用链 + 最外层 kaggle 桩”做冒烟，并单独记录真实 CLI 的认证阻塞原因。
- 结论：**#4 的首台放行修复已在 beta 生效**；attempt 计数存在一处不一致（普通 successor 路径的 push 失败不计数、不退避），见 §7。

## 0. Gate0 与隔离

```
$ hostname
30e3c7086b9f
$ test -d /work && echo "/work present"
/work present
$ df -h /work | tail -2
Filesystem      Size  Used Avail Use% Mounted on
overlay         108G  7.3G  101G   7% /
```

- 主机名不是 `hcss-ecs-47d5`，但 `/work` 存在且可写，按 Gate0 的 `/work` 分支通过；没有只凭 12-hex 主机名放行。
- `workspace_info`：`control_host=hcss-ecs-47d5`，`local_root=/home/collin/colab-lab`，`remote_root=/work/colab-lab`。
- 隔离 worktree：`/work/colab-lab-verify4-20261220220610-31668`（唯一后缀）。
- 会话临时目录：`/tmp/kaggle-autostart-verify4-verify4-20261220220610-31668`，冒烟用 `TMPDIR` 指向此处。
- 克隆配方：`git config insteadOf` 已有 github/cnb 改写；`git ls-remote origin` 成功；凭据来自 broker capability，未读取/回显 token；仓库为 shallow clone。

## 1. attempt 计数（不是只数失败）

| 计数器 | 文件:行 | 何时 +1 | 何时不 +1 |
| --- | --- | --- | --- |
| autostart `launch_streak`（拉起成功） | `harness/kaggle_autostart.py:468` | 每次 spawn 成功，包括“拉起第一台/下一台” | 退避窗口内 `:420-422` 不拉起 |
| autostart `launch_streak`（拉起失败） | `harness/kaggle_autostart.py:481` | spawn 抛异常 | — |
| autostart 健康归零 | `harness/kaggle_autostart.py:403-404` | 控制器存活且租约新鲜时清零 | — |
| starts 预算 | `harness/kaggle_lease.py:2041`（`_start_lease` 开头） | **每一次** push 尝试先扣预算，失败也扣 | 预算不足时 `:2042` 直接 `budget_blocked` |
| 普通 successor `successor_attempts` | `harness/kaggle_lease.py:3750` | 仅 `_pick_account` 返回 None（无号可用）时 +1 并退避 | `_start_lease` 返回 None（push 失败）时 `:3782-3783` 没有 else，不计数/不退避 |
| lead successor `lead_successor_attempts` | `harness/kaggle_lease.py:3629-3636` | `_start_lease` 返回 None（含 push 失败）时 +1 并退避 | 成功后 `:3649-3650` 归零 |
| 门挡不计数 | `harness/kaggle_lease.py:3730`、`:3768-3774` | — | 并发满 / 相位未到按设计不烧 attempts |

冒烟证据（§5 原始输出）：

```
AUTOSTART_ATTEMPT launch1=1 backoff_keeps=1 launch2=2 healthy_reset=0 spawn_failed=1 spawns=2
LEASE_ATTEMPT push_failed_attempts=0 push_failed_next_at=0 no_account_attempts=1 no_account_next_at=1800010830
LEASE_DECISION kaggle_decision account=balsercamps action=push result=failed reason=push_failed next_at=0 live=0/5 budget_left=7 last_error=push_failed:RuntimeError
```

结论：
- autostart 的 `launch_streak` 确实是“attempt 数”，拉起成功也递增；健康后归零。
- starts 预算也是“attempt 数”，失败的 push 同样消耗（`budget_left` 8→7）。
- 普通 successor 的 `successor_attempts` 不是完整的 attempt 计数，只统计“无号可接”的重试；push 失败不计数也不退避。`lead_successor_attempts` 则会计 push 失败。两者语义不一致，见 §7。

## 2. 首台被哪条规则挡住（文件:行）

`_stagger_gate`（`harness/kaggle_lease.py:2804`）按顺序判定：

| 顺序 | 文件:行 | 条件 | 对“首台”的效果 |
| --- | --- | --- | --- |
| 1 | `:2838` | `stagger_enabled=False` | 直接放行 |
| 2 | `:2841` | `max_concurrent<=1` | `single_slot_account`，直接放行 |
| 3 | `:2865` | 账号没有任何租约记录 | `cold_start`，放行 |
| 4 | `:2872` | `stagger_cold_start_batch=True`（默认 False，`:176`） | `cold_start_batch_override`，放行 |
| 5 | `:2875-2880` | 有记录但 `live=0`（全 lost/stopped） | **`no_live_cold_start`，放行**；这是 #4 的关键规则 |
| 6 | `:2892` | `next_at = last_push + max(phase, 4h)` | live>0 时才走到这里 |
| 7 | `:2919` | `now >= next_at` 且 4h 硬底已满 | `phase_due`，放行 |
| 8 | `:2931` | 相位未到 | `phase_pace`，阻塞 |
| 9 | `:2939`、`:2956` | 4h `min_push_gap` 硬底未满 | `min_push_gap`，阻塞 |

其他可能挡住首台的路径：

- `harness/kaggle_lease.py:2559-2560`：`_pick_account` 在账号当日 starts 预算耗尽时返回 None；随后 `:3750` 计 attempts 并退避。
- `harness/kaggle_lease.py:2041`：`_start_lease` 再扣一次预算，不足则 `budget_blocked`。
- `harness/kaggle_lease.py:3813-3821`：`_ensure_pool` 对有 `successor_needed` 的账号让路，并受 live 总数上限约束。
- `harness/kaggle_lease.py:3723`：`successor_next_at` 退避窗口内不重试。

冒烟证据：

```
LEASE_ROUND round1_started=1 round2_started=1 cli_pushes=3 gate_all_lost=no_live_cold_start gate_with_live=phase_pace
```

即：账号只剩 lost 记录时，`_stagger_gate` 返回 `allowed=True, reason=no_live_cold_start`，控制器在同一轮真的 push 出第二台；一旦有 1 台 live，同账号下一槽立即回到 `phase_pace`（4h 整形），说明放行只作用于 0→1，不会放开第 2 台。

## 3. push 尝试证据 / 确切阻塞原因

### 3.1 真实 kaggle CLI

```
$ kaggle --version
Kaggle CLI 2.0.2
$ HOME=<empty-dir> timeout 20 kaggle kernels list --user nobody
You must authenticate before you can call the Kaggle API.
Follow the instructions to authenticate at: https://github.com/Kaggle/kaggle-cli/blob/main/docs/README.md#authentication
RC=1
```

本机没有 Kaggle 凭据（无 token 文件、无 `KAGGLE_USERNAME`/`KAGGLE_KEY`），所以无法向 kaggle.com 发起真实 push。**确切阻塞原因是认证**，不是控制器逻辑。

### 3.2 完整控制器调用链（最外层 kaggle 桩）

- `KaggleLeaseController.reconcile`、`KernelBuilder`、`CliKaggleApi`、`subprocess.run` 全部为真；只有最外层 `kaggle` 可执行文件换成桩。
- 桩校验 `script.py`/`kernel-metadata.json` 存在、`code_file=script.py`、`id` 形如 `owner/slug`，并按 argv 记录每次调用。
- 记录到的 argv 形如：`kernels push -p <workdir>`、`kernels delete <ref> -y`。
- 本轮共 3 次 push 调用：2 次成功（第 1 台 + 全 lost 后第 2 台），1 次被桩强制拒绝（用于 §7 的失败计数探针）；另有 delete 调用。

## 4. 冒烟

- 模块：`reports/kaggle-autostart-verify4-20261221.py`
- 精确命令：

```
cd /work/colab-lab-verify4-20261220220610-31668
TMPDIR=/tmp/kaggle-autostart-verify4-verify4-20261220220610-31668 \
  python3 reports/kaggle-autostart-verify4-20261221.py
```

- 结果：`RC=0`
- 原始结果（已脱敏，保留全部摘要行）：

```
AUTOSTART_ATTEMPT launch1=1 backoff_keeps=1 launch2=2 healthy_reset=0 spawn_failed=1 spawns=2
LEASE_ROUND round1_started=1 round2_started=1 cli_pushes=3 gate_all_lost=no_live_cold_start gate_with_live=phase_pace
LEASE_ATTEMPT push_failed_attempts=0 push_failed_next_at=0 no_account_attempts=1 no_account_next_at=1800010830
LEASE_DECISION kaggle_decision account=balsercamps action=push result=ok reason=pushed next_at=0 live=1/5 budget_left=8 refs=smoke-user/bridge-kaggle-balsercamps-1-20270115T090000
LEASE_DECISION kaggle_decision account=balsercamps action=push result=failed reason=push_failed next_at=0 live=0/5 budget_left=7 last_error=push_failed:RuntimeError
LEASE_DECISION kaggle_decision account=balsercamps action=wait result=blocked reason=budget_exhausted next_at=1800057600 live=0/5 budget_left=0
```

冒烟同时断言：`_stagger_gate` 全 lost 为 `no_live_cold_start`、有 live 时为 `phase_pace`；两次成功 push 的 CLI argv 正确；push 失败后 `successor_attempts` 仍为 0；无号可用后 `successor_attempts=1` 且 `successor_next_at=now+30`。

## 5. 回归测试

```
$ python3 -m pytest -q tests/test_kaggle_autostart.py tests/test_kaggle_push_silence_20261220.py tests/test_kaggle_successor_link.py
36 passed in 67.91s
$ python3 -m pytest -q tests/test_kaggle_lease.py
103 passed in 23.78s
```

## 6. 新问题

### [OPEN][P2] 普通 successor 路径的 push 失败不累计 attempts、不设退避

- 位置：`harness/kaggle_lease.py:3782-3798`（`new = self._start_lease(...)`，只有 `if new is not None` 分支），对照 `:3750`（仅 `_pick_account is None` 计数）与 lead 路径 `:3629-3636`（push 失败计数+退避）。
- 证据：冒烟中强制 CLI push 拒绝后，`successor_attempts=0`、`successor_next_at=0`，而同轮的 `budget_left` 从 8 降到 7；下一轮仍会立刻重试，直到预算耗尽才走 `:3750` 的退避。
- 影响：连续 push 失败会每个 tick 烧一次 starts 预算，且状态里没有失败次数/下次重试时间可审计；与 lead 路径语义不一致。
- 未在本支线修复（本任务是复验，不是改控制器语义）。建议：普通 successor 的 `new is None` 分支复用 lead 路径的 attempts/next_at/日志，并补一条回归测试。
- 备注：这是对既有缺口的复验确认，不是本支线引入的回归。

### [NOTE] 部署标记不可核

仓库内没有 `7295`/`NOEXT` 作为部署标记的记录；`rg` 只命中无关的十六进制串（如 commit sha、合成 fixture）。因此“7295 NOEXT 部署后重派”无法从仓库内容核验，本报告只按当前 `origin/beta` 代码复验。

## 7. 结算

- 首台放行：#4 已在 beta 生效（`c3bafba` 是 HEAD 祖先），全 lost 时 `no_live_cold_start`；有 live 时恢复 `phase_pace`。
- attempt 计数：autostart `launch_streak` 与 starts 预算按 attempt 计数；普通 successor 的 `successor_attempts` 只计“无号可接”，不计 push 失败（§6）。
- 真实 push：本环境被 Kaggle 认证阻塞；完整控制器/CLI 子进程链冒烟通过。
- 标记：`KAGGLE-AUTOSTART-VERIFY4-DONE`
