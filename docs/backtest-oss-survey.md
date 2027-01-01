# 开源回测 / 纸上交易（dry-run）项目调研 → 本仓库可集成的能力

> 调研时间：2026-11 · 目标：为 `validate/` 流水线（G0 → G1 → W2 → W3）找**能立刻消掉已知缺陷**的外部实现
> 判断标准不是「项目多有名」，而是「它解决的这个问题，我们现在的代码有没有解决」。

---

## 0. 一句话结论

真正值得抄的只有 **5 个项目**，且**没有一个是「换个回测引擎」**：

| 借什么 | 从哪借 | 为什么必须借 |
| :-- | :-- | :-- |
| 前视 / 递归稳定性检测 | **freqtrade** 的 `lookahead-analysis` + `recursive-analysis` | 当前 34/59 的成交**一次都没查过是否偷看未来**；且 `live()` 只喂 300 根、回测喂 5000 根，同一根 bar 的信号**可能根本不同** |
| 真实资金费率 | **Binance / OKX 原生接口**（freqtrade、nautilus 都这么做） | 常数 `funding_bps_per_day=3.0` 实测偏差 **13 倍**（2021H1 均值 18.1bp/天，2025H1 仅 1.4bp/天） |
| 波动率目标仓位 | **pysystemtrade**（Carver） | 现在按「名义 ≤ 本金×杠杆」截断，风险随标的波动率漂移，BTC 与 PAXG 的策略**不可横向比较** |
| 分级成交模型（fill / latency / 概率成交） | **NautilusTrader** `FillModel`/`LatencyModel`、**freqtrade** dry-run 撮合 | 现在只有「次开 + 2bp」一档，TODO 里已知「同 bar 先成交止盈腿」的乐观偏差**没有区间可报** |
| 组合层权重 | **bt**（MIT）、pysystemtrade 的 forecast combination | 现在只「挑第一名」；9/20 Sharpe>0 但单条全过不了 DSR，**组合反而可能过门** |

**明确不集成**：backtrader / backtesting.py / vectorbt / LEAN / zipline / qlib / FinRL —— 理由是范式不匹配或许可证（见 §4）。

---

## 1. 候选清单（真实数据，GitHub API 实抓）

