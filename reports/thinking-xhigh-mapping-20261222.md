# thinking xhigh 400 根治：Sync 时把 thinkingLevelMap xhigh 映射为 max（THINKING-XHIGH-MAPPING-DONE）

- 仓库：`bridge`
- 分支：`fix/thinking-xhigh-mapping-20261222`
- 基线：`main@5460d01`（`Merge pull request #63 from stickland1101/beta`）
- 代码提交：`153fe8569b2d351c77a2c12f86c964dd7f4076a1`（`fix(piauth): map thinkingLevelMap xhigh to max on sync`）
- marker：`THINKING-XHIGH-MAPPING-DONE`
- 隔离工作区：`/work/bridge-xhighmap-b3fd8963`（仅经 broker `insteadOf` clone，未改共享 `/work/bridge`）

## Gate0

| 项 | 结果 |
| --- | --- |
| cwd / 仓库 | `/work/bridge`，git 仓库；隔离 clone `/work/bridge-xhighmap-b3fd8963` 基线 `main@5460d01` |
| 远端 | origin `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`，`insteadOf` 覆盖 github/cnb |
| 磁盘 | overlay 108G，可用 103G（>=20G） |
| 主机 | `b1b16cbe50ee`（12-hex 仅作记录，隔离由独立 clone/目录/`TMPDIR=/tmp/xhighmap-b3fd8963` 保证） |
| 约束 | 未改控制面本地 `~/.pi/agent/models.json`；未推 main/beta；未删分支；无凭据入库/入日志 |

## 根因与复现

- 23:01 同窗 8 路被上游 400 拒绝，会话原文：
  `400: {"message":"level \"xhigh\" not supported, valid levels: none, low, high, max","type":"invalid_request_error"}`
  （见 `/tmp/.pi/agent/sessions/--tmp--/1797950458464_01a29e32-bd1a-703c-b755-4ece131a4138.jsonl:167` 等）。
- 控制面 `~/.pi/agent/models.json` 给 reasoning 模型配了
  `thinkingLevelMap {"max":"max","off":null,"xhigh":"xhigh"}`。
  pi 1.8.0 `openai-completions` 在 `thinkingLevel=xhigh` 时把 map 值原样发成
  `reasoning_effort:"xhigh"`；pi-acp 只透传 `get/set_thinking_level`，不做档位映射。
- 直连 probe 曾出现 `reasoning_effort=xhigh` 双 200，说明通道路由对 xhigh 支持不一致；
  但 400 原文明确合法档不含 xhigh，故下发线名统一改为合法档 `max`。
- 修复点选在唯一配置下发点 `internal/piauth.SanitizeNoneThinkingLevelMap`（`piauth.Sync`/`SyncAll` 的 `buildPiFiles` 在推 `models.json` 前调用），不写控制面源文件、幂等、无 shadow。

## 失败夹具（先红）

新增 `internal/piauth/testdata/models_xhigh.json`（reasoning 模型 `thinkingLevelMap.xhigh="xhigh"`，含 `modelOverrides` 与 `samplingParams` xhigh 形态）。

```sh
cd /work/bridge-xhighmap-b3fd8963
TMPDIR=/tmp/xhighmap-b3fd8963 go test ./internal/piauth -run '^TestSanitizeXhighThinkingLevelMap$' -count=1 -v
```

```text
=== RUN   TestSanitizeXhighThinkingLevelMap
    piauth_test.go:496: 含 thinkingLevelMap xhigh->xhigh 时应补丁
--- FAIL: TestSanitizeXhighThinkingLevelMap (0.00s)
FAIL
FAIL	github.com/stickland1101/bridge/internal/piauth	0.026s
FAIL
BEFORE_RC=1
```

## 修复

- `internal/piauth/piauth.go`：扩展 sanitizer，把所有层级的
  `thinkingLevelMap` 字符串值 `xhigh`（忽略大小写/空白）改写为 `max`；同时覆盖
  `samplingParams.reasoning_effort` / `reasoningEffort` / `reasoning.effort` 的
  xhigh。`none->null`、缺 `off` 补 null 行为保留；非 reasoning 模型 `null` 映射、
  已是 `max` 的映射、无关参数均不动。日志键沿用并更新为
  `AUTH-PUSH-MODELS-NONE-CLAMP ... none->null/xhigh->max/缺off补null ...`。
