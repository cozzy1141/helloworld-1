# H1 参数层：provider 生存参数表 + 滚动危害估计器（只读）

- 分支：`feat/lease-params-h1-20261203`
- 基线：`origin/main d0c110d`（全量 14F/994P）
- 日期：2026-12-03
- 范围：**只新增**参数模块 + 只读暴露 + 测试；**不改**任何现有调度/派发/供给行为。

目标口径是会话的**有效运行**，不是租约存活本身。P3 已由仿真验证（有效吞吐 +27%、
中断损失降到 1/3）。H1 是参数层：把 2026-12-03 日志实测的分段危害种子化成参数表，
并提供滚动估计器，供 H2（bridge 广义成本派发）与 H3（双源供给）消费。

## 1. 交付物

| 文件 | 作用 |
| --- | --- |
| `harness/lease_params.py` | 种子参数表 + 生存/RUL 纯函数 + 滚动估计器 + 薄 IO/状态文件 + CLI |
| `tests/test_lease_params.py` | 32 个离线单测（S(t) 手工算例 / frailty / RUL / 估计器回放 / IO 冒烟） |
| `reports/lease-params-h1-20261203.md` | 本报告 |

未修改任何既有模块（`config.py` / `admin_app.py` / `rotation*.py` 等一行未动），
新变量复用 `config.env_*` 校验助手而不新增 `SETTINGS` 项，避免动共享 config 契约。

## 2. 参数表结构

参数表是一个 JSON-able dict，`SEED`（实测种子）与 `estimate_params()`（滚动重算）
返回**同构**结构——这正是「回填接口即参数表本身」的含义：消费者只认这张表。

```
{
  "version": 1,
  "updated_at": "2026-12-03T00:00:00Z",
  "source": "2026-12-03 日志提取 seed" | "rolling-estimator",
  "bucket_edges_min": [2,5,10,15,30,60,120,240,720],        # 9 段上界（分钟）
  "segment_lengths_min": [2,3,5,5,15,30,60,120,480],         # 各段名义长度
  "providers": {
     "colab"      : { hazard_idle[9], hazard_busy[9], n_idle, n_busy,
                      exposure_min_idle/busy, deaths_idle/busy,
                      reset_idle/reset_busy, measured, stale_flags?, sensitivity, source },
     "kaggle"     : {...},
     "modelscope" : {...}
  },
  "accounts": { "colab": { "<slug>": { median_min, frailty, measured } } },
  "reference_median_min": { "colab": 7.084346 },
  "tau_s": { "colab":75, "colab_newapi_workspace_sync":240,
             "kaggle":240, "ms-cn":200, "ms-ai":132 },
  "session": { "effective_duration_median_min":14.5, "effective_duration_p90_min":35.8,
               "long_session_guard_min":45.0, "guard_survival":0.5 },
  "notes": { "modelscope_successor_delay_median_s":53, "frailty_formula":..., "reference_median_source":... },
  "meta": { now, window_s, prior_days, prior_weight, reset_ratio, min_exposure_s, stale:[...] }  # 仅估计器输出
}
```

- 危害单位：**每分钟**；`S(t)=exp(-∫ h·frailty dt)`。
- 分段边界：0–2/2–5/5–10/10–15/15–30/30–60/60–120/120–240/240–720 分钟；**720 分钟以后按最后一段危害平推**（尾部）。
- `measured`：该 provider 的危害是否来自实测（Kaggle/魔搭占位为 `false`，带 `sensitivity.factor=5` 备注）。
- `stale_flags`：样本不足时保留种子/先验并标注原因（`low_exposure`）。

## 3. 种子出处（2026-12-03 日志实测，照抄）

### 3.1 Colab 分段危害（每分钟，n 为样本量）

- 空闲（warm+pool，n=114）：
  `[0.0088, 0.0271, 0.2851, 0.0218, 0.0055, 0.0017, 0.0009, 0.0012, 0.0026]`
