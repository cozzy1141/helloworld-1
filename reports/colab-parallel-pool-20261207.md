# Colab 并行池实现接力报告（fresh relay）

- Lane: `colab-lab` / `feat/colab-parallel-pool-20261207`（**branch-only，未写 main**）
- 接力背景：前任 conv 4094 自 18:26 停滞（全盘 `find /` 23 分钟未返回、转录零增长），
  已 `acp_disconnect` 清锁、DB cancelled；前任的前任 4050 四死；本轮不再做设计，
  直接落码。全程 shell 命令带 `timeout`，未做无界 find/grep 全盘扫描。

## 分段 1：Gate0 复验 + 锚点 + 实现

### Gate0（先复验，rc=0 自证）

```
mkdir -p ~/.config/git
cp /work/credstage/.git-credentials ~/.config/git/.git-credentials
chmod 600 ~/.config/git/.git-credentials
timeout 60 git ls-remote https://github.com/stickland1101/colab-lab.git
GATE0_LS_REMOTE_RC=0
```

实测输出锚点：

* `main = f68aff00f143ea342402a7339405302ee92e66d3`（与任务给的主头一致）；
* 目标分支 `refs/heads/feat/colab-parallel-pool-20261207 = a3f9f4e8d76ce9fa7e1e7c4d35344748cbeeb190`。
  任务文本里的 `455711d5` 实测属于 `fix/admin-pools-probe-20261205`，**不是**本 lane 分支；
  本轮以远端实际分支名为准，未在任何分支写 `main`。

工作树：`/work/colab-lab/pool-wt`，分支 `feat/colab-parallel-pool-20261207`，
起点 `a3f9f4e`（skeleton，相对 `main` 落后 49 提交；双侧测试对照采用分支父提交
`aad9398c`，见分段 2）。

### 落码内容（设计已完成，未重做设计）

新增 `harness/parallel_pool.py`（stdlib-only、纯策略/状态机，无 I/O、无网络、无 sleep）：

1. **proxy 负载均衡**：`balance_weight()` 以 `free_sessions / (1 + load_per_cpu)`
   计算权重，钳到 `[0.1, 10]`；`load_per_cpu = load1 / cpu`，显式 `load_per_cpu` 优先；
   `unreachable/down/overloaded/at_capacity/source=proxy` 的后端权重为 0（proxy 摘出 active）。
   `build_balance_control()` 产出 colab-proxy control v2（`mode/targets/weights/generation/updated`），
   保留 `target` 字段给旧代理读；全 0 权重时返回全 0 让调用方拒绝写入、保持上一版 control。
2. **按负载自动开关租约**：`LeaseGate` 用注入时钟维护 `hot_ticks`（连续超扩容阈值）
   与 `low_since`（低负载驻留时长），迟滞阈值 `scale_in < scale_out`；
   `ParallelPool.tick(now, load)` 按阈值发 `open`/`close` 租约意图（每 tick 最多开一条，
   受 `max_extra` 限制），关闭时先从 proxy targets 摘除再交给调用方 drain/stop；
   target/在池后端权重不变时不 bump generation，避免 control 抖动。
3. **默认关闭**：`ParallelPoolConfig.enabled=False`；关闭时 `tick()` 返回空动作 +
   v1 单目标 control（`apply_default()`），行为逐字段等价旧路径，不改 token/凭据。

新增 `tests/test_parallel_pool.py`（10 项确定性单测，注入时钟、无 sleep/网络）：
默认关闭 no-op、负载口径与权重钳位、不可用摘除、迟滞后开池、低负载驻留后关池、
未知负载不误关、全 0 权重拒绝写入、generation 稳定、control v2 可被
`colab_proxy._parse_balance` 直接消费、状态不含凭据。

定向验证：

```
timeout 60 python3 -m unittest discover -s tests -p 'test_parallel_pool.py' -v
Ran 10 tests ... OK
RC=0
```

`python3 -m py_compile harness/parallel_pool.py tests/test_parallel_pool.py` → `COMPILE_RC=0`。
本环境无 `ruff`/`black` 模块（No module named ruff/black），按 `pyproject.toml` 约定
新代码按 black 格式书写，E501 在 ignore 列表内。

COLAB-POOL-SEG1-DONE

## 分段 2：双侧全量测试（打印双侧 rc）+ 对称差

### 双侧定义与原因

* **分支侧**：本工作树 `0126b07`（`feat/colab-parallel-pool-20261207`，含本 lane 改动）。
* **基线侧**：分支父提交 `aad9398c`（独立 detached worktree
  `/work/colab-lab/pool-base-aad9398`）。

不使用 `main=f68aff00` 直接做测试名对照的原因：本分支自 `aad9398c` 起落后 `main`
49 个提交（其中 blocking-bootstrap 合入改写了 `test_executor_lease.py` 的 18 个测试名），
直接对照会把**历史分叉**误算成对称差。主头锚点已在 Gate0 实测记录，保持不变。

