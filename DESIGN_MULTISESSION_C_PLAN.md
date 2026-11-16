# one-agent · 路径 C 实施计划：前台发送接入注册表（pi-multisession-ui v27）

> 状态：**已完成并提交推送**（补丁/回测全绿；推送时与远端 `0319b45` 缓存标签提交合并，最终产物 `index-e654a4f253.js`）。
> 验证结果见文末 §7。
> 目标：让用户在 A 会话后台运行时，能直接切到 B 会话发新消息，多个会话真并发，
> 且**活动会话显示自己的流式正文、后台会话只更新角标**。
> 原则：零回归（单会话默认行为逐字节等价）、确定性补丁、可回测、可回滚。
> 基线产物：`public/assets/index-a6e0eb2d4b.js`（当前线上版本）。

---

## 0. 已核实的代码事实（全部来自真实产物，非推测）

### 0.1 单例运行器与全局锁
| 事实 | 位置（产物内） | 证据 |
|---|---|---|
| 全应用仅一个 `U = new qg(...)` | 偏移 611075 | grep 命中 1 次 |
| `U` 是顶层 `let` 声明变量（可重新赋值） | 声明于 600450 附近 `let tn=…, ve=!1, …` 同一大声明块 | `U=` 赋值而非 `const` |
| `j()` 守卫 | 偏移 602883 | `return U.isBusy \|\| ve ? (C("请先停止运行…"),!1):!0` |
| `j()` 被调用 **49** 处 | 全局 | 含切会话 `Jn()`、删消息、改模型、上传等 |
| 切会话 `Jn(t)` | 偏移 578xxx | `j() && ((w.activeSessionId=t), …, U.restore(), …)` |
| 发送主函数 `dc()` | 偏移 647738 | 置 `ve=!0` → `await U.send(e,i)` → finally `ve=!1,Me=null,le(),tt(),fe(),bc()` |
| 重试 `hy()` | 偏移 ~651000 | 同样 `ve=!0` → `await U.send(o,l)` |

### 0.2 运行器内核 `qg`（注册表的 `RunnerCtor`）
- `get isBusy()` = `this.busy || !!this.compactionController || this.agent.state.isStreaming`（偏移 582049）
- `send(e,n)` 开头两道闸：① `if(this.isBusy) return onError(...)`；② `if(this.h.getSession() !== this.session) return onError("请先恢复当前会话")`（偏移 582xxx）
- `assertCurrentSession()`：`if(this.h.getSession() !== this.session) throw Error("运行中不能切换会话…")`（偏移 578214）
- `abort()`：`this.stopped=!0; compactionController?.abort(); agent.abort(); return queuedMessages`（偏移 ~583000）
- `restore()`：`if(isBusy) return onError(...),!1;` 否则 `this.session = h.getSession()` + `agent.reset()`（偏移 580858）
- `onPiEvent()` 把消息写入**自身 session 的会话树**（`zm(this.session,n)` / `hn(this.session,…)`，偏移 578214 之后）

### 0.3 单槽渲染（前台宿主 `onEvent`，偏移 ~583000）
```js
onEvent: (t) => {
  t.type === "message_update" && ((Me = t.message), __patchStream()),
  t.type === "message_end" && (__tyFlush(), (window.__streamLive = !1), (Me = null), le()),
  (t.type === "tool_execution_start" || t.type === "tool_execution_end") && cr(),
  t.type === "agent_end" && (__tyFlush(), (window.__streamLive = !1), (Me = null), le());
}
```
- `le()`（偏移 644856）用 `mt($())` 取**活动会话**消息渲染；有归属守卫：
  ```js
  if ((Me || window.__streamLive) && window.__streamEl?.isConnected &&
      window.__streamKey === $().id) return;
  ```
- `window.__streamKey` 在 `__ensureStreamEl`（偏移 638768）里被设为 `$().id`。
- `ve` 共 15 处：驱动 thinking 动画、stop 按钮显隐、`j()` 守卫、`tt()` 状态点、队列切换等。

