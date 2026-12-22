# acp-remote sessiontmp 测试环境隔离修复（ACP-ENVPAIRS-TEST-DONE）

- repo: `bridge`
- branch: `fix/acp-envpairs-test-isolation-20261222`（仅推送本支；未合 `beta`/`main`，未部署）
- baseline: `main@7b63ea2e804f7cd33510cf14e390472ca5de5f3f`
- code commit: `abd1745`（修复提交；本报告随结算提交追加）
- marker: `ACP-ENVPAIRS-TEST-DONE`
- 隔离 worktree: `/work/wt-acp-envpairs-20261222`

## Gate0（执行前正面核）

| 检查 | 取证 | 结论 |
|---|---|---|
| 主机名 | `6dfac419b1f4`，不是控制面 `hcss-ecs-47d5`（12 位 hex 只记录，不单独证明沙箱） | PASS |
| `/work` + 目标仓 | `/work` 存在；`/work/bridge` 是 git 仓库（`git rev-parse --show-toplevel` = `/work/bridge`） | PASS |
| remote / insteadOf | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；`url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` 覆盖 `https://github.com/`、`git@github.com:`（另有 cnb rewrite） | PASS |
| 磁盘 | `df -h /work`：overlay 108G，Avail 107G | PASS |
| 共享 checkout | `/work/bridge` 被并发 lane 写入未跟踪文件（`.bridge-preserve/`、`.pi/mcp.json`、`internal/dash/readside_registry_empty_test.go`）；本 lane 改用独立 worktree，未提交任何他人文件 | 已隔离 |

未读取、未记录、未回显任何凭据值；全程只走既有 broker/insteadOf 路径。

## 失败复现（修前，确切命令与 rc）

环境由 harness 预置：`TMPDIR=/tmp/.pi/agent/sessions/tmp`、`BRIDGE_SESSION_TMP=/tmp/.pi/agent/sessions/tmp`。

```bash
go test ./cmd/acp-remote -run '^TestEnvPairsForSessionTmpFallback$' -count=1 -v
```

```text
=== RUN   TestEnvPairsForSessionTmpFallback
    sessiontmp_test.go:18: 回退环境 = []string{"A=1", "TMPDIR=/tmp/.pi/agent/sessions/tmp", "BRIDGE_SESSION_TMP=/tmp/.pi/agent/sessions/tmp"}, want []string{"A=1", "TMPDIR=/tmp"}
--- FAIL: TestEnvPairsForSessionTmpFallback (0.00s)
FAIL
FAIL	github.com/stickland1101/bridge/cmd/acp-remote	0.014s
FAIL
```

`BEFORE_RC=1`。根因：测试只清了 `BRIDGE_REMOTE_AGENT_DIR/BRIDGE_REMOTE_SESSION_DIR`，没有隔离 harness 注入的 `BRIDGE_SESSION_TMP`（`envPairsForSessionTmp` 的首个分支直接复用它）与 `TMPDIR`。

## 修复

`cmd/acp-remote/sessiontmp_test.go`：

1. `TestEnvPairsForSessionTmpFallback`：`t.Setenv` 显式清空 `BRIDGE_SESSION_TMP`、`TMPDIR`（连同既有 `BRIDGE_REMOTE_*` 清理），断言“目录不可用时保留原 envPairs”不再依赖 runner 环境。
2. 新增 `TestEnvPairsForSessionTmpUsesInjectedDir`：显式设 `BRIDGE_SESSION_TMP=/server/session/tmp`，断言直接复用该目录并合并出 `TMPDIR`/`BRIDGE_SESSION_TMP`（覆盖首分支正例）。

未改产品代码，未改 env 默认值。

## 验收（确切命令 + rc 原文）

| 检查 | 命令 | 结果 |
|---|---|---|
| 定向回归 | `go test ./cmd/acp-remote -run '^TestEnvPairsForSessionTmp' -count=1 -v` | `AFTER_RC=0`；两项 PASS；`ok ... 0.027s` |
| 目标包全量 | `go test ./cmd/acp-remote -count=1 -timeout 600s` | `PKG_RC=0`；`ok github.com/stickland1101/bridge/cmd/acp-remote 125.078s` |
| 相关包 | `go test ./internal/sessiontmp -count=1` | `SESSIONTMP_RC=0`；`ok github.com/stickland1101/bridge/internal/sessiontmp 0.012s` |
| 整树编译 | `go build ./...` | `BUILD_RC=0` |
| 整树静态检查 | `go vet ./...` | `VET_RC=0` |

## 冒烟（acp-remote 真执行）

模块：`cmd/acp-remote`。真实构建二进制后执行关键 CLI 路径（完整 ACP 会话需要远端 backend/adapter，本环境没有，故不伪造会话冒烟）。

