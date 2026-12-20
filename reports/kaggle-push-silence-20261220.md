# KAGGLE-PUSH-SILENCE-DONE（colab-lab）

- Lane：`fix/kaggle-push-silence-20261220`
- Marker：`KAGGLE-PUSH-SILENCE-DONE`
- 仓库：`stickland1101/colab-lab`
- 基线：`main` = `3442365`（`git ls-remote origin refs/heads/main`；与任务预期一致）
- 代码/冒烟头：`c3bafba`（已推；本报告为后续提交，分支最终头见 §9）
- 隔离 clone：`/tmp/lane-kaggle-redo`（原 `/tmp/lane-kaggle-$$` 工作树在会话迁移中丢失；
  未跟踪文件从 `.bridge-preserve` 恢复，tracked 修改按原 patch 重放，测试/冒烟在重放树上重跑）

## 0. Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| `/work` | 存在可写 | PASS |
| 磁盘 | overlay 108G，可用 ≥20G | PASS |
| remote | `insteadOf` rewrite 指向 `code.stickland.top` broker | PASS |
| 凭据 | 走 broker/环境注入；本报告未读取、未回显任何 token/secret 值 | PASS |

任务给的 `hostname=hcss-ecs-47d5` 在本租约为 `39f07d766136`；按 Gate0 的“或 `/work`”分支通过。

## 1. 定位：全 lost 时一轮走哪条分支

### 1.1 全 lost 的入口

- 账号下所有记录都是终态（`lost`/`stopped`），`live=0`。`_retire(..., lost=True)`
  会给记录置 `successor_needed=True`。
- `_ensure_pool`（`harness/kaggle_lease.py:3803`）先算
  `pending_accounts = {r.account for r in store.all() if r.successor_needed}`，
  因此全 lost 账号会被整账号跳过，实际由 `_start_successors`
  （`harness/kaggle_lease.py:3718`）处理。
- `_stagger_gate`（`harness/kaggle_lease.py:2804`）随后决定能否提交。

### 1.2 挡住首台 push 的规则（修复前 main / `3442365`）

| 规则 | 位置（修复前） | 全 lost 时是否命中 |
|---|---|---|
| `cold_start` 只在“账号无任何租约记录”时放行 | `kaggle_lease.py:2861` 附近（`if not mine`） | **否**：lost 记录仍在 `mine`，不走冷启动 |
| `cold_start_batch_override` 默认关闭 | `DEFAULT_STAGGER_COLD_START_BATCH=False` | **否** |
| 有效间隔 `max(相位, 4h)` | `kaggle_lease.py:2871`（`next_at = last_push + effective_interval`） | **是**：`last_push` 取终态记录的 `pushed_at` |
| 相位未到 → `phase_pace` | `kaggle_lease.py:2893` / `2910` | **是**（最近一次提交 <4h 内） |
| 4h 硬底 → `min_push_gap` | `kaggle_lease.py:2935`（`_min_push_gap_detail`） | **是**（相位已到但硬底未满） |
| `lead_reserved` | `kaggle_lease.py:3052` | **否**：只有 `live >= resident_floor(=3)` 才算 `lead_expiry`（`kaggle_lease.py:3833`）；live=0 时为 `None` |
| 接班退避 | `kaggle_lease.py:3723`（`if now < successor_next_at`） | 可能命中，但上限仅 600s（`DEFAULT_SUCCESSOR_BACKOFF_MAX_S`），解释不了 8h |
| starts 日预算 | `kaggle_lease.py:2041`（push 前 `budget.consume`）、`:2560`（`_pick_account` 预算 0 即跳过） | **最可能解释 09:00–17:00 的长期沉默**，见 §1.3 |

结论：全 lost 且最近一次提交在 4h 内时，首台被 4h 整形硬底/相位挡住；
`lead_reserved` 不是全 lost 的挡板（它是 live≥3 后第 5 槽的饥饿风险）。
4h 之后门会放行，所以单靠整形门解释不了 8h。

### 1.3 为什么 8h 内 `push_failed=0` 且全 lost

- `_start_lease` 在 build/push **之前**扣 starts 预算（`kaggle_lease.py:2041`）。
  每轮 FileNotFoundError 都扣一次；10 次后预算耗尽。
- 预算耗尽后 `_pick_account` 直接返回 `None`（`kaggle_lease.py:2560`），
  `_start_successors` 只更新 `successor_next_at`/`successor_attempts`
  （`kaggle_lease.py:3752`），**没有任何每轮日志**。于是 `push_failed=0`、
  active=0、lease json 仍在刷新（控制器在跑但不再尝试）。
