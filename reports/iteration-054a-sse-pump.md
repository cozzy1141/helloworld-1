# 迭代 GAP-054a — `pumpConvertedSse` 分片 SSE 挂起修复

- 日期：2026-11-25
- 分支：`migration/exec-20261124`
- 范围：仅 GAP-054a（未触碰其他 GAP，未 commit）
- 结论：**修复完成**。`pull()` 现在“循环读取直到至少产出一帧或流结束”；新增“每个 SSE 事件被拆碎”单元测试；完整单测 22 个套件全绿；完整回测 974/981，与基线一致，7 条失败均为已知项，无新增回归。

## 1. 问题与根因

`src/protocol_convert.js::pumpConvertedSse` 的 `pull(controller)` 每次只 `reader.read()` 一个上游 chunk：

- 该 chunk 若不含完整 `data:` 行（跨 chunk 的事件、`: keep-alive` 注释、reader 主动忽略的 payload），不会 `enqueue` 任何客户端帧，`pull` 直接返回；
- workerd 不会在“pull 解析完成但未 enqueue”后再次调用 `pull`，于是 body 挂起，`finish()` 与 `finalize()`（计费结算）永远不执行。

修复前用隔离探针复现（SSE 按 5 字节切片）：`pulls: 2, settled: 0`，2s 超时判定 HANG。

## 2. 上游源码对照（QuantumNous/new-api @ `185e1e51a0110b09098f466cebbdf4633cea2855`）

本地缺失 `/tmp/upstream-new-api`，按 SHA 从 GitHub raw 取以下文件：

- `relay/helper/stream_scanner.go`
- `relay/helper/stream_scanner_test.go`
- `relay/channel/ollama/stream.go`

| 关注点 | 上游实现（185e1e5） | 本地修复前 | 本地修复后 |
| --- | --- | --- | --- |
| 分帧/跨 chunk | `bufio.Scanner` + `Split(bufio.ScanLines)`；`Scan()` 内部循环 `Read` 直到换行或 EOF，单次 Read 只拿到半行时不产出 token，继续读 | 一个 chunk 一次 pull，半行则 pull 返回 | `while (!closed)` 循环读，直到产出帧或 EOF |
| 无帧 chunk（注释/非 data 行） | `strings.CutPrefix(data, "data:")`，非 data 且非 `[DONE]` 直接 `continue`，scanner 继续下一行 | pull 返回后挂起 | 累计 `emitted`，为 0 则继续读 |
| EOF / 收尾 | `Scan()` 返回 false → 记录 EOF，`cleanup()` + `wg.Wait()`，计费/状态收尾 | `chunk.done`：flush 无换行末行 → `finish()` → `settle()` → close | 保持不变（在循环的 done 分支内） |
| 上游读错误 | `scanner.Err()` → `StreamEndReasonScannerErr`，仍走 cleanup | catch：`finish()` 尾帧 → `settle()` → `controller.error` | 保持不变 |
| 客户端取消 | `c.Request.Context().Done()` → 关闭上游 body，cleanup 结算 | `cancel()`：cancel reader + `settle()` | 保持不变 |
| `[DONE]` | 上游遇 `[DONE]` 停止 scanner | 作为 payload 交给 `onData`，由 writer 处理 | 保持不变 |
| 行长上限 | 初始 64KB / 默认最大 128MB（`NewStreamScanner`） | 无上限（字符串 buffer） | 本任务不改变（非本次缺陷） |
| 分片测试 | `TestStreamScannerHandler_1000Chunks`、`_OrderPreserved` | 无 | 新增按 1/3/7 字节切片的单元测试 |

关键结论：上游靠标准库 scanner 天然满足“读不到完整行就继续读”，本地 Web Streams 实现必须显式写这个循环——与 `src/channels/common.js::pumpFramed` 的做法一致。

## 3. 可复用方案取舍

