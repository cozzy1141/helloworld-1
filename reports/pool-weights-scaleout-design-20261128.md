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
