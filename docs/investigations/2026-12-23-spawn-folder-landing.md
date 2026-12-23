# spawn 落点 folder 差异核查

- 任务目录：`docs/spawn-folder-landing-20261223`
- marker：`SPAWN-FOLDER-LANDING-20261223-DONE`
- 性质：**只读调查，docs-only，无代码改动**
- 调查日期：2026-12-23
- 交付分支：`feat/spawn-folder-landing-20261223`

## 0. Gate0 结算

| 项 | 实测 | 判定 |
|---|---|---|
| `hostname` | `09a68f0adb5b`（12 位 hex，租约正常形态） | 不是 `hcss-ecs-47d5`，不 BLOCKED |
| `/work` | 存在；起始 `pwd` = `/work/bridge` | 不 BLOCKED |
| 控制面 | `workspace_info`：`control_host=hcss-ecs-47d5`，path map `/home/collin → /work` | 正常 |

调查中途会话发生迁移；续跑执行端 `hostname=62588b9c1c8d`，`/work` 仍存在。Gate0 在任务开始时已完成并 PASS，不因迁移重做。

## 1. 结论摘要

1. **`folder_id` 不是落点键。** 派发请求只携带 `working_dir`；`folder_id` 由 `working_dir` 经静态白名单反推，之后只用于 codeg prompt 和台账记录。真正决定会话工作区、checkout 门和仓库绑定的是 `working_dir`（最终表现为 codeg `session/new` 的 cwd）。
2. **backend 候选集不按 folder 过滤。** `preflight.Options`、`internal/preflight`、`internal/router` 中没有 folder/workdir 字段；候选由后端健康、agent 能力、内存/槽位和路由策略决定。checkout 门在选中候选之后才执行。
3. **`/work/<project>` checkout 在各池并不齐。** 实测 `/work/bridge` 在 bridge 执行端、colab 池、temp-mirror 均存在；`/work/newapi`、`/work/colab-lab` 在 colab/kaggle 的已观测实例上不存在，在 temp-mirror 上存在但缺对应 capability token。
4. **二值结论：newapi / colab-lab 任务当前不能安全派发；bridge 任务可以。** 没有观测到任何一个候选同时满足“目标 checkout 存在 + 对应 capability 可用”。同形重派只会重复同一条失败链，不建议。
5. **spawn P0 未解除。** 本次只是调查，没有部署根治，也没有连续 20 次零 cancelled 的证据。

## 2. 方法与证据边界

- 代码：在会话专属的 `/tmp` 隔离浅克隆中只读检查（`origin=https://github.com/stickland1101/bridge.git`，`pushurl=broker`）。
- 运行态：只读控制面 state/config 文件；`dispatch-decision.log` 因含非 UTF-8 字节，文本 grep 无匹配，改用 `workspace_read` 按 byte offset 分段读取。报告只摘录脱敏后的关键行。
- 大文件只按区间读取，没有整仓 fetch，没有全量读取。
- **无法验证的 id 级归因：** `8386/8387/8396/8397` 未在可读的 bridge 日志中找到，codeg 会话数据库不在本工作区。它们各自当时真实的 folder/workdir 配对标为 **UNKNOWN**，不当作 PASS。

## 3. 假设表与 probe 结果

判定：`CONFIRMED` / `REFUTED` / `MIXED` / `NOT ACTIVE` / `UNKNOWN`。

