# ROOTFIX-DEFERFRAME：延迟握手帧编码修复（deferred initialize 多行 JSON → 60s 空壳）

- 分支：`fix/rootfix-defer-frame-20261203`（自 `origin/main` @ `a94f853` 建立）
- 基线：`a94f853`（main，含 acp-remote 0.1.21 / FIX2105 `f409d79`）
- 变更文件：`cmd/acp-remote/deferred.go`（新增 `cmd/acp-remote/deferred_frame_test.go`）
- 性质：**分支-only**。未推 main、未部署、未改部署配置/spec/缓存文件、未触碰 SCHED-ACCT，
  未改动 dispatchPlan / F1 / F2 逻辑（本刀只修帧编码）。

## 1. 缺陷（监督步②部署后探针 conv 2255 实证）

部署 acp-remote 0.1.21 后，探针派发在全租约 cooldown/reserve 窗口正确进入连接期排队
（trace `6bf1f62d`：`queue: deferred handshake` + `queue start`，F1 机制本身正常），
但 codeg 侧 `Initialize` 60s 超时、会话 `cancelled` 且 `external_id=NULL`（空壳复现）。

codeg 日志证据（connection `d0a3ee66`）：多条
`Invalid transport input ... Parse error ... "line": "     \"embeddedContext\": false"`，
随后 `Initialize TIMED OUT after 60.000724258s`。

## 2. 根因链

`cmd/acp-remote/deferred.go`：

1. `rememberInitializeProfile` 用 `json.MarshalIndent(f, "", " ")` 把 profile 缓存文件
   `acp-initialize.json` 写成**多行缩进 JSON**（控制面现存该文件即为此格式）；
2. `loadInitializeProfile` 用 `json.Unmarshal` 读回 `json.RawMessage`，**保留文件里的换行与缩进**；
3. `jsonRPCResult` 用字符串拼接把该 `RawMessage` 原样嵌入应答帧
   （`{"jsonrpc":"2.0","id":<id>,"result":<多行 result>}`）；
4. `writeUpstream` 写出**多行帧**。codeg 的 NDJSON 逐行解析把续行
   （如 `     "embeddedContext": false`）当成独立帧，逐行报 `-32700 Parse error`，
   initialize 应答**永远不被识别** → 60s 超时 → cancelled + `external_id=NULL` 空壳。

既有 deferred 测试为何没拦住：测试把 stdout 缓冲**整体读回**做子串断言
（`streamSink.waitFor("\"agentCapabilities\"")`），多行内容照样包含子串；
从不按 NDJSON 逐行解析校验帧。

## 3. 修复（只动 `cmd/acp-remote/deferred.go`）

| # | 位置 | 改动 |
|---|------|------|
| 1 | `jsonRPCResult` | `id` 与 `result` 嵌入前先经 `compactRaw`（`json.Compact`）紧凑化 → 输出恒为**单行合法 JSON**；紧凑化失败（非法 JSON）返回 `nil`，**坏帧不写出** |
| 2 | `writeUpstream` | 最后一道兜底：`TrimSpace` + `json.Valid` + `compactJSON`；非法帧记 `DISPATCH-DEFER-FRAME-DROP` 后丢弃，绝不写多行/坏帧 |
| 3 | `loadInitializeProfile` | 加载侧再紧凑化 + `json.Valid` 校验（**兼容已存在的缩进缓存文件**：控制面现存 `acp-initialize.json` 读回也是单行） |
| 4 | `rememberInitializeProfile` | 保存改 `json.Marshal`（紧凑），profile 值先 `compactJSON` → 缓存文件单行 |
| 5 | 新增 `compactRaw` / `compactJSON` | 共用紧凑化小工具（前者失败返回 nil，后者失败保持原样） |

保存侧（4）与加载侧（3）构成**双保险**：旧缩进缓存照样产出单行帧；新写缓存不再产生缩进。

### 拼帧路径审计

| 路径 | 位置 | 结论 |
|------|------|------|
| `jsonRPCResult` | deferred.go | **缺陷所在**，已修（紧凑化+非法即 nil） |
| `jsonRPCError` | deferred.go | 已用 `json.Marshal(map[string]any{...})`，无 RawMessage 拼接 → 安全 |
| `sessionErrorNotice` | deferred.go | 已用 `json.Marshal(...)` → 安全 |
| `rejectSessionNew` | mcp_ready.go | 结构体 + `json.Marshal`，`ID` 来自客户端同行的 RawMessage（无换行）→ 安全 |
| `main.go` 中的 `json.MarshalIndent` | main.go:2514 | workspace manifest **文件内容**，非帧路径 → 不涉及 |
| `TurnRetrier` 的 `rewriteResponseID` | internal/sessionclient | 作用在**已按行切分后**的字节上，只替换 `"id":` 片段 → 安全 |

结论：除 `jsonRPCResult` 外无同类「拼接 RawMessage 成帧」路径；`writeUpstream` 的兜底
覆盖未来新增的同类错误。

## 4. 回归测试（新增 `cmd/acp-remote/deferred_frame_test.go`）

所有断言都**按 NDJSON 逐行 `json.Unmarshal`**（正是 codeg 的读法），不再用整体子串匹配。

1. `TestDeferredInitializeFrameIsSingleLineNDJSON`（端到端）
   盘上放**缩进多行**的 `acp-initialize.json` → 触发 deferred initialize →
   断言帧内换行数恰为 1（仅行尾）、逐行解析成功、`result` 与缓存 profile **语义等价**
   （重编码后逐字节相等）。
