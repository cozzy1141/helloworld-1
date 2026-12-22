# 流水线接线收尾（systemd 安装器 / PIPELINE_ENABLED / promote 受信端点 / 部署脚本入仓）

- Lane: `fix/pipeline-wiring-20261222`
- Marker: `PIPELINE-WIRING-20261222`
- Repo: `stickland1101/bridge`
- Baseline / `origin/main`: `af26006a53dcc0b2cd74ab1ff2c472c0f399f224`（PR#55，冻结基线）
- Checkpoint commit: `f0f588e0e2bf8df16849ea73db191857e5ea1100`（已推 `origin/fix/pipeline-wiring-20261222`）
- 本报告 + trains 只读加固为最终提交，分支头以结算 `git ls-remote origin refs/heads/fix/pipeline-wiring-20261222` 自证为准
- 未合 beta、未推 main、未在控制面安装/启用 systemd unit、未真实切换 promote/delete-merged、未真实 promote

## Gate0

| 检查 | 结果 | 证据 |
|---|---|---|
| 非控制面主机 `hcss-ecs-47d5` | PASS | `hostname` = `20efa752682d` |
| `/work/bridge` 存在且为租约环境 | PASS | `/work/bridge` 存在；`/work` 下为租约 worktree 环境；未编辑 `/work/bridge` |
| 隔离 worktree 唯一后缀 | PASS | `/work/bridge-pipeline-wiring-20261222`，分支 `fix/pipeline-wiring-20261222`，基于 `af26006` |
| 会话专属 `/tmp` 子目录 | PASS | `/tmp/lane-pipeline-wiring-20261222/{logs,bin,smoke}` |
| 磁盘预检 ≥20G | PASS | `df /`: `overlay 108G 1.9G 106G 2%`；`df /work`: 同挂载 105G+ 可用 |
| 30 分钟内 checkpoint push | PASS | `git ls-remote origin refs/heads/fix/pipeline-wiring-20261222` = `f0f588e0e2bf8df16849ea73db191857e5ea1100` |

## 四项任务交付

### 1. systemd user agent 安装脚本/单元/真接线/逃生与回滚

- 基线 `af26006` 已有 `deploy/systemd/bridge-deploy-agent.service`、`deploy/systemd/deploy-agent.env.example`、`deploy/test_deploy_agent_wiring.py`、`deploy/docker/smoke-test-deploy-agent.sh`、Makefile target；本 lane 不重复造，补其缺口：
  - 新增 `deploy/systemd/install-deploy-agent.sh`：幂等安装器。
    - 已安装且内容一致、env 权限合法：静默 `rc=0`；
    - 缺失：原子写入 unit（0644，`# Managed by deploy/systemd/install-deploy-agent.sh`，`render_unit()` 将 `%h/bridge` 替换为真实 repo 路径）+ 从 example 生成 0600 `deploy-agent.env`，可选 `daemon-reload/enable/start`；
    - unit/env 已存在但内容冲突、非普通文件、权限非 `600/400`：`rc=3` 报错且**绝不覆盖**；
    - 支持 `--install/--status`（0 已装 / 1 缺失 / 3 冲突）、`--check`、`--dry-run`、`--uninstall`（外部 unit 拒绝，`rc=3`）、`--purge-env`、`--no-systemctl`、`--repo-dir/--unit-dir/--env-dir`。
  - 新增 `docs/deploy-agent-install.md`：安装、回滚、逃生开关 `BRIDGE_DEPLOY_AGENT_ESCAPE_HATCH`、`PIPELINE_ENABLED=0` kill-switch、部署期执行说明。
  - 真接线入口保持 unit 的 `ExecStart=/usr/bin/python3 <repo>/deploy/deploy_agent.py serve`（轮询 `bridge.db`、认领 `DEPLOY_READY`，不是子命令自测）；生产默认 `PIPELINE_ENABLED=0`、`BRIDGE_DEPLOY_AGENT_AUTO_CLAIM=0`。
  - 本 lane **未在控制面或其他宿主 systemd 安装/启用 unit**；仅交付可安装制品与冷启动冒烟证据。
- 新增测试 `deploy/test_install_deploy_agent.py`（4 tests）：真 `serve` 入口、冷启动安装/静默重跑/status、损坏/冲突不覆盖、不安全 env 权限冲突 `rc=3`。

### 2. `PIPELINE_ENABLED` 接线与登记