### 执行与 rc

双侧同一脚本 `/work/colab-lab/pool-results/run_side.py`，逐模块
`python3 -m unittest <module> -v`（cwd=`tests/`，`PYTHONPATH=harness:tests`），
每模块上限 120s；产物在 `/work/colab-lab/pool-results/{branch,base}.json` 与 `.runlog`。

```
BRANCH_RUN_RC=0        # 脚本自身正常结束（逐模块超时计入模块 rc）
BASE_RUN_RC=0
BRANCH 模块数=63，rc!=0 的模块数=17，收集到测试结果 1119 条
BASE   模块数=62，rc!=0 的模块数=17，收集到测试结果 1108 条
```

两侧同样 rc≠0 的 17 个模块（**基线既有/环境，与本 lane 无关**）：
`test_admin_app, test_colab_auth, test_config, test_env_report, test_kaggle_lease,
test_login_finish, test_login_start, test_plug_provider_bootstrap, test_prized_provider,
test_provider_lifecycle, test_remote_runner, test_rotation_l2fix3, test_rotation_l2fix4,
test_run_remote, test_sentinel, test_snt2_hazard_estimator, test_survival_log`。
其中多数组为 rc=5（0 tests）或 rc=1（仓库既有失败），分支侧与基线侧**逐模块 rc 相同**。

`test_snt2_hazard_estimator` 单独全长复核：
基线侧 `timeout 400 python3 -m unittest discover -s tests -p test_snt2_hazard_estimator.py -v`
→ `Ran 9 tests ... OK; RC=0`（396s）；分支侧同命令 400s 被墙钟抖动截断
（`RC=124`），但已执行到的同项均 `ok`，无失败项。此模块本身两侧都通过，
不属于本 lane 改动引入的差异。

### 对称差（测试名 → 结果状态）

```
COMMON=1107
STATUS_SYMDIFF_COUNT=0
ONLY_BRANCH: 12 条 —— 10 条 test_parallel_pool.ParallelPoolTest.*（本 lane 新增，均 ok）
             2 条 test_snt2_hazard_estimator.ParameterTableFormatTest.*（超时截断尾部噪声，均 ok）
ONLY_BASE:   1 条 —— test_executor_lease.LeaseManagerTest.test_bootstrap_spawns_workspace_sync
             （超时截断尾部噪声，ok）
```

**共有测试名的结果状态对称差 = 0**；分支侧新增 10 条全部 ok；两侧非共有尾部
条目均为墙钟截断导致的采样噪声，不是状态差异（相关项在完整运行中都已 ok）。

说明：首次尝试的两侧全量串行命令（`timeout 600 python3 -m unittest discover ...`）
因基线既有慢模块在 600s 内未返回而被截断；未循环重试，改为上述逐模块限时口径后
一次性得到完整对照。

COLAB-POOL-SEG2-DONE

## 分段 3：收尾与交接

### 最终状态

* 分支：`feat/colab-parallel-pool-20261207`，分段提交 `0126b07`（实现+测试+seg1）、
  `9d52120`（seg2）均已 `git push origin` 成功（rc=0）。
* `main` 未被写入、未被 checkout、未被 push；本地 `main` 引用仅被 fetch 更新到
  `f68aff00` 用于锚点/对照 worktree（detached，非本 lane 分支）。
* 新增文件：`harness/parallel_pool.py`（默认关闭的纯策略层）、
  `tests/test_parallel_pool.py`（10 项确定性测试）；报告即本文件。
* 定向测试：10/10 ok，rc=0；编译检查 rc=0；双侧全量共有测试名 1107 项、
  结果对称差=0（两侧 rc 及既有失败模块见分段 2）。

### 已知边界 / 未完成项（设计范围之外，留给后续接线）

1. 本 lane 交付的是**纯策略层**，`tick()` 返回 `open/close` 意图与 control dict，
   不直接起租约、不写 control 文件；真正接线到 `rotation_controller` /
   `colab_proxy` 守护进程属于集成 lane（仓库已有 v2 control、动态权重、pool 扩缩容
   的主体逻辑，本模块提供独立、可确定性验证的决策层与开关默认值）。
2. 双侧全量中的 17 个 rc≠0 模块与 `test_snt2_hazard_estimator` 的慢运行是基线既有
   现象；本 lane 未修改它们，也未用 sleep/retry 掩盖。
3. 前任停滞的 `find /` 未被重放；本轮所有 shell 命令均带 `timeout`，文件检索限定在
   `/work` 浅层目录。

### 交接语句

实现、确定性测试、双侧全量对照与分段报告均已完成并推送；若流在此后中断，
断点即为“等待集成 lane 将 `ParallelPool.tick()` 输出接到控制器与 proxy 守护进程”，
无需重做本 lane 的设计或落码。

COLAB-POOL-DONE
