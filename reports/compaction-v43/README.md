# v43 压缩保真度回测报告

## 离线双产物对照（v42 基线 index-a53b9e082d.js × v43 index-50bb82fe33.js）

通过：20/20

| 断言 | 结果 |
| --- | --- |
| S1 新产物带 __piCompactionV43 标记、基线没有 | ✅ marker |
| S2 jg() 提示词升级为 7 段 + 逐字保留清单 | ✅ len=327 base=72 |
| F1 夹具规模足以触发压缩 | ✅ {"total":20236,"trigger":6144,"cut":32,"msgs":52,"h":32,"g":20,"hChars":40597} |
| P1 基线投影真丢事实（长工具输出尾部的失败用例名/断言值缺失） | ✅ {"failingTest":false,"expected":false,"command":true,"port":true,"fileOnly":true} |
| P2 v43 台帐逐字保留 4 条关键事实 | ✅ {"failingTest":true,"expected":true,"command":true,"port":true,"fileOnly":true} |
| P3 v43 头部锚点：首条用户目标逐字在投影里 | ✅ 任务：给 /api/proxy 增加入口限流。只允许修改 src/index.js，不要碰 wrangler.toml。 |
| P4 v43 最近尾部：待压缩历史最后一条仍在投影里 | ✅ tailLen=1815 |
| P5 v43 显式省略标记（条数+字符数，不静默） | ✅ 已省略中间 19 条消息（约 17322 字符）：它们的关键事实已由脚本抽取到下方事实台帐] |
| P6 v43 长工具输出保留尾部（失败断言可读） | ✅ tail-kept |
| P7 发生裁剪时 v43 报告 clipped=true 且记录丢弃量 | ✅ {"clipped":true,"dropped":19,"chars":17322,"cut":14434} |
| P8 无裁剪小历史投影与基线逐字一致（零回归） | ✅ base=362 new=362 |
| P9 台帐 ≤1900 字符且事实不重复 | ✅ len=338 cmd#1 |
| P10 台帐不含路径噪声（无 undefined/NaN/对象串） | ✅ 【确定性事实台帐（脚本逐字抽取，压缩后仍然有效，不得丢弃或改写）】
硬约束/禁令：任务：给 /api/proxy 增加入口限流。只允许修改 src/index. |
| P11 Fg 端到端仍压缩成功（模型失败走本地兜底） | ✅ before=20236 after=3604 |
| P12 压缩后摘要保留失败用例名+断言值+复跑命令+端口 | ✅ {"compacted":true,"before":20236,"after":3604,"summaryLen":1942,"hasFailing":true,"hasExpected":true,"hasCommand":true," |
| P13 摘要含确定性台帐段（脚本逐字，模型漏写也丢不掉） | ✅ len=1942 |
| P14 __piCompactStats 累加（runs/clipped/digestRuns） | ✅ {"runs":1,"clipped":1,"droppedMsgs":31,"droppedChars":27800,"digestRuns":1,"lastAt":1795007606695,"lastSummaryChars":194 |
| P15 触发阈值 Or() 与基线一致（本补丁不动判定） | ✅ {"trigger":6144,"reserve":2048} |
| P17 压缩后 token 低于触发阈值（不会立刻二次压缩） | ✅ after=3604 trigger=6144 reserve=819 |
| P16 切点 sc() 与基线一致（本补丁不动切点） | ✅ new=32 base=32 |

端到端（模型摘要失败 → 本地兜底）：before=20236 after=3604 summaryLen=1942 台帐=True

基线投影事实命中：{"failingTest": false, "expected": false, "command": true, "port": true, "fileOnly": true}
v43 投影事实命中：{"failingTest": true, "expected": true, "command": true, "port": true, "fileOnly": true}

## 真实端点对照（deepseek-flash @ jpn.cdn.moxuna.com）

通过：7/7

| 断言 | 结果 |
| --- | --- |
| L1 两个产物都完成压缩且 token 明显回收（>25% 且不超阈值+摘要余量） | ✅ base 20236→12312 / v43 20236→12494 trigger=12288 |
| L2 基线摘要真丢事实（≥2/5 缺失，缺陷复现） | ✅ {"fileOnly":true,"failingTest":false,"expected":false,"command":false,"port":false} = 1/5 |
| L3 v43 摘要保留全部 5 条关键事实 | ✅ {"fileOnly":true,"failingTest":true,"expected":true,"command":true,"port":true} = 5/5 |
| L4 v43 压缩后的上下文（摘要+保留消息）含全部 5 条事实，基线缺 ≥2 条 | ✅ base=1/5({"fileOnly":true,"failingTest":false,"expected":false,"command":false,"port":false}) v43=5/5({"fileOnly":true,"failingTest":true,"expected":true,"command":true,"port":true}) |
| L4b v43 追问答案 ≥4/5 且不差于基线 | ✅ base=1/5(err=-) v43=5/5(err=-) |
| L5 v43 摘要含确定性台帐段且未撑爆（≤4000 字符） | ✅ len=1331 base=818 |
| L6 两次压缩均无 error | ✅ base=- v43=- |

### 基线（v42）摘要节选
```
## 技术摘要

**任务目标**
为 `/api/proxy` 增加入口限流，仅允许修改 `src/index.js`，不得改动 `wrangler.toml`。需求（运维手册）：限流窗口按秒计，超限返回 429 并带 `Retry-After` 头。

**关键决策**
- 复用 `src/index.js` 中已有的 `makeLimiter(bucket, windowMs)` 工厂：基于 `Map` 的固定窗口计数，按 key 记录 `{start, n}`，窗口过期后重置计数。
- 限流窗口以秒为单位（`windowMs = 1000 * N`）。
- 超限时返回 HTTP 429，响应头附 `Retry-After`（按窗口剩余秒数计算）。

**文件改动**
- 尚未产生任何实际代码改动。多次 `read` 与回测输出均为占位片段（重复的 `makeLimiter` 实现，标注“不含新决策”），未获得 `/api/proxy` 路由的真实代码位置与结构。

**未完成事项**
1. 未定位 `/api/proxy` 处理函数在 `src/index.js` 中的具体位置（读取的 0/40/80/120 偏移均为重复占位内容）。
2. 未在入口处接入限流调用（取 key 策略未定：IP / 路径 / 组合）。
3. 未实现 429 + `Retry-After` 响应
```

### v43 摘要节选（含确定性台帐）
```
## 目标
给 /api/proxy 增加入口限流：限流窗口按秒计，超限返回 429，并带 Retry-After。

## 硬约束
- 只允许修改 src/index.js，不要碰 wrangler.toml。
- 本地回测端口用 8791。
- 复跑命令固定为：`python3 tests/proxy_ratelimit_backtest.py --src src/index.js`

## 关键决策
- 复用 src/index.js 中已有的 `makeLimiter(bucket, windowMs)` 滑动窗口计数器（Map 记录 `{start, n}`，超窗重置）。
- 限流键按入口（/api/proxy）与客户端标识组合；窗口按秒计。
- 超限返回 429 并附 Retry-After 头。

## 文件与改动
- src/index.js：限流器与 /api/proxy 入口接入（当前读取到的内容均为占位片段，未确认实际改动落地）。
- wrangler.toml：禁止修改，未动。
- tests/proxy_ratelimit_backtest.py：回测脚本，未修改。

## 失败与阻塞
- 回测结果：RUNS 12 passed
- 失败行原文：FAILED tests/proxy_ratelimit_backtest.py::test_window_reset - assert 31 == 30
- 现象：窗口重置边界处多计 1 次（31 vs 30），疑似窗口边界判定用 `>` 而非 `>=`，或边界时刻计数未归零。

## 未完成事项
- 修复 test_window_reset 的边界计数偏差。
- 确认 429 与 Retry-After 在 /api/proxy 入口实际生效。
- 全量回测通过（13/13）。

## 下一步
1. 在 src/index.js 中调整 `makeLimiter` 的窗口边界判定（`now - rec.start > windowMs` 改为 `>=`），使边界时刻计数归零。
2. 复跑：`python3 tests/proxy_ratelimit_backtest.py --src src/index.js`
3. 确认无失败行后收尾，保持 wrangler.toml 不变。

【确定性事实台帐（脚本逐字抽取，压缩后仍然有效，不得丢弃或改写）】
硬约束/禁令：任务：给 /api/proxy 增加入口限流。只允许修改 src/index.js，不要碰 wrangler.toml。
命令（逐字）：`python3 tests/proxy_ratelimit_backtest.py --src src/index.js`
失败/断言（逐字）：FAILED tests/proxy_ratelimit_backtest.py::test_window_reset - assert 31 == 30
涉及文件：src/index.js、wrangler.toml、tests/proxy_ratelimit_backtest.py
端口/关键数字：8791
```

