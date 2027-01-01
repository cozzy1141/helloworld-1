# 有价值的策略来源（实测可抓清单）

> 判定"有价值"的三条硬标准：
> 1. **有源码或可执行规则** —— 只有净值曲线/业绩排名的一律不算（进不了回测流水线）；
> 2. **有可枚举的列表入口** —— 能翻页或能按 ID 递增，而不是靠搜索引擎碰运气；
> 3. **门槛明确** —— 匿名可批量取最好；需要登录/付费的也写清卡在哪一步。
>
> 全部结论来自 **2026-11-20 本机实测**（浏览器 UA、跟随跳转），证据是真实 HTTP 码和真实 URL 模式，
> 不是"据说"。凡没抓到的都不写"支持"。

---

## A 级 · 匿名可批量取源码（先接这些）

### 1. ProRealCode —— 意外的最好接入口（WordPress REST API）

| 项 | 实测值 |
|:--|:--|
| 站点 | https://www.prorealcode.com/ |
| 列表入口 | `https://www.prorealcode.com/prorealtime-indicators/` → 200，但**条目链接由 JS 渲染，HTML 里没有** |
| **真正的入口** | `https://www.prorealcode.com/wp-json/wp/v2/search?search=rsi&per_page=5` → **200，返回 JSON** |
| 条目 URL 形态 | `https://www.prorealcode.com/prorealtime-indicators/<slug>/`（实测：`renaissance-mean-reversion`、`fishstoc-the-fisher-transform-...`） |
| 语料规模 | 全站 post 可 `?per_page=100&page=N` 分页拉取，正文 HTML 内含 ProRealTime 代码块 |
| 结论 | **这是本次搜索最大的收获**：官方 WP REST 就是文档化的批量接口，不用解析 HTML、不用过 JS |

取数配方（三步，无需登录）：

```
① 发现   GET /wp-json/wp/v2/posts?per_page=100&page=1..N     → 全量 post（含 content.rendered）
② 或检索 GET /wp-json/wp/v2/search?search=<kw>&per_page=100  → 关键词定位
③ 落库   content.rendered 里 grep `DEFPARAM / TIMEFRAME / if ... then` 判定是否有真代码
```

### 2. TradingView Scripts（本项目已在抓，作为基准）

| 项 | 实测值 |
|:--|:--|
| 列表 | `/scripts/page-N/?script_type=strategies&sort=recent_extended` → 229 页 / 5491 条（`script_access=all` → 430 页 / 10299 条） |
| 源码 | `pine-facade.tradingview.com/pine-facade/get/{id_part}/{version}/` → 匿名可读 `source`，401 = 非公开 |
| 结论 | 已是本仓库主链路，其他源都以它为结构模板（`{id, title, decl, source}`） |

### 3. MQL5 Code Base —— 顺序 ID + 直下压缩包

| 项 | 实测值 |
|:--|:--|
| 列表 | `https://www.mql5.com/en/code/mt5`（另有 `/en/code`、分类页）→ 200 |
| 条目 | `https://www.mql5.com/en/code/<id>`，**ID 纯数字递增**（实测已达 79805） |
| **直下** | `https://www.mql5.com/en/code/download/<id>/<FileName>.mq5`（实测出现 `LotFromStopDailyRoom.mq5`）<br>整包：`https://www.mql5.com/en/code/download/<id>.zip` |
| 代价 | MQL4/5 语法，进 PineTS 需先翻译 → **先只做语料沉淀，不做回测** |
| 注意 | 有频率限制，且部分条目需登录才给下载 |

#### 403 归因（2026-11-20 逐项实测，别再重踩）

MQL5 的 403 不是"被封 IP"，也不是"没权限"，而是**两条独立门槛**：

1. **压缩头门**：`Accept-Encoding` 带任何值（`gzip` / `deflate` / `identity` / `br`）→ 403；不带 → 200。
   所以 Python 侧（httpx/requests/urllib）默认就带 `gzip, deflate` 的客户端全挂；`curl --compressed` 同样挂。
