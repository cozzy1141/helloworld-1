# kaggle 侧 relay agents 恒为 1 / 隧道抖动 / 逐 slot 注册名修复（2026-12-12）

- Lane：`fix/kaggle-agents-still-one-20261212`，合入目标 **beta**（不合 main，不部署）。
- Gate0：hostname `d616546cf4e2`（存量租约宿主，非控制面 hcss-ecs-47d5）；
  `/work` 在位；staged 凭据 `/work/gitcred-stage/.git-credentials` 在位 → 通过。
  隔离目录 `/work/colab-lab-kaggle-agents-20261212`；临时文件只在
  `/tmp/lane-kaggle-agents-20261212`；`df -h /work` 108G 可用（≥20G）。
- 基线：`origin/beta = 6903258`（即 4648 拨入修复所在部署头）。
- 未重启任何 kaggle 控制器 / kernel，未使用控制面 SSH，未触网部署。

## 1. 现场（12-12 14:25 观察，作为本 lane 输入）

- relay 18882（kaggle）`agents=1`，裸名 `kaggle`；隧道分钟级抖动
  （uptime 0s → 11s，remote 变、host 身份 `a68e7d0dd784`→`63620c527f2c`）。
- 19020 `/v1/health` 200（free 2）但 host 身份分钟级翻转。
- kaggle-lease 5 个 active kernel（balsercamps-1..5），只有 1 个活 executor 挂裸名。
- relay 日志：`FENCE-REJECT name=kaggle-balsercamps / -3 / -4 gen=0 token= current=none`，
  以及 `BACKEND kaggle-balsercamps-3/-4 空载，拒绝连接`。
- colab 侧 relay 18881 `agents=2`（colab-b/colab-c）正常 —— 对照面。

## 2. 根因（代码级证据链）

**E1 — 注册名把槽位身份丢掉了（决定 agents 恒为 1）。**
`kaggle/bootstrap.py:81` 与 `harness/kaggle_lease.py:369` 都写着
`_FIRST_CLASS_REGISTER_NAME = "kaggle"`：`register_name_from_lease_id()` 命中生产
lease_id 形态 `bridge-kaggle-<slug>-<slot+1>-<stamp>` 时**无条件返回裸 `kaggle`**。
于是 5 个槽位的 lease 行 `Backend` 与 5 个 kernel 的 `-name` 全是同一个字符串。

**E2 — relay 对同名注册是后到顶替（决定 agents=1 + 抖动形态）。**
12-10 报告已由 bridge 源码核实（`internal/relay/relay.go:994` 同名顶替并打
`REGISTER-REPLACED`）。5 个槽位轮番注册同一个名字 → 任一槽位重连就踢掉其他槽位
的隧道 → 观测面正好是 `agents=1`、uptime 反复归零、host 身份分钟级翻转。

**E3 — 每个槽位的端口是独立的，裸名只对应其中一个（决定“空载拒绝连接”）。**
`harness/relay-backends/kaggle-balsercamps{,-2..-5}.json` 给出
`19018 / 19020 / 19021 / 19022 / 19023` 五个后端口，名字分别是
`kaggle-balsercamps{,-2..-5}`。裸 `kaggle` 只挂其中一个口，其余槽位口必然长期
空载 → 与 `BACKEND kaggle-balsercamps-3/-4 空载，拒绝连接` 完全对应。

**E4 — 4648 的逐槽位开关默认关，生产 5 槽位等于没开。**
`harness/kaggle_lease.py:291`（基线）`per_slot_register_names` 默认
`KAGGLE_PER_SLOT_REGISTER_NAMES=False` → `_start_lease()` 走 E1 的裸名分支。
「账号并发槽位数」这个唯一能判定的信号没有参与决策，于是 5 槽位账号
结构性地不可能出现 `agents>=2`。

**E5 — FENCE-REJECT `gen=0 token= current=none` 是 name↔lease 绑定分叉的指纹。**
bridge 侧 fence 校验（`verifyLeaseInFiles` / `leaseBackedName`，见 12-10 报告
§设计）按**注册名**去活跃租约里找条目；注册名与租约行 `Backend` 分叉、或注册
未携带代际/凭据（`gen=0 token=`）且 relay 侧无对应 `current` 时会拒绝注册。
本仓库**不含** fence 实现（bridge 二进制/Go 仓不在本机），故本 lane 只在
kernel 侧把「名字来源 / 派生名 / lease_id / claim 声明的名字」逐行打出来，
让下一次 `current=none` 能立刻判定是控制面名字漂移还是 kernel 侧回退。