| 方案 | 是否采用 | 理由 |
| --- | --- | --- |
| 复用仓库内 `src/channels/common.js::pumpFramed` 的循环模式（`while (!closed)` + 无帧继续读，`common.js:496-520`） | **采用（模式级）** | 同一 Workers/Web Streams 运行时的既有正确实现，语义完全对应。 |
| 让 `pumpConvertedSse` 直接委托 `pumpFramed` / `lineSplitter` | 不采用（代码级） | `pumpFramed` 对 `onData` 做 try/catch 并丢弃异常事件；而 `protocol_convert` 有意让 reader 异常使流转失败（既有测试 “an invalid Gemini partialArgs path fails the converted stream”）。此外 `pumpConvertedSse` 有“无换行末行 + finish + finalize”专用语义。委托会改变错误语义，故只复用循环写法。 |
| 引入 npm `eventsource-parser`（Vercel AI SDK 同款 SSE 解析器） | 不采用 | 本项目 `dependencies` 为空（仅 devDep `wrangler`）；为约 10 行已有逻辑引入运行时依赖会增加 bundle 与供应链面，且仍需自行处理 `finish/finalize` 计费语义。 |
| 使用 `TransformStream` + `pipeThrough` 重写 | 不采用 | 重构面大、需重新验证 5 条既有流式错误/取消路径；本任务要求最小修复。 |

## 4. 改动文件清单

| 文件 | 类型 | 说明 |
| --- | --- | --- |
| `src/protocol_convert.js` | 修改（已授权） | 仅 `pumpConvertedSse.pull()`：外层 `while (!closed)`；chunk 处理累计 `emitted`，`emitted === 0` 继续读，`> 0` 才返回；error/done 分支语义不变。该文件在会话开始前已有其他未提交改动，本任务未触碰。 |
| `tests/test_gap054a_sse_pump.mjs` | **新增** | 每个 SSE 事件按 1/3/7 字节切片（含 `: keep-alive` 无帧 chunk、多字节 `→`）；断言文本、finishReason、`finalize` 恰好一次、usage 存在；5s 超时守卫把“再次挂起”变成明确失败。 |
| `package.json` | 修改（已授权） | 仅在 `test:unit` 末尾追加 `node tests/test_gap054a_sse_pump.mjs`。 |
| `reports/backtest-local.json` / `.md` | 回测产物 | 由 `npm test` 重新生成。 |
| `reports/iteration-054a-sse-pump.md` | **新增** | 本报告。 |

未触碰：`src/index.js`（#6 正在改）、`tests/backtest.py`、`src/responses.js`、`src/auth/session.js`、`src/security/*`。未 commit。

## 5. 测试结果

### 5.1 新增单元测试

```text
$ node tests/test_gap054a_sse_pump.mjs
  ok  - every SSE event split across upstream chunks still converts and settles
== RESULT: 1 passed, 0 failed ==
```

修复前有效性：同一分片场景在旧实现下探针输出 `HANG timeout pulls: 2 settled: 0`；修复后通过，故该测试是真回归测试而非恒绿。

### 5.2 完整单测 `npm run test:unit`

```text
exit=0
22 个 suite，全部 “0 failed”
（新增前 21 个 suite；新增 GAP-054a suite 为第 22 个）
```

### 5.3 完整回测 `npm test`（共享 wrangler dev `:8787`）

```text
total=981 passed=974 failed=7 skipped=0
==> 974/981 passed. reports: /work/newapi/reports/backtest-local.json
```

7 条失败与既定基线完全一致，无新增 FAIL：

1. `oracle verifies session signature` — 已知 oracle 硬编码旧 cookie 格式
2. `self uid == oracle uid` — 同上
3. `oauth callback: oracle verifies session` — 同上
4. `pxr: previous_response_id reaches a same-wire Responses channel` — 已知 pxr
5. `pxr: chained request is billed once (consume log written)` — 已知 pxr
6. `pxr: the same cross-wire call without the reference reaches the channel` — 已知 pxr
7. `gemini-stream: fragmented functionCall args reach chat as one call` — 已知 gemini-stream

## 6. 运行环境与清理

- 使用既有共享 `wrangler dev :8787`（`curl /api/status` → 200），未另起隔离实例。
- 回测期间 wrangler 热重载产生的旧 workerd 已清理；复查 `:8787` 仍为 200，仅保留共享实例（wrangler + 其 workerd）。
- 未执行 commit / push。
