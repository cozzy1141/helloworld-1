MERGE-BRIDGE-R22-DONE

# merge 批 r22（bridge）

- 分支: `merge/bridge-batch-r22-20261224`（隔离 worktree `/work/bridge-merge-r22-20261224`）
- marker: `MERGE-BRIDGE-R22-DONE`
- 目标: 只合 `beta`，不直推 `main`
- 本批两件:
  1. `fix/tool-result-truncate-16k-r2-20261224` @ `9c71de42076f13e9f309a5037955b5dc8386497c`（8494 结算 B）
  2. `fix/fd-leak-conflict-r3-20261224` @ `5e0cebe2eb0e924794d9b109a3a9970369be3529`（8496 结算）

## 1. Gate0 / 仓绑定

- `hostname` = `5a27d0ac3994`：12 位 hex，租约正常；不是 `hcss-ecs-47d5`，且 `/work` 存在，未 BLOCKED。
- workdir `/work/bridge` 可读；主工作树在 `feat/bridge-push-manifest-flag-20261223` 且有未提交文件，因此本批在独立 worktree 合并，未触碰主工作树。
- `git remote -v`：origin fetch = `https://github.com/stickland1101/bridge.git`（partial clone，`tree:0`）；pushurl = broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`。未把 broker 写成 fetch 源。
- 开工 `git ls-remote origin refs/heads/beta refs/heads/main` 实核：
  - `138f2124b0e91d25e62080cbb4057e71110abd8b refs/heads/beta`（与任务给定 `138f2124` 一致）
  - `511fe76dc5adaa160aafdcc13919b0dde6cc1ca2 refs/heads/main`（与任务给定 `511fe76` 一致）
- 仓绑定正确，才写本结算。

## 2. 逐支核对

### 2.1 fix/tool-result-truncate-16k-r2-20261224

| 项 | 结果 |
|---|---|
| ls-remote 头 | `9c71de42...`，与任务给定一致 |
| 独有 vs beta | 12 个提交（`git rev-list --count origin/beta..origin/fix/...`）> 0 |
| 祖先 | merge-base = `5a639600`（r20 结算头，beta 祖先）；支相对当时 beta 落后 6 个提交 |
| 冒烟节 | 有：报告第 5 节真实 pump + 执行端 server，`before_bytes=205048 after_bytes=16663`，rc0 |
| 登记面 | 有：env/JSON 配置、指标口径、重叠支、artifact JSON schema v1，见报告第 7 节 |
| 新问题 | 无阻塞；2 条低优先级观察（`MaxBytes` 无下限、`cmd/acp-remote` 既有 flake） |
| 合并 | `git merge --no-ff` 干净，零冲突，merge commit `7a160770` |

### 2.2 fix/fd-leak-conflict-r3-20261224

| 项 | 结果 |
|---|---|
| ls-remote 头 | `5e0cebe2...`，与任务给定一致 |
| 独有 vs beta | 5 个提交 > 0 |
| 祖先 | merge-base = `c4f933fd`（即 r2 冲突解头，且是 beta 祖先）；支相对 beta 落后 42 个提交 |
| 冒烟节 | 有：`SMOKE-OK ... deleted_fds=0`、`SMOKE_RC=0`，真实 HTTP `/v1/fs/{put,stat,file}` |
| 登记面 | 有：无新增 env/registry/双写/schema；重叠支已列 |
| 新问题 | 无阻塞；旧夹具“返回后检查”偏弱已记录 |
| 合并 | `git merge --no-ff` 干净，零冲突，merge commit `391130ef` |

两件均无冲突，不需要“语义解禁/整边丢弃”；也没有需要跳过的支。

## 3. 合后验证（合并树上复跑）

确切命令与结果：

```
$ go build ./...                                  -> build_rc=0
$ go vet ./...                                    -> vet_rc=0
$ go test ./internal/sessionclient -run TestPumpCapsToolResult16KiBEndToEnd -count=1 -v
  resultcap_pump_test.go:145: before_bytes=205048 after_bytes=16663
  --- PASS: TestPumpCapsToolResult16KiBEndToEnd (0.11s)
  ok  .../internal/sessionclient  0.117s                -> truncate_rc=0
$ go test ./internal/client -run '^TestPushDirStreamCancelReleasesSpoolFDWhileCompressing$' -count=1 -v -timeout 180s
  --- PASS: TestPushDirStreamCancelReleasesSpoolFDWhileCompressing (0.11s)
  ok  .../internal/client  0.115s                       -> fd_rc=0