- 消费路径实测（`deploy/deploy_agent.py:318-333`）：`pipeline_enabled()` 与 `auto_claim_enabled()` 实际由 `serve` tick 调用；`PIPELINE_ENABLED=0/false/no/off` 阻止自动认领（即使 `BRIDGE_DEPLOY_AGENT_AUTO_CLAIM=1`），unset 时 `pipeline_enabled=true` 但 `auto_claim=false`，真值 `1/true/yes/on` 或 `BRIDGE_DEPLOY_AGENT_AUTO_CLAIM=1` 才自动认领；手工触发保留。
- 新增 `deploy/test_pipeline_enabled_wiring.py`（4 tests）：用真 CLI `deploy_agent.py serve --once` + 真 SQLite 做 on/off 双态行为差异；测试自建临时 `control.env`（新鲜 `BRIDGE_CRED_EXPIRES`/`BRIDGE_CRED_MAX_EXPIRES`），不依赖缺失的 `deploy/docker/control.env`。
- `docs/lifecycle-registry.md` 新增 `## Deploy agent / pipeline env registry (registered 2026-12-22)`：23 个 env 逐项登记 name/default/consumer file:line，含 `PIPELINE_ENABLED`、`BRIDGE_DEPLOY_AGENT_AUTO_CLAIM`、`BRIDGE_DEPLOY_AGENT_ESCAPE_HATCH`、`BRIDGE_DB`、`BRIDGE_STATE_DIR`、`BRIDGE_CONTROL_ENV_FILE`、`BRIDGE_CONTROL_IMAGE`、`BRIDGE_VERSION`、`BRIDGE_DOCKER`、`BRIDGE_CRED_*`、`BRIDGE_OWNER_*`、`BRIDGE_RECONCILER_*`、`BRIDGE_LANE_*`、`CODEG_TOKEN` 等；无未登记消费 env。
- 新增 kill-switch 行 `deploy-agent-escape-hatch`（含 `每月演练`、Owner、Expires、file:line、回滚说明）；逃生开关已由真实测试路径验证（`test_escape_hatch_bypasses_gate_with_audit`，`report.escape_hatch.used=true` 且 `meta.escape_hatch_used=["forced gate"]`）。

### 3. promote / delete-merged 受信端点真切换准备（仅准备，不切换）

- 新增 `internal/credbroker/trainresolve.go`：`TrainLookup`/`DefaultTrainLookup(getenv)` 从 `BRIDGE_DB` 的 `trains` 表解析 `train_id`，**严格只读**：先 `os.Stat` fail-closed（错误含 `trains`），DSN `file:<path>?mode=ro`，绝不创建/写 `bridge.db`；新增 `trainresolve_test.go` 证明缺失 DB 不创建、已有 DB 字节前后不变。
- 新增 `internal/credbroker/promote.go`：
  - `EnvPromote="BRIDGE_CRED_PROMOTE"` 默认 OFF；仅 `1/true/yes/on` 启用 verify-only 端点；`promotePath="/v1/promote"`，仅注册在 admin unix socket `AdminHandler()`，数据面不暴露；不签发/接受能力令牌，不 push。
  - 只接受 `train_id`（多余字段 `bad-request`）；自验 train 状态必须 `GREEN`、repo/branch 在白名单 `{"stickland1101/bridge":"git/github"}`、train head 在 live beta 中且 `main` 是 `beta` 祖先（`merge-base --is-ancestor`，失败闭锁为 `promote-denied`/`UNKNOWN`）。
  - 成功响应 `action=prepare-only-no-push`、`mode=prepare-only`；审计 `use.promote` actor=admin。
- `internal/credbroker/delete_merged.go`：接入 `trains TrainLookup`（默认 `DefaultTrainLookup(os.Getenv)`）；auto 模式只收 `train_id`，从 `trains` 自验 `GREEN` 后填入 repo/branch/expected_head 再走原有全部 ref/head/ancestry 门；trains/DB 不可用或非 GREEN 一律 fail-closed `delete-denied`；manual 逃生仅 admin socket 且仍需过全部门。
- `internal/credbroker/server.go`：`Promote *Promote` 字段 + `newPromote(audit, entries, s.Git)` + admin 路由。
- 新增 `internal/credbroker/promote_test.go`（5 tests，fixture 红→绿）：
  - 非 GREEN 拒绝（`train-not-green`）→ GREEN 允许；
  - 非 FF 拒绝（`train-not-fast-forward`）→ backmerge 后 FF 允许；
  - 白名单外拒绝（`promote-denied`）→ 白名单内允许；
  - 默认 OFF + 仅 `train_id` 契约；
  - admin-only、数据面无路由、无 secret 泄漏。
  - 既有 delete-merged fixture 全过（auto 无 trains fail-closed、非绿色/非祖先/head 变化拒绝、成功幂等审计与开关关闭）。

