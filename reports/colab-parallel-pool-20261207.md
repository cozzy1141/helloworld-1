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