$ go test ./internal/sessionclient -count=1 -timeout 600s -> ok 11.341s (sc_rc=0)
$ go test ./internal/client -count=1 -timeout 600s        -> ok 3.593s  (cl_rc=0)
```

fd 真接口冒烟（合并树里既有 `smoke_fdleak/main.go`，本地起一个只实现
`/v1/fs/{put,stat,file}` 的 HTTP 服务后执行）：

```
$ go run ./smoke_fdleak http://127.0.0.1:18081 dummy-token /tmp/smoke-fdleak-ws-r22
SMOKE-OK push_bytes=156 stat_exists=true entries=2 file="hello-from-smoke\n" deleted_fds=0
SMOKE_RC=0
```

服务端同日志可见真实调用（均 200）：
`GET /v1/fs/stat?path=/work/smoke-fdleak`（put 前不存在）→
`POST /v1/fs/put?dest=%2Fwork%2Fsmoke-fdleak`（wire 156B）→
`GET /v1/fs/stat?...`（exists=true entries=2）→
`GET /v1/fs/file?path=...%2Fkeep.txt`（17B）。

## 4. 推送与源支删除

- 合后 beta 推送（显式 refspec，走 broker pushurl）：
  `138f2124..391130ef  HEAD -> beta`，push_rc=0。
- 推送后 ls-remote：beta=`391130ef96f3ff18d18e8b0bf7d15dd259ed7908`；main 仍为 `511fe76d...`（未动）。
- 源支删除尝试（任务预期 403，实际结果如实列）：
  - `git push origin --delete fix/tool-result-truncate-16k-r2-20261224` -> `- [deleted]`，delete_rc=0
  - `git push origin --delete fix/fd-leak-conflict-r3-20261224` -> `- [deleted]`，delete_rc=0
  - 随后 ls-remote 两 ref 均为空。**实际不是 403**；ref_allow 当前似乎允许删除，keeper 可确认策略是否符合预期。

## 5. 本 lane 的 push 形态证据

本 lane 是 merge lane，用普通 `git push` 走 broker pushurl，未走 acp-remote 的
workspace push，因此没有产生 push-shadow manifest / shadow 日志可供引用：
**UNKNOWN**（不猜测）。可见的原文证据是上面的推送行
`138f2124..391130ef  HEAD -> beta`（目标 URL 为 broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`）。

## 6. 登记面清单

- **registry/env**：本 merge 本身无新增。被合的 truncate 支新增 env/JSON：
  `BRIDGE_ACP_TOOL_RESULT_CAP`、`BRIDGE_ACP_TOOL_RESULT_MAX_BYTES`、
  `BRIDGE_ACP_TOOL_RESULT_SEARCH_BYTES`、`BRIDGE_ACP_TOOL_RESULT_READ_BYTES`、
  `BRIDGE_ACP_TOOL_RESULT_READ_EXEMPT_BYTES`、`BRIDGE_ACP_TOOL_RESULT_HEAD_PERCENT`、
  `BRIDGE_ACP_USAGE_MIN_INTERVAL`、`BRIDGE_ACP_TOOL_SPOOL_DIR`、
  `BRIDGE_ACP_TOOL_ARTIFACT_TTL`、`BRIDGE_ACP_TOOL_RESULT_CONFIG`；
  指标为进程内 atomic，未新增全局 Registry / `/status` 字段。fd 支无新增。
- **双写面**：无。artifact 按 sha256 内容寻址单写（原子 rename）；fd 支只加夹具/报告，无新增生产写入。
- **与在飞/已结算未合支重叠**：
  - truncate：未合的原支 `fix/tool-result-truncate-16k-20261224`（`7080ce50`，本 r2 取代）；已合的 `fix/tool-result-truncate-dedup-r2-20261223`（`5a719535`）、`fix/tunnel-tool-truncate-r2-20261223`（`24ea0032`）、r20 session-git r3 均改过同域，已 rebase 解过。
  - fd：`fix/bridge-push-fd-leak-20261223`（`32fd7ba1`）、`fix/bridge-push-fd-conflict-r2-20261224`（`c4f933fd`）、`fix/merge-fd-r3-20261223`（`9c1b8307`）；本支以 r2 完整解为基收编 8371。
- **schema/表登记**：无 DB schema、无表、无迁移。新增的是 artifact 磁盘索引 JSON schema v1（`version/artifact_id/sha256/session_id/tool/tool_class/mime/total_bytes/created_at/ttl_seconds`），登记在 `docs/tool-result-truncate-16k-20261224.md` 与 `toolartifact.go` 文件头。

## 7. 全流程（资源清单 + 生命周期）