- 这是既有显式语义，不是本次误改：
  `tests/test_kaggle_lease.py:939`（push 失败无租约但仍消耗预算）、
  `tests/test_kaggle_lease.py:1210`（`budget.consume` 在 build 前）。
- 单机制边界：本分支修“0→1 整形让位 + 每轮决策行”，**不改**预算计数语义；
  失败重试节流/预算回收作为新问题排队（§8）。

### 1.4 6893 / 6923 与现 main 的关系

| 项 | 内容 | `main`/`beta` | 线上 `2f16d16` |
|---|---|---|---|
| 6893 | `ed4611f fix(kaggle): ship bootstrap template and surface missing-file paths`：Dockerfile `COPY kaggle/`、push 失败带确切路径、容器 entrypoint 自启 loop | 包含（ancestor） | **不包含** |
| 6923 | `54315c6 smoke(kaggle): record push path controller round on 6893`：只加 `reports/kaggle-push-smoke-20261220.{md,py}`，无代码 | 包含（ancestor） | **不包含** |

`FileNotFoundError` 的原文路径在代码里对应
`DEFAULT_BOOTSTRAP = HARNESS_DIR.parent / "kaggle" / "bootstrap.py"`
（`kaggle_lease.py:209`），容器内即 `/app/kaggle/bootstrap.py`；另一形态是
`account.token_file`（`~/.config/kaggle/token-staging-campsbalser`）。
两者都由 `_missing_path_suffix`（`kaggle_lease.py:280`）点名输出。

### 1.5 autostart 现形态

- 仓内（`main`，含本分支）：容器 entrypoint 常驻
  `python3 -m harness kaggle-autostart --loop`（`docker/entrypoint.sh:29`），
  `Dockerfile:99` 同时 `COPY kaggle/`。这是 6893 的改动，已在 `main`/`beta`。
- 线上 `2f16d16`：entrypoint 只有 `exec python3 -m harness "$@"`，没有 loop；
  现场是宿主机手工 cron 跑旧 checkout（该 checkout 没有 `kaggle_autostart.py`）。
- 本分支**未再改** autostart：它已固化进仓，缺的是部署。部署前仍靠宿主机 cron。

## 2. 先失败验收（修复前原文，语义未改）

在 `main@3442365` 的临时 worktree 里跑同一测试（只复制测试文件，不改代码）：

```text
$ git -C /tmp/lane-kaggle-prefix rev-parse --short HEAD
3442365
$ python3 -m pytest -q tests/test_kaggle_push_silence_20261220.py
...F
E       AssertionError: 全 lost 的首台 push 不得被 4h 整形硬底挡住
E       assert 5 == (5 + 1)
...
E       AssertionError: 预算耗尽也不能沉默，实际 stderr: '...'
E       assert 'kaggle_decision' in '...'
2 failed, 2 passed
PREFIX_PYTEST_RC=1
```

修复前冒烟（同一脚本）：

```text
SMOKE all_lost started=0 new_pushes=0 store_rows=5
SMOKE_RC=1
[kaggle-lease ...] stagger_wait kind=successor account=balsercamps slot=0 \
  reason=phase_pace next_allowed_at=1800039600 interval_s=12240
（无 kaggle_decision 行）
```

F2（已有在线台数仍整形）与 F3（FileNotFound 点名路径）在修复前已绿；
F1/F4 红。

## 3. 修复（单机制）

机制：**0→1 水位让位 + 每轮决策行**。错峰整形只负责第 2 台起的节奏。

1. `harness/kaggle_lease.py:2875`（`_stagger_gate`）：`live` 为空时直接
   `allowed=True, reason=no_live_cold_start`，不再看 `last_push + max(相位,4h)`。
   仅影响 0→1；`live>0` 时原 `phase_pace`/`min_push_gap` 路径不变（F2）。
2. `harness/kaggle_lease.py:4162`（`_log_round_decisions`，由 `reconcile`
   在 `:4255` 每轮调用）：每个启用账号一行
   `kaggle_decision account=... action=push|wait result=... reason=... next_at=... live=... budget_left=...`。
   - push 成功/失败来自本轮 `_round_events`（`:1805` 初始化，`reconcile` 开头重置）；
   - 不推时点名 `phase_pace`/`min_push_gap`/`at_capacity`/`successor_backoff`/
     `budget_exhausted`，并给 `next_at`（预算为下一个 UTC 零点）。

未改：预算计数、4h 硬底本身（live>0 时）、并发帽、错峰相位参数。

## 4. 冒烟

### 4.1 真控制器一轮（fixture 源）

真 Kaggle 凭据不在本租约：`test -r ~/.config/kaggle/token-staging-campsbalser`
→ rc=1，环境 `KAGGLE_*` 变量数 0（`kaggle` CLI 2.0.2 已装）。因此用合成源，
不发起真 push；真实配额/排队拒绝未验证。