2. `TestDeferredSessionNewFrameIsSingleLineNDJSON`（端到端）：`session/new` 本地应答帧逐行可解析、
   `sessionId` 为延迟生成的 `acp-` sid。
3. `TestJSONRPCResultCompactsRawMessages`：任意含换行缩进的 `id`/`result` → 输出无换行、
   可反序列化、语义保留。
4. `TestJSONRPCResultNeverEmitsBrokenFrame`：非法 `result` / 非法 `id` → 返回 `nil`（不写坏帧）。
5. `TestInitializeProfileCacheRoundTripsCompact`：保存的缓存是单行紧凑 JSON；
   加载回来的 profile 无换行；**缩进旧缓存**加载后同样已紧凑化。

### 红 → 绿证据

**红**（提交 `4ff93e7`，修复前）：

```
--- FAIL: TestDeferredInitializeFrameIsSingleLineNDJSON (0.23s)
    deferred_frame_test.go:118: initialize 应答必须是单行（实测 14 个换行，这说明 profile 的多行缩进被原样写进了帧）:
        {"jsonrpc":"2.0","id":1,"result":{
           "protocolVersion": 1,
           "agentCapabilities": {
            "loadSession": true,
            "promptCapabilities": {
             "embeddedContext": false,
             "image": true
            }
           },
           "agentInfo": {
            "name": "pi",
            "version": "0.1.21"
           }
          }}
--- FAIL: TestJSONRPCResultCompactsRawMessages (0.00s)
    应答帧里不许有换行: "{\"jsonrpc\":\"2.0\",\"id\": \n1\n ,\"result\":{\n ... }}"
--- FAIL: TestJSONRPCResultNeverEmitsBrokenFrame (0.00s)
    非法 result 不该产出帧: "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"a\":}"
--- FAIL: TestInitializeProfileCacheRoundTripsCompact (0.00s)
    保存的缓存应是一行紧凑 JSON（多行缩进是本次缺陷的来源）:
FAIL  github.com/stickland1101/bridge/cmd/acp-remote  0.467s   (EXIT=1)
```

红态与生产症状**逐字一致**：多行帧里的续行正是 codeg 报错的
`"embeddedContext": false`。

**绿**（提交 `fd5da1a`，修复后）：

```
--- PASS: TestDeferredInitializeFrameIsSingleLineNDJSON (0.21s)
--- PASS: TestDeferredSessionNewFrameIsSingleLineNDJSON (0.20s)
--- PASS: TestJSONRPCResultCompactsRawMessages (0.00s)
--- PASS: TestJSONRPCResultNeverEmitsBrokenFrame (0.00s)
--- PASS: TestInitializeProfileCacheRoundTripsCompact (0.00s)
ok  github.com/stickland1101/bridge/cmd/acp-remote  0.442s
```

（该红→绿结果亦经监督在独立新检出复验通过，来源：上一回合转录。）

包级回归：`go test ./cmd/acp-remote -count=1` → `ok ... 59.8s`（既有 deferred 测试全绿）。
`go vet ./cmd/acp-remote` → 干净。

## 5. 门禁与基线对照

### 5.1 `internal/server` 时序 flake 定性（待补：基线 `-count=5` 对照）

分支 `fd5da1a` 上 `go test ./internal/server -count=5`：**EXIT=1**，失败集
`{TestLifecycleObservableEndToEnd (lifecycle_test.go:115 life 未进入 EXITED)}`
（来源：上一回合转录）。首回合另见 `TestQueueIsFIFOWithLivePositions`、
`TestDestroyEscapedSkipsPIDReuse`。

同法隔离复跑（分支）：
- `-run TestQueueIsFIFOWithLivePositions -count=20` → **0 次失败**；
- `-run TestQueueIsFIFOWithLivePositions -cpu 1,2,8` 单跑 → 通过；
- `go test ./internal/server -count=1 -cpu 1,2,8` → `--- FAIL: TestDestroyEscapedSkipsPIDReuse`。

即：失败只在包内高并发/多轮次下出现，且落在**不同**测试上 → 典型并发时序 flake。
结构性论据：`internal/server` 不 import `cmd/acp-remote`（Go 的 `cmd` 包不可被 import），
本刀改动不可能影响该包。

基线 `a94f853` 同法 `-count=5` 结果：**待补**。

### 5.2 全量 `go test ./... -count=1`

| 运行 | 提交 | EXIT | ok 包数 | 失败集 |
|------|------|------|---------|--------|
| 基线（首回合） | `a94f853` | 0 | 47 | — |
| 基线（复跑 #2） | `a94f853` | **0** | 47 | — |
| 分支（首回合） | `fd5da1a` | 1 | 46 | `TestQueueIsFIFOWithLivePositions`（internal/server） |
| 分支（复跑 #2） | `fd5da1a` | 待补 | 待补 | 待补 |
| 基线（复跑 #3） | `a94f853` | 待补 | 待补 | 待补 |

## 6. 提交

| 提交 | 内容 |
|------|------|
| `4ff93e7` | test(acp-remote): ROOTFIX-DEFERFRAME 复现——deferred initialize 帧多行（**红**） |
| `fd5da1a` | fix(acp-remote): ROOTFIX-DEFERFRAME 拼帧紧凑化，deferred 应答恒为单行（**绿**） |

ROOTFIX-DEFERFRAME-DONE
