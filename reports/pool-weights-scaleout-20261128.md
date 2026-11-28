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
