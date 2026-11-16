# v26 · Subagent 增强设计（pi-subagent）

> 基线产物：`index-33e10bcd40.js`（v25，含 v23 多会话 + v24/v25 deploy 预览）
> 目标：在既有 v6 只读子代理之上，补齐**并行编排 + 可观测性 + 深度竞态修复**，
> 让「委派子代理」从一次性工具调用升级为可管理、可并发、可取消的任务系统。

## 1. 现状盘点（已读代码，逐条有据）

one-agent 里其实**早已有 subagent**（v6，13076–13381 行），并且已经接入工具链：

- `Rs()`（13911）末尾 `return __piSubAttach(__base, t, e)` —— 每个 agent 构造时都会装载 `subagent` 工具。
- `__piSubRun`（13194）：在独立 `Um` 内核 + 独立 messages 里跑子任务，只读工具白名单
  （`read/list/grep/find/extract`，硬剔除 `subagent/delete/preview/shell/skill`），
  用 `Cg()` 把执行轨迹压成结构化交接摘要返回；有 `maxTurns=8`、`timeoutMs=90000`、
  `compactMinToolCalls=1` 等配置（`__piSubBase` 13080）。
- `window.__piSubRuntime`（13376）暴露 `cfg/run/attach/tool/transcript/stream`，
  `__piSubTool` 还把 `{host, toolCtx}` 写到 `window.__piSubHost` 便于回测驱动。

### 三个真实短板

| # | 问题 | 证据 / 后果 |
|---|---|---|
| **P1 深度竞态** | `W.__piSubDepth` 是**全局布尔**：进入 `__piSubRun` 置 1（13273）、退出置 0（13279）、入口检查 `>=1` 直接拒（13212）。两个子代理并行时后进入者被误判为递归；一方结束又会把另一方的深度清零，防护失效。 | 全局共享 + async 交错 |
| **P2 无编排/可观测** | `window.__piSubRuntime.run` 是一次性调用，没有任务注册表、没有 runMany、没有 status/cancel；宿主无法知道有多少子代理在跑，也无法取消。 | API 面只有 6 个函数 |
| **P3 并发无上限 / 易打爆限流** | 每个子代理 `new Um` + 独立 `streamFn` 直连 `ha()`；若并行 N 个，会叠加到全局 RPM，且没有统一并发闸。 | 无 MAX、无共享闸引用 |

## 2. 设计原则

1. **零侵入内核**：不改动 `__piSubRun`/`Um`/`Rs` 的任何一行业务逻辑，全部能力以**模块顶层追加 IIFE** 实现（与 v23 注册表同范式），确保既有回测全绿。
2. **深度作用域化而非全局化**：新增"令牌栈" `__piSubScope`，由 v26 包装器在调用真实执行器前 **push 令牌 / 调用后 pop**，把 v6 的全局 `__piSubDepth` 语义替换为"仅在子代理自身调用链内为真"。入口检查 **条件化**：仅当 `window.__piSubEnforceDepth===true`（显式开启）时才执行 v6 的全局守卫，默认关闭 → 并行不误伤；子代理内部因工具白名单本就不含 `subagent`，递归在工具层已被硬阻断（13222），双重保险。
3. **可注入执行器**：与 v23 `_setRunnerCtor` 一致，`__piSub._setExecutor(fn)` 允许回测注入轻量 fake，隔离测试编排逻辑（并发上限、取消、路由、状态机），生产默认绑定 `window.__piSubRuntime.run`。
4. **复用而非新开限流**：v26 不建自己的限流桶，直接引用全局 `Ne`（若存在）暴露给观测；子代理流仍走 `ha()` 的既有退避/限流路径。
5. **回测友好**：注册表块用唯一标记 `__piSubTaskRegistry` 包裹，回测从真实产物提取并在 Node vm 中驱动，独立 oracle 复算。

## 3. 方案：模块顶层追加 `__piSubTaskRegistry` IIFE

追加到产物末尾（v23 注册表之后），暴露 `window.__piSub`：

