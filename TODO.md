# TODO：把抓来的 TradingView 策略「验证到能上实盘」的完整流水线

> 图例：`[x]` 已完成并实测 · `[~]` 进行中 · `[ ]` 待办 · `[!]` 受阻/需要决策
>
> 一句话结论：**抓回来的公开策略大部分不能直接用**。148 条有源码的里，
> 只有 40%（59 条）是 PineTS 能吃的 v5/v6；这 59 条里 58% 能真跑出成交；
> 按各自标的跑成本 + 随机基准 + 多重检验之后，**0 条**通过全部三层门。
>
> 两个必须同时说的限定：(a) 统计上「0 条过门」= **没有证据**，不是「证明无效」
> （15~20 条纯噪声也有约一半概率一条都不显著）；(b) 手上只有 BTC/ETH/黄金代币三类
> 行情，17 条策略的标的（AAPL/NIFTY/NQ1! …）根本没数据，它们不许被判死。

---

## W0 基础设施

- [x] PineTS 能跑原始 `.pine`（含 `strategy.*` 全命名空间、broker 按脚本声明扣佣）
- [x] 数据源打通：`data.binance.vision` 月度 zip → 本地 parquet（`BTCUSDT 4h` 2017-08 起 12887 根）
- [x] 试运行通道确认：OKX 公开行情（无需 key）、OKX 模拟盘 header、Binance testnet
- [x] Python 依赖：`.venv`（pandas 3.1 / numpy 2.4 / pyarrow / scipy / httpx / pytest）
- [x] Node 依赖：`node/pinets@0.13.1` + `node/run_pine.mjs` 执行桥
- [x] 语料扩展：5491 条元数据，148 条带源码

## W1 G0+G1 批量运行器 —— 已出真实通过率

- [x] `validate/data.py`：Binance 归档增量下载 + 缓存 metadata + 当月 REST 补尾
- [x] `validate/pine_run.py`：子进程桥（超时/循环预算/错误分桶/时间源 shim）
- [x] `validate/libs.py`：**社区库解析**（`import user/name/ver` → TV suggest API → pine-facade → 本地树）
- [x] `validate/g0.py`：元数据预筛（版本/下单函数/HTF/inputs 打标）
- [x] `validate/g1.py`：批量实跑 + 短窗口重试 + 分类报告
- [x] 报告：`data/validation/g1_report.md`

**实测结果**（BTCUSDT 4h 1500 根，59 条 v5/v6）：

| 阶段 | 通过 | 说明 |
|:--|--:|:--|
| 首测（无库解析、无重试） | 10/59 = 17% | 20 条超时、26 条报错 |
| + 短窗口重试 | 17/59 = 29% | 超时 → 3 |
| + 社区库解析 | 23/59 = 39% | `needs_lib` 从 15 → 4 |
| + 接线修复（tickerId/timeframe + `input.timeframe` 整段替换） | 29/59 = 49% | `htf` 8 → 0；26 条跑满整条历史、3 条靠短窗口重试 |
| + `request.security` 喂 `IProvider`（真重采样 + `closeTime`） | **34/59 = 58%** | 裸数组时 `time("D")` 实测是图表序列平移 −20h，多周期策略算的是错值而不是报错 |

- 末态分布：`ok` **34**、`zero_trades` 14、`pine_error` 11。
- 零成交 14 条按标的拆：同标的 5、代理标的 2、**标的根本没有 7**（报告里直接点名，
  不能算「策略没信号」）。

- [x] **门禁判定**：58% < 60% 阈值 → 单个策略「全自动验证」仍不成立，
      **结论：PineTS 只用于 v5/v6 自包含脚本，其余走 TradingView webhook 零移植路线。**
      注意 `htf` 桶归零说明「PineTS 不支持多周期」是个误判，真实语言缺口只有 10 条。

## W2 成本 + 统计门 —— 已出排名表