#### main/beta FF 前置（backmerge）可执行步骤与判定

当前远端事实（`git ls-remote`，2026-12-22）：`origin/main=af26006a...`，`origin/beta=33067f60...`。`af26006` 的父提交为 `d45605a` 与 `33067f60`（`git cat-file -p af26006`），即 beta 是 main 的祖先、main 领先 1 个 PR#55 merge commit；本 worktree 的共享 `.git/shallow` 以 `af26006` 为浅边界，直接 `git merge-base --is-ancestor` 会受浅边界影响（rc=1 不可作为真实结论），判定以完整历史/父提交对象为准。**当前 beta 不包含 main 的 merge commit，beta→main FF 不成立，必须先把 main 对齐回 beta（backmerge / FF beta 到 main）再改 beta。**

判定命令（keeper/主会话在非浅层或先 `git fetch --unshallow` 后执行）：

```bash
git fetch origin main beta
git merge-base --is-ancestor origin/main origin/beta; echo "main_in_beta_rc=$?"
# rc=0：beta 已包含 main，FF 前提满足；rc=1：需要 backmerge
```

可执行 backmerge 步骤（仅 keeper/主会话执行，本 lane 不执行）：

```bash
git worktree add /tmp/backmerge-beta-20261222 -b tmp/backmerge-beta-20261222 origin/beta
cd /tmp/backmerge-beta-20261222
git fetch origin main beta
git merge --ff-only origin/main   # 当前 main 仅多 PR#55 merge，beta 为其父，可 FF 对齐；若失败且 rc!=0 则 git merge --no-ff origin/main 解冲突
go build ./... && go vet ./...
git push origin HEAD:refs/heads/beta   # 仅 keeper/主会话；本 lane 绝不执行
# 复验（非浅层）：
git fetch origin main beta && git merge-base --is-ancestor origin/main origin/beta && echo FF_PREREQ_OK
```

真实 promote 切换判定（本 lane 不做）：必须同时满足 ① 两次人工真实 shift 通过浏览器 PR 路径均 PASS；② 坏镜像回滚演练 PASS；③ 上述 FF 前提 `FF_PREREQ_OK`；④ 明确 sunset/退出记录。任一不满足，保持 `BRIDGE_CRED_PROMOTE` OFF。

### 4. 部署脚本正式入仓

- 新增 `deploy/deploy-bridge.py`（正式脚本，替代易失 `/tmp/deploy-bridge-*.py`；本租约读不到控制面 `/tmp/deploy-bridge-2fc3e39.py`，内容为按基线仓库 deploy 代码重建，脚本头与 plan JSON 均声明 `reconstructed:true` / `source_difference: UNKNOWN: control-plane /tmp/deploy-bridge-*.py not readable in lease; rebuilt from repo deploy code`）。
- 参数化：`--target-sha/--sha`、`--image-tag`（默认 `sha-<sha[:7]>`）、`--image-repo`、`--repo-root`、`--spec`、`--compose`、`--env-file`、`--rollback-point`、`--rollback-from`、`--allowed-spec-counts`（默认 `"10,11"`）、`--include-profile`（`laneq` → 11 desired）、`--existing-containers`、`--dry-run/--self-check`、`--json`。
- 消除旧脚本 `specs != 10 → rc4` 陷阱：spec 13 services / default_order 10；默认 desired=10，`--include-profile laneq` desired=11；允许 10/11；其他数量 `/ Validate` 返回 `rc=2` 且 stderr 含 `outside tolerance [10, 11]`；脚本无任何 `return 4` 路径（测试断言）。
- owner create-missing：`reconciler-owner` 强制在 desired 列表；缺失时 plan 标 `owner.create_missing=true` / `action=create-if-missing`、列入 `create_missing_containers`，执行时按 order 通过 `docker compose ... up -d --no-deps reconciler-owner` 自动创建；已存在时 `keep-existing`。
- 回滚点：执行前原子写 `--rollback-point`（默认 `~/.local/state/bridge/deploy-rollback-point.json`），从 env 文件解析 `BRIDGE_CONTROL_IMAGE=` 得 `previous_image_ref`；`--rollback-from` 加载保存点按逆序服务恢复；dry-run 不写回滚点、不调用 docker。
- 真执行顺序：git 校验 target SHA 存在 → 写回滚点 → docker build（`--target control --build-arg VERSION=<tag>`）→ 按 order 逐服务 `docker compose up -d --no-deps`；任一步失败 `rc=1` 且提示 `nothing was switched`/回滚点，不假成功。
- 新增 `deploy/test_deploy_bridge_script.py`（6 tests）：真仓库 dry-run owner create-missing/self-check、10/11 容忍与 9 拒绝且非 rc4、laneq 第 11 服务、回滚点参数 roundtrip、非法 SHA 前置失败 rc2、无 rc4 路径。