- 忙碌（active，n=66）：
  `[0.0000, 0.0000, 0.0526, 0.0000, 0.0014, 0.0037, 0.0031, 0.0016, 0.0002]`

5–10 分钟段是空闲曲线的尖峰（0.2851/min），忙碌曲线在 0–5 分钟为零、5–10 段才起
（0.0526/min）——这正对应「空闲 warm 池早段大量流失、活跃会话更稳」的经验。

### 3.2 Colab 账号 frailty（由 KM 中位存活换算）

账号 KM 中位存活（分钟）：cozzy1147 93.8、cozzy1149 49.7、primary 43.1、cozzy1141 28.1、
cozzy1163 9.6、cozzy1174 8.7、cozzy1148 7.3、cozzy1178 6.1、cozzy1180 5.5。

**参照中位取全池 KM 中位** = Colab warm+pool 空闲曲线（n=114）的 KM 中位：

```
H(5)=0.0088·2 + 0.0271·3 = 0.0989
0.0989 + 0.2851·(t−5) = ln2  ⇒  t = 5 + (ln2−0.0989)/0.2851 ≈ 7.084 分钟
```

**frailty = 参照中位 / 账号中位**（危害倍率；越大死得越快）。例：cozzy1147 → 7.084/93.8 ≈ 0.0755；
cozzy1180 → 7.084/5.5 ≈ 1.288。公式与注释写在 `_build_seed()` / `notes.frailty_formula`。

> 口径说明：frailty 是**比例危害**乘子（harness 生存模型的标准 frailty 语义）。
> `frailty = 参照中位/账号中位` 是「按 KM 中位反推危害比」的换算；在常数危害下
> 危害乘 `f` 使中位变为 `参照/f`（精确），在分段曲线下为近似（作为先验标定使用）。

### 3.3 建立延迟 τ（秒）

Colab 75；newapi workspace sync **单独字段** 240；Kaggle 240；MS-CN 200；MS-AI 132。
魔搭「接班延迟中位 53s」记入 `notes.modelscope_successor_delay_median_s`。

### 3.4 Kaggle / 魔搭危害占位（未实测）

Kaggle 0.0002/min、魔搭 0.001/min。字段标 `measured=false`，`sensitivity.factor=5`
（敏感性按危害 ×5 复核）。**S3 出数后回填**——见第 7 节，回填只改参数表，不改代码逻辑。

### 3.5 会话侧参考（供 H2 RUL 护栏）

有效时长中位 14.5 分钟、p90 35.8；长会话护栏阈值 45 分钟、`S(H)≥0.5`。

## 4. 滚动估计器判据

纯函数：`estimate_params(records, *, now, seed=SEED, window_s=86400, prior_days=7,
prior_weight=20, reset_ratio=3, min_exposure_s=3600)`。文件 IO 只在
`load_records()` / `refresh_status_file()` 薄封装，核心可单测、可回放。

1. **窗口**：观测终点落在 `(now-24h, now]` 为主窗；`(now-7d, now-24h]` 为先验；
   更早丢弃。（终点点选口径：删失样本以 `now` 作终点。）
2. **分段危害**：每条寿命 `L=end−start` 分钟按年龄切进 9 段累加暴露；死亡计入
   终点所在段。`h_b = 死亡/暴露`。
3. **先验混合**（James-Stein 式暴露加权）：`h = (D_p + w·h_prior) / (E_p + w)`，
   `w = prior_weight · 段名义长度`（默认 20 份等效样本，每份活满该段名义长度）。
   即默认「先验折成 20 条等效样本」。`prior_weight=0` 退化为纯 24h 主窗。
   `h_prior` 先验窗内不足时回落种子段值 → 无历史数据时自然向种子收缩。
4. **regime 突变重置**：取 5–10 分钟段（尖峰段）
   `ratio = h24_spike / h7_spike`；`ratio > 3` 或 `< 1/3` 时**丢弃先验只用 24h**
   （`reset_idle/reset_busy=true`）。先验该段危害为 0 而主窗 >0 视作 `ratio=∞`（突变）；
   任一侧无暴露则无法判定、不重置。