### 0.4 v23 注册表（`__piMulti`，模块顶层 IIFE）
- `run/stop/status/which/orchestrate` + `_setRunnerCtor/_getRunner/_makeBgHost` 测试钩子
- 后台宿主 `makeBgHost(session)`：`getSession:()=>session`（恒自身，使 `assertCurrentSession` 天然通过）、
  `onSave:()=>pt(session)`、`onEvent` **只更新角标**（`●运行/◐工具/✓完成/!出错`），
  `onPreview/onFileChange/onCompact…` 全降级为空
- `MAX=8`，共享全局限流 `Ne`（`registry.sharedLimiter===Ne`，回测 I9 已证）
- **关键盲区**：`data-action="run-bg"` 在产物中出现 **0 次**——注册表没有任何可见 UI 入口；
  现有 15/15 回测只测注册表 API 本身（用 fake runner），**完全未覆盖前台发送链路**。

### 0.5 线上状态
- `index.html` 引用 `index-a6e0eb2d4b.js`；Cloudflare Worker `one-agent` 已部署该版本（2026-11-16）。
- 即：并发内核已上线但休眠（无入口、前台仍走 `U`）。

---

## 1. 为什么不能只加个按钮（排除更简单的方案）

- 仅加 `run-bg` 按钮：用户在 A 点后台运行 → A 由注册表 runner 执行（`getSession` 恒自身）。
  此时前台 `U` 空闲、`ve=false`，`j()` 放行 → **切到 B、B 前台发送其实已能工作**。
- 但痛点仍在：若用户是在 **前台正常发送**让 A 跑（`ve=true, U.isBusy`），`j()` 会锁死切会话。
- 且后台会话切回来时，流式正文不写单槽（后台宿主 onEvent 只更新角标），体验割裂。
- 结论：路径 C 必须同时解决三件事——**(a) 前台发送能后台化、(b) 切会话守卫放宽、(c) 事件按活动会话路由到正确 UI**。

---

## 2. 改动方案（4 个确定性锚点 + 1 个新增 API）

沿用仓库补丁范式：新增 `scripts/patch_multisession_ui_v27.py`，幂等标记 `__piMultiUIV27`，
唯一锚点校验、前后置校验、生成新 hash 产物、更新 `index.html`。

### 改动 A：注册表新增 `sendFg()`（前台发送入口）
在 `__piMulti` 上新增方法，复用现有 `run()` 但带"前台模式"标记，供 `dc()/hy()` 调用：
```js
async function sendFg(text, images) {
  const sid = w.activeSessionId;
  const res = await run(sid, text, images);
  // 前台 UI 标志由调用方 dc()/hy() 维护（保留 ve 语义），此处只负责 runner 编排
  return res;
}
__piMulti.sendFg = sendFg;
```
> 设计取舍：**不改 `ve` 的赋值时机**（仍在 `dc()` 里 `ve=!0/!1`），避免动 15 处 UI 逻辑造成回归。
> `ve` 只表示"当前活动会话是否在发送"，单会话下语义完全不变。

### 改动 B：`dc()` / `hy()` 的发送调用改走注册表
唯一锚点替换（各 1 处）：
```js
// before
await U.send(e, i);
// after
await (window.__piMultiUIV27 ? window.__piMulti.sendFg(e, i) : U.send(e, i));
```
`hy()` 同理（`await U.send(o, l)` → 同式 fallback）。
`fallback` 保证：若注册表未就绪/回测替换了构造器，行为退回原路径（零回归兜底）。

### 改动 C：放宽切会话守卫 `Jn()`——仅对"切换会话"开闸
**不全局改 `j()`**（保留其余 48 处保护）。只把 `Jn()` 里的 `j() && (...)` 改为：
```js
async function Jn(t) {
  // v27：允许在其他会话后台运行时切换；仅当目标会话本身正在前台流式运行时拒绝
  if (t !== w.activeSessionId) { /* 允许 */ }
  ((w.activeSessionId = t), (ue = ""), (Be = []),
   (tn = await Vn($().workspace, $().id)),
   $().id !== /* 后台运行中会话 */ ? U.restore() : void 0,  // 见风险 R2
   await fe(), wc(), le(), Qn(), await pe());
}
```
> 核心：`U.restore()` 在 `U.isBusy` 时会拒绝。切走时若 `U` 正忙（A 还在跑），需让 `U` 解绑而不 reset。
> 采用"后台运行会话不占用 U 的 session"策略，见 §4 R2 与回测 I14。