| # | 假设 | Probe | 结果 | 判定 |
|---|---|---|---|---|
| H1 | `folder_id` 决定落点 | `rg -n "FolderID|folderID" internal/laneqsink`；读 `sink.go:338,602`、`codeg.go:226` | `folder_id` 只出现在台账和 `acp_prompt` 参数；`acp_connect` 只收 `workingDir` | **REFUTED** |
| H2 | `working_dir` 决定 project lock 和 folder | 读 `internal/laneqsink/lock.go:22-44` | 静态白名单映射；未知路径直接拒绝，不猜测 | **CONFIRMED** |
| H3 | checkout 门按 `folder_id` 选路径 | 读 `cmd/acp-remote/main.go:4381` `checkoutGateTargets` | 门使用 codeg session cwd，经 path map 反推远端路径；folder 不参与 | **REFUTED** |
| H4 | backend 候选集按 folder/workdir 过滤 | `rg -n "folder|Folder|workdir|Workdir|WorkingDir|project|Project" internal/preflight internal/router --glob '!*_test.go'` | 无匹配；`preflight.Options` 无此字段；`RejectTarget` 只在 `migrate.go` 使用 | **REFUTED** |
| H5 | 各池都有 `/work/<project>` checkout | 执行端 `ls`/`git rev-parse`；dispatch 日志中的 checkout 探测 | bridge/okx 有；colab-lab/newapi 在多个池缺失；详见 3.3 | **MIXED** |
| H6 | 缺失 checkout 会从控制面自动修复 | 读 `main.go:537-545`；日志 `checkout-repair reason=remote-spelled-non-authoritative` | `/work/...` 拼写被视为非权威，修复重推被明确跳过 | **CONFIRMED** |
| H7 | 每个 project 的 lease capability 都存在 | 只读列 `cred-broker/` | 只有 `lease.token`、`lease-okx.token`；`lease-colab-lab.token`、`lease-newapi.token` 只有 watch.lock，token 不存在 | **CONFIRMED（缺失）** |
| H8 | warm pool 会把 `/work/bridge` 槽位发给 colab 任务 | 读 `warm_pool.go:104-109,407`；`rg WarmPool cmd/acp-remote` | `WarmTask` 无 workdir，Acquire 不匹配路径；但 acp-remote 从未赋值 `WarmPool`（nil=不启用） | **NOT ACTIVE**（潜在问题，非本次原因） |
| H9 | `8386/8387/8396/8397` 的 folder 与 workdir 配对 | 查 bridge 日志/台账；codeg DB 不可读 | 无 id 级记录 | **UNKNOWN** |

## 4. folder_id → workdir / checkout 门到底怎么走

### 4.1 派发入口

`internal/laneqsink/sink.go` 的 `dispatchPayload` 只有：

```
ticket_id, dispatch_id, claim_token, agent_type, working_dir, prompt_ref, prompt, model
```

没有 `folder_id`。`validateDispatch` 随后：

```
project, folderID := MapWorkdir(p.WorkingDir)   // sink.go:338
v.folderID = folderID                            // sink.go:343
```

`MapWorkdir` 的完整映射（`lock.go:22-28`）：

| working_dir | project | folder_id |
|---|---|---|
| `/work/bridge` | bridge | 74 |
| `/work/colab-lab` | colab-lab | 91 |
| `/work/okx` | okx | 62 |
| `/work/newapi` | newapi | 30 |
| `/work/one-agent` | one-agent | 31 |
| `/work/management` | management | 153 |

未知路径返回 `unknown working_dir`，不会落到默认 folder。

### 4.2 folder_id 的实际用途

- 写台账：`Record.FolderID`。
- 调 codeg：`acp_prompt {connectionId, folderId, blocks}`（`codeg.go:226-231`）。
- **不参与** `acp_connect`。连接只传 `agentType` 和 `workingDir`（`codeg.go:194-200`）。
- **不参与** backend 选择、checkout 探测、仓库绑定。

### 4.3 checkout 门的真实键

`checkoutGateTargets`（`main.go:4381`）优先取 codeg `session/new`（或 load）声明的 session cwd；进程 `-cwd` 常是 `/tmp` 占位符，不能用于探测。随后 `resolveWorkspaceSyncSource`（`main.go:502`）做 path map：

- 若 cwd 是执行端拼写 `/work/<project>`：反推 `local=/home/collin/<project>`、`remote=/work/<project>`，并标记 `DeclaredRemote=true`。
- checkout 门按 `(backend instance, remote repo path)` 探测目录是否存在、是否 git、HEAD 是否有效、origin 是否可达。
- 缺失时 `repairCheckout` 想从 local 重推；但 `workspaceSyncSourceSkipReason`（`main.go:537-545`）对 `DeclaredRemote` 返回 `remote-spelled-non-authoritative`，于是**跳过修复**，直接隔离并换端。

结论：**folder_id 只是 workdir 的派生标签；checkout 门看的是 workdir 对应的远端路径。**

## 5. backend 候选集是否按 folder 过滤

**不按。**

证据：

- `internal/preflight/preflight.go:38-78` 的 `Options` 字段是 `Want/NeedSession/Agent/EstMB/Lane/RemoteOnly/AdapterPath/Routing/ExecutorsDir/PinLease/PinMode/PinAffinity/RejectTarget/ObserveTarget/Now`，没有 folder、project、workdir。
- `cmd/acp-remote/main.go:5014` 的 `remoteTargets` 只从 router/preflight 策略生成候选；没有读取 folder 的路径。
- `RejectTarget` 只在 `cmd/acp-remote/migrate.go:767` 使用；普通 spawn 不使用它按项目排除候选。
- 因此 folder30/91 的任务可以与 folder74 的任务落在同一个 backend 上；差别来自该 backend 上目标 checkout/capability 是否存在，而不是候选过滤。

## 6. `/work/<project>` checkout 在各池的存在性

