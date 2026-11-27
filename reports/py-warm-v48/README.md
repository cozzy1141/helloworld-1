# v48 · Pyodide 沙箱预热失效 + 阶段化超时（issue #14 P0）

- 分支：`feat/py-warm-v48-20261119`（基于 v47 `feat/fs-lock-20261119`）
- issue：<https://github.com/stickland1101/one-agent/issues/14>「P0 · Pyodide 沙箱可靠性」
- 验收标准（issue 原文）：*Python 出图类任务在冷启动下可在可接受时间内完成，或给出清晰降级路径；
  不再出现无限「沙箱启动超时」重试。*
- 产物：`public/assets/index-96f833cf00.js`（921,912B；v47 916,505B，+5,407B / +0.59%）
- 补丁：`scripts/patch_py_warm_v48.py`（产物 5 锚点 + /sandbox 页面 3 锚点，幂等）
- 回测：`tests/py_warm_backtest.py` **38/38 PASS**（基线负对照 3/3 命中缺陷）

## 1. 真实短板（不是纸面推断）

issue #14 的实测痛点：`micropip.install('matplotlib')` 阶段反复报
「沙箱启动超时（30 秒）；已保留沙箱，Python 运行时可能仍在加载，请稍候重试」，多次重试不成功。
读产物后定位到**两条相互放大的根因**（均在 `index-3228728831.js` 基线上复现）：

| # | 现象（基线实测） | 根因 |
|---|---|---|
| R1 | 执行超时 kill 后 `__piWarmState` 仍是 `"ready"`，重试**不再发 `pi-warmup`**，新 iframe 冷启动（`coldBoots 0→1`）又超时，于是「越重试越慢/永远失败」 | `Nn()` 只清 `Mn/Jt`，没有让预热状态失效；`__piWarmup()` 看到 `ready` 直接 `resolve(true)`；`__piScheduleWarmup()` 同样因 `ready` 提前返回，再也不补预热 |
| R2 | 只有「启动超时」一个口径：`da()` 的 `killOnTimeout=false` 分支文案固定，且**Pyodide 还在 boot/packages 时照样 `Nn()` 销毁 iframe**，把已下载的 wasm 与编译结果一起丢掉 | 超时路径不区分阶段；`pi-phase` 事件不存在，宿主无法知道「运行时加载 / 依赖安装 / 用户代码」 |
| R3 | 软超时保留沙箱后，**第一次重试必然撞「沙箱忙」**（上一次执行仍占着 busy），旧逻辑无脑销毁 → R2 白丢加载进度 | `ng()` 对 `沙箱忙` 一律 `__piWarmInvalidate() + Nn()` |
| R4 | 旧文案把「环境仍在加载」说成「沙箱已终止；请检查代码或加大 timeout 参数」 | 见 §4 真实端点对照：模型据此建议「加大 timeout」，即错误动作 |
| R5 | 软超时计数挂在单次调用的 `phaseRef` 上，**每次重试都算第一次**，永远到不了「连续第二次」兜底 | 计数作用域错误 |

## 2. 改动

产物侧（`public/assets/index-96f833cf00.js`，helper 全部落在既有作用域，未改协议/存储）：

1. 预热状态与 iframe 身份绑定：`__piWarmWin` + 代际守卫 `__piWarmGen`；
   `__piWarmup(n)` 在窗口变化时先失效；`Nn()` → `__piWarmInvalidate()`（状态、阶段、软超时计数一起清）。
2. 阶段化超时：`da(..., phaseRef)` 识别 `pi-phase`；boot/packages 超时 → **保留沙箱**
   （`err.softTimeout=true`、`err.phase`），execute 超时语义与文案**逐字不变**。
3. 沙箱级软超时预算：`__piSoftCount` 跨调用累加（`pi-result` 或销毁时清零），连续第二次才 kill 兜底。
4. 「沙箱忙」按阶段决策：仍在 boot/packages 且未超 `__PI_SANDBOX_LOAD_BUDGET`(120s) → 保留并如实告知；
   已在 execute / 阶段未知 / 超出预算 → 销毁陈旧沙箱（不永久卡 busy）。
5. 阶段跟踪改为**常驻监听** `__piPhaseOnMsg`（软超时后本次调用的监听已移除，但沙箱仍在
   boot→packages→execute 推进；只靠单次调用监听会把「已进入 execute 的卡死」误判成「仍在加载」）。
6. `ng()` 返回值在软超时路径显式带 `softTimeout/phase`，其它路径对象形状**不变**。

`/sandbox` 页面（`src/index.js`）：`runPython` 在 boot（`!pyodide`）/packages（`loadPackagesFromImports`
之前）/execute（`runPythonAsync` 之前）三个边界 post `pi-phase`，JS 路径显式 post `execute`。

## 3. 回测（真实产物 × 双产物对照）

```
python3 tests/py_warm_backtest.py \
  --js public/assets/index-96f833cf00.js \
  --baseline-js public/assets/index-3228728831.js \
  --sandbox-src src/index.js --index-html public/index.html \
  --out reports/py-warm-v48        # → 38/38 PASS
```

- 静态门禁 S1–S11：身份绑定/代际守卫/`Nn()` 调用/`phaseRef`/软超时白名单/忙阶段策略/沙箱级计数/
  `/sandbox` 4 处 `pi-phase` + 顺序/index.html 引用一致。
- 基线负对照 B1–B3（打旧产物）：kill 后仍 `ready`；重试不发 `pi-warmup` 且冷启动再超时；
  旧 iframe 迟到失败覆盖新 iframe 的 `ready`。