## 登记清单对照（新规则）

| 项目 | 结论 | 证据 |
|---|---|---|
| registry/env | PASS | 23 env 全登记 name/default/consumer(file:line)；`scripts/validate-lifecycle-registry.py`：`GREEN registry=docs/lifecycle-registry.md rows=104 cap=42 dead-code=7 dual-write=13 kill-switch=20 shadow=14 workaround=8`（基线 af26006：`rows=102 cap=42 dead-code=7 dual-write=13 kill-switch=18 shadow=14 workaround=8`；delta = +2 kill-switch 行，新增 env 表 23 行不改变行类型计数） |
| Dual-write | PASS | 本 lane 不写 `changes/trains/train_changes/pipeline_events`；broker 只读 `trains`（`mode=ro`+`os.Stat` fail-closed，测试证明不改 DB 字节）；`bridge.db` 单写者未破坏；未触碰已弃用 `lane-queue.db`、无双写 |
| Conflict surface（相对 af26006 与合批 lane） | 已对账 | 本 lane 改动 13 文件（见下）；与 origin 分支 `fix/audit-pipeline-queue-union-7764-20261222`、`fix/merge-queue-bindings-20261222`、`fix/next-train-merge-batch1-20261222`、`fix/next-train-merge-batch2-20261222`、`fix/relay-keepersnap-union-20261222`、`fix/next-train-merge-7773-beta-20261222`、`fix/audit-next-train-7714-7720-20261222`、`fix/pipeline-tables-owner-20261222`、`fix/queue-bindings-prod-rows-20261222` 逐分支 diff 文件名交集仅 `docs/lifecycle-registry.md`（各行均为追加登记，合批时 union 保留双方行）；`3b0f76c`（7781，改 `scripts/verify-schema-v12-rollback-20261221.sh`）与 `4ec2df9`（7783，改 `deploy/test_disk_retention.py`）与 13 文件无交集。所有改动以 `af26006` 为基线 |
| Schema/tables | PASS | 未新增表/迁移/schema 版本（仅读既有 `trains` 表；`changes/trains/train_changes/pipeline_events` 结构不变）；无需 anti-collision；未来如改 schema 仍须 writer+reader 同批 |
| 校验脚本 | PASS | `python3 scripts/validate-lifecycle-registry.py` rc=0（见冒烟） |

本 lane 改动文件（13，含报告）：`deploy/systemd/install-deploy-agent.sh`、`docs/deploy-agent-install.md`、`deploy/test_install_deploy_agent.py`、`deploy/test_pipeline_enabled_wiring.py`、`deploy/deploy-bridge.py`、`deploy/test_deploy_bridge_script.py`、`docs/lifecycle-registry.md`、`internal/credbroker/{trainresolve.go,trainresolve_test.go,promote.go,promote_test.go,server.go,delete_merged.go}`、`reports/pipeline-wiring-20261222.md`。

## 冒烟（模块 + 精确命令 + rc/status 原文）

日志目录：`/tmp/lane-pipeline-wiring-20261222/logs/`。所有命令在 `/work/bridge-pipeline-wiring-20261222` 执行。

### 冒烟 1：systemd 安装器冷启动 + 幂等 + 权限

```text
$ env HOME=/tmp/lane-pipeline-wiring-20261222/smoke/cold-install bash deploy/systemd/install-deploy-agent.sh --no-systemctl
# 无输出
rc=0
$ env HOME=/tmp/lane-pipeline-wiring-20261222/smoke/cold-install bash deploy/systemd/install-deploy-agent.sh --no-systemctl
# 静默重跑，无输出
rc=0
$ env HOME=/tmp/lane-pipeline-wiring-20261222/smoke/cold-install bash deploy/systemd/install-deploy-agent.sh --status --no-systemctl
installed: /tmp/lane-pipeline-wiring-20261222/smoke/cold-install/.config/systemd/user/bridge-deploy-agent.service env=/tmp/lane-pipeline-wiring-20261222/smoke/cold-install/.config/bridge/deploy-agent.env
rc=0
$ stat -c '%a %s %n' ...
644 1244 /tmp/lane-pipeline-wiring-20261222/smoke/cold-install/.config/systemd/user/bridge-deploy-agent.service
600 874  /tmp/lane-pipeline-wiring-20261222/smoke/cold-install/.config/bridge/deploy-agent.env
```

