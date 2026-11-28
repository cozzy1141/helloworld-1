# 池动态权重 / 扩容 OR 门 / 缩容守门：阻塞证据（2026-11-28）

## 状态：BLOCKED — 未实施任何代码改动

分支：`fix/colab-pool-weights-scaleout-20261128`，基线 `340d00d`（P0 三项）。
未改 `harness/rotation.py` / `harness/rotation_controller.py` / `harness/colab_proxy.py`，
未写新单测，未重建镜像/容器，未 push、未合 main。

## 阻塞点：`_select_target` 完全不使用 weights

任务书要求“权重随负载变化并让 proxy 连接分布向凉端倾斜”，同时要求
“不要重写 proxy 选路，除非证实 `_select_target` 根本不用 weights（那时写清证据再动）”，
以及“遇到阻塞先停下写清证据，不要猜着改”。核实结果如下：

1. `harness/colab_proxy.py:402-409`：

   ```python
   def _select_target(self) -> str | None:
       """为一条**新**连接选上游：最少实时连接，平局取字典序首个。"""
       ...
       return min(self._active, key=lambda name: (self._counts.get(name, 0), name))
   ```

   选路键只有 `_counts`（实时连接数）和名字；`self._weights` 未出现。

2. `harness/colab_proxy.py:299-338` `_parse_balance`：weights 只用于两件事——
   `active = [name for name in targets if weights[name] > 0]`（正权重=入候选集）
   和全 0 时拒绝切换。**非零权重之间不做概率分配**。

3. `self._weights` 的全部引用（rg 全仓）：`:192` 初始化、`:375` unchanged 比较、
   `:385` 保存、`:396` 日志、`:493` status 回显。没有任何选路消费点；
   `harness/rotation_controller.py` 的 weights 也只是写进 control / state。
   全仓只有 `harness/colab_proxy.py`、`harness/rotation_controller.py`、两组单测提及 weights。

4. 模块 docstring `harness/colab_proxy.py:36-38` 明确写了现有语义：
   “权重 `<= 0` 的目标摘掉，在剩余目标里取 `_counts`（实时连接数）最少的；
   平局取名字字典序首个”。`tests/test_colab_proxy.py:229` 的
   `test_balance_picks_least_connections` 也锁定的是这个语义（1:1 权重下按最少连接轮转）。

**后果**：只在控制器侧写动态权重（即使 0.6 : 5.6 写进 control v2、generation 递增、status
回显）不会改变任何一条新连接的落点；部署验证清单里的“proxy 连接分布向 c 倾斜”必然不成立。
按任务书的停止条件，此处停下等待明确决策，不猜着改 proxy 选路。

需要主会话二选一（或另行指示）：
- A：授权最小改动 `ColabProxy._select_target` 为按 weights 的加权选择（并同步改
  `tests/test_colab_proxy.py` 里锁定 least-connections 的旧测试），再继续任务 1/2/3；
- B：把“动态权重”的验收口径改成只做“权重 0 = 摘除/恢复”的准入信号，连接倾斜改由
  其他机制实现，并相应改写部署验证清单。

## 基线核实

- 本会话的 `/home/collin/colab-lab`（控制面）与 `/work/colab-lab`（执行面）初次均未见仓库，
  只有执行面 `.pi/mcp.json`。为满足“必须从 340d00d 建分支”，从
  `https://github.com/stickland1101/colab-lab.git` 检出 `340d00d` 到 `/work/colab-lab`
  后再建分支；`git log --oneline -5` 与 `git status -sb` 已核对。
  **分支目前在执行面本地；控制面如需保留需同步。** 本会话尝试 `workspace_sync push`
  失败（ssh 到 8.219.203.228:22 超时）；控制面 `/home/collin/colab-lab` 为只读且目录不存在
  （`workspace_write` 报 `Read-only file system`），因此无法在本会话把分支交付到控制面本地。
  未触碰 newapi 或现有未提交的 `harness/executor-colab.json` /
  `harness/relay-backends/colab-*.json`。

- 基线单测（改代码前）：

  ```
  cd /work/colab-lab
  PYTHONPATH=tests python3 -m unittest test_rotation test_rotation_controller \
      test_rotation_rescue test_colab_proxy
  # Ran 155 tests in 5.717s — OK
  ```

## 若获授权，计划口径（尚未实现，不视为已交付）

- 权重公式：`weight = clamp(free_sessions / (1 + load_per_cpu), 0.1, 10)`；
  15:40 实测 b：`9/(1+13.4)=0.63`，c：`20/(1+2.6)=5.56`（方向正确）。
  load 缺失→该端 1.0；全 0/全无效→控制器拒绝写入并保持上一组权重。