- 行为 E1–E10：execute 超时 kill 语义与文案零回归；kill 后重试**重新预热且无冷启动**；
  boot 超时保留沙箱并于加载完成后**同一 iframe 成功**；packages 撞忙保留 + 文案如实；
  execute 撞忙才销毁；连续第二次软超时 kill 兜底；成功执行清零；代际守卫；`pi-progress` 不提前结束；
  JS 路径零回归；真实 `ig()` shell 工具把软超时错误原样回传模型（`isError=true`）。

全量回归（同一新产物，全部 PASS）：hook 14、ext 11、delivery 10、longtask 7、compact 21、
multisession 15、subagent 21、cache、multisession-ui 23、catalog、todo、proxy-timeout 32、
stream-idle 26、read-paging 45（绝对体积预算 921,000→926,000，v36 增量 77,639B < 76KB 上限）、
edit 75、offline_edit 3/3、grep 72、usage-ledger 23、budget-guard 21、budget-ledger 20(+负向 0/7 预期)、
session-accounting 22(+负向 2/2)、tool-budget 20、tool-pair 61、fs-lock 38、compaction v43 20 / v44 22、
deploy 45、`node --check` 通过、`git diff --check` 干净。

## 4. 真实端点（`https://jpn.cdn.moxuna.com/v1/chat/completions`，`deepseek-flash`）

- 场景矩阵 `tests/live_matrix_v36.py`（15 请求串行）：**15/15 PASS**
  （基础/流式 SSE/工具调用/长上下文/401/400/未知模型/3 并发/多步回灌/usage/429 重试/500 上限/
  非 JSON/首字节前失败/mock 解析）。
- 文案可执行性 `tests/live_py_warm_v48.py`（2 请求）：**2/2 PASS**
  - 旧文案 → 模型答「能立刻重试，代码不用改，**只需给 shell 加大 timeout（如 120 秒）**」——错误动作
    （真实问题是运行时被 kill、重试要重新下载）。
  - 新文案 → 模型答「**先等几秒再重试；代码不用改，沙箱只是还在安装依赖，重试会复用已加载的运行时**」
    ——与实现语义一致。
- 观测到的端点事实：`deepseek-flash` 的 reasoning tokens 计入 `max_tokens`；`max_tokens=120` 时
  旧文案那条回答 `content` 为空、`usage.total_tokens=299`（非错误，但「空回答 + usage 正常」这种组合
  会让上层误判成功，已记录）。
- **未能验证**：真实浏览器里的 Pyodide 冷启动（本机无浏览器/无 30–90s 级真实 WASM 加载），
  `/sandbox` 阶段上报的真实时序只有静态门禁 + 假沙箱协议级验证；验收标准里「出图任务在可接受时间内完成」
  需要在部署后用真机复测（命令见 §6）。

## 5. 发现的问题（含留给人的决策）

1. `da()` 的「软超时」依赖沙箱主动上报阶段；若未来 `/sandbox` 页面被旧缓存/第三方宿主替换，
   阶段恒为空 → 立刻回到「kill 即销毁」的旧语义（安全，但失去收益）。是否需要给 `pi-phase`
   加协议版本号并在宿主侧降级告警？
2. 加载预算写死 120s（`__PI_SANDBOX_LOAD_BUDGET`）。弱网/低端机上 `matplotlib` 首次安装可能 >120s，
   此时仍会销毁沙箱。是否把它做成设置项（与 `timeoutMs` 同屏）？
3. 「沙箱忙」现在有两种语义：**正常排队**（加载中）与**真的卡死**（execute 中 + 超预算）。
   两者都返回给模型，但模型看到的是同一句「沙箱忙」开头（新文案只改了加载中的分支）。
   是否需要把「卡死」也换成可执行文案（例如「上一次执行已放弃，请重新运行」）？
4. 软超时后**用户上一次的代码其实还会继续跑完**（结果被丢弃），对写文件的脚本意味着「一次超时可能仍然写了文件」。
   当前没有任何提示。要不要在软超时文案里加「上一次执行可能仍在继续，请避免重复写同名文件」？
5. `__piSandboxPhase` 现在被挂到 `window` 上（仅两个字符串/数字），会出现在任何同源脚本可读的位置。
   是否需要按会话隔离或只在调试模式暴露？
6. 跨标签页共享同一 iframe？否——每个页面各自一个 iframe；但**同一页面两个会话并发跑 python**
   仍会排队（单 `busy`），UI 目前不显示「排队中」。这是既有限制，本轮未动。
7. `/workspace` 文件同步（`syncFsToPyodide`）在软超时重试时会整份重放；大工作区（数百文件）会
   叠加在每次重试的耗时里。是否需要「只同步变更」？（属性能优化，未做）

## 6. 未完成 / 遗留

- 真机复测（部署后）：打开 `/sandbox` 页面观察 `pi-phase` 顺序；跑 `matplotlib` 出图；
  在 30s 内重复重试，确认不再出现「沙箱启动超时」死循环，且第二次重试耗时应显著低于第一次。
- 浏览器 DevTools 里 `window.__piSandboxPhase` / `__piSandboxPhaseAt` 可观测本轮状态（新增）。
- `P1`：把 `pi-fallback`（纯计算降级到 JS/WASM kernel、重依赖引导 `deploy` 宿主）纳入同一策略
  （issue #14 的「三层隔离」），本轮只做了超时语义与预热状态，不做降级路由。
- `P2`：catalog 能力快照持久化、写操作 diff/回滚、密钥口令加密（issue #14 其余 P0/P1 项），
  各有独立轮次。