冲突/损坏不覆盖行为（4 tests OK）：`python3 deploy/test_install_deploy_agent.py -v` → `Ran 4 tests ... OK`，`rc=0`。

### 冒烟 2：PIPELINE_ENABLED 双态（真 CLI + 真 SQLite）

```text
$ python3 deploy/test_pipeline_enabled_wiring.py -v
test_auto_claim_alias_and_unset_policy ... ok
test_env_registered_in_lifecycle_registry ... ok
test_off_state_claims_nothing_and_preserves_request ... ok
test_on_state_claims_deploy_ready_through_real_cli ... ok
Ran 4 tests in 2.860s
OK
rc=0
```

双态行为原文（`two_state.log`）：

```text
=== OFF PIPELINE_ENABLED=0 (+AUTO_CLAIM=1)
rc=0
"pipeline_enabled": false
"auto_claim": false
"claimed": null
db_state_after: DEPLOY_READY

=== ON PIPELINE_ENABLED=1
rc=2
"pipeline_enabled": true
"auto_claim": true
"claimed": {"sha": "dddddddddddddddddddddddddddddddddddddddd", "state": "DEPLOY_READY", ...}
"deploy": {"error": "docker unavailable: ...", "run_id": "dep-dddddddddddd-...", "stage": "pre_switch_inspect", "status": "UNKNOWN"}
"deploy_rc": 2
db_state_after: CLAIMED
```

说明：ON 状态 rc=2 是本宿主无 docker 导致的部署阶段 UNKNOWN/hold（不自动回滚），关键证据是 `CLAIMED` 状态变化与真实 `serve --once` 认领，不是子命令自测。

### 冒烟 3：逃生开关真路径测试

```text
$ python3 deploy/test_deploy_agent.py Layer1AndRollbackTest.test_escape_hatch_bypasses_gate_with_audit -v
test_escape_hatch_bypasses_gate_with_audit ... ok
Ran 1 test in 0.491s
OK
rc=0
```

### 冒烟 4：promote / delete-merged 真 SQLite/真 git fixture（红→绿）

```text
$ go test ./internal/credbroker -run 'TestPromote|TestDeleteMerged|TestDefaultTrainLookup' -count=1 -v
--- PASS: TestDeleteMergedAutoNoTrainsFailClosed (0.09s)
--- PASS: TestDeleteMergedNonAncestorAndHeadChangedDeny (0.34s)
--- PASS: TestDeleteMergedProtectedAndUnknownDeny (0.18s)
--- PASS: TestDeleteMergedSuccessIdempotentAuditAndSwitchOff (0.86s)
--- PASS: TestDeleteMergedAdminOnlyNotOnDataPlane (0.06s)
--- PASS: TestDeleteMergedTransientBackoff (0.08s)
--- PASS: TestDeleteMergedTrustedCallerOnly (0.06s)
--- PASS: TestPromoteRejectsNonGreenThenAllowsGreen (0.32s)
--- PASS: TestPromoteRejectsNonFastForwardThenAllowsAfterBackmerge (0.74s)
--- PASS: TestPromoteRejectsOutOfWhitelistThenAllowsWhitelistedRepo (0.46s)
--- PASS: TestPromoteDefaultOffAndTrainIDOnlyContract (0.25s)
--- PASS: TestPromoteAdminOnlyNotOnDataPlaneAndNoSecretLeak (0.46s)
--- PASS: TestDefaultTrainLookupMissingDBFailsClosedWithoutCreating (0.00s)
--- PASS: TestDefaultTrainLookupReadsTrainsRowReadOnly (0.03s)
PASS
ok  github.com/stickland1101/bridge/internal/credbroker 3.932s
rc=0
```

### 冒烟 5：部署脚本 dry-run/self-check + 单测

```text
$ python3 deploy/deploy-bridge.py --target-sha af26006a53dcc0b2cd74ab1ff2c472c0f399f224 --dry-run --json
{
  "action": "deploy",
  "dry_run": true,
  "image_ref": "bridge-control:sha-af26006",
  "image_tag": "sha-af26006",
  "owner": {"action": "ensure-create-if-missing", "container_name": "bridge-reconciler-owner", "service": "reconciler-owner", ...},
  "reconstructed": true,
  "spec": {"allowed_counts": [10, 11], "default_order_count": 10, "desired_count": 10, "services_count": 13, ...},
  "source_difference": "UNKNOWN: control-plane /tmp/deploy-bridge-*.py not readable in lease; rebuilt from repo deploy code",
  ...
}
rc=0

$ python3 deploy/test_deploy_bridge_script.py -v
Ran 6 tests ... OK
rc=0
```

