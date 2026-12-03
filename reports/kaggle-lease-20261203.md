# P1-S4A：Kaggle 租约控制器 `harness/kaggle_lease.py`

- 日期：2026-12-03
- 分支：`kaggle-lease-20261203`（基于 `origin/main` = `936b212`；**只推分支，不合 main、不部署**）
- 范围：控制器代码 + mock 测试 + 本报告。**不真起长驻 kernel**（真验证归 S3/S5）；
  真实 Kaggle API 只做只读冒烟（`kernels list`）。
- 对齐基线：bridge `main` @ `514724f`（leased-runtime 泛化：`kind=colab|kaggle|modelscope`、
  统一池打分、`floor.include_leased_pools` 缺省 `false`；**未部署**，等 S5 统一车）。

## 0. 结论

- 新增 `harness/kaggle_lease.py`：把「Kaggle batch kernel」建模成与 colab 同形态的租约
  实体（push → status 轮询 → 12h 上限/11h 排空 → 死亡接班），并发布与
  `colab-lease.json` **同 schema** 的 `kaggle-lease.json` 给 bridge 多源租约视图消费。
- 账号配置：`balsercamps` 唯一启用；`cozzy1146` 可列但默认禁用（P0 出站全挂）。
  token 只在进程内从 staging 路径读，**永不打印/落盘/进日志/进 argv**。
- nonce：由控制器向已部署的控制面 claim 端点（`127.0.0.1:8790`）签发（`harness.claim`
  的 `issue` 语义），只经 `KernelNonceChannel` 的 env / secrets 通道注入 kernel，
  **不写 kernel 代码、不写 kernel-metadata 明文、不写 dataset、不进日志**。
- 测试：新增 `tests/test_kaggle_lease.py`，全 mock（不触网、不读任何 staging token）。
  全量 pytest 失败集与基线逐条一致（见 §5）。

## 1. 设计

### 1.1 模块结构

```
KaggleAccount            账号配置（slug/token 路径/enabled/每日 starts 预算）
KaggleLeaseConfig        控制器配置（会话上限 12h、排空点 11h、接力延迟、状态/租约路径）
CliKaggleApi             Kaggle CLI 适配层（push/status/list/delete，可整体注入）
KernelNonceChannel       nonce 注入通道（env | secrets，默认 env）
LocalClaimIssuer         用 harness.claim 的 issue 语义签发 nonce（与 8790 共享状态目录）
KernelBuilder            生成 kernel 目录（bootstrap + metadata），保证无秘密
LeaseStore               租约记录持久化 + 原子发布 colab 同格式租约文件
StartBudget              每日 starts 计数（跨重启持久，≤10/天/号）
KaggleLeaseController    生命周期编排（reconcile 一次 = 一个 tick）
```

依赖注入：`KaggleApi`、`ClaimIssuer`、`now`、`clock` 全部可替换，测试完全离线。

### 1.2 租约生命周期

1. **启动**：选可用账号（enabled、预算未耗尽、无 holding 租约）→ 向控制面签发
   nonce → 构建 kernel 目录 → `kaggle kernels push` → 记账（starts+1，落盘）。
2. **轮询**：`kaggle kernels status <owner>/<slug>`，状态机
   `queued → running → complete|error`。`push` 后 REGISTER 超时（默认 30min）仍非
   `running` → 判死。
3. **12h / 11h**：`expires_at = started + 12h`；到 `started + 11h` 进入
   **draining**（停新会话，写租约 `draining=true`/`draining_since`），等空后删 kernel；
   到 12h 硬上限无论是否还有会话都删 kernel（会话随 kernel 结束）。
4. **死亡接班**：`error`/`complete`/REGISTER 超时 → 租约转终态 `lost`
   （写 `lost_reason`），同 tick 内按预算建接班 kernel；接班延迟目标 ≤5min
   （tick 间隔默认 60s + push 超时预算内），实测 mock 下为 0s。
5. **首次填充**：`reconcile` 会给每个 enabled 且无 holding 租约的账号补一个 slot
   （`provisioning` 开关可关），因此冷启动不需要手工 push。

### 1.3 租约文件（与 `colab-lease.json` 同 schema）

bridge `internal/sched/colab.go` 的 `ColabLease` 逐字段对齐（多一个 `kind`）：

| 字段 | colab 来源 | kaggle 取值 |
| --- | --- | --- |
| `backend` | 租约 `name` | `kaggle-<slug>` |
| `account` | 账号 | `balsercamps` / `cozzy1146` |
| `kind` | 多源加载按来源打标 | 显式写 `kaggle`（幂等，不依赖来源打标） |
| `id` | 12 位 hex | `<owner>/<kernel-slug>`（可反查 kernel） |
| `status` | starting/active/stopping/stopped/failed/lost | starting/active/**stopped**/**lost** |
| `degraded` | 探活中间态 | status 轮询连续失败 ≥2 次 |
| `role` | active/warm/pool | 恒 `active`（kaggle 无热轮转） |
| `draining` / `draining_since` | 排空标记 | 11h 排空点起为 true，`status` 仍为 `active` |
| `expires_at` | `int(now+ttl)` | `int(started+12h)` |
| `started` / `updated` | int 秒 | 同 |
| `accelerator` | 显示名 | `CPU`（Kaggle batch 无 GPU） |
| `endpoint` | Colab endpoint | 空（走 relay tunnel，不是直连） |

