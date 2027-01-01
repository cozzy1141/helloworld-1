# tradingview-scripts crawler

抓取 <https://www.tradingview.com/scripts/> 上公开脚本（重点是 **strategy 策略**）的元数据 +
**Pine Script 源码**，落成 SQLite 索引 + `.pine` 文件；对外提供 **CLI / Python SDK / HTTP API** 三种用法。

现场实测容量（2026-11）：

| 入口 | 条目 | 页数 |
| :--- | ---: | ---: |
| `script_type=strategies&sort=recent_extended` | 5491 | 229 |
| `script_type=strategies&sort=recent_extended&script_access=all` | 10299 | 430 |
| 默认 `sort=latest_popular`（站点封顶 1000） | 1000 | 42 |

---

## 1. 三条链路（全部实测通过，无需登录、无需浏览器）

```
① 发现层  GET /scripts/page-N/?script_type=...&sort=...
          └─ HTML 内嵌 <script type="application/prs.init-data+json">
             含完整 feed：{total, items[24], next}
             每项自带 script_id_part + version  ← 取源码所需全部信息

② 源码层  GET https://pine-facade.tradingview.com/pine-facade/get/{script_id_part}/{version}/
          └─ 返回 JSON：source / scriptAccess / kind / extra.stats / version
             scriptAccess=open_no_auth 匿名可取；401 = 非公开脚本（protected）

③ 增强层  GET /script/<uuid>-<slug>/   （可选）
          └─ 内嵌 ssrIdeaData：tags / 真实 views / 点赞 / 评论 / 更新条数
```

关键点：**发现阶段拿到的 `script_id_part` 直接可换源码**，不必先访问每个详情页，省掉一半请求。
列表页虽 500KB，但服务器支持 gzip（实际约 70KB）。

### 为什么必须看源码才算「策略」

站点把大量 `indicator(...)` 也归档进 `script_type=strategies`。
抓回后按声明行重新分类（`strategy` / `indicator` / `library`），`is_strategy=1` 才是真正能回测的策略。

---

## 2. 效率设计（这一版做了什么）

三个**互相独立**的旋钮，别混着调：

| 旋钮 | 含义 | 默认 |
| :--- | :--- | :--- |
| `--rate` | 对同一 host 的**每秒请求数上限**——真正的礼貌闸门 | `2.0` |
| `--concurrency` | 并发线程数——只用来把 RTT 藏在等待间隙里 | `4` |
| `--resume-max-age` | 列表页 N 秒内抓过就**跳过（不发请求）** | `21600`（6h） |

外加三条零成本优化：

1. **增量早停**：某 feed 曾完整抓过 → 某页 0 条新增即说明更早的页也全在库，立刻收工；
2. **条件请求缓存**（可选，`--cache-dir`）：ETag → 304。**默认关闭**，因为列表页单页 ~500KB，
   落盘开销（实测 229 页 119MB / 约 100s）大于省下的带宽，增量靠 DB 跳过更划算；
3. **只写不变的东西**：`protected`（401）永久跳过、已 `fetched` 不再重抓、
   `enrich` 只挑 `enriched=0`、主线程单点写库（worker 只做网络+落盘）。

### 实测对比（同一台机器、同一天）

| 场景 | 优化前（串行 delay1.2） | 优化后（默认 rate2/conc4） | 提升 |
| :--- | ---: | ---: | ---: |
| 列表全量 229 页 | 336 s（0.68 页/s） | 145 s（1.57 页/s） | **2.3×** |
| 同日重复跑列表 | 336 s / 229 请求 | **0.01 s / 0 请求** | 离线跳过 |
| 次日增量（已建全量库） | 336 s | **2.9 s / 2 页**（早停） | **~115×** |
| 源码回捞 24 条 | 35 s（0.69 条/s） | 14.8 s（1.62 条/s） | **2.1×** |
| 5491 条全量源码（推算） | ~2.2 h | ~55 min | 2.1× |

想更快可以 `--rate 4 --concurrency 8`（实测 12 页 2.05→3.77 页/s），但那是拿对端压力换的，
自己判断值不值；`--rate` 调高后出现 429 会自动指数退避，不会把站点打崩。

---

## 3. 安装与 CLI