- [x] `validate/costs.py`：等比复利仓位 + 爆仓即停 + 双边费/滑点/资金费 + 5 档成本模型
- [x] `validate/stats.py`：Sharpe/Sortino/MDD/Calmar/胜率/盈亏比 + 随机入场基准 + DSR + BH-FDR
- [x] `validate/w2.py` + `validate/report.py`：长窗口重跑 → 成本 → 统计 → 报告卡
- [x] 报告：`data/validation/w2_report.md`

**实测结果**（4h 5000 根，按脚本声明标的分配：BTCUSDT 9 条 / ETHUSDT 8 条 / PAXGUSDT 3 条，
20 条进统计门，17 条因无行情跳过）：

- 扣成本后 Sharpe > 0：**9/20**（同标的子集 8/17）
- 跑赢随机入场 95% 分位：**2/20**（`VWAP Trendfollow` 98%、`Trendline Breaks` 96%）
- 通过多重检验：**DSR 0/20**（最高 0.37）；**BH-FDR 0/20**（最小 p = 0.053）
- `E[max Sharpe] ≈ 1.28`（N=29，稳健 σ=0.62）→ 榜首 3Commas Bot 的 Sharpe 1.07 **低于噪声期望上限**
- 回撤两个口径：20 条里 **19 条盯市回撤比已实现更深**（持仓期浮亏以前看不见）
- 成本敏感度：高换手策略（1200+ 笔）在悲观档全部转亏，典型如 VWAP Trendfollow

## W3 纸上交易桥 —— 已跑通

- [x] `validate/paper.py::replay`：撮合自检（信号 → 下一根开盘 + 滑点成交）vs 成本层
- [x] `validate/paper.py::live`：OKX 公开行情 → 现场跑 PineTS → 按持仓方向模拟成交，状态落盘可续跑
- [x] `validate/paper.py::export_freqtrade`：信号 parquet + 读表策略 + `dry_run` 配置
- [x] 报告：`data/validation/w3_report.md`（**8/20** 通过：偏差 ≤ 容忍且重叠 ≤20%）
- [x] 实盘级验证：MACD 策略在 OKX BTC-USDT 4h 上真实下了一笔模拟单
      （`+0.001592 @ 62,816.16`，费 0.05，权益 9,999.93），第二根同 bar 正确跳过
- [ ] 真跑 `freqtrade --dry-run` 24 小时（需 `pip install freqtrade`，本仓库不代跑）
- [ ] OKX 模拟盘真实下单（需用户自己的模拟盘 API key）

## W4 交付物

- [x] `python -m validate {download,g0,g1,w2,report,paper,libs}` 子命令
- [x] `tests/`（**42 例**离线自测全绿：`test_validate.py` / `test_pine*.py` / `test_store_where.py` / 爬虫）
- [x] README「验证篇」
- [x] 按 W1/W2/W3 分别 git 提交

## W5 代码审计修复 —— 18 项全清

审计发现 18 个缺陷（3 致命 / 4 统计门 / 4 算钱 / 7 工程债），逐条修完并各带实测数字：