**E6 — 永久拒绝被当成瞬时失败重试（放大抖动）。**
基线 `start_bridge()` 对“启动 2s 内退出”一律标记失败，`start_bridge_with_retry()`
用同一个名字退避重试 3 次。fence/授权类拒绝重试同一名字只会反复顶替隧道
（再多几次 `REGISTER-REPLACED`），并烧掉 kernel starts 配额。

## 3. 改动

### 3.1 `harness/kaggle_lease.py` — 多槽位注册名改为「自动」

- `per_slot_register_names` 改为**三态** `bool | None`：
  - `None`（未设 env，默认）→ 自动：账号 `max_concurrent > 1` 时按槽位起名，
    单槽位部署仍派生裸 `kaggle`（P1 行为逐字不变）；
  - `True` / `False` → 显式强制（保留 `KAGGLE_PER_SLOT_REGISTER_NAMES` 逃生开关）。
- 新增 `KaggleLeaseConfig.per_slot_names_for(account)` 与控制器
  `_register_name_for(account, slot, lease_id) -> (name, name_mode)`；
  `_start_lease()` 改用它，并保证 **lease 行 `Backend` == claim 下发的
  `register_name` == kernel `-name`**（三处同源，E5 的分叉面直接从源头消掉）。
- `started` 日志增加 `name_mode=slot|shared`（按行即可判断该租约是逐槽位名还是
  共用裸名）。
- `register_name_collision` 日志加 `hint=`：裸名冲突直接给出
  “多槽位需逐槽位唯一名（`KAGGLE_PER_SLOT_REGISTER_NAMES=1` 或
  `max_concurrent>1`）+ relay 策略模板”的可执行指引。

生产形态（`harness/kaggle-accounts.json`：balsercamps `max_concurrent=5`）下自动
得到 `kaggle-balsercamps{,-2..-5}`，与 5 份策略端口一一对应；这正是 12-10
注册名修复的设计本意，不回退其结论。

### 3.2 `kaggle/bootstrap.py` — 逐 slot 可归因 + 永久拒绝不重试

- 新增 `__KAGGLE_REGISTER_EVIDENCE__`（`_apply_claim` 时输出）：`name` /
  `name_source` / `lease_id` / `lease_source` / `claim_name` / `derived_name` /
  `claim_keys`（**只列 claim 文档里 fence/gen/lease/name 相关键名，不含任何值**）。
- 新增 `__KAGGLE_REGISTER_SHARED__`：注册名是裸 `kaggle` 但 lease_id 是生产槽位
  → 直接标注 `hint=relay-agents-max-1`（“只挂 1 个”的现场指纹）。
- 新增 `__KAGGLE_REGISTER_DIVERGE__`：claim 下发名 ≠ lease_id 派生名时输出，
  `severe=1` 专指“claim 又退回裸 kaggle 而租约本应逐槽位”（真会重现冲突）；
  正常多槽位路径（claim 名逐槽位、派生名裸 kaggle）为 `severe=0`，不误报。
- serve 证据过滤器补 `FENCE|fence|gen=|current=`，使
  `FENCE-REJECT name=... gen=0 token= current=none`、隧道关闭原因逐行进 kernel 日志。
- `__KAGGLE_DIAL_FAIL__` 增加 `name=` 与 `reason=transient|<分类>`；
  新增 `_permanent_dial_rejection()`（fence / lease mismatch / register rejected /
  name not allowed / 401 / 403）与 `__KAGGLE_DIAL_PERMANENT__`：
  **永久拒绝立即收工不再重试**（不再制造同名顶替），瞬时失败仍走既有指数退避。
  `空载` 明确**不**归为永久拒绝（它是 relay 侧“该后端还没执行端”的提示）。

token / nonce 纪律不变：新增输出只有名字、来源、lease_id 与键名；token 仍只经
claim 响应进 serve 环境，不进 argv / emit（既有接线测试继续覆盖）。

## 4. 测试

新增（全部离线、确定性）：

- `tests/test_kaggle_lease.py`（+5）：5 槽位账号自动逐槽位唯一名且与
  `relay-backends` 名字/端口（19018/19020-19023）逐一对应；claim 下发名 == 租约行名；
  单槽位账号仍裸 `kaggle`；env 显式 `0/1` 压过自动判定；非法 env 值回落到自动；
  裸名冲突日志带 `hint=shared_register_name`。