顶层 `{"version":1,"updated":<int>,"leases":[...]}`，0600 + 原子替换；**不含任何 token**。

**状态口径裁决**：bridge 的 `leaseLive` 只认 `active`/`starting`，终态是
`stopped`/`lost`/`failed`。因此本控制器**不引入 `dead`/`draining` 作为 status**：
死亡 → `lost`（`lost_reason` 记 `kernel_error`/`kernel_complete`/`register_timeout`）；
排空 → `status=active` + `draining=true`（对齐 bridge `ColabAdmission`
「只拒绝新会话、不驱逐运行中会话」）。这样多源视图无需为 kaggle 特判。

### 1.4 starts 预算

- 默认 `max_starts_per_day=10`（任务书口径），按**账号**计数；
- 状态文件 `<state_dir>/kaggle-lease-budget.json`（0600，原子写，默认
  `/tmp/.local/state/colab-lab/`，`COLAB_LAB_STATE` 可改）记录每个账号的 UTC 日期与
  starts 计数；跨重启持久，跨日自动清零；
- 预算耗尽 → 该账号不参与接班，控制器记 `budget_exhausted` 并保持现有租约。

### 1.5 nonce 注入通道（本刀裁决）

`KernelNonceChannel` 双模式：

1. **env（默认）**：nonce 明文只放进 `kaggle kernels push` 子进程的环境变量
   `BRIDGE_CLAIM_NONCE`（以及 `BRIDGE_CLAIM_URL`/`BRIDGE_CLAIM_BACKEND`），bootstrap
   从 env 读取后 `POST /v1/executor/claim`。kernel 代码文件、metadata、dataset 均不含明文。
2. **secrets**：kernel-metadata 写 `"secrets": ["BRIDGE_CLAIM_NONCE"]`（**只有名字，
   没有明文值**）；明文仍只经 push 子进程 env 交付给 CLI/操作侧，由 Kaggle 账号侧
   secrets 存储提供运行时值。若部署环境不支持 `secrets` 字段，回落 env 模式。

硬约束（测试逐条断言）：nonce 明文不出现在 kernel 代码、`kernel-metadata.json`、
dataset 目录、日志/状态文件与 `str(lease)` 里。**S3 需在 Kaggle 账号侧预置
`BRIDGE_CLAIM_NONCE` secret**（若走 secrets 模式），见 §6。

### 1.6 relay token

控制器**从不接触** relay token：kernel bootstrap 凭 nonce 向控制面领取，
token 只进 `bridge serve` 子进程环境；控制器只写 `BRIDGE_CLAIM_URL` /
`BRIDGE_CLAIM_NONCE` / `BRIDGE_CLAIM_BACKEND` 三个非长期凭据。

### 1.7 与现有 rotation 体系的接口

- 遵循 `harness/` 既有风格：单文件脚本、`sys.path` 自举、裸 import（`config`/`claim`）、
  `python3 harness/kaggle_lease.py <cmd>` 直跑；`python3 -m harness` 入口注册 `kaggle-lease`。
- 不接管 `RotationController`：colab 热轮转仍是唯一 rotation 路径；kaggle 控制器只
  发布租约文件，由 bridge 多源视图（`BRIDGE_KAGGLE_LEASE` /
  `~/.config/bridge/kaggle-lease.json`）消费。
- CLI：`status`（只读快照）/`tick`（一次 reconcile）/`run --interval`（长驻）/
  `smoke-list`（只读 `kernels list`）/`stop --id`（人工停机，不接班）。
  确需启动时才用 `tick`/`run`；本次交付**未运行** `tick`/`run`，未 push 任何 kernel。
- 配置沿用 `harness/executor-kaggle.json` 形态，新增 `harness/kaggle-accounts.json`
  （账号与预算；**不含 token 值，只含路径**）。

## 2. 交付物

```
harness/kaggle_lease.py        控制器（新增）
harness/kaggle-accounts.json   账号配置（新增；balsercamps 启用，cozzy1146 禁用）
harness/__main__.py            子命令注册（+1 行：`"kaggle-lease": "kaggle_lease"`）
tests/test_kaggle_lease.py     mock 测试（新增）
reports/kaggle-lease-20261203.md 本报告
```

## 3. 测试计划

全部离线 mock，不调用真实 Kaggle API、不读任何 staging token：

- push/status 轮询状态机（queued→running→complete/error）
- 12h 上限 / 11h 排空（draining 标记 + 删 kernel 时机）
- starts ≤10/天/号（跨日清零、跨重启持久、耗尽后不接班）
- 死亡判定与接班（REGISTER 超时、error、complete；接班延迟 ≤5min）
- 租约文件字段与 colab schema 对齐；原子写/0600；无 token
- claim 签发参数正确（backend=kaggle、TTL）且 nonce 明文不泄漏
- 账号禁用（cozzy1146）不参与调度

