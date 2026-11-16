# one-agent · 可视化 Todo 扩展设计（pi-todo v28）

> 目标：把截图里的 **Task list 卡片**（✓ 完成 / spinner 进行中 / ○ 待办，可折叠、随任务推进实时更新）
> 做成一个**纯新增、可插拔、可回测**的扩展，嵌入现有浏览器内智能体。
> 本文只做设计；落地按仓库既有的「确定性补丁 + 独立 oracle 回测 + CI + 灰度」流程。

## 1. 现状盘点（已读真实产物 `index-bce50394f8.js`，逐条有据）

| 事实 | 位置 / 证据 | 含义 |
|---|---|---|
| 已有 v10 `todo` 工具 | `__piTodoTool`，偏移 ~572454 | **纯文本**：`items:string[]` + `done:string[]`，拼成 `1. [x] …` 快照 |
| 工具默认不挂载 | `window.__piLongTaskAttach()`，偏移 ~579015 | 仅当 `long-task` 扩展 enabled 才 append 到 `agent.state.tools` |
| `long-task` 扩展默认关闭 | manifest `enabled:!1, trusted:!1`，偏移 ~282700 | 需显式信任；prompt 提示「用 todo 工具维护分步清单」 |
| HookBus 状态层 | `window.__piHookBus.patchState/getState/on/emit`，偏移 ~570083 | 已有命名空间 state（`scope\|extId` 为 key）与事件总线，可直接复用 |
| 渐进式卡片系统 | `__pcThink` / `__pcFold` / `__pcTool*`，偏移 ~631587–635572 | `<details class="pi-think …">` 卡片，含 `pi-ico/pi-name/pi-desc/pi-status/pi-chev`，折叠进 `__pcTraces()`（上限 8） |
| 工具结果渲染 | 偏移 ~644756 | `toolResult` → `<details class="tool-result">`；assistant 工具调用 → `<details class="tool-call pi-trace">` |
| CSS 变量体系 | `index-7282b95bd7.css` | `--muted` / `--card` / `--hairline`；`.pi-cards` flex 列布局 |
| 截图形态 | 用户提供 | 两张**并列**折叠卡：`Thinking` 与 `Task list`；后者 5 行三态，底部占位文案 |

**结论**：底层「状态总线 + 可折叠卡片 + 工具协议」三件套都已存在，缺的是
① 带 `in_progress` 三态的数据模型；② 一张专用的可视化 Task list 卡片；③ 工具执行 → 卡片实时更新的桥。

## 2. 设计原则

1. **纯新增、零回归**：不改 v10 `todo`、不改 `__pcThink/__pcFold`、不改工具结果渲染。新工具 `todo_write` + 新卡片 `pi-todo` + 新命名空间 `todo`。
2. **对齐 Claude Code 语义**：status 用 `pending / in_progress / completed`，`activeForm` 描述进行中动作——与截图 UI 一一对应，降低模型与用户的认知成本。
3. **单一事实源**：状态只在 HookBus `todo` 命名空间保存一份；文本快照、卡片、上下文注入都是它的投影，杜绝多处状态漂移。
4. **可插拔 / 可测试**：宿主 API `window.__piTodo` + 工厂注入 `window.__piTodoFactory`，便于预览页、离线、回测驱动。
5. **有界与安全**：条数上限、文本长度上限、HTML 转义、status 非法值归一化、版本号丢弃乱序事件。

## 3. 数据模型

```ts
type Status = "pending" | "in_progress" | "completed";
interface TodoItem {
  id: string;          // 稳定 id：模型给则用，否则按 text 规范化生成
  text: string;        // 待办正文（截图主文本）
  activeForm?: string; // in_progress 时展示的动作文案（截图中「正在调研并接入 Hermes」）
  status: Status;
  note?: string;       // 可选补充说明
  updatedAt: number;
}
interface TodoState {
  items: TodoItem[];   // 顺序即展示顺序
  version: number;     // 单调递增，防乱序/陈旧事件覆盖
  updatedAt: number;
  source: "tool" | "api";
}
```

状态归一化规则（**回测 oracle 断言点**）：
- status 只接受三种；大小写/别名映射：`doing|running|in-progress → in_progress`，`done|finished|✓ → completed`，其余 → `pending`。
- `items` 上限 `MAX_ITEMS=30`；单条 `text` 截断 `MAX_TEXT=200`；`activeForm` 截断 120。
- 同 `id` 或同 `text` 去重，保留最后一次；`version` 每次写入 +1。

## 4. 工具协议（新增 `todo_write`）

```jsonc
{
  "name": "todo_write",
  "label": "任务清单",
  "description": "维护可视化任务清单。items 为 [{text,status,activeForm?}]；op=replace|update|clear，默认 replace。用于让「Task list」卡片与任务进度保持一致。",
  "parameters": {
    "type": "object",
    "properties": {
      "op":     { "type": "string", "enum": ["replace","update","clear"], "description": "默认 replace" },
      "items":  { "type": "array", "items": {
        "type": "object",
        "properties": {
          "text":        { "type": "string" },
          "status":      { "type": "string", "enum": ["pending","in_progress","completed"] },
          "activeForm":  { "type": "string" }
        }, "required": ["text"] } },
      "note":   { "type": "string", "description": "本轮变更说明，可省略" }
    },
    "required": ["items"]
  }
}
```