5. **样本不足 → stale**：某 `(provider, busy)` 主窗总暴露 `< 60 分钟` 时，保持
   **种子/先验值**并标 `measured=false`、`stale_flags.low_exposure`，同时记入
   `meta.stale`（形如 `"colab:idle"`）。
6. **frailty**：全池 KM 中位（死亡样本 ≥3 才采用实测）作参照，账号 KM 中位可得且
   有死亡时覆盖 `frailty = ref/acct_median`；否则保留种子 frailty。KM 实现支持右删失。

`km_median_min(durations_min, events)`：标准 Kaplan–Meier 中位（首次
`S(t)≤0.5` 的时间），`events=False` 为删失。

## 5. 只读暴露

**选择状态文件 `lease-params.json`**（而非 admin 端点），理由：

1. **零触达** `rotation`/`admin_app`：不新增路由、不动主循环，失败面最小，天然满足
   「不改任何现有行为」；
2. 与既有旁路状态文件风格一致（`colab-lease.json` / `lease-health` 一类），
   systemd timer 或独立进程即可消费；
3. 写文件全包在 `try/except`（`main()._tick`），异常只打印 stderr、绝不冒泡。

**节奏**：独立 `--loop`（默认 600s=10 分钟，`COLAB_LEASE_PARAMS_INTERVAL_S` 可调），
**不挂 rotation tick**——把只读旁路与调度解耦，rotation 主循环完全不变。

输出（`refresh_status_file`，原子写）：

```
{ generated_at, now,
  params: <第 2 节参数表>,
  leases: [ { provider, account, backend, id, status, age_s, busy,
              S_30m, S_2h, rul_median_s } ] }     # 每活租约残存生存 + RUL 中位
```

启动：`python3 -m harness.lease_params --loop --interval 600`；一次性：
`--once`；无日志环境安全回放种子：`--use-seed`。

## 6. H2 / H3 消费接口（函数签名与字段）

```python
# 生存概率：已知活到 age_s，再活过 horizon_s 的概率（残存 S，含 frailty）
survival_prob(provider: str, account: str|None, age_s: float,
              busy: bool, horizon_s: float, params: dict|None=None) -> float

# 绝对生存 S(age)（从 0 起，含 frailty）
survival_at(provider: str, account: str|None, age_s: float,
            busy: bool=False, params: dict|None=None) -> float

# 剩余寿命 q 分位（秒）：P(剩余生存≥r)=q；q=0.5 与 KM 中位折算一致；全零危害→None
rul_quantile(provider: str, account: str|None, age_s: float,
             busy: bool, q: float, params: dict|None=None) -> float|None

# 查表/接入
account_frailty(provider, account, params=None) -> float      # 危害倍率
reference_median_min(provider, params=None) -> float|None      # 全池 KM 中位（分钟）
```

- H2（cost dispatch）：用 `survival_prob(...)` 作广义成本/中断代价项；用
  `rul_quantile(..., q=0.5)` 叠加会话护栏（阈值 `session.long_session_guard_min=45`、
  `guard_survival=0.5`）。`busy` 选 `hazard_busy` 套，否则 `hazard_idle` 套。
- H3（双源供给）：按 `tau_s` 估各源接班延迟，用 `survival_prob` 比较两源在决策
  视界内的存活，决定从哪一源补位。
- 两者都只读参数表（`params`），不触发估计器；估计器由独立节奏刷新。

## 7. 回填流程（S3 危害出数后）

回填**只改参数表数据、不改代码逻辑**——估计器/生存函数逐字段读取：

1. 打开 `harness/lease_params.py` 的 `_build_seed()`；
2. Kaggle：把 `hazard_idle/hazard_busy` 置为实测 9 段向量，`n_idle/n_busy` 填样本量，
   `measured=True`，`sensitivity=None`，`source` 注明出数批次；