2. **TLS 指纹门**：即便**不带任何压缩头**，Python ssl（httpx / urllib / http.client）仍 403，`curl`（OpenSSL）200。
   → 想在 Python 里直连只有伪造 JA3 一条路（`curl_cffi` 会自动加压缩头，反而踩第 1 条）。
   眼下取的是**用系统 curl 发、且不发压缩头**（`stratsrc/sources/mql5.py::_curl_get`），干净且不用对抗。

3. **新 URL 配额**（最要命的一条）：条目页 `/en/code/<id>` 是**按新 URL 计配额**的，
   实测 15s/条全 403、45s/条 200×2，再往后配额耗尽，连 45s 间隔也 403 —— 属于"窗口用完，等恢复"。
   已经成功取过一次的 URL 基本不再 403（像进了白名单/负缓存）。
   → 所以 `stratsrc` 的策略是：条目间隔 30s + 单条最多 2 次尝试 + **连续 3 条不可达就整轮收手**，
   把不可达条目落成 `access=blocked` 的证据行，下一轮再试（慢，但不糟蹋配额）。

### 4. GitHub 三仓 + Topics 发现层（0 解析成本）

| 仓库 | 实测 | 规模 |
|:--|:--|:--|
| https://github.com/freqtrade/freqtrade-strategies | 200，5670★，2026-09 仍在更新 | `user_data/strategies/` **30 个 .py**（含 AlmgrenChriss、GodStra、Heracles…） |
| https://github.com/jesse-ai/example-strategies | 200，181★ | 13 个策略目录（DUAL_THRUST、Donchian、TurtleRules…），**含 TradingView_RSI 这类 Pine 移植品** |
| https://github.com/hummingbot/hummingbot | 200 | 仓库内策略模板（方向性/做市/套利），质量高但数量少 |
| https://github.com/topics/pine-script | 200 | **站外发现层**：全 GitHub Pine 仓库聚合，另有 `topics/algorithmic-trading` |
| https://github.com/paperswithbacktest/awesome-systematic-trading | 200，1.0MB 页面 | 2000+ 论文/策略总索引，纯 Markdown |

`git clone` 即全量，`git log` 顺带给出演进史 —— 扩语料性价比最高的一档。

### 5. Papers With Backtest —— 论文→策略→代码，页面结构规整

| 项 | 实测值 |
|:--|:--|
| 列表 | `https://paperswithbacktest.com/strategies` → 200，标题自称 *Trading Strategies From 5,000 Academic Papers, Backtested* |
| 条目 | `/strategies/<slug>`，且带 `#backtest` / `#code` 锚点（实测 `asset-growth-reversals-and-investment-anomalies`、`benner-cycle`、`dividend-capture-strategy`…） |
| 价值 | 每条 = 一条**有文献出处**的规则 + 回测 + 代码，天然适合做 g0 预筛的"思想种子" |

---

## B 级 · 目录可枚举，但源码/明细在门槛后

| 站点 | 实测入口 | 卡点（实测证据） |
|:--|:--|:--|
| **Wealth-Lab** | `https://www.wealth-lab.com/Strategy/DesignPublished?strategyID=N` —— **ID 顺序递增**，实测 ID=1 返回 200 且带策略名（如 `Fechou_Fora_Dentro_RSI2`） | 单页 HTML 里**没有 C# 源码**（grep `public override void` = 0 命中）→ 源码需登录/客户端 |
| **NinjaTrader Ecosystem** | `https://ninjatraderecosystem.com/search-results/?fwp_category=automated-strategies`（另有 `indicators`、`fwp_features=free-to-use`） | 免费件走 `/user-app-share-download/<slug>/`，商业件跳供应商站 |
| **Quantpedia** | `https://quantpedia.com/screener/` → 200 | 目录与描述可读，规则参数/回测在付费墙 |
| **QuantifiedStrategies** | `https://quantifiedstrategies.com/` → 200 但首页正文是 *Bot Verification* | Cloudflare 校验 + 会员 |
| **FMZ 策略广场** | `https://www.fmz.com/square` → 200，条目 `https://www.fmz.com/strategy/<id>`（实测 ID 55xxxx 段） | 页面公开，批量需控频；**注意 `/strategy` 本身是 404，唯一入口是 `/square`** |
| **tradingstrategy.ai** | `https://tradingstrategy.ai/strategies` → 200 | 偏 DeFi vault 排名，不是通用策略库 |
| **BigQuant / 米筐 / 优矿** | 首页 200（`bigquant.com`、`ricequant.com`、`uqer.datayes.com`） | 策略区需注册登录，且绑定站内回测环境 |