```bash
cd /home/collin/okx
python3 -m pip install -r requirements.txt      # 或 pip install -e ".[server,dev]"（见 pyproject.toml）

python3 tv_crawl.py discover --type strategies --sort recent_extended   # 建索引（145s）
python3 tv_crawl.py fetch --limit 200                                   # 回捞源码
python3 tv_crawl.py enrich --limit 200                                  # 补 tags/浏览量
python3 tv_crawl.py export --strategy-only && python3 tv_crawl.py stats
python3 tv_crawl.py inspect YdPN7mVe                                    # 单条查看
python3 tv_crawl.py search vwap --strategy-only                         # 本地检索
```

常用变体：

```bash
# 只要指标 / 含受邀脚本的更大池子
python3 tv_crawl.py discover --type indicators
python3 tv_crawl.py discover --access all --sort recent_extended

# 过滤式回捞
python3 tv_crawl.py fetch --limit 100 --where "likes>=100 AND script_type='strategy'"

# 调速 / 开缓存 / 关早停
python3 tv_crawl.py --rate 4 --concurrency 8 fetch --limit 2000
python3 tv_crawl.py --cache-dir .httpcache discover
python3 tv_crawl.py discover --no-stop-when-known --resume-max-age 0

# 断点续跑：随时 Ctrl-C，重跑同命令自动跳过已完成
```

---

## 4. Python SDK

```python
from tvscrape import Crawler

with Crawler(data_dir="data", rate=2.0, concurrency=4) as tv:
    tv.discover(type="strategies", sort="recent_extended")     # DiscoverResult
    r = tv.fetch(limit=500, where="likes>=50")                 # FetchResult
    tv.enrich(limit=500)

    tv.stats()                                    # dict
    tv.list_scripts(strategy_only=True, min_likes=100, order_by="likes", limit=20)
    tv.search("supertrend", strategy_only=True)   # 本地模糊搜索
    tv.get("YdPN7mVe")                            # uuid / part / id 皆可
    tv.source("YdPN7mVe")                         # Pine 源码字符串
    tv.export(strategy_only=True)                 # {"jsonl":..., "csv":..., "count":...}
```

`Crawler` 是唯一门面，网络方法支持进度回调与取消：

```python
tv.fetch(limit=1000, on_event=lambda e: print(e["done"], e["name"]),
         should_stop=lambda: file_exists("STOP"))
```

模块级纯函数（不联网，便于自己接 FastAPI/脚本）：
`query_scripts(conn, ...)`、`search_scripts(conn, q)`、`find_script(conn, key)`、
`read_source(data_dir, rec)`、`row_to_dict(row)`。

---

## 5. HTTP API

```bash
python3 tv_crawl.py serve --port 8787        # 或 python3 tv_api.py --port 8787
# 交互文档：http://127.0.0.1:8787/docs
```

读接口（直连 SQLite，毫秒级）：

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| GET | `/health` | 存活 / 版本 / 数据目录 |
| GET | `/stats` | 总量、已抓、protected、真实策略数 |
| GET | `/scripts` | 列表：`strategy_only` `min_likes` `script_type` `status` `with_source` `order_by` `limit` `offset` |
| GET | `/scripts/search?q=` | 本地模糊搜索 |
| GET | `/scripts/{key}` | 单条（uuid / part / id） |
| GET | `/scripts/{key}/source` | Pine 源码（`text/plain`） |
| GET | `/export?format=csv` | 下载导出文件 |

写接口（长任务，统一走异步 job，全局限一个网络任务并发）：

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| POST | `/jobs/discover` | `{type,sort,access,start_page,max_pages,resume_max_age,stop_when_known}` |
| POST | `/jobs/fetch` | `{limit,where,concurrency}` |
| POST | `/jobs/enrich` | `{limit,concurrency}` |
| GET | `/jobs` | 最近任务列表 |
| GET | `/jobs/{id}` | 进度 / 结果 / 最近 20 条事件 |
| POST | `/jobs/{id}/cancel` | 取消（排队中的直接撤，运行中的尽快停） |

```bash
curl -X POST localhost:8787/jobs/fetch -H 'content-type: application/json' \
     -d '{"limit": 50, "where": "likes>=100"}'
curl localhost:8787/jobs/fetch-1
curl "localhost:8787/scripts?strategy_only=true&order_by=likes&limit=5"
```