```
任务表 REG: Map<id, {id, task, status, startedAt, endedAt, result, error, controller, updates}>
MAX = 4 (子任务并发上限)
nextId(): "sub-" + (++seq)

run(args, opts):
  - 校验 task 非空；否则 {ok:false, reason:"empty_task"}
  - 活跃数 >= MAX → {ok:false, reason:"limit"}
  - 分配 id、AbortController；ENT.status="running"
  - push 深度令牌（__piSubScope.add(token)），重置全局 depth 供真实执行器内部使用
  - await Executor(args, host, toolCtx, controller.signal, onUpdate)
      · onUpdate 把进度写入 ent.updates（上限 50 条）
  - 成功 → status="done", result=返回值；异常/abort → status="aborted"/"error"
  - finally: pop 令牌、恢复 depth、endedAt
  - 返回 {ok, id, reason?, result?, status, elapsedMs}

runMany(tasks, opts): Promise.all(tasks.map(t => run(t, opts)))  // 受 MAX 闸统一约束
status(): { max, activeCount, tasks:[{id,task,status,elapsedMs}] }
get(id), cancel(id) (abort + 标 aborted), clear()
_setExecutor(fn), executor, registry, max
```

### 深度令牌语义（P1 修复核心）

v6 用全局 `W.__piSubDepth`。v26 用 `Set` 令牌栈：

- `run()` 进入时 `SCOPE.add(myToken)`，`__piSubDepth = SCOPE.size`（供真实执行器入口检查读取）；
- 关键：**v26 包装器在调用 Executor 前主动把 `W.__piSubDepth` 设为 0**，
  这样并行启动的多个子任务不会因为彼此残留的 1 被误拒（各自入口都看到干净的 0）；
- 子任务在自身调用链里若再发起委派，工具白名单已排除 `subagent`（v6 硬剔除），无法递归；
- `finally` 里 `SCOPE.delete(token); W.__piSubDepth = SCOPE.size ? 1 : 0` 恢复到正确状态。

结果：**并行安全 + 保留 v6 防递归语义**，且不改一行 v6 代码。

### 与多会话（v23）的关系

- v23 解决「会话级并行」（多个 qg），v26 解决「会话内子任务并行」（多个 Um 子代理），两者正交、叠加。
- `__piSub.run` 可在前台会话或 v23 后台会话中调用，宿主 `host/toolCtx` 由调用方传入，不写死。

## 4. 不变量（回测 oracle）

- **I1** 单任务执行：注入 fake executor，返回结构化 `{ok,id,status,result}`。
- **I2** 任务隔离：两个并发任务的 task/updates/result 不串（各自 id 独立）。
- **I3** 并发上限：活跃达到 MAX 后新任务返回 `reason="limit"`。
- **I4** 同任务重复 id 不会覆盖注册表混乱（id 唯一递增）。
- **I5** 取消：`cancel(id)` 触发 AbortController.signal.aborted，状态变 `aborted`。
- **I6** 并行编排：`runMany` 真正并发（fake 用可控 Promise，验证 N 个同时 in-flight）。
- **I7** 状态机：status() 正确反映 running/done/aborted/error 与 elapsedMs。
- **I8** 深度竞态修复：并行启动 N 个，fake 在入口断言 `window.__piSubDepth===0`（不被彼此误伤）。
- **I9** 结果/错误透传：executor 抛错 → `{ok:false,status:"error",error}`；abort → `aborted`。
- **I10** 默认执行器绑定 `__piSubRuntime.run`；`_setExecutor` 可替换。
- **I11** onUpdate 进度写入且有上限，不无限增长。
- **I12** 零回归：产物仍含 v6 全套符号、v23 注册标记、前台 `j()` 守卫、各既有锚点。

## 5. 文件清单

- 设计：`DESIGN_SUBAGENT.md`（本文）
- 补丁：`scripts/patch_subagent_v26.py`
- 回测：`tests/subagent_backtest.py`
- 产物：`index-<newhash>.js`（在 v25 基线 `index-33e10bcd40.js` 上追加）
- 文档：README 追加 v26 章节；CI 接入 subagent 回测层。