| # | 缺陷 | 影响 | 修法 |
|--:|:--|:--|:--|
| 1 | `run_pine.mjs` 不给 PineTS 传 `tickerId`/`timeframe` | `request.security` 一律 `Invalid value of the 'timeframe' ('undefined')`，8 条多周期策略假性失败 | 构造函数显式传 `BINANCE:<sym>` + `tf_token()`；`htf` 桶 8 → 0 |
| 2 | `preprocess` 正则只吃掉 `input.timeframe("D"` | 残句 `htf = "D", "HTF")` → 必然 transpile 失败 | 括号配对整段替换，支持命名参数/`defval=''`/多调用，记 `shims` |
| 3 | `w2.analyze()` 用全量 12887 根铺权益曲线 | 成交只来自最后 5000 根 → Sharpe 被稀释 0.62 倍、years 报 5.88 实际 2.28 | 新增 `data.window_candles()`，`rerun_long`/`analyze`/`paper` 三处同源 |
| 4 | `bh_fdr` 在原始下标上做单调化 | `p=[0.9,0.001,0.5]` 把 0.9 判显著 | 在**排序位次**上找最大通过位次 |
| 5 | `sharpe_pvalue` 拿 bar 数当独立样本 | t 虚高 46 倍、p 恒 0 | AR(1) 有效样本量 `n(1-ρ)/(1+ρ)` |
| 6 | DSR 年化 SR 直接乘 √bars | 多乘 √bpy≈2.9，DSR 系统性虚高 | 统一除以 √bpy，加单位自洽测试 |
| 7 | 随机基准固定 100% 名义、不复利 | 小仓位策略白拿高分位；`share_above` 实际算亏损比例 | 用策略自己的 `fraction` + 复利 + 同笔数持仓时长，统一输出收益率% |
| 8 | `PaperExecutor.step` 同向减仓走加仓分支 | `pos=1.0@100 → 0.5` 算出 `entry_price=310`，权益当场崩 | 拆 `_apply()`：全平/反手 → 部分减仓（结算已实现）→ 加仓（加权成本）；`min_notional` 只挡增加敞口 |
| 9 | `paper.live()` 三坑 | 未收盘 bar 决策（错误不可纠正）、脚本报错即清仓、`mark(equity)` 把权益当价格 | `last_closed_bar()` + 报错保持仓位 + 记录 `last_price` 再 mark |
| 10 | `--export-freqtrade` 跑不起来 | 缺 `trading_mode` → freqtrade 拒绝启动；静态 parquet 新 bar 全 0 | 新增 `ft_bridge.py` 每根新 bar 现场出信号 + `trading_mode=futures` |
| 11 | 成本层静默丢弃成交 / `return_pct` 不复利 / 资金费魔法 0.5 | 小仓位策略「笔数变少但每笔更赚」；成本低估一半 | 分桶计数 `skipped`；`return_pct=equity/capital-1`；`funding_factor` 显式化 |
| 12 | `/jobs/fetch` 的 `where` 直接拼 SQL | 注入面 | `store.safe_where()` 白名单 + HTTP 400 |
| 13 | `g0` verdict 恒等原值 | 文档承诺的 `flag_htf`/`flag_heavy` 从未产生 | 真产出三标签（keep 30 + flag_htf 15 + flag_heavy 14 = 放行 59），`plots` 不再白算 |
| 14 | `g1` 短/长窗口通过率混算 | 高估覆盖能力 | 报告拆「长窗口 26 / 短窗口 3」，表格带 † |
| 15 | `exposure_pct` 算的是「权益变化 bar 占比」 | 行情不动但持仓算空仓 | 改 `sum(bars_held)/n_bars`，老的留 `active_bar_pct` |
| 16 | 每条脚本重复序列化几 MB K 线 + 句柄泄漏 | 59 条脚本 150MB+ 重复 IO | `dump_candles()` + `candles_file=`，按内容缓存加锁 |
| 17 | `--data-dir` 只能写在子命令前 | `validate g0 --data-dir x` 报 unrecognized | 每个子命令也挂一份（`SUPPRESS` 不覆盖前面） |
| 18 | 测试只盖纯函数 | node 桥 / `live()` / server 全手测 | 补 10 例：预处理残句、窗口对齐、BH/DSR/p 值单位、随机基准口径、减仓算钱、freqtrade 可启动、毫秒换算、注入 400、K 线复用、`live()` 三坑 |

另外顺手修：`requirements.txt` 里有 fastapi/uvicorn 但 `.venv` 没装（server 在 venv 下直接 ImportError）。

## W6 第二轮审计（P0/P1/P2）—— 全清