`execute(args)` 流程：
1. `normalize(args)` → 新 `TodoState`（version = 旧 version + 1）。
2. `__piHookBus.patchState("todo", {state})` + `__piHookBus.emit("todo:change", state)`。
3. 调桥 `window.__piTodoRender?.(state)` 实时刷新卡片（UI 层注入）。
4. 返回**短文本**（给模型与上下文）：`任务清单(3/5)：✓… ◐… ○…`，并附结构化 `details.state`。
   - 不返回整段 HTML，避免污染模型上下文。

> 与 v10 `todo` 共存：`todo_write` 始终挂载（新能力默认可用）；`long-task` 扩展开启时旧 `todo` 仍工作，两者互不覆盖。上下文注入改为**优先读 `todo` 命名空间，回退 `long-task`**，保证老会话不失效。

## 5. UI 渲染（可视化 Task list 卡片）

### 5.1 卡片结构

```
<details class="pi-think pi-todo" open>
  <summary>
    <span class="pi-ico">▤</span>
    <span class="pi-name">Task list</span>
    <span class="pi-status" data-count="3/5">3/5</span>
    <span class="pi-chev">›</span>
  </summary>
  <div class="pi-body">
    <div class="pi-todo-row done">        <span class="pi-todo-ico">✓</span><span class="pi-todo-text">验证 NVIDIA key 有效性</span></div>
    <div class="pi-todo-row in_progress"> <span class="pi-todo-spin"></span><span class="pi-todo-text strong">正在调研并接入 Hermes</span></div>
    <div class="pi-todo-row pending">     <span class="pi-todo-ico">○</span><span class="pi-todo-text">设计并实现每日自动整理 cron</span></div>
  </div>
</details>
```

### 5.2 三态视觉（对齐截图）

| 状态 | 图标 | 文本 | CSS |
|---|---|---|---|
| `completed` | `✓` | 灰化 + 删除线 | `.pi-todo-row.done{opacity:.55} .done .pi-todo-text{text-decoration:line-through}` |
| `in_progress` | CSS 旋转环 `◐` | 高亮加粗，优先显示 `activeForm` | `@keyframes piTodoSpin` + `.in_progress .pi-todo-text{color:var(--text);font-weight:600}` |
| `pending` | `○` | 常规 | `.pi-todo-ico` 默认 |

- 卡片与 `Thinking` **并列**置于 `.pi-cards`（截图形态），不嵌套进推理卡。
- 折叠行为复用 `__pcFold` 语义；新增策略：**全部 completed 后 3s 自动折叠**并移入 `__pcTraces()`；未完成时保持 `open`。
- 尊重 `prefers-reduced-motion`：关闭 spinner 动画，静态 `◐` 代替。

### 5.3 实时更新桥

```
模型调用 todo_write
   → execute(): patchState + emit("todo:change") + window.__piTodoRender(state)
   → __piTodoRender: 若 .pi-todo 不存在则创建并插入 .pi-cards；否则按 version 决定忽略/重建行
   → 行渲染用 escapeHtml(text)，杜绝 XSS
```

- 乱序保护：`render` 比较 `state.version` 与卡片 `data-version`，旧版本直接丢弃。
- 会话隔离：状态键带 `sessionId`；切会话时卡片随会话容器切换，不串台。

## 6. 宿主 API（预留 / 可插拔）

```ts
window.__piTodo = {
  get(): TodoState,                       // 当前快照
  set(state: TodoState): void,            // 整体替换（校验+归一化）
  update(patch: {id?, text?, status?, activeForm?}[]): void, // 局部更新
  clear(): void,
  subscribe(fn: (s: TodoState) => void): () => void,         // 返回退订
  render(state?: TodoState): void,        // 手动刷新卡片
  mount(el?: Element): void,              // 挂载卡片容器
  unmount(): void,
  setFactory(fn): void,                   // 注入自定义卡片工厂（预览/测试）
};
```

与 `/lab` 的 `window.__piWebContainerFactory` 同款思路：外部可用 `__piTodo.setFactory()` 替换渲染实现，或在无头预览页里直接 `__piTodo.set()` 驱动卡片，便于演示与回归。

## 7. 改动锚点与文件清单

| 文件 | 改动 | 性质 |
|---|---|---|
| `scripts/patch_todo_v28.py` | 新增确定性补丁：4 个唯一锚点（工具定义注入、`__piTodo` IIFE、attach 钩子、`__piTodoRender` 挂到 `window`） | 新增 |
| `public/assets/index-<hash>.js` | 新产物（sha256 前 10 位命名），`index.html` 引用同步切换 | 新增 |
| `public/assets/index-7282b95bd7.css` | 追加 `.pi-todo*` 规则与 spinner 关键帧（独立段落，不改原规则） | 追加 |
| `tests/todo_v28_backtest.py` | 独立 oracle + Node 回放 + 负向测试 | 新增 |
| `.github/workflows/deploy.yml` | 增加「Todo 扩展回测」步骤 | 追加 |
| `DESIGN_TODO.md` / `README.md` | 设计与使用说明 | 文档 |