（无 docker 时 dry-run 的 owner `create_missing` 为 null/`ensure-create-if-missing`，符合诚实 UNKNOWN；注入 `--existing-containers` 缺失 owner 时测试证明 `owner.create_missing=true`、`create_missing_containers=["bridge-reconciler-owner"]`。）

### 冒烟 6：冷启动空目录（无配置、无 DB）

```text
$ env -i HOME=/tmp/lane-pipeline-wiring-20261222/smoke/empty-home PATH=/usr/local/bin:/usr/bin:/bin /usr/bin/python3 deploy/deploy_agent.py serve --once
{
  "status": "ERROR",
  "error": "database not found: /home/collin/.local/share/bridge/bridge.db",
  "agent_version": "0.1.0"
}
rc=1
$ find /tmp/lane-pipeline-wiring-20261222/smoke/empty-home -maxdepth 5 -type f
# 无文件；未创建 DB
rc=0

$ env HOME=/tmp/lane-pipeline-wiring-20261222/smoke/cold-install bash deploy/systemd/install-deploy-agent.sh --dry-run --no-systemctl
[dry-run] would install .../bridge-deploy-agent.service
[dry-run] would create 0600 .../deploy-agent.env from example
[dry-run] would daemon-reload/enable/start bridge-deploy-agent.service
rc=0
```

结论：空 HOME/no config/no DB 下真入口启动并 fail-closed 报缺失 DB，不静默创建 DB；安装器在空 HOME 冷启动可生成 unit+0600 env。

### 冒烟 7：真 Docker 冒烟（诚实 UNKNOWN）

```text
$ bash deploy/docker/smoke-test-deploy-agent.sh
DEPLOY-AGENT-DOCKER-SMOKE=UNKNOWN reason=docker-binary-absent docker_bin=docker
rc=2
```

本宿主无 docker 二进制：**UNKNOWN，不是 PASS**，不自动回滚。

### 冒烟 8：相关既有测试 + 静态检查 + 整树 build/vet

```text
$ python3 deploy/test_deploy_agent.py -q
Ran 19 tests in 3.251s
OK
rc=0

$ make test-deploy-agent-wiring
Ran 3 tests ... OK
rc=0

$ bash -n deploy/systemd/install-deploy-agent.sh deploy/docker/smoke-test-deploy-agent.sh
rc=0

$ python3 -m py_compile deploy/deploy-bridge.py deploy/test_deploy_bridge_script.py deploy/test_install_deploy_agent.py deploy/test_pipeline_enabled_wiring.py
rc=0

$ go build ./... && go vet ./...
rc=0

$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=104 cap=42 dead-code=7 dual-write=13 kill-switch=20 shadow=14 workaround=8
rc=0
```

整树 `go test ./...`（日志 `/tmp/lane-pipeline-wiring-20261222/logs/go_test_all.log`）：`RC=1`，仅失败 `cmd/acp-remote` 两个包内用例，均与本 lane 改动无关且已在基线 `af26006`（只读 `/work/bridge` 同 commit）复现：
- `TestEnvPairsForSessionTmpFallback`：本会话环境 `TMPDIR=/tmp/.pi/agent/sessions/tmp` 污染断言，基线同失败；
- `TestMigrationProbeTransientThenRecovers`：既有迁移时序 flaky/环境性失败。
本 lane 改动的 `internal/credbroker` 与 `deploy/*` 全部定向测试绿。

## 全流程资源清单与生命周期登记三选一