| 级 | 缺陷 | 影响 | 修法 |
|:--|:--|:--|:--|
| P0-1 | `costs.equity_series` 用 `~index.duplicated(keep="last")` | **同 bar 多笔平仓只留最后一笔**，现金流被吞。本语料「TradingView Alerts to MT4 MT5」499 笔 / 250 个唯一 exit bar → 老实现在曲线上丢掉 249 笔、共 −3,009 U 的现金流；修后曲线末值 **−57.20% 与 `replay` 逐位相等** | 同 bar `groupby(exit_time).sum()`；`searchsorted` 对齐；出窗口直接 `ValueError`（不静默丢）；+3 缩例（同 bar +100/−40 → 10,060） |
| P0-2 | W2 全跑 BTCUSDT，忽略脚本声明标的 | 15 张卡只有 4 张 BTC 原生 → 「0/15 过门」是**标的不对**，不是没 alpha | 新增 `validate/instruments.py`（same/proxy/missing）；`rerun_long` 按 uuid 分配标的并分标的下数据；报告带 `标的` 列与同标的子集结论 |
| P1-1 | 权益曲线只有已实现口径，`max_dd`/Sharpe/ruin 对持仓期浮亏不敏感 | 做空/加仓策略回撤被低估，`ruin` 只在平仓时判 | 新增 `costs.mtm_equity()`：持仓期按收盘价盯市、平仓根补齐到 `replay` 净额（末值逐位相等，有测试）；卡里加 `sharpe/max_dd_pct` 的 `_realized`/`_mtm` 双字段；新增 `ruin_mtm`（盯市击穿本金即判「盘中早该强平」）；报告回撤列改为「已实现/盯市」 |
| P1-2a | `stats.py` 有**两份** `deflated_sharpe`（第一份是死代码） | 改一份另一份不生效 | 删死代码，保留唯一实现 |
| P1-2b | `effective_n` docstring 声称强自相关 | 实测 ρ≈0、n_eff≈5000 → 折减毫无作用，真实独立样本是**笔数**（19~1820） | docstring 改成事实；新增 `trade_bootstrap_p()` 按成交笔 bootstrap，W2 报告同时出 `p` 和 `p(按笔)` |
| P1-2c | `w2` 里 p 用 `n_eff`、DSR 用 `n_obs` | 两个门分母不一致，像两份独立证据 | DSR 统一用 `n_eff`；报告写明「DSR/E[max] 分母 = 尝试总数，BH-FDR 分母 = 进门的条数」 |
| P1-2d | `bh_fdr` 全不通过时返回 `0.0` 哨兵 | 报告印成 `p ≤ 0.0` | `bh_fdr` 直接返回 `None`（含空输入），报告渲染成「**无通过**（最小 p = 0.053）」；测试锁死 |
| P1-3a | `w2.analyze` 用「当前数据最后 N 根」 | `--reuse` 时行情一更新窗口平移，成交单与权益曲线错位 | 每条卡记 `range`，`analyze` 用 `data.slice_range()` 精确切；`w2_runs.json` 里存 `interval` 并在 `analyze` 校验 |
| P1-3b | `run_many` 缓存键 `(len, first_time, last_time)` | 跨标的相同长度窗口会串味 | 键改为 `(len, first_openTime, last_openTime, first_close, last_close)`（字段名是 `openTime` 不是 `time`） |
| P1-3c | `store.page_fresh` 用 `strptime` 忽略 `+0800` | UTC 机器上 6h 新鲜度变成 ~14h（早退失效） | `datetime.fromisoformat` + naive 按 UTC |
| P2-1 | `random_entry_benchmark` 有个没用的 `capital` | 让人误以为基准是美元口径 | 删参数（基准是收益率%），测试同步 |
| P2-2 | `cost_bps` / `max_dd_bars` 命名容易被误读 | 「成本/双边换手 bp」被当成「每笔 bp」；`max_dd_bars` 被当成恢复时间 | 就地写清口径注释 |
| P2-3 | `requirements.txt` 混入 pytest/scipy（scipy 没用到）、无 pyproject | 环境不可复现 | 拆 `requirements-dev.txt`；新增 `pyproject.toml`（`.[dev]` / `.[server]` / 两个 console script）；`node/package.json` 把 `pinets` 从 `^0.13.1` 锁成 `0.13.1` |
| P2-4 | `server.py` 无鉴权、`/jobs/fetch` 可被滥用、Node 里跑不受信 Pine | 公网暴露即被刷 | 加 `--token` / `TV_API_TOKEN`：写接口无 token 一律 401，`/health` 暴露 `auth_required`/`bind_safe`，绑非本机未设 token 时启动告警；README 写明 PineTS 等价于跑不可信代码 |
| P2-5 | README 说「3 条根本不是 strategy」「站点混入大量 indicator」 | 与 148 条语料不符 | 改成实测口径：3 条是**源码里没有下单调用**；站点分类混用一事留作抓取层设计理由，不当作语料事实 |