## 4. 真实只读冒烟

命令：`python3 harness/kaggle_lease.py smoke-list --account balsercamps`（只跑
`kaggle kernels list`；**不 push、不启动任何 kernel**，输出只有 `kernels=<n>`）。

结果：**N/A（未执行）**。本机 `~/.config/kaggle/token-staging-campsbalser` 与
`token-staging-cozzy1146` 均不存在（只 `test -f` 判断存在性，未读取任何字节），
命令按设计以退出码 3 提前返回「token 文件不可用，跳过只读冒烟」。
真实 push/REGISTER 验证归 S3。

## 5. 测试数字

环境：Python 3.13.18、pytest 8.4.2，命令
`python3 -m pytest -q --tb=no -p no:cacheprovider`。

| 项 | 结果 |
| --- | --- |
| 新增 mock 测试 | `tests/test_kaggle_lease.py` **30 passed**（全离线，无网络、无 token 读取） |
| 全量 pytest（第 1 次） | **25 failed, 949 passed**（495s） |
| 全量 pytest（第 2 次） | **25 failed, 949 passed**（失败节点逐条相同，稳定） |
| 失败集 vs 基线 | **逐条一致，无新增失败**（authoritative 25F） |

失败节点全部落在既有环境依赖用例上（`test_colab_auth` 8、`test_run_remote` 7、
`test_login_start` 4、`test_login_finish` 3、`test_env_report` 2、
`test_remote_runner` 2、`test_admin_app` 1、`test_config` 1，均为
`ModuleNotFoundError`/环境差异），与本次新增模块无关。

说明：实施前在本机抓到的一次本地基线是 26F，其中多出的
`tests/test_cpu_runner.py::CpuRunnerTest::test_abort_event_terminates_quickly`
（时序抖动）与 `tests/test_account_prep.py::AccountPrepDryRunTest::test_proxy_coverage_gap_reported`
（本机环境探测差异）在正式对比的两轮里都未复现；因此最终失败集是**基线 25F 的子集
且逐条相同**，没有引入任何新失败。

## 6. S3 验证时控制面需要预置的接线清单

1. **policy**：`~/.config/bridge/executors/kaggle-<slug>.json`
   `{"kind":"kaggle","lease_file":"~/.config/bridge/kaggle-lease.json",
     "listen":{"relay":18882,"backend":19006},"token_file":"<组B共用 token 文件>"}`
   多账号各自不同 `listen.backend`（19006 段内递增）。
2. **lease 文件**：控制器发布 `~/.config/bridge/kaggle-lease.json`（本报告 §1.3 schema）；
   控制面用 `BRIDGE_KAGGLE_LEASE` 可改路径。
3. **relay 组 B**：`bridge executor apply` 后重启既有 relay（自动派生 18882 组）；
   防火墙放行 18882；组 B 要求 `RequireLease`，kernel 侧 `bridge serve` 必须带
   `-lease-id` 或 `BRIDGE_RUNTIME_ID`（bootstrap 已写）。
4. **claim**：控制面 `127.0.0.1:8790` 的 `POST /v1/executor/claim` 已部署；
   控制器 `--claim-url` 指向它。
5. **Kaggle secrets**（仅 secrets 模式）：账号侧预置 `BRIDGE_CLAIM_NONCE`；
   默认 env 模式下由 push 环境注入，无需账号侧配置。
6. **sched**：`floor.include_leased_pools` 保持 `false`，直到 S5 启用门翻牌。

## 7. 已知边界

- Kaggle API 的 `save_kernel` 无 env/secrets 字段（本机 `kaggle` 2.0.2 实测），
  故 env 模式的实际运行时交付依赖 Kaggle 账号 secrets 或 push 侧封装；S3 需按
  §6.5 配置并在真机确认。
- 控制器不做热轮转（warm/pool），kaggle 只有 active→dead→接班。
- 真实验证（push/REGISTER/会话迁移）归 S3/S5；本刀只读冒烟。

## 8. 收尾核对（lane 隔离复验）

- 分支/提交：`origin/kaggle-lease-20261203` = `5aa8e88`（基于 `origin/main` = `936b212`，
  仅本 lane 的 5 个文件，不携带同目录 modelscope lane 的任何内容）。
- 复验方式：在 `/tmp/kl-verify` 独立 worktree（checkout `5aa8e88`，工作区干净）跑全量
  pytest 两轮 → 每轮 **25 failed, 949 passed**（391s / 同节点集），失败节点集与实施期
  记录逐条 `diff` 为空：**与基线 25F 一致，新增失败 0 条**。
- 新增用例单独跑：`tests/test_kaggle_lease.py` **30 passed**。
- 真实只读冒烟：仍为 N/A（staging token 文件不存在），未 push、未启动任何 kernel，
  未改动 main、未部署，未启动任何长驻进程。

KAGGLE-LEASE-DONE