| 资源/接点 | 三选一 | 证据/理由/债到期 |
|---|---|---|
| systemd user agent unit 与安装器（`deploy/systemd/*` + `docs/deploy-agent-install.md`） | 已覆盖 | 安装器 4 tests + 冷启动 `coldstart_deterministic.log`；entry 真 `serve`；未在控制面安装 |
| `PIPELINE_ENABLED` 等 env 消费与 kill-switch | 已覆盖 | env 登记 23 行；kill-switch 行 `deploy-pipeline-enabled-off`、`deploy-agent-escape-hatch`；validator GREEN；双态真 CLI 测试；逃生开关真路径测试 |
| `BRIDGE_CRED_PROMOTE` 受信端点 | 已覆盖（prepare-only） | `promote.go` + 5 fixture tests 红→绿；kill-switch 行 `cred-promote-off` 默认 OFF；不真实切换 |
| delete-merged auto/trains 自验 | 已覆盖 | `delete_merged.go` + `trainresolve.go` 只读 DB 测试 + 既有 delete-merged 全 fixture 绿 |
| `deploy/deploy-bridge.py` 正式部署脚本 | 已覆盖（有源差债务） | dry-run rc0 + 6 tests；债：`control-plane-tmp-deploy-scripts` 行（Expires 2026-12-28）追踪与真实控制面 `/tmp` 脚本源差 UNKNOWN，待主会话/keeper 核对 |
| 真实 Docker smoke | 债 | 本宿主无 docker：`UNKNOWN` rc=2；债到期 2026-12-23，需 Docker-capable 宿主/租约补 PASS 原文 |
| 控制面/宿主实际安装启用 agent、真实执行一次手工 shift | 不适用（本 lane） | 约束禁止本 lane 在控制面安装/启用或真实切换；由主会话/keeper 按下方清单在部署期执行 |
| 真实 promote / delete-merged 切换 | 不适用（本 lane，准备态） | 约束禁止真实切换/promote；需两次人工真实 shift PASS + 坏镜像回滚演练 PASS + FF 前提 + sunset 记录后由 keeper 开启 `BRIDGE_CRED_PROMOTE` |
| 流水线表/DB 写入 | 不适用 | 本 lane 只读 `trains`；不新增表/迁移，不改双写；`bridge.db` 单写者不变 |
| `docs/lifecycle-registry.md` 与 `af26006` 合批 lane 冲突面 | 已覆盖 | 逐分支 diff 交集仅 `lifecycle-registry.md` 追加行，合批 union 保留；7781/7783 无文件交集 |
| 收尾报告与分支自证 | 已覆盖 | 本报告 + `ls-remote` 自证 |

### Shadow exit（promoter / agent）

- promoter 影子退出条件：① 两次人工真实 shift（浏览器 PR 路径）均 PASS；② 坏镜像回滚演练 PASS；③ `main_in_beta_rc=0`（backmerge 后 FF 前提）或明确 `allow-main-ahead` 决策记录；④ 记录退出/切换日期。
- 退出/sunset 审查日期：**2026-12-23**（≤24h 复核窗口；上述条件未全满足则不得切换，延长 shadow 并在下轮更新本行及 `cred-promote-off` 记录）。
- systemd agent 逃生开关：已在真路径测试验证（`--escape-hatch` / `BRIDGE_DEPLOY_AGENT_ESCAPE_HATCH=1`，绕过门禁并写审计/meta，绝不替代 `PIPELINE_ENABLED=0` kill-switch）。

## 验收：一次人工真实运行的准备清单（主会话/keeper 可直接照做）

### A. systemd user agent 部署期安装与开启（不在本 lane 执行）

- 前置：宿主机上 repo checkout 在目标路径；`~/.config/systemd/user` 可写；`docker` 可用且 `BRIDGE_DB`、`BRIDGE_STATE_DIR`、`deploy/docker/control.env`（0600，含新鲜 `BRIDGE_CRED_EXPIRES`/`BRIDGE_CRED_MAX_EXPIRES`）就绪；未装过冲突 unit。
- 步骤：
  1. `git fetch origin && git checkout <合批后 SHA>`；
  2. `bash deploy/systemd/install-deploy-agent.sh --dry-run` 核对路径与默认 OFF；
  3. `bash deploy/systemd/install-deploy-agent.sh --status`（应 rc=1 或在已装时 rc=0）；
  4. `bash deploy/systemd/install-deploy-agent.sh`（不带 `--no-systemctl`）安装并 daemon-reload/enable/start；
  5. 先保持 `PIPELINE_ENABLED=0`，`systemctl --user status bridge-deploy-agent.service` 确认 `serve` 入口运行且 `loginctl show-user` linger 按宿主策略确认；
  6. 手工触发一次请求（populate `DEPLOY_READY`）核对 `serve` 日志 `pending_request` 未认领；
  7. keeper 审批后将 `PIPELINE_ENABLED=1` 写入 `~/.config/bridge/deploy-agent.env`，`systemctl --user restart bridge-deploy-agent.service`，观察一次真实认领 `DEPLOY_READY→CLAIMED` 与部署报告。
- 判定：`--status` rc=0；unit active+running；OFF 时 pending 保持 `DEPLOY_READY`；ON 时成功认领并经 `deploy-bridge.py`/agent 完成部署/验收；日志无 secret 泄漏。
- 回滚：`BRIDGE_DEPLOY_AGENT_ESCAPE_HATCH=0`；将 `PIPELINE_ENABLED=0`/`BRIDGE_DEPLOY_AGENT_AUTO_CLAIM=0` 后 `systemctl --user restart`；必要时 `bash deploy/systemd/install-deploy-agent.sh --uninstall`（保留 env；`--purge-env` 才删 env）；坏部署用 `--rollback-from <rollback-point.json>`。