---

## 明确剔除（附理由，省得下次再试）

| 站点 | 理由 |
|:--|:--|
| 聚宽 JoinQuant | HTTP 200 但正文是「**当前地区暂不支持访问**」—— 地区限制，不是内容问题 |
| 掘金量化 myquant | 首页与 `/community` 均 **403**（WAF） |
| ForexFactory · Trading Systems | **403 Cloudflare**（`Just a moment...`） |
| Myfxbook 社区 | **403 Cloudflare** |
| Collective2 / MQL5 Signals / Darwinex / Tradetron / 果仁网 | 只有业绩与订阅，**无源码** → 进不了 `g1`，爬多少都是死语料 |
| StrategyQuant / quantnomad / tradingcode.net | 生成器或教程，不构成"集合" |

---

## 接入优先级（对齐本仓库现状）

现状瓶颈是**有源码的只有 148 条**，所以排序只按"能不能变成可回测源码"：

| 顺位 | 来源 | 动作 | 预期 |
|:--|:--|:--|:--|
| 1 | freqtrade-strategies / jesse / `topics/pine-script` | `git clone` + 遍历 | 40+ 条，当天可进 `g0`（jesse 里还有现成 Pine 移植） |
| 2 | ProRealCode `/wp-json/wp/v2/posts` | 分页拉全量 + 正则判代码 | 数百条 ProRealTime 语料，结构统一 |
| 3 | Papers With Backtest `/strategies/<slug>` | 抓规则+代码，喂 g0 打标 | 补"有文献出处"的高质量种子 |
| 4 | MQL5 `en/code/<id>` 顺序枚举 | 只落 `.mq5` 语料，不做回测 | 万级语料池，需翻译才能用 |
| 5 | Wealth-Lab / NinjaTrader / Quantpedia / FMZ | 手动挑 10~20 条人工入库 | 名录价值，非批量价值 |

**统一落库字段**（与 `tvscrape` 对齐，避免第二次返工）：

```
source_site, source_id, url, title, author, lang,          -- 元数据
decl_raw, decl_kind(strategy|indicator|library),          -- 声明行分类
has_source, source_path, license_or_access,               -- 可用性
fetched_at, http_status, notes
```

判定 `has_source=1` 的正则基线（跨语言）：

```
pine : ^\s*strategy\s*\(
py   : class .*\(IStrategy\)|def populate_indicators
prt  : DEFPARAM | TIMEFRAME\(|IF .* THEN
mql  : int OnInit\(\)|void OnTick\(\)
```

---

## 已落地（`stratsrc` 包，2026-11-20）

`python -m stratsrc crawl -s <源>`，源即上表的 `prorealcode / mql5 / github / pwb`。
索引 `data/stratsrc.db`，正文落 `data/strat_src/<site>/<id>.<ext>`（与 `tvscrape` 不共享表）。

设计纪律（代码注释里也写着，防止以后又被"聪明"地简化掉）：

* **不凭标题判策略**：`decl_kind` 只看正文里的声明行；页面无代码 → `unknown`，不瞎猜。
* **没有源码就不是策略**：`has_source` 的语义是"**正文已在手上**"。看到下载链接只是 `access=public`，
  下载失败照样 `has_source=0` 且下轮重试 —— 否则下游会把空壳当语料。
* **不可达要留证据**：403/429 落成 `access=blocked` + `http_status`，不吞掉、不反复刷。