- 扩容：`hot_all` → 任一后端 hot 连续 `scale_out_ticks`，**或**任一后端
  `reject_ticks >= POOL_REJECT_TICKS(2)`；starting / 轮转 lead 窗口 / 每 tick 1 台 /
  4 账号天花板 / 失败账号当轮不重选等守门不变。
- 缩容三条守门：全局热（active 或任一 pool hot/rejected）不缩；租约寿命
  `expires_at − 39600`（TTL 11h）不足 30 分钟不缩（10 分钟低负载窗口 + 余量）；
  只挑 `connections == 0` 的成员。其余语义不变。
- 回滚：不重建镜像时无需回滚；如需回退代码，回到 `340d00d` 重建镜像并重新打
  `ghcr.io/stickland1101/colab-lab:latest`；上一版 tag `pre-p0-20261128` 对应 P0 之前，
  当前线上 `3ba2bea08938` 对应 `340d00d`。

---

## 实施更新：任务 1 — proxy 加权选路 + 控制器动态权重（用户已选 A）

用户批准 A 后，`_select_target` 的选路键从 `连接数` 改为 `连接数 / 权重`，
平局仍取名字字典序。取舍说明：

* 选择“加权最少连接”（`min(counts / weight)`）而不是随机加权或纯权重轮询：
  它保留了“活动连接数”这个最直接的负载信号，等权 (1:1) 时与旧版最少连接
  行为**逐连接一致**（旧测试 `test_balance_picks_least_connections` 改名为
  `..._with_equal_weights` 后继续锁定该退化语义）；权重只改变比值斜率，
  不会在连接堆积时把新连接继续压到热端。
* 没有引入 EWMA / 随机抖动：proxy 是纯 TCP 透传进程，不解析 HTTP，短连接
  场景下 `count/weight` 已足够让分布倾斜；引入更多状态会让“权重变化即时
  生效”难以验证，也增加回滚复杂度。
* 权重 `<=0` 的端仍由 `_parse_balance` 摘出候选集，`_select_target` 再做一次
  防御性跳过；全 0 仍拒绝切换，保持上一组有效目标集（原行为不动）。

控制器动态权重：

```
weight = clamp(free_sessions / (1 + load_per_cpu), 0.1, 10)
```

* `free_sessions` 优先取健康快照的显式字段，否则由 `max_sessions - sessions`
  派生；二者任一读不到时该端权重回落 1.0。
* `load_per_cpu` 读不到（entry 缺失 / None / 非有限）时**只**回落 1.0，绝不
  根据连接数猜负载；`load_per_cpu` 由控制器 `_update_pool_load_state` 从
  `load1/cpu` 预计算并写进快照。
* 权重全部 `<=0`/非有限时，`_apply_dynamic_weights` 与 `_set_proxy_targets`
  双重拒绝写入（alert `proxy_all_zero_weights`），generation 不 bump，上一组
  有效权重保持。
* 每次 tick 在 `_ensure_proxy_target` 之后写 control v2；`state.proxy.weights`
  与新增的 `state.proxy.weight_inputs`（每端 load / free_sessions / weight）
  随 `_write_state` 回显，generation 只在内容真的变化时递增。

15:51 实测验算（配置阈值 `scale_out_load_per_cpu=7.5`，不是代码默认 3.5）：

* colab-b：`free_sessions=13`，`load1/cpu=17.49/2=8.7` →
  `13/(1+8.7) = 1.31`；
* colab-c：`free_sessions=23`，`load1/cpu=0.39/2≈0.2` →
  `23/(1+0.2) = 19.17`，clamp 到 `10`；
* `b (1.31) << c (10)`，方向正确：新连接明显倾向凉端 c。单测用等价的
  `b=13/14≈0.93`、`c=23/3.6≈6.39` 验算同一公式（未触及 10 的上限）。

## 实施更新：任务 2 — 扩容 OR 门

`_pool_scale_out` 的 `hot_all = all(...)` 改为 `hot_any = any(...)`：任一在池
后端连续 `scale_out_ticks` 个 tick 每核 load 超 `scale_out_load_per_cpu`（线上
7.5），或任一后端连续 `POOL_REJECT_TICKS=2` 个 tick 因 load 拒新会话，就扩 1 台。
两端都凉（低于阈值、无拒接）时不扩；`hot_ticks` 攒够但负载已回落也不扩。

守门一条未松：pool 有成员 STARTING 不扩；`_in_rotation_lead_window` 内不扩；
每 tick 至多 1 台（`plan()` 只有一个 CreateLease）；4 账号天花板由
`pick_account` + holding 账号自然约束；失败过的 pool 账号当轮不重选；无可用
账号时保留 `pool_no_account` Alert 语义（无空闲号静默、有空闲号但不可用才告警）。

单测变化：原 `test_scale_out_all_pool_members_must_be_hot` 断言与新语义直接冲突，
改名为 `test_scale_out_any_pool_member_hot_is_enough`（b 热 c 凉仍扩）；新增
“两端都凉不扩”与“某端 2 tick 拒接、另一端不热也扩”两条。