- 选择 `xhigh -> max` 而非隐藏：真实 pi RPC 验证（本地 mock 捕获请求）显示
  `xhigh:"xhigh"` 发 `reasoning_effort='xhigh'`；改为 `"max"` 后发
  `reasoning_effort='max'`，同时 `get_available_thinking_levels` 仍含 `xhigh`、
  状态仍为 `xhigh`（`laneqsink` 的 `STABLE_MODEL` 默认 `Thinking:"xhigh"` 不降档）；
  隐藏为 `null` 会丢 xhigh 档并钳到 max，故不采用。
- `internal/piauth/piauth_test.go`：新增 `TestSanitizeXhighThinkingLevelMap`、
  `TestSyncSanitizesXhighThinkingLevelMap`（幂等、重复 Sync 不重推、非 reasoning
  的 null 不动、samplingParams 同步改写）。

## 测试

```sh
TMPDIR=/tmp/xhighmap-b3fd8963 go test ./internal/piauth -run '^(TestSanitizeXhighThinkingLevelMap|TestSyncSanitizesXhighThinkingLevelMap|TestSanitizeNoneThinkingLevelMap|TestSyncSanitizesNoneThinkingLevelMap)$' -count=1 -v
```
```text
=== RUN   TestSanitizeNoneThinkingLevelMap
--- PASS: TestSanitizeNoneThinkingLevelMap (0.00s)
=== RUN   TestSyncSanitizesNoneThinkingLevelMap
--- PASS: TestSyncSanitizesNoneThinkingLevelMap (0.04s)
=== RUN   TestSanitizeXhighThinkingLevelMap
--- PASS: TestSanitizeXhighThinkingLevelMap (0.00s)
=== RUN   TestSyncSanitizesXhighThinkingLevelMap
--- PASS: TestSyncSanitizesXhighThinkingLevelMap (0.04s)
PASS
ok  	github.com/stickland1101/bridge/internal/piauth	0.124s
AFTER_RC=0
```

```sh
TMPDIR=/tmp/xhighmap-b3fd8963 go test ./internal/piauth -count=1
# ok github.com/stickland1101/bridge/internal/piauth 0.695s  (PKG_RC=0)
TMPDIR=/tmp/xhighmap-b3fd8963 go test ./internal/laneqsink -count=1
# ok github.com/stickland1101/bridge/internal/laneqsink 1.857s  (LANEQSINK_RC=0)
TMPDIR=/tmp/xhighmap-b3fd8963 go test ./cmd/bridge -run '^TestEnsurePiAuthRepushesChangedContent$' -count=1
# ok github.com/stickland1101/bridge/cmd/bridge 0.438s  (CMD_BRIDGE_RC=0)
TMPDIR=/tmp/xhighmap-b3fd8963 go test ./cmd/acp-remote -run '^TestPrepareSessionLoadPushesPiCodeword$' -count=1
# ok github.com/stickland1101/bridge/cmd/acp-remote 0.094s  (CMD_ACP_RC=0)
TMPDIR=/tmp/xhighmap-b3fd8963 go build ./...
# (无输出) BUILD_RC=0
TMPDIR=/tmp/xhighmap-b3fd8963 go vet ./...
# (无输出) VET_RC=0
```

## 冒烟

- 模块/路径：`internal/piauth` 真实 sanitizer → 真实 `/usr/local/bin/pi --mode rpc` 启动与调用（非仅单测/编译）。
- 本地 mock 捕获真实请求线名（临时脚本 `/tmp/xhighmap-b3fd8963/smoke/local_pi_smoke.py`，未入库）：

```sh
TMPDIR=/tmp/xhighmap-b3fd8963 python3 /tmp/xhighmap-b3fd8963/smoke/local_pi_smoke.py
```
```text
SMOKE_SANITIZE_OK=true SMOKE_PATCHED_BYTES=1361
PI_REQUEST_REASONING_EFFORT='max'
PI_STATE_THINKING_LEVEL=xhigh
PI_AVAILABLE_THINKING_LEVELS=["minimal", "low", "medium", "high", "xhigh", "max"]
PI_ASSISTANT_STOP=stop THINKING=xhigh TEXT=SMOKE-XHIGH-OK
SMOKE_LOCAL_PI_PASS=True
SMOKE_LOCAL_RC=0
```