## 已知坑（踩过的都记下来）

1. `input.timeframe("D")` 在 PineTS 里解析成 `undefined` → `request.security` 抛错。
   已用**字面量预处理**绕开，并在结果里记 `shims`。
2. PineTS 的 `setExecutionTimeout` 在 0.13.x 不存在（只有 `setMaxLoops`），要特性探测。
3. 社区库要自己落盘：`pine-facade` 返回的是 **JSON**，`source` 字段才是 Pine 文本。
4. `FileImportResolver` 的 `dir` 模板语义不稳（`{user}` 才会被替换），改用 `FunctionImportResolver` 自己拼路径。
5. PineTS broker 的佣金来自脚本声明（通常 0%/0.05%），**不能当真实成本**。
6. 脚本 `qty=1` 在 1 万本金下等于几十倍杠杆 → 必须按本金归一化，否则出现 -279% 这种不可能的收益率。
7. 做多等比仓位永远亏不到 0（回撤 -100% 很难），做空才会被打穿 → 爆仓判定只对空头/杠杆有意义。
8. PineTS 跑 5000 根 4h 可能超 150s（个别脚本 40s/1500 根，超线性）→ 长窗口只给幸存者。
9. 成交单的 `entry_bar` 是**窗口内下标**，换窗口就错位 → 重放必须用 `entry_time` 对齐。
10. 站点 `script_type` 不可信（strategies 里混 indicator）→ 只认源码声明行。
11. 从 5491 个策略里挑最好的：`E[max Sharpe] ≈ σ·√(2 ln N)`，N=2500 时阈值 ~2.5-3.0。

## 下一步（按性价比排序）

- [ ] 抓更多 **recent** 策略（`sort=recent_extended` 且按 created_at 过滤最近 2 年）：
      v6 占比会显著高于「按点赞排序」的老货，能跑率随之上升
- [ ] 补 `transpile` 桶（5 条）：把失败语法样本收集起来，看能不能给 PineTS 提 issue/补丁
- [ ] `request.security` 的 timeframe 从字面量升级到变量求值
      （`adxTf`、`timeframe.period` 仍报 `undefined`；`defval='current'` 仍不走兜底）
- [ ] 订单级重放：解决重叠持仓（`overlap_pct > 20%` 的 1 条）
- [ ] 撮合口径对齐：现在「撮合器按下根开盘价 vs 成本层按脚本记录价」，
      同一条策略能差 20pp+，需要让成本层也能吃到下一根开盘价
- [ ] 真跑 freqtrade dry-run 24h + OKX 模拟盘，对比撮合器偏差
- [ ] 撮合乐观偏差：PineTS 同 bar 内止盈/止损都可达时**先成交止盈腿**（固定 O→H→L），
      需在成本层加 `exit_mode="adverse"` 硬下界 + 平仓位置诊断，交付数字给区间不给单点
- [ ] 成交级重放解重叠持仓；权益曲线目前仍是「逐笔顺序复利」，没有并发保证金口径