说明：`YES` 表示目录存在且结构上是有效 checkout（目录、`.git`、HEAD、origin 至少能过结构探测；origin 凭据不可达时日志为 `allow_unknown`，origin 可达性仍是 UNKNOWN）。`NO` 表示探测明确返回“工作区目录不存在”。没有实测证据一律 `UNKNOWN`。

| 池 | bridge | newapi | colab-lab | okx | one-agent | management |
|---|---|---|---|---|---|---|
| bridge 执行端（本机 `/work`） | YES | NO | NO | YES | NO | NO |
| colab 池（colab-a..i 中已观测者） | YES | NO（colab-h/colab-f） | NO（colab/colab-g） | YES | UNKNOWN | UNKNOWN |
| kaggle 池（已观测者） | UNKNOWN | UNKNOWN | NO（kaggle-balsercamps-3/4） | UNKNOWN | UNKNOWN | UNKNOWN |
| temp-mirror | YES | YES（checkout） | YES（checkout） | UNKNOWN | UNKNOWN | UNKNOWN |
| unicom-win | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |
| 控制面 `~`（同步源，非落点池） | YES | YES | YES | YES | YES | NO |

本机 `/work` 直接 probe（调查时点；HEAD 会漂移）：

```
bridge dir=yes head=02af4fc3
colab-lab dir=no
newapi dir=no
okx dir=yes head=8a00167
one-agent dir=no
management dir=no
```

控制面 `~` 列表：`.config, .local, bridge, colab-lab, newapi, okx, one-agent`（无 `management`）。

capability 侧（只读列目录，不读内容）：

```
lease.token
lease-okx.token
lease-colab-lab.token.watch.lock   # lease-colab-lab.token 不存在
lease-newapi.token.watch.lock      # lease-newapi.token 不存在
lane-okx.env
lane-colab-lab.env.watch.lock      # lane-colab-lab.env 不存在
lane-newapi.env.watch.lock         # lane-newapi.env 不存在
```

因此 temp-mirror 上 newapi/colab-lab 的失败不是 checkout 缺失，而是 **capability token 缺失**；colab/kaggle 上则主要是 **checkout 缺失**。两类失败互补，覆盖了大部分候选。

## 7. 事故重建（脱敏日志摘录）

同一时间窗内的对照：folder74 成功，folder91 失败。

```
12:34:35Z trace=848f0f12 stage=checkout outcome=allow_unknown backend=colab path=/work/bridge reason=origin 不可达（缺凭据）...
12:34:37Z trace=848f0f12 stage=capability outcome=ok backend=colab lease=<redacted>
12:35:48Z trace=3ef945f5 stage=spawn outcome=select backend=colab ...
12:36:25Z trace=3ef945f5 stage=checkout outcome=not_ready backend=kaggle-balsercamps-3 path=/work/colab-lab reason=工作区目录不存在
12:36:29Z trace=3ef945f5 stage=checkout outcome=not_ready backend=kaggle-balsercamps-4 path=/work/colab-lab reason=工作区目录不存在
12:36:29Z trace=3ef945f5 stage=sync outcome=skip stage=checkout-repair reason=remote-spelled-non-authoritative raw=/work/colab-lab local=/home/collin/colab-lab remote=/work/colab-lab declared_remote=true
12:36:29Z trace=3ef945f5 stage=checkout outcome=quarantine backend=kaggle-balsercamps-4 path=/work/colab-lab reason=工作区目录不存在
12:36:32Z trace=3ef945f5 stage=checkout outcome=next backend=colab ... next=unicom-win err=checkout 未就绪，租约已隔离: 工作区目录不存在
12:36:37Z trace=3ef945f5 stage=capability outcome=fatal backend=temp-mirror err=... lease-colab-lab.token: no such file or directory
```

后续同一 folder91 任务继续换端，最终：

```
12:39:15Z trace=eb9cf381 stage=checkout outcome=queue backend=colab-g ... 工作区目录不存在
12:39:22Z trace=eb9cf381 stage=checkout outcome=allow_unknown backend=temp-mirror path=/work/colab-lab ...
12:39:23Z trace=eb9cf381 stage=capability outcome=refuse backend=temp-mirror err=... lease-colab-lab.token: no such file or directory
12:49:10Z trace=eb9cf381 stage=checkout outcome=fail error_code=dispatch_queue_exhausted ... reason=transient_retry_budget_exhausted err=checkout 未就绪，租约已隔离: 工作区目录不存在
```

folder30/newapi 同型：

