# one-agent · 多会话并发运行设计（pi-multisession v23）

> 目标：让多个会话**同时运行** Agent 任务，而不再受"全局单例运行器 + 单一活动会话 + busy 全局锁"的串行限制。
> 基线产物：`public/assets/index-ca374d806f.js`（v22，index.html 当前引用）。
> 原则：**零回归、可回测、可回滚、默认行为逐字节等价**。

---

## 1. 现状：为什么现在只能单会话串行

前端产物里的执行主体是 `class qg`（会话运行器）。整个应用只创建**一个**实例 `U`：

```js
U = new qg({ getSession: $, ... })   // $ = () => w.sessions.find(id===activeSessionId)
```

`qg` 的并发约束全部落在**实例字段 + 宿主全局状态**上：

| 约束 | 代码 | 含义 |
|---|---|---|
| 单 session | `this.session = e.getSession()` | 实例绑定宿主"当前会话" |
| 单 agent | `this.agent = this.buildAgent()` | 一个运行器一个 Agent 内核 |
| busy 锁 | `get isBusy(){...}`, `send()` 开头 `if(this.isBusy) return` | 一个运行器同时只跑一轮 |
| 会话一致性 | `assertCurrentSession()`：`h.getSession() !== this.session` 抛错 | 运行中禁止切会话 |
| UI 单槽 | `Me` / `ve` / `#runtime-state` / `onEvent` 无 sessionId | 输出只能渲染到"当前会话"面板 |

切换会话 `Jn()` 会先过 `j()` 守卫：`U.isBusy || ve` 时直接拒绝切换。
因此 **A 会话运行时无法去 B 会话发消息**——这是用户感知的"不能多会话同时运行"。

---

## 2. 可行性依据（已逐一在产物中核实）

1. **执行内核可多实例化**：`qg` 构造函数只依赖宿主对象 `e`；`Um`（Agent 内核）每个 `qg` 各建一个。
2. **流层无状态**：`Eg(config)` 是工厂，每次返回带独立 `xr()` emitter、独立 `AbortController` 的闭包，无共享流状态。
3. **文件天然隔离**：IndexedDB workspace 表主键 `["sessionId","path"]`（产物 5642 行），`toolCtx` 的
   `get workspace(){ return n.runWorkspace ?? n.session.workspace }` 与 `runSessionId` 在 `send()` 内快照，
   工具写入按会话隔离，两个会话并发不会写串。
4. **会话对象独立存储**：`pt(t)` 以会话对象为单位 `put`（`keyPath:"id"` 的 store），并发保存不同会话写入不同记录。
5. **会话树独立**：`zm(this.session,n)` / `hn(this.session,...)` 作用于各自 session 的 entries。
6. **限流是全局单例**：`new fg()` 令牌桶按 `provider::model` 分桶、`globalRpm` 全局共享——多会话并发应**共用**它，正好避免打爆上游。
7. **服务端无状态**：`/api/proxy` 每请求独立；`MODEL_LIMITER` 未在 wrangler.toml 声明，实际未启用，不构成障碍。

**结论**：并行障碍 100% 在"单例运行器 + 全局 UI 槽"，数据层与执行内核都已就绪。改造是**编排层**的事。

---

## 3. 设计方案：会话运行器注册表（Session Runner Registry）

### 3.1 核心结构

新增一个全局注册表 `__piRunnerRegistry`：`Map<sessionId, { runner: qg, host: object }>`。

- **前台会话**继续用 `U`（保持原引用与全部 UI 行为逐字节不变）。
- **后台会话**通过注册表各建一个 `qg` 实例 + 一个"后台宿主代理"。

### 3.2 后台宿主代理（关键）

后台会话的 runner 不能用前台宿主（它的 `getSession` 会返回活动会话、`onEvent` 会写单槽 UI）。
为后台 runner 构造宿主时代理如下回调：