## 实施更新：任务 3 — 缩容守门（防建杀循环）

`_pool_scale_in` / `_pool_low_enough` 增加三条同时满足才缩的守门：

1. **全局门**：`_pool_globally_hot` 检查 active 与所有在池后端的快照，
   只要任一 `_pool_hot`（连续 tick 超扩容阈值 7.5/核）或 `_pool_rejected`
   （连续 2 tick 拒接）为真就不缩。与任务 2 的扩容 OR 门对称：**热就扩、
   热就不缩**；active 不再被缩容逻辑忽略（原 bug：b 10.6/核仍照杀 c）。
2. **最短寿命 30 分钟**：`_pool_age_s = now - (expires_at - 39600)`，TTL 11h
   按租约既有口径；寿命不足 1800s 或 expires_at 缺失/非有限（推不出）一律
   不参与缩容。取 30 分钟的依据：`scale_in_minutes=10` 的低负载窗口本身
   只有 10 分钟，新建租约“出生即低负载”，11 分钟即满足旧口径（与 06:36
   建 / 06:47 停、07:04 建 / 07:15 停的两次误杀一致）；30 分钟 = 10 分钟
   窗口 + 20 分钟余量，且远小于租约 11 小时寿命，不影响正常池周转。
3. **连接数守门**：候选必须 `connections == 0`；读不到也按未知保守不缩。
   已有 `_pool_drain_actions` 继续负责已 draining 成员归零/超时停，不重复
   造停租约逻辑。

其余语义未变：一次只 drain 一个、最闲优先（load/sessions/name 排序）、
会话数低于上限一半、已有成员在退出时不再挑第二个、draining 超时路径不变。

单测变化：既有 scale-in 用例的 pool 租约原本没有 expires_at，且负载快照没有
connections，按新守门会被判为“寿命未知/连接未知”而跳过；测试辅助
`pool_lease` 改为默认老成员（`expires_at = NOW+36000`），相关 load_entry
补 `connections=0`，这是新语义要求的对齐而非放宽断言。另加新成员 10 分钟
不缩、寿命未知不缩、active 热/拒接不缩、有活连接不缩、全凉老成员正常缩
五条回归。

---

# 实施报告（2026-11-28，第二路）

## 分支与提交

* 分支：`fix/colab-pool-weights-scaleout-20261128`（未新建分支，未 push、未合 main、未部署）。
* 基线核对：分支名匹配；任务书写的 HEAD `2709506` 在仓库任何 ref 中都不存在。
  实际 HEAD 是 `6b0b371 docs(pool): record blocker evidence before dynamic weights work`，
  其父提交正是任务书指定的 `340d00d`（P0 三项）；该提交即上一路写本设计说明
  阻塞证据的提交。按“设计说明在其基础上续写”的要求，以实际 HEAD 为基线继续，
  未另起分支、未回退提交。
* 本次提交（顺序即实施顺序）：
  1. `0a2020c` fix(proxy): route by connection/weight and publish load-derived weights
  2. `c47d7cb` fix(pool): scale out when any serving backend is hot or rejecting
  3. `f626cd1` fix(pool): guard scale-in with global heat, lease age and connections
  4. 本报告提交（实施报告，即本提交）
* 未触碰工作区已有的 `harness/executor-colab.json` 与
  `harness/relay-backends/colab-*.json`；本次提交只含上述代码/单测/报告文件。
  未自己往控制面推代码（远端写控制面路径此前实测 Read-only），由协调员取回分支。

## 单测结果

基线（动手前，`cd /work/colab-lab`）：

```sh
PYTHONPATH=tests python3 -m unittest test_rotation test_rotation_controller \
    test_rotation_rescue test_colab_proxy
# Ran 155 tests in 3.715s — OK
```

改后同一条命令：`Ran 166 tests in 3.458s — OK`（+11 条：权重 4、扩容 2、缩容 5）。
分步验证：任务 1 后 159 tests OK；任务 2 后 rotation 59 tests OK；任务 3 后全量 166 OK。

语义冲突而改动的旧测试及原因：

* `test_balance_picks_least_connections` →
  `..._with_equal_weights`：等权时仍是最少连接，名字说明它锁定的是退化语义；
  新增权重悬殊倾斜用例。
* `test_scale_out_all_pool_members_must_be_hot` →
  `..._any_pool_member_hot_is_enough`：all-hot 与批准的 OR 门直接冲突。
* `test_scale_out_creates_pool_lease_and_adds_proxy_target` 的 generation 1→2：
  动态权重与 targets 各 bump 一次 generation；target 仍是 colab-a。