```
12:13:56Z trace=1e780c4c stage=capability outcome=next backend=temp-mirror err=... lease-newapi.token: no such file or directory
12:13:58Z trace=1e780c4c stage=checkout outcome=not_ready backend=colab-h path=/work/newapi reason=工作区目录不存在
12:14:01Z trace=1e780c4c stage=checkout outcome=not_ready backend=colab-f path=/work/newapi reason=工作区目录不存在
12:14:21Z trace=1e780c4c stage=capability outcome=fatal backend=temp-mirror err=... lease-newapi.token: no such file or directory
```

解释：checkout 失败不是立即 fatal，而是 quarantine → failover → backoff；当所有候选都在“checkout 缺失”或“capability 缺失”上失败时，重试预算耗尽，最终 cancelled 且没有 external_id（NOEXT）。这与背景里的 NOEXT 形态一致。具体 `8386/8387/8396/8397` 与上述 trace 的一一对应关系 **UNKNOWN**（缺 codeg DB/id 映射）。

## 8. Successor 派发配方（二值结论）

前提：clone 形态统一为 `origin=github.com/<repo>（fetch 直连）` + `pushurl=broker（code.stickland.top/.../<repo>.git）`；broker 不能作为 fetch 源。

| 任务 | folder | workdir | 期望 clone 形态 | 二值结论 | 证据 |
|---|---|---|---|---|---|
| bridge | 74 | `/work/bridge` | origin bridge，push broker | **CAN dispatch** | 12:34:35 checkout allow_unknown → 12:34:37 capability ok；另有多次 external 成功形态 |
| newapi | 30 | `/work/newapi` | origin newapi，push broker | **CANNOT dispatch safely** | colab-h/f checkout 不存在；temp-mirror checkout 存在但 `lease-newapi.token` 不存在；未观测到两者同时满足的候选 |
| colab-lab | 91 | `/work/colab-lab` | origin colab-lab，push broker | **CANNOT dispatch safely** | colab/kaggle/colab-g checkout 不存在；temp-mirror checkout 存在但 `lease-colab-lab.token` 不存在；未观测到两者同时满足的候选 |

`CANNOT` 的含义是“当前状态下不能保证安全落点”，不是“永远不能”。在补齐第 9 节的前置条件并重新探测之前，**不建议同形重派**：它会重复同一条 checkout/capability 失败链，只会增加 cancelled 计数。

## 9. 下一步修复项（提案，交 PLAN 由 keeper 落笔）

1. **候选前置过滤**：在 preflight/target 选择阶段把“目标 workdir 的 checkout 可用”作为候选谓词（或显式 `RejectTarget`），不要等选中后再隔离换端。
2. **checkout 供给**：为可能承接某 project 的后端池 provision `/work/<project>`；或对 remote-spelled 的 checkout-repair 路径，在 manifest/hash 校验下允许从控制面 `~/<project>` 做一次权威同步。当前 `remote-spelled-non-authoritative` 会直接跳过修复。
3. **capability 前置**：派发前确保 `lease-<project>.token` 与 `lane-<project>.env` 存在；缺失时在准入阶段 fail fast，不要落到 temp-mirror 再 fatal。
4. **warm pool 路径匹配（潜在）**：若将来启用 `WarmPool`，`WarmTask`/`Acquire` 应携带并匹配任务的目标 checkout 路径；当前 `WarmPool` 在 acp-remote 中未启用，不是本次原因。
5. **可观测性**：`dispatch-decision` 行增加 `project`/`folder`/`workdir` 字段；当前只有 trace，无法把 codeg 会话 id 与 trace 对齐。
6. **P0 门禁**：在上述根治部署并连续 20 次零 cancelled 之前，保持 spawn P0 不解除。

## 10. 登记面

- 代码改动：**无**。
- 配置/密钥/数据库改动：**无**。
- 新增文件：仅本报告 `docs/investigations/2026-12-23-spawn-folder-landing.md`。
- 分支：`feat/spawn-folder-landing-20261223`。

## 11. 冒烟

纯调查，无冒烟测试。docs-only 变更只做文本检查（提交前 `git diff --check`，rc=0）。

## 12. 新问题

1. checkout 门与 backend 候选选择解耦：候选可以在目标 checkout 缺失时被选中，靠隔离/换端烧重试预算。
2. `/work/...` remote-spelled 路径的 checkout 缺失无法自愈（修复重推被 `remote-spelled-non-authoritative` 跳过）。
3. `lease-colab-lab.token`、`lease-newapi.token` 及其 lane env 缺失，temp-mirror 路由此路不通。
4. `WarmPool.Acquire` 不匹配任务 workdir（潜在；当前未启用）。
5. `dispatch-decision` 缺 folder/project/workdir，事故 id 无法与 trace 对齐。

---

`SPAWN-FOLDER-LANDING-20261223-DONE`