| 命令 | rc | 输出原文（关键行） |
|---|---|---|
| `go build -o /tmp/acp-envpairs-smoke/acp-remote ./cmd/acp-remote` | `SMOKE_BUILD_RC=0` | 无输出 |
| `/tmp/acp-envpairs-smoke/acp-remote -h` | `SMOKE_H_RC=0` | `Usage of acp-remote:` |
| `/tmp/acp-envpairs-smoke/acp-remote` | `SMOKE_NOARGS_RC=2` | `用法: acp-remote -backend NAME -adapter /remote/path [adapter args...] [-env K1,K2] [-set K=V]...` |
| `/tmp/acp-envpairs-smoke/acp-remote -adapter /bin/true -config /nonexistent/backends.json -cwd /tmp` | `SMOKE_BADCFG_RC=1` | `[dispatch-decision] ... stage=spawn outcome=fail error_code=config_load_failed backend=spawn exit=1 err=加载配置 /nonexistent/backends.json: open /nonexistent/backends.json: no such file or directory`；`acp-remote: 加载配置 /nonexistent/backends.json: open /nonexistent/backends.json: no such file or directory` |

日志：`/tmp/acp-envpairs-before.log`、`/tmp/acp-envpairs-after.log`、`/tmp/acp-pkg-after.log`、`/tmp/acp-envpairs-smoke/`（临时产物，不入库）。

## 登记面清单

| 面 | 结果 | 说明 |
|---|---|---|
| env（逐项） | 无新增、无默认值变化 | `BRIDGE_SESSION_TMP`：产品侧 `envPairsForSessionTmp`/`windowsSessionTemp` 读取；测试现在 fallback 用例显式清空、正例显式设值。`TMPDIR`：本路径不直接读进程值，但会随 envPairs 下发子进程；测试显式清空，避免 harness 值渗入断言。`BRIDGE_REMOTE_AGENT_DIR`/`BRIDGE_REMOTE_SESSION_DIR`：沿用既有显式清空。 |
| registry | 无 | 未改 `docs/lifecycle-registry.md` 或任何注册表。 |
| schema / migrations | 无 | 无 DDL、无迁移。 |
| 双写 | 无 | 只改测试，无写路径变化。 |
| 冲突面（7818 支） | 无文件重叠 | 本支 diff 仅 `cmd/acp-remote/sessiontmp_test.go`。任务文本只给“7818支”编号，未给分支名；已核本环境可见的全部在飞引用：`origin/fix/dash-collect-incomplete-20261222`（5784f49）diff 为 `internal/dash/dash.go`、`internal/dash/unified_components_merge_test.go`、`internal/dash/unified_sources.go`、`reports/dash-collect-incomplete-20261222.md`；其它 `/work/wt-branch-*` 分支头均等于 `main`（7b63ea2），且各自工作树对 `cmd/acp-remote/sessiontmp_test.go` 无改动。交集为空。7818 分支身份本身未在环境标注，不冒充 PASS。 |

## 全流程节（资源 / 不存在怎么办 / 欠账）

碰到的资源：

1. 源码：`cmd/acp-remote/sessiontmp_test.go`（唯一代码改动）。
2. git：分支 `fix/acp-envpairs-test-isolation-20261222`；隔离 worktree `/work/wt-acp-envpairs-20261222`；broker 远端同名分支。
3. 文档：本报告 `reports/acp-envpairs-test-isolation-20261222.md`。
4. 临时产物：`/tmp/acp-envpairs-*`、`/tmp/acp-pkg-after.log`、`/tmp/sessiontmp-pkg.log`、`/tmp/acp-envpairs-smoke/`。
5. 未碰：生产/共享 `bridge.db`、其它 lane 的 worktree/分支、凭据值。

不存在时怎么办：

- 目标分支不存在：从当前 `main@7b63ea2` 新建；远端不存在时由首次 push 创建（已创建）。
- 隔离 worktree 路径被占：换 `/work/wt-acp-envpairs-20261222` 之外的唯一路径；本次一次创建成功。
- `7818` 分支不可解析：不猜分支内容；按“本支只改一个文件”对全部可见在飞引用逐文件核对，交集为空，并把身份 UNKNOWN 如实登记。
- 共享 checkout 被并发写入：不回滚、不提交他人文件，改用独立 worktree 完成验证。
- 远端 backend/adapter 不存在：不做假会话冒烟，只做真实二进制 CLI 路径 + 定向接口测试，并如实注明边界。

欠账入 PLAN：

1. harness 仍全局注入 `BRIDGE_SESSION_TMP`/`TMPDIR`；本 lane 只修了 `cmd/acp-remote` 中受影响的这一个测试。后续若新增读取这两个变量的测试，需同样显式隔离。
2. `7818` 编号到分支名的映射未在任务文本/仓库中提供；建议派发时携带分支名，冲突面核对才能从“可见引用”升级为“指定引用”。

## 新问题

- 无新增产品问题。
- 推送期 broker 瞬时失败：`HTTP 502`、两次 `HTTP 524/520`（`send-pack: unexpected disconnect`）；失败尝试未写入，等待重试 3 次后成功（`PUSH_3_RC=0`，`abd1745..1cb86fd`）。未记录/复制任何凭据值。
- 观察到 `/work/bridge` 共享 checkout 被并发 lane 写入未跟踪文件（含 `internal/dash/readside_registry_empty_test.go`）；本 lane 未触碰、未提交，已在隔离 worktree 完成全部验证。
- 观察到任务编号 `7818` 无法从环境/仓库解析到具体分支；已按上文范围核对，不冒充已知。

## 结算

- 仅推送 `fix/acp-envpairs-test-isolation-20261222`，未合 `beta`/`main`，未部署，未删分支。
- marker：`ACP-ENVPAIRS-TEST-DONE`。