3. 魔搭（MS-CN / MS-AI 合并到 `modelscope`）：同上；
4. （滚动估计器运行时）也可直接改状态文件 `lease-params.json` 的
   `params.providers.{kaggle,modelscope}` 段——下一次 `load_records/estimate` 会以种子
   为先验继续滚动。

改的字段固定为：`hazard_idle`、`hazard_busy`、`n_idle`、`n_busy`、`measured`、
`sensitivity`、`source`。其余结构与消费者无需改动。

## 8. 测试证据

`tests/test_lease_params.py`（全部离线、无网络/真实状态目录）：

- **S(t) 手工算例（含尖峰段）**：S(2/5/10/12m) 空闲、S(5/10m) 忙碌逐项对 `exp(-∫h)`；
  尾段平推 S(1440) 校验；单调递减；残存 = 绝对比 `S(a+h)/S(a)`。
- **frailty 换算**：每个账号 `frailty == ref/seed_median`；常数危害下 `RUL 中位 == ln2/(r·f)`；
  高 frailty 生存更低。
- **RUL**：`q=0.5,age=0` 与全池 KM 中位一致；对 q 单调；边界 `q=1→0`、`q≤0→None`、
  全零危害→`None`；忙碌零危害前段后中位仍有限且 `>5min`。
- **估计器回放**：24h 主窗/先验分离、>7d 丢弃、`prior_weight=0` 取主窗率、大权重向先验收缩、
  regime 突变（先验尖峰 0 死亡/主窗高死亡）触发 `reset` 且取主窗率、
  暴露 <60 分钟 `stale` 且保持种子、Kaggle/魔搭占位 stale、账号 KM 覆盖种子。
- **IO/状态文件冒烟**：list/dict 两种 `leases` 形态、事件解析（`abnormal` 不被 `normal`
  误判）、状态文件写出含 `S_30m/S_2h/rul_median_s`、坏 JSON 不抛异常。

> 回填/敏感性：Kaggle/魔搭占位危害与 `sensitivity.factor=5` 已作为字段固化，
> S3 出数后按第 7 节回填即可，无需改测试逻辑。

## 9. 回归口径与证据

在一个**隔离干净克隆**（`/tmp/h1repo`，直接从 origin 克隆，不受并发 workspace 同步
干扰）对本分支做前后对照，**同一执行器环境**、**同一份基线**：

- 基线 `d0c110d`（无本分支改动）：**9 failed / 999 passed**（1008）。
- 本分支（`d0c110d` + 本 PR 三文件）：**10 failed / 1030 passed**（1040 = 1008 + 32）。

基线失败集（9 条 nodeid）与本分支失败集逐条相同，**唯一 delta** 是
`tests/test_cpu_runner.py::CpuRunnerTest::test_abort_event_terminates_quickly`——
一个**时序敏感**用例。该用例在**未改动的 `d0c110d` 基线**上单独重跑 3 次也失败 2 次
（机器被并发任务压到 loadavg≈13/2 核时耗时 ~1.8s，空闲时 ~0.7s），与本分支无关，
属既有 flake。剔除该 flake 后失败集完全一致（9 ≡ 9）；本分支 32 个新测试**全部通过**
（算术：999 + 32 − 1 flake = 1030）。

9 条基线失败均为**环境差异**（`mcp_server_colab_exec` 未安装、`HOME=/tmp`、
`test_env_report` 容器键差异），先于本次改动存在。报告中引用的 **14F/994P** 为控制面
参考环境（已装该依赖）的读数；本执行器上**干净的等量基线**为 9F/999P。结论以
「**同环境前后失败集逐条一致、新增测试只增通过**」为准。

> 说明：本会话期间有并发会话在同一执行器/共享 `.git` 上操作（曾把工作区分支切到
> `s3-bootstrap-fix-20261203`）。因此本交付改在**隔离克隆**完成并推送，避免污染
> 并发分支；共享工作树中他人的未提交改动未触碰。