### B. promote / delete-merged 真实切换（等待条件后）

- 前置：两次人工真实 shift 均 PASS（记录 commit/时间/执行人）；坏镜像回滚演练 PASS（记录 snapshot/回滚点/SHA）；`FF_PREREQ_OK`（按上文 backmerge 后 `main_in_beta_rc=0`）；`BRIDGE_DB` 可读且 `trains` 表有 GREEN 行；白名单仅 `stickland1101/bridge`；`BRIDGE_CRED_PROMOTE` 仍 OFF；明确 sunset 记录；备份受信端点配置与审计日志。
- 步骤：
  1. 按上文执行 backmerge / FF 对齐 beta 并复验 `FF_PREREQ_OK`（仅 keeper/主会话，本 lane 不推 beta/main）；
  2. `go test ./internal/credbroker -run 'TestPromote|TestDeleteMerged|TestDefaultTrainLookup' -count=1` 绿；
  3. 先以 `BRIDGE_CRED_DELETE_MERGED` 现状 + `BRIDGE_CRED_PROMOTE=1` 在预发/影子只调用 `/v1/promote` `train_id`，确认为 `prepare-only-no-push` 且审计 actor=admin、无 push；
  4. 用真实 GREEN train 做一次 promote 验证（仍不 push；若端点后续实现 push，需在 keeper 审批与回滚点就绪后才允许）；
  5. delete-merged admin auto 模式以真实 `train_id` 验证一次（只允许白名单、非 GREEN/非祖先必须拒绝；审计落 `use.delete-merged`/`deny`）；
  6. 记录结果并把 `cred-promote-off`/shadow 行改为实际切换状态或延期。
- 判定：仅 `train_id` 请求 200 prepare-only 且无 push；非 GREEN/非 FF/白名单外均拒绝并审计；admin-only、数据面无路由；DB 字节与 `trains` 行未被修改。
- 回滚：`BRIDGE_CRED_PROMOTE=0`（或 unset）并重启 cred-broker；恢复 `BRIDGE_CRED_DELETE_MERGED` 原值；撤销任何 agent 配置变更；git 分支回到切换前 refs（本 lane 未改）。

### C. 部署脚本真实运行/回滚（部署期）

- 前置：`docker` 可用；目标 SHA 已在 repo；`deploy/docker/control.env` 0600 且含当前 `BRIDGE_CONTROL_IMAGE=`；当前容器列表已核对（包括 `bridge-reconciler-owner` 是否存在）；备份 `--rollback-point` 路径。
- 步骤：`python3 deploy/deploy-bridge.py --target-sha <SHA> --dry-run --json` 核对 `spec.desired_count` 10 或 `--include-profile laneq` 11、owner action、rollback point 路径；再执行真实部署（去掉 `--dry-run`，可指定 `--rollback-point`）；观察每服务 `up -d --no-deps` 与健康检查；失败时用保存点 `python3 deploy/deploy-bridge.py --rollback-from <point> `。
- 判定：rc=0；11/10 服务按 order 运行，owner 缺失时已创建；rollback-point 在变更前写入且 `previous_image_ref` 正确；失败不假成功。
- 回滚：`--rollback-from` 逆序恢复；必要时 `docker compose ... up -d --no-deps` 指定旧 image；保留日志与 rollback point。

## UNKNOWN / 债务

1. **控制面 `/tmp/deploy-bridge-2fc3e39.py` 不可读**：本租约无法读取控制面 `/tmp`，`deploy/deploy-bridge.py` 为按仓库 deploy 代码重建（已显式声明）；与原始 11 容器脚本逐行源差 UNKNOWN，待主会话/keeper 核对（lifecycle 行 `control-plane-tmp-deploy-scripts`，Expires 2026-12-28）。
2. **真实 Docker 冒烟 UNKNOWN**：宿主无 `docker` 二进制；需 Docker-capable 宿主/租约执行 `bash deploy/docker/smoke-test-deploy-agent.sh` 并保存 PASS 原文（债到期 2026-12-23）。
3. **真实 systemd 启动/启用与真实 promote 切换**：按约束未执行，由部署期清单覆盖。
4. **整树 `go test ./...` 既有红**：`cmd/acp-remote` 两个用例在基线 `af26006` 同样失败（环境 TMPDIR 与既有迁移时序 flake），非本 lane 引入；本 lane 改动包定向测试全绿。

PIPELINE-WIRING-20261222