```js
{
  ...前台宿主的同源读取项（getConfig/getSkills/getExtensions/getMode 等 → 共享全局配置快照）,
  getSession: () => session,               // 固定为自己的会话
  onSave: () => pt(session),               // 只存自己的会话对象
  onEvent: (e) => __piRouteEvent(session.id, e),  // 按 sessionId 路由：非活动会话只更新角标，不写单槽
  onPreview: () => {},                     // 后台预览不抢占前台面板
  onFileChange: () => {},
  onQueuesChange: () => {},
  onCompactionState: () => {},
  onCompact: () => {},
  onError: (m) => C(`[后台:${session.title}] ${m}`),
  isAutoCompact: () => 共享全局开关,
}
```

这样后台 runner 的 `assertCurrentSession()` 恒通过（宿主 `getSession()===this.session`），
`isBusy` 是它自己的实例字段，多个后台 runner 互不干扰。

### 3.3 公开 API（`window.__piMulti`）

| API | 作用 |
|---|---|
| `__piMulti.run(sessionId, text, images?)` | 在指定会话后台并发运行任务；返回 Promise；同会话若忙则拒绝（返回标记） |
| `__piMulti.stop(sessionId)` | 中止指定会话的后台运行 |
| `__piMulti.status()` | 返回 `{ active:[{sessionId,title,busy,streaming}] }` 快照 |
| `__piMulti.which(sessionId)` | 该会话 runner 是否存在 |
| `__piMulti.orchestrate(steps)` | 批量编排：`[{sessionId,text}]` 并发启动全部，返回汇总 |

### 3.4 UI 集成（最小侵入）

- 会话列表 `mn()` 里，为每个会话项在标题旁渲染一个"并发状态"角标（`.session-run-badge`），
  由 `__piRouteEvent` 更新（运行/完成/失败），**不改动按钮的 data-action 结构**。
- `Dy` 分发新增 `run-bg` action：对指定会话调用 `__piMulti.run`（文本取输入框或事件携带）。
- 保留 `j()` 前台守卫不变：前台"发送/切会话"仍串行，避免破坏现有交互；并发能力走独立 API/角标入口。

### 3.5 不变量（回测断言点）

| # | 不变量 | 验证方式 |
|---|---|---|
| I1 | 不同 sessionId 得到不同 runner 实例 | `which()` + registry 映射 |
| I2 | 同 sessionId 复用同一 runner | 二次 run 命中同一实例 |
| I3 | 同会话并发被拒（返回 busy 标记，不新开 runner） | busy 会话二次 run |
| I4 | 后台宿主 `getSession()` 恒等于其 session | 直接断言 |
| I5 | 后台 `onSave` 只写自己的会话（不覆盖 active） | 观察 save 参数 |
| I6 | 事件路由：非活动会话不写单槽（Me 不被污染） | 路由函数返回 route=badge |
| I7 | 注册表上限保护（默认 8），超限拒绝 | 批量 orchestrate 超限 |
| I8 | 停止后 busy 释放、runner 可复用 | stop → status |
| I9 | 全局限流桶共享（registry 不内建独立限流） | 结构中无 limiter 字段 |
| I10 | 产物主结构未破坏（qg/Um/Ha/mn/Dy 仍在） | 字符串锚点后置校验 |

---

## 4. 落地方式

沿用仓库确定性补丁范式：

1. `scripts/patch_multisession_v23.py`：唯一锚点插入注册表代码 + UI 角标 + action 分支，
   幂等（`__piMulti` 标记）、前后置校验、生成新 hash 产物、更新 index.html。
2. `tests/multisession_backtest.py`：Node vm 加载真实产物，导出注册表相关函数，
   用独立 oracle 复算 I1–I10，全 PASS 才通过。
3. CI（deploy.yml）新增一层"多会话并发回测"，push main → 六层回测 → 自动部署 + 冒烟。

---

## 5. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 后台 runner 抢占前台预览/渲染 | 后台宿主所有 UI 回调降级为路由/空实现 |
| 并发打爆上游 | 复用全局 `fg` 限流；注册表并发上限 8 |
| 同会话重复运行污染会话树 | `ca(session)` WeakSet 锁 + runner 级 isBusy 双重保证 |
| 后台保存覆盖前台 | `onSave` 绑定会话自身对象 |
| 产物脆弱（压缩代码） | 唯一锚点校验 + 幂等标记 + 可回滚（保留旧产物） |