> ⚠️ **默认没有鉴权，只绑 127.0.0.1。** 写接口会替你对外发请求 —— 一个不带 `where` 的
> `{"limit": 100000}` 就是一次全量抓取。要绑非本机地址就设 token：
> ```bash
> TV_API_TOKEN=s3cret python3 tv_crawl.py serve --host 0.0.0.0 --port 8787
> curl -X POST localhost:8787/jobs/fetch -H 'Authorization: Bearer s3cret' -d '{"limit":50}'
> ```
> 设了 token 后写接口无 token 一律 401（读接口仍开放）；`GET /health` 会返回
> `auth_required` 和 `bind_safe` 两个字段，别靠猜。绑非本机地址却没设 token 时
> 启动会打警告。
> 另外 `validate/` 会把**第三方 Pine 源码**丢给 Node 里的 PineTS 执行（转译后的 JS），
> 这等价于跑不受信代码：只在本地研究环境跑，别做成公网服务。

---

## 6. 产出结构

```
data/
├── tv.db                       # SQLite 主索引（scripts / pages / feeds）
├── scripts.jsonl               # 导出：全字段 + params/stats
├── scripts.csv                 # 导出：扁平表，喂 Excel/pandas
└── scripts/
    ├── strategy/<uuid>-<slug>.pine   # Pine 源码原文
    ├── strategy/<uuid>-<slug>.json   # 同名元数据（含解析出的声明参数）
    └── indicator/...
```

`scripts` 表关键列：

| 列 | 说明 |
| :--- | :--- |
| `part` / `uuid` / `version` | 取源码与去重的主键（`PUB;xxx`） |
| `status` | `new` → `fetched` / `protected` / `not_found` / `failed` |
| `decl_type` / `decl_name` | 源码声明：strategy / indicator / library |
| `is_strategy` | **真实**是否策略（按源码判定，不信列表标签） |
| `params_json` | 声明参数：initial_capital、default_qty_type、commission_* … |
| `stats_json` | 计数：strategy.entry / strategy.exit / request.security / plot … |
| `inputs` | `input.*()` 数量 → 参数化程度 |
| `tags` / `views_page` / `updates` | enrich 阶段补充 |
| `file_path` | 相对 `data/` 的源码路径 |

`pages` 表记录每页抓取时间（`--resume-max-age` 依据），`feeds` 表记录「该 type+sort 已完整抓过」
（早停依据）。

---

## 7. 礼貌抓取与合规边界（重要）

事实先摆清楚：

* `https://www.tradingview.com/robots.txt` 对 `User-agent: *` 有 `Disallow: /scripts/*`；
  `pine-facade.tradingview.com/robots.txt` 是 `Disallow: /` —— 站方**不希望**自动化抓这两处。
* 因此本工具默认 `--rate 2`（每秒 2 请求、按 host 计）、单线程写库、429 自动退避、
  默认只抓公开脚本、`protected` 永久跳过。
* 建议范围：只抓研究真正需要的那批（`--limit` / `--where`）、低峰期、别镜像再分发。
  抓回的代码带作者版权与 MPL-2.0 等许可，二次分发前看清 `license` 列。
* 若你有站方授权或正规数据授权，`--cookie-file` + 更高 `--rate` 可提速。

---

## 8. 常见问题

**Q：`views` 一开始全是 0？**
列表 feed 不再返回浏览量，详情页才有 —— 跑 `enrich` 补齐（`views_page` 列）。

**Q：401 的脚本怎么办？**
`script_access=2/3` 的受邀/闭源脚本，源码不在匿名可达范围内，标 `protected` 且不再重试。

**Q：翻页封顶 1000？**
`sort=latest_popular` 被站点硬封顶 1000（42 页）；`sort=recent_extended` 可拿全量。

**Q：站点改版报 “no embedded feed”？**
解析只依赖 `<script type="application/prs.init-data+json">` 与 feed 的
`{total, items, next}` 形态（广度搜索定位，不写死路径）。改版后先跑
`discover --max-pages 1 -v` 看是块没了还是字段变了。

**Q：为什么 re-run discover 只花 0.01 秒？**
`pages` 表里这些页在 `--resume-max-age`（默认 6h）内抓过，直接跳过、**连请求都不发**。
要强制重抓：`--resume-max-age 0`。

**Q：Pine 源码能直接回测吗？**
不能。`.pine` 是 TradingView 专有语言，需移植到 Freqtrade / Backtrader / vectorbt；
`params_json` 与 `stats_json` 能快速判断难度（有无 `request.security` 多周期、
有无 `table.*` 视觉输出、入场出场函数在哪几行）。

---