### 改动 D：后台宿主 `onEvent` 增加"活动会话前台路由"
在 `makeBgHost(session).onEvent` 内，事件先判归属：
```js
onEvent: (e) => {
  const sid = session.id;
  const isActive = sid === w.activeSessionId;
  // 原有角标逻辑（所有会话都更新）保持不变
  const badge = E('.session-run-badge[data-id="' + sid + '"]');
  ...setBadge(...)...
  // v27 新增：活动会话同步写单槽（复用前台宿主同款事件处理）
  if (isActive) {
    if (e.type === "message_update") { Me = e.message; __patchStream(); }
    if (e.type === "message_end") { __tyFlush(); window.__streamLive = !1; Me = null; le(); }
    if (e.type === "tool_execution_start" || e.type === "tool_execution_end") cr();
    if (e.type === "agent_end") { __tyFlush(); window.__streamLive = !1; Me = null; le(); }
  }
}
```
> 因 `le()` 有 `__streamKey === $().id` 守卫，切到某会话后其 `__streamKey` 尚未设置时，`le()` 会正常重渲染该会话消息；
> 前台宿主首条 `message_update` 会经 `__ensureStreamEl` 设 `__streamKey=$().id`（=sid），后续流式片段正确 append。回测 I15 覆盖。

### 改动 E：`stop` 统一到注册表
```js
// before: const n = U.abort(), ...
// after:  const n = (window.__piMultiUIV27 && window.__piMulti.status().active
//                    .find(x=>x.busy && x.sessionId===w.activeSessionId))
//                   ? window.__piMulti.stop(w.activeSessionId) || {} : U.abort(), ...
```
> 保留未消费队列回填输入框的既有逻辑（用 `queuedMessages` 兼容结构）。回测 I16 覆盖。

---

## 3. 严谨回测方案（新增 `tests/multisession_ui_v27_backtest.py`）

### 3.1 为什么现有 15/15 不够
现有回测只测 `window.__piMulti` 注册表 API（I1–I10），用 fake runner 替换构造器，
**从不加载/调用前台 `dc()/Jn()/j()`，也不检查产物文本里的前台链路**。
路径 C 的全部风险恰在前台链路，故必须新增一层。

### 3.2 回测架构（测真实产物，不重写副本；独立 oracle 复算）
沿用 `multisession_backtest.py` 的 Node `vm` + 最小浏览器 mock harness，追加导出钩子暴露
`dc/Jn/j/le/_makeBgHost/w/qg` 等模块作用域符号；注入 fake runner（可控 `isStreaming`、
可控 `send` Promise、事件发射）以隔离真实网络。

### 3.3 不变量断言矩阵（目标 ≥ 20 项，全 PASS 才算过）