补丁**不改** `__piTodoTool`、HookBus 内核、`__pc*` 渲染器、工具结果渲染——只在其旁边新增平行实现，符合「零扩展等价 / 单扩展逐字节稳定」的既有不变量。

## 8. 不变量（回测 oracle 断言点）

1. `todo_write` execute：三态归一化正确；别名映射正确；条数/长度上限生效；同 id/text 去重；version 单调。
2. 事件乱序：`version` 较小或相等的 `todo:change` 不刷新卡片（不回退）。
3. 渲染转义：`<img onerror=…>` 等文本被转义为纯文本，卡片 innerHTML 不含可执行标签。
4. 状态单一源：`patchState("todo", …)` 之后 `get()` 与 `render` 输入一致；上下文注入读 `todo` 优先、`long-task` 回退。
5. 零回归：v10 `todo` 工具仍存在且行为逐字节不变；`__pcThink/__pcFold` 逻辑未改；无 `import.meta`（兼容 vm 回测）。
6. 宿主 API：`set→get` 往返一致；`subscribe` 收到变更且退订生效；`setFactory` 后 `render` 走自定义工厂。

## 9. 回测方案

沿用 `catalog_resilience_v28_backtest.py` 的成熟范式：
- **静态校验**：产物含 `todo_write`、`pi-todo`、`__piTodo`、spinner 关键帧；旧 `todo` 工具原文仍在；无 `import.meta`。
- **行为回放**：从真实 bundle 抽取 `__piNormalizeTodo` / `todo_write.execute` / `render`，在 Node 里用可控 `patchState`/`emit`/DOM 桩回放 6+ 场景（replace/update/clear、三态、别名、去重、乱序、XSS）。
- **独立 oracle**：用与被测函数不同的写法复算期望状态，逐字段比对。
- **负向测试**：非法 status、超长文本、超量 items、陈旧 version、恶意 HTML —— 断言被安全处理。
- **CI 接入**：新增步骤跑 `python3 tests/todo_v28_backtest.py --js <mainjs>`，失败即阻断部署。

## 10. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 新工具与既有 `todo` 语义混淆 | 工具名区分（`todo_write` vs `todo`）；description 明确；默认只挂新工具 |
| 卡片实时刷新引发抖动 / 重渲染竞态 | version 比较 + 单行 diff 更新；不整卡重建；复用 `__pcFold` 的折叠状态机 |
| 模型漏传 status 导致全是 pending | 默认 `pending`，并在返回文本里回显解析结果供模型自检 |
| 上下文膨胀 | 只回显短文本快照；`MAX_ITEMS/MAX_TEXT` 有界 |
| 多会话串台 | 状态键含 sessionId，卡片随会话容器 |
| 兼容性（vm / 非 module 回测） | 不引入 `import.meta`；URL 用 `location.href` 惰性拼 |

## 11. 分阶段实施与验收

1. **P0 数据层**：`__piNormalizeTodo` + HookBus `todo` 命名空间 + 单元测试（步骤 1、3）。
2. **P1 工具层**：`todo_write` 定义与 attach，短文本回显（步骤 2）。
3. **P2 UI 层**：`pi-todo` 卡片 + 三态 CSS + 实时桥 + 宿主 API（步骤 4、5）。
4. **P3 集成**：上下文注入改优先级；回测/CI/README；本地 dry-run + 无头浏览器实测三态渲染。
5. **P4 上线**：push main → CI 全绿 → 线上 CDP 验证卡片随 `todo_write` 实时更新、无控制台报错。

**验收**：截图形态 1:1（两张并列折叠卡、三态图标、底部占位文案）；九层既有回测 + 新增 Todo 回测全绿；线上零报错。

---

## 12. 落地状态（v28 已实现）

> 已按第 7/11 节落地，产物 `index-104b65a7f1.js`（基线 `index-bce50394f8.js`）。
>
> **与设计的唯一偏差**：第 4 节原写「`todo_write` 始终挂载」；按用户「不默认挂载」要求，
> 改为与 v10 `todo` 同款——manifest `todo-visual` 默认 `enabled:false, trusted:false`，
> 工具默认不进 `agent.state.tools`，需显式 `window.__piTodo.enable()` 或 register+trust+enable
> 后才挂载。第 8 节不变量 4 的「上下文注入 todo 优先」因此不改动内核（默认关闭时不影响既有注入）。
>
> - 补丁：`scripts/patch_todo_v28.py`（4 唯一锚点 + 后置校验 + 幂等 + CSS 独立段落追加）
> - 回测：`tests/todo_v28_backtest.py` → 30/30 行为 + 14 静态全 PASS；既有 10 套回测零回归
> - 视觉：无头浏览器实测默认态「卡片 0 / items 0」，启用后三态截图与截图形态 1:1
> - CI：`.github/workflows/deploy.yml` 已接入「可视化任务清单回测（v28）」步骤