- `tests/test_kaggle_bootstrap_register_wiring.py`（+8）：注册证据行内容
  （含 `claim_keys`，token 值不出现）；生产槽位裸名 → `__KAGGLE_REGISTER_SHARED__`
  `slot=4`；`severe=1/0` 的 DIVERGE 判定；非生产 lease 不出 SHARED/DIVERGE；
  永久拒绝分类表（`FENCE-REJECT`→`fence_reject`、lease 不符、403；
  `空载` 不算永久）；`FENCE-REJECT` 时**只尝试 1 次**并输出
  `__KAGGLE_DIAL_PERMANENT__`；瞬时失败仍重试成功；serve 证据能抓到
  `FENCE-REJECT ... current=none` / `空载` / `tunnel closed`。

结果：

- 定向：`121 passed`（kaggle_lease + bootstrap register wiring + bootstrap mjs +
  tunnel host）。
- 相关面：`230 passed`（`-k "kaggle or provider_status or claim or enospc or plug"`）。
- 全量对比（同一租约、同一命令）：
  - 分支：`25 failed, 1763 passed, 8 skipped, 66 subtests passed`（494s）
  - 基线 `origin/beta 6903258`（独立 worktree）：`26 failed, 1748 passed, 8 skipped, 66 subtests passed`（410s）
  - 失败集 diff：基线多 1 条
    `test_executor_lease.py::LeaseManagerTest::test_maybe_rotate_switches_before_expiry`
    —— 该例时间相关、**单独重跑在两个工作树里都会随机通过**（预存 flake），
    分支失败集是基线失败集的严格子集，**无新增失败**。25 条均为环境类
    （`ModuleNotFoundError: mcp_server_colab_exec`、HOME/tmp 相关 config、
    login_*、run_remote 等，与 12-10/12-12 报告所列同集合）。

## 5. 回测边界（只合 beta，不部署）

- 本 lane 只做代码级修复 + 诊断；**不部署、不重启 kaggle 控制器/kernel**。
- 部署后复验标准（未满足不算落地）：
  1. relay 18882 `agents >= 2`，且构成正确：出现
     `kaggle-balsercamps{,-2..-5}` 中至少 2 个不同名字的 agent，
     **不再是单个裸 `kaggle` 在抖动**；
  2. 19020（`kaggle-balsercamps-2`）`/v1/health` 的 host 身份稳定（分钟级不再翻转），
     19018/19020-19023 中不再出现“空载，拒绝连接”；
  3. relay 日志 `REGISTER-REPLACED name=kaggle`（裸名）归零；若仍有
     `FENCE-REJECT ... current=none`，用 kernel 日志新行
     `__KAGGLE_REGISTER_EVIDENCE__` / `__KAGGLE_REGISTER_SHARED__` /
     `__KAGGLE_REGISTER_DIVERGE__ severe=0|1` 判断是控制面名字漂移还是 kernel 回退；
  4. 真实 lane 在 kaggle 后端跑通（`CONNECT` + `turn_end`）。
- 生效前提（**需要主会话决定**）：
  1. 控制器进程需重启才会加载新代码（`kaggle_lease` 模块导入即定值），
     且**存量 kernel 不会改名**：在跑的前代 kernel 仍按旧 claim 名注册，
     逐槽位名只在接班/新起租约后生效；
  2. relay 侧必须已装 5 份 `relay-backends/kaggle-balsercamps{,-2..-5}` 策略
     （现场日志已显示 `kaggle-balsercamps`/`-3`/`-4` 后端存在，故视为已装；
     若未装，新名会被白名单拒绝——此时可临时 `KAGGLE_PER_SLOT_REGISTER_NAMES=0`
     回到裸名单后端行为）；
  3. `FENCE-REJECT gen=0 token= current=none` 的 fence 实现在 **bridge 仓**
     （本机无源码）：本 lane 无法修改，也**没有**为 kernel 发明 fence 环境变量。
     如果部署后仍有 `fence_reject`，需要在 bridge 车道确认 fence 的
     gen/token 来源（是否要求注册携带租约代际）——这是**主会话**决策项，
     不能靠在 colab-lab 里猜变量名解决。

## 6. 结算

- 改动文件：`harness/kaggle_lease.py`、`kaggle/bootstrap.py`、
  `tests/test_kaggle_lease.py`、`tests/test_kaggle_bootstrap_register_wiring.py`、
  `reports/kaggle-agents-still-one-20261212.md`。
- 合入 beta 一次 push；不合 main、不部署、不重启控制器/kernel。
- 合入后以 `git merge-base --is-ancestor` 核实修复分支是 `origin/beta` 祖先，
  再删远端与本地分支。