| 组 | # | 不变量 | 验证方式 |
|---|---|---|---|
| **A 前台等价(I11–I13)** | I11 | 单会话默认路径逐字节等价：未注入多会话标记时 `dc()` 仍走 `U.send` | 源码文本锚点：fallback 分支存在且 `await U.send(e,i)` 保留 |
| | I12 | `dc()/hy()` 各仅 1 处调用 `sendFg`，无遗漏 | 产物文本精确计数 = 1（各） |
| | I13 | `ve` 的 15 处引用数量未变（UI 语义不回归） | 产物 `/\bve\b/` 计数 == 15 |
| **B 发送接入注册表(I14–I17)** | I14 | `sendFg` 暴露且内部调 `run(activeId,…)` | 运行时 spy：改 activeId，调 `sendFg`，观察 runner 归属 |
| | I15 | 事件路由：活动会话 `message_update` → `Me` 被设置且触发 `__patchStream` | fake runner 发射事件，断言 mock 侧 `Me`/patch 计数 |
| | I16 | 事件路由：非活动会话事件**不写单槽**（Me 不被污染），只更新角标 | 断言 Me 保持 null、角标 dataset.state 变化 |
| | I17 | 切到后台会话后，其首条流式会设 `__streamKey=sid`，后续 `le()` 不重渲染打断 | 断言 `__streamKey` 值与 sid 一致、`le()` 早返回分支被命中 |
| **C 并发隔离(I18–I20)** | I18 | A 后台 busy 时切到 B，`Jn(B)` 成功（不被守卫拒绝） | 运行时：A busy → 调 `Jn('B')` → 断言 `w.activeSessionId==='B'` |
| | I19 | 切会话后 A 的 `assertCurrentSession` 仍通过（host.getSession 恒自身） | A 的 host.getSession()===A.session 断言 + 直接调 assert 不抛 |
| | I20 | 同会话并发/上限/限流共享不回归（I1/I3/I7/I9 复跑） | 复用 v23 回测断言 |
| **D stop(I21)** | I21 | stop 作用于活动会话 runner，未消费队列回填输入框 | fake runner abort 返回队列，断言回填 `#prompt` mock |
| **E 零回归(I22)** | I22 | 既有 7 层回测全绿 | CI 依次跑 hook/ext/delivery/longtask/compact/multisession/subagent + v27 |
| **F oracle(O1–O2)** | O1 | 独立复算：并发 2 会话时 registry.size、active busy 集合与测试侧 Map 一致 | 测试侧自维护期望 Map，不复用 `status()` 内部逻辑 |
| | O2 | 独立复算：事件路由到单槽的次数 == 活动会话事件数（非活动不计入） | 测试侧计数 oracle |

### 3.4 严谨性要点（防"假绿"）
1. **不重写被测逻辑**：所有被测函数从真实产物加载，导出钩子只暴露引用。
2. **独立 oracle**：期望值由测试侧按规范独立计算，绝不使用被测函数自身返回值反推。
3. **负向测试**：注入"非活动会话事件"必须**不**写单槽（防止路由恒真导致假绿）；
   注入"两个会话同时 run"必须得到 2 个不同 runner（防止全局单例伪装）。
4. **文本锚点 + 运行时双验**：改动 B/C/D/E 既查产物文本唯一锚点，又在运行时断言行为。
5. **失败即非零退出**：任一断言 FAIL → pytest 式汇总 + `SystemExit(1)`，CI 卡住不部署。
6. **基线对照**：补丁前产物跑 v27 回测应**失败**（证明回测确实能检出问题），补丁后通过——防止回测本身无效。

### 3.5 CI 接入
`.github/workflows/deploy.yml` 的 `ci` job 追加一步：
```yaml
- name: 多会话 UI 回测（v27 · 前台接入注册表）
  run: python3 tests/multisession_ui_v27_backtest.py --js ${{ steps.mainjs.outputs.js }}
```
八层回测（hook/ext/delivery/longtask/compact/multisession/subagent/v27-ui）全绿才进入 deploy。

---

## 4. 风险与缓解

| # | 风险 | 缓解 |
|---|---|---|
| R1 | `U` 同时承担"前台执行"与"渲染/配置"多职责，切会话时 `U.restore()` 会 reset 正在跑的 agent | v27 让前台发送走注册表 runner，**后台运行会话不占用 U 的 agent**；`Jn()` 切走时跳过对 busy runner 的 restore；I19 专测 |
| R2 | `ve` 全局标志在多会话下语义模糊（A 跑、切 B、B 没跑但 ve 仍 true） | 保留 `ve` 仅表示"当前活动会话发送中"；切会话 `Jn()` 内按新活动会话 busy 状态刷新 `ve`（新增 1 行）；I13/I18 覆盖 |
| R3 | 后台会话流式写单槽与前台宿主 onEvent 双写冲突 | 由 `__streamKey === $().id` 归属守卫天然互斥；改动 D 仅活动会话分支写；I15/I16/I17 覆盖 |
| R4 | 压缩产物锚点脆弱 | 唯一锚点计数校验 + 幂等标记 + 保留旧产物可回滚（参照 `rollback.sh`） |
| R5 | 限流打爆上游 | 复用共享 `Ne`，不新开桶；`MAX=8` 上限保留；I9/O1 覆盖 |
| R6 | 单会话用户（绝大多数）行为回归 | 改动 B/C/D/E 全带 fallback / 条件分支；未启用并发时行为逐字节等价；I11/I13 + 7 层回测兜底 |