| 资源 | 建立 | 生命周期/释放 |
|---|---|---|
| 共享对象库 `/work/bridge/.git` | 既有 | 本 lane 只增对象/ref；不删 |
| 合并 worktree `/work/bridge-merge-r22-20261224` | `git worktree add -b merge/bridge-batch-r22-20261224 origin/beta` | 保留作证据；不触碰主工作树 |
| partial clone 对象（tree:0） | 按需 lazy fetch | 随合并检出；无全量 fetch |
| 冒烟 HTTP 服务（127.0.0.1:18081） | 临时 `python3 /tmp/r22_smoke_server.py` | 冒烟后 kill；日志 `/tmp/r22_smoke_server.log` 保留 |
| 冒烟工作区/远端根 | `/tmp/smoke-fdleak-ws-r22`、`/tmp/r22-smoke-fsroot` | 临时目录，保留作证据，可随时删除 |
| spool fd / flock | `PushDirStream` / `acquireSyncLock` | `defer Close`/`release`；冒烟结束 `deleted_fds=0` |
| Go build/test cache | 每次构建 | 自动复用/重建 |
| 远端 `refs/heads/beta` | 本 lane 推两次（merge、结算） | 长期保留 |
| 源支 refs | 本 lane 删除尝试 | 已实际删除，见第 4 节 |
| 本地分支/worktree 引用 | 合并完成后保留 | 可按需 `git worktree remove` |

不适用：无 DB/表、无新凭据、无部署单元、无后台常驻任务。

## 8. 发车三数

实测时间约 `2026-12-23T21:14Z`（对现 main `511fe76`）。

| 数 | 值 | 来源 / 说明 |
|---|---|---|
| ahead | 起点 `6`；合后 `25` | `git rev-list --left-right --count origin/main...<head>`（right 列） |
| behind | 起点 `1`；合后 `1` | 同上（left 列）；main 的 `511fe76` 部署提交不在 beta |
| 最老未提年龄 | 起点 `22f8aad4`（2026-12-23 14:59:33Z，约 6h15m）；合后 `83efcb42`（12:59:54Z，约 8h14m） | `git log --reverse --format='%H %ci' origin/main..<head> \| head -1` |
| P1 年龄 | **FAIL / UNKNOWN** | 缺口点名：本 executor 无 taskboard / lane queue priority 数据源，`lane_notify` 不可执行，仓库与 git 历史不含 P1 标记；现有 `internal/lanequeue` 只是代码，没有可读的线上优先级队列。 |

## 9. 新问题

- 无阻塞/里程碑级新问题。
- 观察（非阻塞）：源支删除实际成功（rc=0），与任务预期的 403 不同；keeper 可确认 ref_allow 策略。
- 观察（非阻塞）：`lane_notify` 入口不存在，无法即时通知；在此结算记录。
- 承接支内已记录的 2 条低优先级观察：truncate `MaxBytes` 无下限校验；`cmd/acp-remote` 既有 flake（本 lane 未复跑该包全量）。

## 10. 逐项判定

| 项 | 判定 |
|---|---|
| Gate0 / 仓绑定 | PASS |
| 支1 头 / 独有>0 / 祖先 / 冒烟节 / 登记面 / 新问题 | PASS |
| 支2 头 / 独有>0 / 祖先 / 冒烟节 / 登记面 / 新问题 | PASS |
| 冲突语义（无冲突，无需解禁/丢弃） | PASS |
| 合后整树 build / vet | PASS |
| truncate 关键路径冒烟 | PASS（205048 -> 16663，rc0） |
| fd 关键路径冒烟 + 真 HTTP 接口 | PASS（deleted_fds=0，rc0） |
| 源支删除 | PASS（实际成功，非 403，如实列） |
| beta 推送（不推 main） | PASS（`391130ef`） |
| 登记面清单 / 全流程节 / 新问题节 | PASS |
| 发车三数 ahead/behind / 最老未提 | PASS |
| 发车三数 P1 年龄 | **FAIL（缺口已点名，见第 8 节）** |

merge 头为 `391130ef`。本报告提交后再推一次 beta；最终 beta 头以
`git ls-remote origin refs/heads/beta` 为准（lane done 事件）。

## 11. 认领单 / 部署后 canary

- 本 lane 只合 beta，不部署；`truncate 默认 16KiB cap` 与 `fd 根治` 随部署生效。
- 认领单状态：**PENDING（待部署）**。部署后 canary 必须同时验：
  1. 真行截断：真实工具结果 `before > 16KiB`，输出信封 `retained_bytes <= cap`，artifact 可按 id 取回并与全文一致；
  2. `deleted_fd = 0`：push 压包/取消路径结束后 `/proc/self/fd` 无 `bridge-push-* (deleted)`。
- 本 lane 树内已复跑对应关键路径（见第 3 节：205048 -> 16663、`deleted_fds=0`），但生产部署后的 canary 不在本 lane，尚无数据，不预判。