- 真实上游 gptload（临时 agent dir 复制配置后经 sanitizer，凭据只在进程/临时文件，未打印；临时关闭 retry 仅避免长重试；脚本 `/tmp/xhighmap-b3fd8963/smoke/real_pi_smoke.py`，未入库）：

```sh
TMPDIR=/tmp/xhighmap-b3fd8963 python3 /tmp/xhighmap-b3fd8963/smoke/real_pi_smoke.py
```
```text
SMOKE_SANITIZE_OK=true SMOKE_PATCHED_BYTES=4440
PI_PROMPT_RESPONSE success=True error=None
PI_ASSISTANT_STOP=stop THINKING=xhigh TEXT=SMOKE-XHIGH-REAL-OK ERROR=None
SMOKE_REAL_UPSTREAM_PASS=True
SMOKE_REAL_RC=0
```

## PASS_TO_PASS

- 既有 `none`/缺 `off` 钳制测试（`TestSanitizeNoneThinkingLevelMap`、`TestSyncSanitizesNoneThinkingLevelMap`）保持 PASS。
- `internal/laneqsink` 全包 PASS，`STABLE_MODEL`/`TEMP_MODEL` 绑定与默认 `Thinking:"xhigh"` 未改。
- `cmd/bridge` `TestEnsurePiAuthRepushesChangedContent` 与 `cmd/acp-remote` `TestPrepareSessionLoadPushesPiCodeword` PASS。
- 整树 `go build ./...`、`go vet ./...` PASS。

## 登记面清单

| 面 | 本支状态 | 说明 |
| --- | --- | --- |
| registry | 无新增/无改动 | `piauth.Files` 仍为 `auth.json/models.json/settings.json`，无新注册表项 |
| env | 无新增 | 未新增环境变量；`BRIDGE_REMOTE_AGENT_DIR` 等既有优先级未改；冒烟用临时 env 未入库 |
| schema | 无改动 | models.json 结构不变，仅 Sync 时改写映射值；无迁移 |
| config/models.json | Sync 时钳制 | `xhigh->max`（及既有 `none->null`/缺 `off` 补 null）在 `buildPiFiles` 下发前生效，幂等；控制面源文件不动 |
| 消费面 | 已核对 | shim 与 acp-remote 均经 `piauth.Sync`/`SyncAll`；pi-acp 仅透传 thinking level；settings/`laneqsink` 的 `xhigh` 档位保持可选，真实 pi 线名变为 `max` |
| 双写面 | 无 | 无 shadow/双写；只在 `internal/piauth` 单点修复 |
| 与 7856 冲突面 | 无已知冲突 | 本支仅改 `internal/piauth/piauth.go`、`internal/piauth/piauth_test.go`、`internal/piauth/testdata/models_xhigh.json` 与本报告；`ls-remote` 未见其它 thinking/xhigh/piauth 分支 |
| 凭据面 | 未泄露 | 仅经 broker `insteadOf` push；真实冒烟临时复制配置，未打印/提交 key |

## 新问题

1. 按任务约束未改控制面源 `~/.pi/agent/models.json`，绕过 bridge Sync 直接启动 pi 仍可能读到 `xhigh:"xhigh"`；建议 keeper 将源文件同步改为 `"xhigh":"max"`（或接受每次 Sync 钳制）。
2. 运行中的旧 pi 进程不会热加载新 `models.json`，需新会话/重启后生效。
3. `bridge sync push` 若用控制面源文件覆盖远端，可能临时恢复 xhigh 形态，需下一次 `piauth.Sync` 再次钳制（既有下发模型同款边界）。
4. 上游 400 合法档列表也不含 `minimal`/`medium`；本支按任务最小面只修 `xhigh`，当前绑定只用 `xhigh/max`。若后续有 lane 选 minimal/medium 仍可能 400，建议另开任务映射/隐藏。