| 项目 | ★ | 语言 | 许可证 | 定位 | 对本仓库的价值 |
| :-- | --: | :-- | :-- | :-- | :-- |
| [freqtrade](https://github.com/freqtrade/freqtrade) | 57.1k | Python | **GPL-3.0** | 加密 bot + 回测 + dry-run | ★★★★★ 检测方法论、dry-run 撮合规范 |
| [nautilus_trader](https://github.com/nautechsystems/nautilus_trader) | 31.7k | Rust+Py | **LGPL-3.0** | 生产级事件驱动引擎 | ★★★★ 成交/延迟模型、资金费、实盘对账 |
| [pysystemtrade](https://github.com/pst-group/pysystemtrade) | 3.6k | Python | **GPL-3.0** | Carver 系统化交易 | ★★★★ 波动率目标、预测组合 |
| [bt](https://github.com/pmorissette/bt) | 3.0k | Python | **MIT** | 组合层回测 | ★★★ 多策略资金分配 / 再平衡 |
| [quantstats](https://github.com/ranaroussi/quantstats) | 7.9k | Python | **Apache-2.0** | 绩效分析 tearsheet | ★★★ HTML 报告（纯渲染层） |
| [pybroker](https://github.com/edtechre/pybroker) | 3.7k | Python | Apache-2.0 **+ Commons Clause** | ML 导向回测 | ★★★ bootstrap 置信区间、walkforward |
| [jesse](https://github.com/jesse-ai/jesse) | 8.8k | Python | **MIT** | 加密策略框架 | ★★★ Monte Carlo 交易重排 |
| [ccxt](https://github.com/ccxt/ccxt) | 44.9k | Python | **MIT** | 统一交易所 API | ★★ 多所 / sandbox / 资金费历史 |
| [vectorbt](https://github.com/polakowo/vectorbt) | 9.9k | Python | **Fair Code**（非 OSI） | 向量化研究引擎 | ★★ 仅借 walk-forward 切分思路 |
| [backtesting.py](https://github.com/kernc/backtesting.py) | 9.3k | Python | **AGPL-3.0** | 轻量回测 | ★ 范式不匹配 |
| [backtrader](https://github.com/mementum/backtrader) | 23.8k | Python | **GPL-3.0** | 老牌回测 | ☆ 维护停滞，范式不匹配 |
| [zipline-reloaded](https://github.com/stefan-jansen/zipline-reloaded) | 2.0k | Python | Apache-2.0 | 美股日频 | ☆ 标的域不匹配 |
| [QuantConnect LEAN](https://github.com/QuantConnect/Lean) | 22.6k | C# | Apache-2.0 | 全资产引擎 | ☆ 重、.NET、无必要 |
| [qlib](https://github.com/microsoft/qlib) | 50.4k | Python | MIT | A股 AI 因子平台 | ☆ 与「Pine 策略复现」正交 |
| [hftbacktest](https://github.com/nkaz001/hftbacktest) | 5.1k | Rust | MIT | L2/L3 队列建模 | ☆ 只做日内做市才有意义 |
| [hummingbot](https://github.com/hummingbot/hummingbot) | 21.3k | Python | Apache-2.0 | 做市 bot | ☆ 非验证工具 |
| [vnpy](https://github.com/vnpy/vnpy) | 46.4k | Python | MIT | 国内全栈交易平台 | ☆ C++ 核心，域不匹配 |
| [Superalgos](https://github.com/Superalgos/Superalgos) | 5.8k | JS | Apache-2.0 | 可视化 bot | ☆ 无头验证无益 |
| [OctoBot](https://github.com/Drakkar-Software/OctoBot) | — | Python | GPL-3.0 | DCA/网格 bot | ☆ 策略范式单一 |

---

## 2. P0：会推翻现有结论的三件事（先做这个）

### P0-1 前视检测 + 递归稳定性检测（借 freqtrade）

**现状缺口（两个独立的坑，一个模块解决）**

1. **前视**：PineTS 是整个 DataFrame 一次性喂进去的（和 freqtrade 完全同构）。脚本里任何
   `ta.highest(high, 20)` 用错下标、`request.security` 未来函数、`barmerge.lookahead_on`
   都会让回测好看而实盘不可复现。**当前 34 条跑出成交的脚本，一次都没查过。**
2. **递归/窗口依赖**：`validate/paper.py::live()` 用 `candles_n=300` 根，
   而 `g1/w2` 用 1500~5000 根。EMA/ATR/RMA 的首值种子不同 → **同一根 bar 的信号可能不同**。
   这不是理论问题：只要有一条策略是 EMA 起步敏感，纸上交易结果就和回测对不上，
   而当前 `replay()` 的对账只比「撮合 vs 成本层」，**从不比「短窗口 vs 长窗口的信号」**。

**freqtrade 的做法（可 1:1 移植到 PineTS）**

```
lookahead-analysis:  对每个 entry/exit 信号，用「只到该 bar 为止」的数据重跑，
                     比对信号是否仍然存在 → 若长窗口有、短窗口无 = 偷看未来
recursive-analysis:  固定最后一根 bar，用不同 startup 长度重算指标，
                     比对同一根 bar 的指标值方差 → 方差大 = 递归不稳定，实盘会漂
```

**落点**

```
validate/stability.py          新增
  ├─ probe_prefixes(pine, candles, points)   前缀重跑，比对 bar b 的 position
  ├─ recursive_check(pine, candles, bar, ks) 固定末 bar、变 startup 长度
  └─ verdict(...)  -> {"lookahead": [...], "recursive": [...], "window_drift": [...]}
validate/cli.py                新子命令 `validate stability`
```

**分级成本控制**（PineTS 单次 1~40s，不能无脑全跑）

| 等级 | 做法 | 每条策略次数 | 能抓什么 |
| :-- | :-- | --: | :-- |
| L0 筛查 | 前缀 n/4、n/2、3n/4，只比末 bar 的 `position` | 3 | 粗粒度前视（用全局 max/min、未来函数） |
| L1 抽样（建议默认） | 从成交点里随机抽 20 个 bar，前缀重跑到该 bar | 20 | 绝大多数真实前视 |
| L2 穷举 | 每个 entry/exit 信号都跑 | = 信号数 | 与 freqtrade 完全等价 |
| R 递归 | 固定末 bar，`k ∈ {100, 300, 1000, 3000}` | 4 | **`live()` 的 300 根是否可信** |

**验收数字**：对现有 34 条 `ok` 策略跑 L1 + R，输出两个数：
`前视嫌疑 x/34`、`300 根窗口与 5000 根窗口信号不一致 y/34`。
如果 y > 0，`paper.py::live()` 的 `candles_n` 必须改成「按脚本最长 lookback 自动定」——这是可以直接改的 bug。

**许可证处理**：freqtrade 是 GPL-3.0，**不 import、不 copy 代码**。上面这套「前缀重跑 + 比对」是
检测方法论，自己实现 250 行即可。

---

### P0-2 真实资金费率（借交易所原生接口）

**现状缺口**：`validate/costs.py` 里 `funding_bps_per_day: float = 3.0` 是常数。

**实测（Binance `/fapi/v1/fundingRate`，BTCUSDT，各取 90 天）**

| 期间 | 均值 bp/8h | 折合 bp/天 | 负费率占比 | 相对常数 3.0 的偏差 |
| :-- | --: | --: | --: | --: |
| 2021 H1 | 6.04 | **18.1** | 0% | **低估 6 倍** |
| 2023 H1 | 0.75 | 2.2 | 7% | 大致吻合 |
| 2025 H1 | 0.48 | **1.4** | 13% | **高估 2 倍** |

两个方向都错，而且错法不同：

* **高换手策略**：资金费按持仓天数线性累加，高估 → 好策略被误杀；
* **做空策略**：正资金费期**空头是收钱的**，现在被当成本全额扣 → 对空头系统性不公。
  在 `costs.py` 里 `funding = notional * rate * days * factor`，符号是硬编码的「成本」，
  而真实符号是 `side × fundingRate`。

**落点**

```
validate/data.py
  └─ download_funding(data_dir, symbol, start, end)
       OKX:    GET /api/v5/public/funding-rate-history?instId=BTC-USDT-SWAP
       Binance: GET /fapi/v1/fundingRate?symbol=BTCUSDT&startTime&endTime
       → data/market/funding/<SYM>.parquet   (funding_time, rate)
validate/costs.py
  └─ replay(..., funding_series=None)
       持仓区间内按 funding_time 求和，带符号：long 付正费率、short 收正费率
       缺数据时回退常数并记录 funding_source="const"（报告里必须写出来）
```

**验收数字**：同一批 20 条策略，`funding_source=history` vs `const` 的 `return_pct` 差异，
按「多空方向」分组——预期空头组的差异显著为正（现在是白扣的）。

已实测两个接口都可用（无需 key），OKX 返回 8h 间隔，Binance 支持 `startTime/endTime` 分页：

```bash
curl "https://www.okx.com/api/v5/public/funding-rate-history?instId=BTC-USDT-SWAP&limit=100"
curl "https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&startTime=1609459200000&endTime=1617235200000"
```

---

### P0-3 波动率目标仓位（借 pysystemtrade / Carver）

**现状缺口**：`costs.normalize_size()` 只做一件事——`notional ≤ capital × max_leverage` 就放行，
否则等比缩小。后果：

* 脚本写 `qty=1` 的 BTC 策略 → 名义 = 1 BTC ≈ 全本金，年化波动 ≈ 60%；
* 脚本写 `qty=1` 的 PAXG 策略 → 名义 = 1 PAXG ≈ 1/3000 本金，几乎不交易；
* 两条策略的 Sharpe **不可比**（Sharpe 理论上是尺度不变的，但成本不是——成本占收益比例随仓位线性变化）。

所以 W2 的排名表其实是「谁的名义仓位更接近本金」的排名。

**Carver 的做法**：先定风险，再由风险反推仓位。

```
annual_vol_i     = std(ln(close_t/close_{t-1}), 20 根) × sqrt(bars_per_year)      # 只用历史
target_vol       = 0.20（年化 20%，可按策略分档）
size             = equity × target_vol / annual_vol_i / price
size             = clip(size, 0, equity × max_leverage / price)                    # 保留杠杆上限
```

**落点**

```
validate/costs.py
  ├─ FeeModel 加 target_vol_annual: float | None = None
  └─ normalize_size(size, price, capital, model, *, vol_annual=None)
       vol_annual 由 replay() 逐 bar 滚动算好后传入（关键：不能用全样本 std，那是前视）
validate/stats.py
  └─ metrics() 增加 realized_vol_annual，报告里把「实际波动」和「目标波动」并列
```

**为什么这是 P0 而不是 P2**：它改的是**分母**。现在 20 条策略的收益分布方差差 10 倍以上，
Sharpe 横比和 `random_entry_benchmark`（用策略自己的 fraction 归一化）都建立在
「fraction 有意义」这个前提上——而这个前提现在不成立。

**许可证**：pysystemtrade GPL-3.0。波动率目标公式是公开文献（Carver《Systematic Trading》、
Moskowitz-Ooi-Pedersen 2012），**自己写 60 行**，不碰它源码。

---

## 3. P1：让「过门」这个判断更硬

### P1-1 Walk-forward / 样本外（借 pybroker / vectorbt Splitter）

**现状缺口**：W2 是**单窗口全样本**跑一遍，然后用 DSR + BH-FDR 做多重检验修正。
这是「事后惩罚」，不是「事前隔离」。参数脚本（有 `input.*()` 默认值的）在哪个段上跑出的
Sharpe，和它能不能在下一段活着，是两件事。

**做法**

```
validate/wf.py                新增
  对每条可跑策略切 3 折 rolling：train 60% / test 20%（步进 20%，purge 1 根 bar 防泄漏）
  ├─ 无参数脚本：直接出 IS/OOS Sharpe，衰减 < 50% 才算稳
  └─ 有参数脚本：小网格（≤ 27 组）在 train 上挑，OOS 只跑一次不改参数
  输出 data/validation/wf_report.md：每策略一行 (IS SR, OOS SR, 衰减%, OOS 过门?)
```

**purge/embargo 的必要性**：持仓跨段的策略，test 段第一笔的入场信号来自 train 段末尾，
不 purge 会泄漏。López de Prado 的 CPCV 是完整解，但 3 折 rolling + 1 根 purge 已能
过滤 80% 的伪结论，成本低一个数量级。`vectorbt` 的 `split_ranges` 思路可参考（Apache 2.0 + Commons Clause，
**不引入依赖**，自己写 40 行）。

**验收**：现在「9/20 Sharpe>0」→ walk-forward 之后还剩几条？这个数字比 DSR 更能说服人。

---

### P1-2 分级成交模型（借 NautilusTrader / freqtrade dry-run）

**现状缺口**：只有两档，且互不统一：

| 路径 | 成交价 | 问题 |
| :-- | :-- | :-- |
| PineTS 原生 broker | 信号 bar 收盘价 | 最乐观 |
| `paper.replay()` | 下一根开盘 + 2bp | 中等 |
| `paper.live()` | 最新收盘价 × (1±滑点) | 无延迟、无深度 |

TODO 里已经写了「同 bar 内 TP/SL 都可达时 PineTS 先成交止盈腿」，但**没有 `adverse` 档去量它**。

**Nautilus 的模型要素**（照行为规范实现，源码 LGPL 不碰）
`FillModel(prob_fill_on_limit, prob_slippage, random_seed)` + `LatencyModel(insert/update/cancel 延迟)`
+ bar 级 `bar_execution` 选项（bar 内成交顺序 O→H→L 还是 O→L→H）。

**落点**

```
validate/costs.py
  └─ FeeModel 加 fill_mode: "optimistic"|"realistic"|"adverse"|"worst"
       optimistic : 信号 bar close
       realistic  : 次 bar open（当前行为）
       adverse    : 次 bar open + 不利方向滑点；bar 内 TP/SL 同时可达 → 先 SL
       worst      : adverse + 单 bar 内最大不利偏移
validate/paper.py
  └─ PaperExecutor 加 latency_bars: int = 1、prob_fill: float = 1.0
       市价单按 latency_bars 后移成交；限价单按 prob_fill 概率成交
```

**报告口径改成区间**：`return_pct ∈ [worst, optimistic]`，单点数字不再出现在摘要里。
这是把「回测好看」变成「最坏情况下还剩多少」的唯一办法，也和仓库现有的诚实口径一致。

---

## 4. P2：锦上添花，但要先保住「markdown 是唯一事实源」

### P2-1 组合层（bt，MIT）

现在报告是「挑第一名」。而 9/20 Sharpe>0、2/20 跑赢随机、0/20 过 DSR —— 这个分布的
自然下一步不是「再找一条更好的」，而是「**这些幸存者能不能组合出一个过门的**」。

```
validate/portfolio.py          新增
  输入：w2 的逐笔 net + 逐 bar 权益
  权重：等权 / 逆波动率 / 风险平价（三档都出，别只出最好看的那档）
  输出：组合权益曲线、组合 Sharpe、组合 MDD、以及「单条最好 vs 组合」对比
```

bt 的价值是它的 `WeighTarget` / `Rebalance` 语义（按目标权重再平衡，而不是按信号），
正好补上本仓库「只有满仓/空仓」的缺失。MIT，可以直接抄接口设计。

### P2-2 Monte Carlo 交易重排（jesse，MIT）

```python
# validate/stats.py 追加
def monte_carlo_trades(nets, n_iter=1000, capital=1e4):
    """随机重排逐笔净利，输出最终权益/MDD 的 5/50/95 分位。"""
```
比现有 `trade_bootstrap_p` 多一个维度：p 值只说「均值是否显著」，分布形状说
「这条策略的回撤是结构性的还是运气」。30 行。

### P2-3 tearsheet（quantstats，Apache-2.0）

```python
# validate/report.py
def write_tearsheet(equity: pd.Series, out: str, benchmark=None):
    import quantstats as qs
    qs.reports.html(equity.pct_change().dropna(), benchmark=benchmark, output=out)
```
**约束**：HTML 只是渲染层，判定仍然只读 `w*.json`。否则会退化成「报告好看 = 过门」。
落成可选依赖 `.[report]`。

### P2-4 纸上交易的撮合真实度（freqtrade dry-run 规范）

freqtrade dry-run 的三条硬规则，`live()` 现在一条都没有：

| freqtrade 行为 | 本仓库现状 | 影响 |
| :-- | :-- | :-- |
| 市价单按 **订单簿成交量** 成交，最大滑点 5% | 按最新价全量成交 | 小币种会凭空吃到不存在的流动性 |
| `unfilledtimeout`：限价单 N 分钟/根未成交即撤 | 只有市价单 | 限价策略无法纸上验证 |
| `dry_run_wallet` + 逐币种余额 | 单一 `cash: float` | 跨币种组合无法模拟 |
| `trades` 落库、重启续跑 | `Book` JSON | 已够用，但无成交历史查询 |
| **实盘对账**（nautilus 的 reconciliation） | `Book.load()` 只读本地 | **本地仓位与交易所不一致时无感知** |

对账这条最值得先做：`live()` 现在完全信任本地 `state.json`，一旦某轮进程被杀在
「已下单、未落盘」之间，本地和 OKX 就永久分叉，之后所有纸上结果都是错的。
nautilus 的做法是启动时拉 venue 持仓并与 cache 比对，不一致就拒绝启动。

### P2-5 风控护栏（freqtrade protections）

`live()` 是裸跑。freqtrade 的四种 protection 都可以照行为规范实现（GPL，不抄代码）：

| Protection | 规则 | 对本仓库的意义 |
| :-- | :-- | :-- |
| `StoplossGuard` | 窗口内 N 次止损 → 停手 | 策略失效的第一信号 |
| `MaxDrawdown` | 窗口内回撤 > X% → 停手 | 与 `costs.mtm_equity` 的 `ruin_mtm` 同源 |
| `CooldownPeriod` | 平仓后锁 N 根 | 防同一根 bar 反复开平 |
| `LowProfitPairs` | 窗口内合计收益 < X → 停 | 用于多标的同一策略 |

**关键**：护栏必须可开关，且报告里必须写出「关护栏 / 开护栏」两组数字，
否则说不清收益是策略的还是护栏的。

### P2-6 ccxt 作为可选后端（MIT）

`paper.py` 手写了 OKX 的 `market/candles`，能用但有三处硬限制：
`limit` 封顶 300、无统一的 symbol 命名、**没有 sandbox 开关**。
ccxt 的 `set_sandbox_mode(True)` 直接打 OKX 模拟盘（等价于 `x-simulated-trading: 1`），
`fetchFundingRateHistory` 统一资金费接口。

建议做成 `--exchange-backend native|ccxt`，默认 `native`（零依赖不变），
只在需要多所/sandbox 时才装。不要为了统一而把可用路径换成不可用。

---

## 5. 明确不集成（附理由，避免以后重复讨论）

| 项目 | 不集成的理由 |
| :-- | :-- |
| **backtrader** | GPL-3.0；维护停滞（最后 release 2023）；策略必须用 Python 重写，而本仓库的核心资产是 **Pine 源码**——迁移成本 > 收益 |
| **backtesting.py** | AGPL-3.0（网络服务即触发开源义务）；只支持单标的单策略向量化，与「组合 + 多标的 + 成本层」不匹配 |
| **vectorbt** | 许可证已改为 **Fair Code**（Apache 2.0 + Commons Clause），**不是 OSI 开源**；且是向量化研究范式，本仓库是逐笔事件式 + 真实撮合，两者对「成本」的建模哲学相反 |
| **LEAN** | C#/.NET + Python 桥，部署重量级；其优势（期权、期货链、多资产数据规范化）与「BTC/ETH 永续」完全错配 |
| **zipline / zipline-reloaded** | 数据 bundle 体系绑定美股日频；加密 7×24 永续的时间轴与交易日历假设冲突 |
| **qlib** | A 股因子/ML 管线，输入是横截面因子而非 Pine 策略；与「验证既有策略」正交 |
| **FinRL / tensortrade** | RL 训练框架，解决的是「学一个策略」，而本仓库解决的是「验一个已存在的策略」 |
| **hftbacktest** | L2/L3 队列位置建模，只有在做日内做市/抢单时才有意义；当前最细周期是 4h，用不上 |
| **vnpy / hummingbot / OctoBot / Superalgos** | 是「交易 bot 产品」而非「验证库」，无头验证场景下没有可复用模块 |

---

## 6. 建议的执行顺序（按「能推翻结论」排序）

| # | 任务 | 落点 | 工作量 | 会改变什么 |
| --: | :-- | :-- | :-- | :-- |
| 1 | 前视 + 递归/窗口稳定性检测 | `validate/stability.py` | 0.5–1 d | **34/59 的成交是否可信；`live()` 的 300 根是否可信** |
| 2 | 真实资金费率 | `data.py` + `costs.py` | 0.5 d | 空头策略的系统性误判；高换手策略的生死 |
| 3 | 波动率目标仓位 | `costs.py` | 0.5 d | W2 排名表的分母；跨标可比性 |
| 4 | 分级成交模型 | `costs.py` + `paper.py` | 1 d | 收益从「单点」变「区间」 |
| 5 | Walk-forward | `wf.py` | 1 d | 「9/20 Sharpe>0」还剩几条 |
| 6 | 组合层 | `portfolio.py` | 0.5 d | 从「挑第一」变「能否组合过门」 |
| 7 | 实盘对账 + protections | `paper.py` | 1–2 d | 纸上交易结果是否还有效 |
| 8 | Monte Carlo + tearsheet | `stats.py` + `report.py` | 0.5 d | 回撤分布、报告可读性 |
| 9 | ccxt 可选后端 | `paper.py` | 1 d | 多所 / sandbox |

前 3 项合计约 2 天，且**都不引入新依赖**（资金费走原生 HTTP，波动率目标是纯 numpy），
符合仓库现有的「依赖越少越可信」取向。

---

## 7. 许可证红线（集成前必读）

| 许可证 | 项目 | 允许 | 禁止 |
| :-- | :-- | :-- | :-- |
| **MIT / Apache-2.0** | bt, quantstats, jesse, ccxt, zipline, LEAN, qlib | 引依赖、抄代码（保留版权声明） | — |
| **Apache-2.0 + Commons Clause** | pybroker, vectorbt | 自用、改 | **对外提供该库的收费服务**；且非 OSI 开源 |
| **LGPL-3.0** | nautilus_trader | 作为独立依赖 import | 修改其源码后不公开 |
| **GPL-3.0** | freqtrade, backtrader, pysystemtrade(`pst-group/`), OctoBot, cryptofeed | 独立进程调用 / CLI | **import 进本仓库** → 本仓库整体被传染为 GPL |
| **AGPL-3.0** | backtesting.py | 个人本地用 | 任何网络服务形式使用 |

本仓库 `pyproject.toml` 目前是自有许可（未声明）。**结论**：freqtrade / pysystemtrade /
nautilus 只能「读它的行为规范，自己实现算法」，不能 `import`；bt / quantstats / jesse /
ccxt 可以直接作为可选依赖。