## 9. 验证篇：抓来的策略能不能用？（`validate/`）

抓取只解决「拿到源码」。**能不能在 OKX/币安上赚钱是另一个问题**，而这个问题
必须靠可复现的流水线回答，不能靠读代码。`validate/` 就是这条流水线，
它独立于爬虫（只读 `data/tv.db`），四层职责不混：

```
.pine ──► G0 元数据预筛 ──► G1 PineTS 实跑 ──► 成本重放 ──► 统计门 ──► 纸上交易
         （零成本）        （能不能跑、跑出多少笔）  （真实费率）  （运气 vs alpha）  （撮合自检/OKX 行情）
```

### 10.1 一条命令跑完

```bash
# 0) 依赖（本机已验证的版本组合）
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt   # 或 -e ".[dev]"
cd node && npm install            # pinets 0.13.1，提供 Pine 运行时

cd ..
.venv/bin/python -m validate download --symbol BTCUSDT --interval 4h   # 12887 根，增量
.venv/bin/python -m validate g1 --bars 1500 --jobs 8                   # → g1_report.md
.venv/bin/python -m validate w2 --bars 5000 --jobs 6                   # → w2_report.md
.venv/bin/python -m validate paper --all                               # → w3_report.md
.venv/bin/python -m validate paper --strategy "MACD" --live --okx-interval 4h
```

### 10.2 实测结论（2026-11，148 条已抓源码）

| 关卡 | 结果 | 含义 |
| :--- | :--- | :--- |
| G0 元数据 | 148 → **59 放行** | 86 条是 v4 及更早（PineTS 只吃 v5/v6）；3 条源码里**没有任何下单调用**（不是 strategy，是画图工具） |
| G1 实跑 | **34/59 = 58%** 跑出成交 | 分布：`ok` 34、`zero_trades` 14、`pine_error` 11 |
| W2 成本+统计 | 20 条进统计门（**分标的跑**）：Sharpe>0 **9/20**、跑赢随机 95% 分位 **2/20**、过 DSR **0/20**、BH-FDR **0/20**（最小 p=0.053） | 「公开策略的好绩效」既没扛住成本，也没扛住挑拣偏差 |
| W3 撮合自检 | **8/20** 通过（偏差 ≤ 容忍且重叠 ≤ 20%） | 未通过的偏差都落在执行时点（撮合按下根开盘价 vs 成本层按脚本记录价）+ 2 条重叠持仓 |

**零成交 14 条要先看标的**：同标的 5、代理标的 2、**标的根本没有 7**
（脚本是给 AAPL/NIFTY/NQ1! 写的）。在 BTCUSDT 上不交易是预期内的，
不能算成「策略没信号」—— G1 报告里现在会把这三类拆开写。

三个提升通过率的关键动作（都是这轮实测出来的）：

1. **社区库自解析**（17% → 29% → 49%）：脚本 `import user/name/version` 时，
   用 TradingView suggest API 找到库 → pine-facade 取源码 → 落
   `data/pine_libs/<user>/<name>/<version>.pine` → `FunctionImportResolver` 喂给 PineTS。
2. **短窗口重试**（并进 G1）：超时/循环爆掉常常不是脚本重，而是窗口里有病态数据；
   换 1/3 窗口重试，20 条超时降到 3 条。
3. **`input.timeframe` 字面量 shim**：PineTS 把它的默认值解析成 `undefined`，
   导致 `request.security` 报错；预处理时整体替换整个 `input.timeframe(...)` 调用
   （不能只吃第一个字符串），并记录 `shims` 留痕。
4. **给 PineTS 传 `tickerId`/`timeframe`**：不传时 `syminfo.tickerid` 和 `timeframe`
   都是 `undefined`，`request.security` 一律失败 —— `htf` 桶里 8 条是自己没接线，
   不是 PineTS 覆盖缺口（修完 `htf` 桶归零）。
5. **`request.security` 必须喂 provider，不能喂裸数组**（49% → 58%）：
   裸数组没有重采样能力，`request.security(sym, "D", close)` 会退化成「图表序列平移几根」
   （实测 4h 图上 `time("D")` = 图表时间 −20h，"W" 平移 42 根）。新增
   `node/mdata_provider.mjs` 实现 `IProvider`：D/W/M 按 UTC 日历聚合并给出 `closeTime`
   （端点取 `nextOpen − 1ms`，否则会 1 根前视），低周期只在真喂了细粒度数据时可用，
   否则显式报 `needs_ltf`。对齐口径有测试：4h 图上日线值 == 上一根**已收完**的日线收盘。