* scale-in 既有 fixture 补 `expires_at` 与 `connections=0`：新守门要求寿命和连接
  状态可判定，未知按保守不缩，不能继续用缺省值蒙混。

## 权重公式、验算与选路取舍

公式：`weight = clamp(free_sessions / (1 + load_per_cpu), 0.1, 10)`。
15:51 实测：b `13/(1+8.7)=1.31`，c `23/(1+0.2)=19.17 → 10`；方向正确。
配置阈值用线上 `7.5/核`（单测配置值），不把代码默认 3.5 写进语义。
load 读不到回落 1.0；全 0/全无效拒绝写入并保留上一组；state_proxy 的
`weights`/`weight_inputs` 回显。选路取 `min(连接数/权重, 名字)`：等权等价于旧最少
连接；非零权重只改变比值斜率，不做随机抽样、不引入 EWMA 状态，代价是新连接
在极短连接场景下分布是渐进倾斜而非严格按权重比例，但可观测、可回滚。

## 扩容判定变化

`hot_all` → `hot_any`；任一在池后端连续 `scale_out_ticks` 超 `7.5/核`，或连续
`POOL_REJECT_TICKS=2` 因 load 拒新会话，即扩 1 台。starting / lead 窗口 /
每 tick 1 台 / 4 账号天花板 / 失败账号当轮不重选 / `pool_no_account` 告警语义
全部保留。

## 缩容守门与 30 分钟取数依据

全局热不缩（active 或任一 pool 成员 `_pool_hot`/`_pool_rejected`）、寿命 ≥30 分钟
（`expires_at-39600`，未知不缩）、`connections == 0`（未知不缩）三条同时满足；
其余一次一个、最闲优先、会话低于上限一半、drain_timeout 停租约语义不变。
30 分钟 = 10 分钟低负载窗口 + 20 分钟余量，且远小于 11h 租约寿命；两次误杀
（06:36→06:47、07:04→07:15）都落在 10~11 分钟，正是新门要挡的窗口。

## 构建命令与回滚（部署由主会话低峰执行，本次未执行）

按 Dockerfile/既有流程在仓库根目录构建并打 tag：

```sh
docker build -t colab-lab:local .
docker tag colab-lab:local ghcr.io/stickland1101/colab-lab:latest
# 由主会话低峰推送 + 重建容器 colab-colab-lab-1；本会话不 push、不重建、不重启
```

镜像 digest 关系：当前线上 `ghcr.io/stickland1101/colab-lab:latest` =
`3ba2bea08938`，由 `340d00d`（P0 三项）构建；`pre-p0-20261128` 是 P0 之前的
上一版 tag，比 `3ba2bea08938` 更早。本次三种代码改动都未进镜像。
回滚优先级：先切回已验证的当前线上 digest `3ba2bea08938`（即丢弃本次三提交
后的镜像，回到 P0 版），只有 P0 本身需要回退时才用 `pre-p0-20261128`。
回滚后仍需重建 `colab-colab-lab-1` 才会生效。

## 部署验证清单（交接给主会话）

1. `state.proxy.weights` / `colab-proxy-status.json` 的 weights 随负载变化；
   b 热 c 凉时 `w_b < w_c`（15:51 数据应 ≈1.3 : 10），`generation` 递增。
2. b 单点热（13/核、连续 3 tick）或连续 2 tick 拒接时扩容，lease manager 新建
   `role=pool` 租约并进入 proxy targets；两端都凉时不建。
3. proxy 新连接分布向 c 倾斜（观察 status.connections 增量比），等权/单目标
   时仍按最少连接。
4. 新 pool 租约 30 分钟内即使低负载也不被 drain；`expires_at-39600` 推不出
   寿命时同样不缩。
5. active 热（>7.5/核）或任一 pool 后端在拒接时不缩容；有活连接的 pool 成员
   不被主动 drain，只等 connections 归零或 drain_timeout 由 `_pool_drain_actions` 停。
6. 全凉且成员超 30 分钟、无连接、会话低于一半时仍正常缩容一次一个。

## 取回说明（协调员补记，2026-11-28）

* 控制面本分支的四次提交是远端提交 `1e47613`/`3f01cb7`/`4ca3a13`/`2a299e4`
  的内容重建：远端 `.git` 经 `bridge sync pull` 拉取报 503，无法直接 fetch
  对象；改走整目录 sync pull（colab-c 19004 直连，不走准入）取回工作树，
  按任务拆回四次提交，文件内容与远端逐字节一致，单测在控制面独立复核 166 全绿。
* 基线说明：控制面分支基线 `2709506` 与远端 `6b0b371` 内容相同（同一
  `reports/pool-weights-scaleout-design-20261128.md`，blob
  `f65b5f0bf6ddf5d52fe0ff56e1defa147034bd3a`），仅提交 hash 不同；远端会话以
  实际所见的 `6b0b371` 为基线继续是正确的。