---

## 5. 分阶段实施与验收

1. **阶段 1（本计划已含）：写回测脚本** `tests/multisession_ui_v27_backtest.py`，
   在**当前基线产物**上跑 → 预期**失败**（证明回测能检出前台未接入）。
2. **阶段 2：写补丁脚本** `scripts/patch_multisession_ui_v27.py`，生成新产物 `index-<hash>.js`，
   更新 `index.html`；本地跑 v27 回测 → 全 PASS。
3. **阶段 3：跑全量 8 层回测** → 全绿。
4. **阶段 4：提交 + 确认后部署**。生产部署需用户明确确认（凭据已提供，但不擅自上线）。
5. **回滚**：恢复 `public/index.html` 引用与旧产物，删新产物即可（不改 Worker 源码、不动 D1/KV）。

## 6.5 实施中发现的额外缺陷与修复（ve 全局标志竞争）

严谨回测链路审查中发现一个原计划未覆盖、但会破坏核心场景的真实缺陷：
- **场景**：A 会话前台发送（`ve=!0`）→ 切到 B → B 点发送。
  原 `dc()` 开头 `if (ve)` 会把 B 的消息走 `U.steer()/U.followUp()`，
  发给**空闲的单例 U**（消息丢失），而非运行 B 任务的注册表 runner。
- **修复**（补丁新增 F1/F2）：
  - F1：`dc()` 的 steer/followUp 改为发给 `registry.get(activeSessionId).runner`
    （qg 原型确认具备 `steer/followUp` 方法）；
  - F2：`Jn()` 切会话后把 `ve` 同步为"新活动会话是否有 busy runner"，避免陈旧 ve 卡住新会话。
- **回测覆盖**：新增 I19a/I19b（steer 路由 + qg 方法存在性）、I20（ve 同步）。
- 这是"回测严谨性"价值的直接体现：不测前台链路就发现不了。

## 6.6 改动清单最终版（7 处）
标记 IIFE · A sendFg · F1 steer 路由 · B1 dc 发送 · B2 hy 发送 · C Jn 放宽+ve 同步 · D onEvent 单槽路由 · E stop 统一。

## 7. 本地验证结果（2026-11-17，临时目录，未部署）

| 验证项 | 结果 |
|---|---|
| 基线产物 `index-a6e0eb2d4b.js` 跑 v27 回测 | **13/23**（失败 10 项，证明回测能检出问题、非假绿） |
| hook / ext / delivery / longtask | 14/14 · 11/11 · 10/10 · 7/7 全 PASS |
| compact / multisession / subagent | 21/21 · 15/15 · 21/21 全 PASS |
| **v27-ui 新增层** | **23/23 全 PASS** |
| 幂等性（对已补丁产物重跑） | `[SKIP]` 正确 |
| `node --check` 语法 | OK |
| `wrangler deploy --dry-run` 构建 | OK |
| 生成的补丁产物 | `index-920769908a.js`（sha256 `920769908afc…0328a2f7`）|

**生产状态**：`public/index.html` 仍引用基线 `index-a6e0eb2d4b.js`，未改动、未部署。
补丁产物仅存在于临时验证目录。部署需用户明确确认。

## 6. 验收标准（DoD）
- [ ] v27 回测 ≥20 项断言全 PASS，含负向测试与独立 oracle
- [ ] 基线产物跑 v27 回测失败（回测有效性证明）
- [ ] 既有 7 层回测 + v27 共 8 层全绿
- [ ] `ve` 计数、锚点唯一性、fallback 兜底校验通过
- [ ] 单会话默认行为等价（I11/I13）
- [ ] 用户确认后才部署；部署后冒烟：A 后台跑 + 切 B 发送 + 切回 A 看流式