### 10.3 成本模型为什么必须自己算

PineTS 的 broker 只按脚本自己声明的 `commission_value` 扣费，语料里大量脚本写 0
或者 0.05%，而真实成本至少是：双边 taker 0.05%~0.1% + 滑点 + 永续资金费。
`validate/costs.py` 提供 5 档模型，并做两件容易被忽略的事：

* **仓位归一化**：脚本 `qty=1` 在 1 万本金下等于几十倍杠杆，不归一化会算出 -279% 这种
  不可能的收益率（真实账户早就爆了）；
* **等比复利 + 爆仓即停**：亏一半仓位就减半，权益 ≤ 0 立即停止交易。

两条口径必须分开报，混起来就是自欺：

* **已实现权益曲线**（`costs.equity_series`）：只在平仓那根记账。
  ⚠️ 这里踩过一个丢现金流的坑：同一根 bar 上平掉多笔曾经**只保留最后一笔**
  （`~index.duplicated(keep="last")`），实测「TradingView Alerts to MT4 MT5」
  1820 笔 / 914 个唯一 exit bar，汇总 −94.2% 被算成曲线 −45.9%。
  现在同 bar 求和，且用 `searchsorted` 对齐、落窗口之前直接报错（不静默丢）。
* **逐 bar 盯市**（`costs.mtm_equity`）：持仓期间按收盘价浮动，平仓那根补齐到
  `replay` 的净额 —— 两者**末值逐位相等**（有测试盯着），所以「盯市回撤」
  多出来的部分就是持仓期浮亏。20 条里 19 条盯市回撤比已实现更深。

### 10.4 统计门：为什么 Sharpe 1.2 也不算数

从 N 个策略里挑最好的那个，即便全是噪声，Sharpe 也能达到
`E[max SR] ≈ σ_SR·√(2 ln N)`。本轮 N=29、稳健 σ≈0.62 → 阈值 **1.28**。
再加上「同样笔数、同样持仓时长、同样仓位比例，随机入场 1000 次」的对照分布：
真实净利必须打掉 95% 分位才算有择时能力。20 条里 2 条过分位、0 条过 DSR 和 BH-FDR。

三个容易糊弄自己的地方，都在代码里写死了：

* **两个 p 值一起报**：`p` 是 bar 级 Sharpe（AR(1) 折减后 n_eff），`p(按笔)` 是按
  **成交笔** bootstrap。前者看着小是因为它假装有几千个独立观测 —— 独立信息量其实
  受笔数限制（19~1820 笔）。实测「3Commas Bot」p=0.053 但按笔 bootstrap 只有 0.094。
* **DSR 用 n_eff，不用 n_obs**：以前两个门分母不一致，看起来像两份独立证据。
* **分母不同是故意的**：DSR/E[max] 用尝试总数（29），BH-FDR 只对真正进了门的 20 条
  付代价 —— 报告里两个数都写出来；没有通过时写「无（最小 p=…）」而不是 `p ≤ 0.0`。

### 10.4.1 每条策略跑在**它自己的标的**上

W2 最初把 15 条全跑在 BTCUSDT 4h 上，然后报「0/15 过门」。可这 15 条里只有 4 条是
BTC 原生：ETH 4 条、黄金/欧元代理 2 条、美股/印度/纳指期货 5 条。
**拿 XAUUSD 策略跑 BTC 得出的负收益是我们的问题，不是策略的问题**。现在 `validate/instruments.py` 按 TradingView
页面上作者的发布标的分配：

| 复现等级 | 处理 | 本轮 |
| :--- | :--- | ---: |
| `same` | BTCUSDT/BTCUSD/ETHUSD… → 同标的数据 | 17 条 |
| `proxy` | XAUUSD → PAXGUSDT（黄金代币，结论要标注） | 3 条 |
| `missing` | AAPL/TSLA/NIFTY/NQ1!/ASTS… 手上没有行情 | 17 条，**不跑、不判死**，报告点名 |

只看同标的子集：Sharpe>0 **8/17**、BH-FDR 通过 0 条。

### 10.5 纸上交易（三种离真钱的距离）