```text
$ python3 reports/kaggle-push-silence-smoke-20261220.py
SMOKE all_lost started=1 new_pushes=1 store_rows=6
SMOKE_RC=0
$ echo $?
0
```

stderr 决策行原文：

```text
[kaggle-lease 10:41:27] kaggle_decision account=balsercamps action=push result=ok \
  reason=pushed next_at=0 live=1/5 budget_left=4 \
  refs=balsercamps/bridge-kaggle-balsercamps-1-20270115T160000
```

同一轮里第 2 台仍被整形挡住（F2 同场证据）：

```text
[kaggle-lease ...] stagger_wait kind=successor account=balsercamps slot=1 \
  reason=phase_pace next_allowed_at=... interval_s=12240
```

### 4.2 pytest（受影响包）

```text
$ python3 -m pytest -q tests/test_kaggle_lease.py tests/test_kaggle_stagger.py \
    tests/test_kaggle_lead_stagger_20261215.py \
    tests/test_kaggle_push_filenotfound_20261220.py \
    tests/test_kaggle_autostart.py tests/test_kaggle_successor_link.py \
    tests/test_kaggle_push_silence_20261220.py
175 passed in 703.06s
$ python3 -m pytest -q tests/test_kaggle_shaping_conflict_20261218.py \
    tests/test_kaggle_stagger_plan_20261218.py
6 passed in 30.56s
```

（72h shaping 仿真仍是绿：`min_online>=3`、滚动 4h 提交 ≤1。）

## 5. autostart 固化状态

- 仓内：已固化（容器 entrypoint `--loop` + 单实例 flock；`docker/entrypoint.sh:29`，
  `Dockerfile:99`，docs/DEPLOY.md §Kaggle）。
- 线上：未部署（`2f16d16` 无 loop；宿主 cron 手工路径）。
- 本分支：无新增 autostart 改动，避免超出本 lane 的单机制。

## 6. 部署后回测清单（>=1 台在线才算）

1. 部署含本分支的 head 后重建容器；确认 `Dockerfile` 里有 `COPY kaggle/`。
2. 容器内 `pgrep -af 'kaggle-autostart --loop'` 恰好 1 个；宿主遗留 cron 不应双拉
   （`kaggle-autostart.lock`）。
3. 连续 grep `kaggle_decision`：每轮每启用账号必须有 1 行，禁止沉默轮。
4. 制造/等待一次全 lost：首台 push 尝试应在下一轮出现（不再等 4h），并成功拉起
   **至少 1 台在线**；随后观察 3 台在线稳定、第 2 台起仍满足 4h/相位。
5. 若出现预算耗尽：决策行必须为 `reason=budget_exhausted next_at=<下一 UTC 零点>`；
   验证次日恢复。
6. 真 push 尝试在凭据通路确证后至多 1 次，且记录 Kaggle 实测拒绝原因（若有）。

## 7. UNKNOWN

- 生产日志不在本租约，无法确证 09:00–17:00 究竟是预算耗尽、4h 硬底还是两者叠加；
  代码路径 + 全 lost fixture 指向“FileNotFound 失败先烧完 10 次预算”，4h 硬底是
  另一段可复现的 0→1 阻塞。部署后按 §6.3 的决策行即可区分。
- Kaggle 侧真实配额/排队拒绝未验证（无凭据，未真推）。
- 线上实际 env/accounts 覆盖值未知；本报告按仓内默认 + `kaggle-accounts.json`。

## 8. 新问题（排队，不在本分支修）

- **失败 push 仍消耗 starts 预算且无接班退避**：全 lost 时一批 102 条待接班记录可在
  同一轮连续尝试，10 次预算瞬间烧光，之后只静默刷新 `successor_next_at`。
  现有语义有测试钉住（`test_push_failure_leaves_no_lease_and_consumes_budget`），
  需要单独裁定“失败退避/预算回收/每轮至多一次尝试”，并配真实 Kaggle 拒绝口径。
- 宿主机 cron 与容器 autostart 并存期需要部署时清理，否则虽然 flock 防双拉，
  日志与状态目录可能分裂。

## 9. 推送与结算

- 只推本分支 `fix/kaggle-push-silence-20261220`；未合 `main`/`beta`，未部署。
- 代码/冒烟头（已推）：

```text
c3bafba48eaafcfaf781d6a68030b9adb022fc6b  refs/heads/fix/kaggle-push-silence-20261220
```

- 本报告是随后单独提交；分支最终头以 `git ls-remote origin refs/heads/fix/kaggle-push-silence-20261220` 为准。

`KAGGLE-PUSH-SILENCE-DONE`