| 方式 | 命令 | 是否需要 key | 说明 |
| :--- | :--- | :--- | :--- |
| 撮合自检 | `paper --all` | 否 | 信号 → 下一根开盘成交，与成本层对账（差异即执行时点成本） |
| OKX 公开行情模拟 | `paper --live --okx-interval 4h` | 否 | 现场跑 PineTS 取持仓方向，按最新价模拟成交，状态落盘可续跑 |
| freqtrade dry-run | `paper --export-freqtrade` | 否 | 生成 `signals.parquet` + 读表策略 + `dry_run:true` 配置，自己起 freqtrade |

实测一笔：`MACD Strategy with trailing ATR stop` 在 OKX `BTC-USDT 4h` 上
下出 `+0.001592 @ 62,816.16`（费 0.05，权益 9,999.93），同 bar 第二次运行正确跳过。

### 10.6 诚实的边界

* PineTS 不是 TradingView：`transpile`/`session`/`needs_lib` 三桶是它的覆盖缺口。
  评估「某个具体策略」时，先跑 `g1` 看它在不在缺口里，别浪费时间。
* 58% 通过率意味着**四成策略无法自动化验证**，要么人工在 TradingView 上跑 + webhook 纸上撮合，
  要么放弃。这不是工具能力问题，是 Pine 语言生态的碎片化。
* 统计上诚实的说法是：**「在这个窗口、这套成本假设、这些标的上，没有一条能过门；
  样本量不足以推广到『公开策略整体』」**。15~20 条策略即便全是噪声，也约有一半概率
  一条都不显著 —— 所以 0 条过门是「没有证据」，不是「证明无效」。
* 抓回来的脚本是作者版权作品，只用于本地研究/评估，**不得二次分发**；
  PineTS 是 AGPL-3.0，对外提供服务需开源或商业授权。

---

## 10. 代码地图

| 文件 | 职责 |
| :--- | :--- |
| `tvscrape/net.py` | 按 host 限速（`HostLimiter`）、并发连接池、429/5xx 退避、可选 ETag 缓存 |
| `tvscrape/discover.py` | 列表页 URL、内嵌 feed 解析、**批量并发翻页**、详情页解析 |
| `tvscrape/source.py` | pine-facade 取源码，access 判定（ok/protected/not_found） |
| `tvscrape/pine.py` | Pine 静态解析：版本、声明、参数、input 计数、许可 |
| `tvscrape/store.py` | SQLite schema/迁移、状态机、增量（pages/feeds）、落盘、统计 |
| `tvscrape/api.py` | **对外 SDK**：`Crawler` + 本地纯函数（CLI/HTTP 共用） |
| `tvscrape/server.py` | FastAPI 接口 + 单并发任务队列（`/jobs`） |
| `tvscrape/cli.py` | CLI 薄壳：discover / fetch / enrich / export / stats / inspect / search / serve |
| `tv_crawl.py` / `tv_api.py` | 两个入口脚本 |
| `tests/test_pine.py` | 离线解析自测（`python3 tests/test_pine.py`） |
| `validate/data.py` | 交易所历史 K 线（Binance 归档 zip → parquet，增量） |
| `validate/pine_run.py` | PineTS 子进程桥：`.pine` + OHLCV → 成交单/指标，错误分桶 |
| `validate/libs.py` | Pine 社区库解析（suggest API → pine-facade → 本地目录树） |
| `validate/g0.py` / `g1.py` | 元数据预筛 / 批量实跑 + 通过率报告 |
| `validate/costs.py` | 成本重放：等比复利仓位、爆仓即停、5 档费率模型 |
| `validate/stats.py` | Sharpe/MDD + 随机入场基准 + Deflated Sharpe + BH-FDR |
| `validate/w2.py` / `report.py` | 长窗口重跑 → 成本 → 统计 → 报告卡 |
| `validate/paper.py` | 撮合自检 / OKX 公开行情模拟 / freqtrade 导出 |
| `node/run_pine.mjs` | Node 侧执行桥（PineTS 0.13.1） |

## 11. 外部项目调研

`docs/backtest-oss-survey.md` 记录了一轮开源回测 / dry-run 项目调研：
哪些能力值得抄（freqtrade 的前视与递归检测、真实资金费率、pysystemtrade 的波动率目标仓位、
NautilusTrader 的分级成交模型、bt 的组合层权重），哪些明确不抄及理由，以及 GPL/AGPL/Commons Clause
的许可证红线。结论按「会推翻现有结论」排序，前三项约 2 天且不引入新依赖。
