# 过渡镜像与 prev 容器清理只读核查（2026-12-22）

- 任务 marker：`fix/transition-image-cleanup-verify-20261222 TRANSITION-IMAGE-CLEANUP-DONE`
- 仓库：`bridge`
- 核查时间（UTC）：2026-12-22T05:25Z – 2026-12-22T05:37Z
- 工作区：`/work/bridge-transition-image-cleanup-verify-20261222`（隔离 worktree）
- 分支：`fix/transition-image-cleanup-verify-20261222`
- 基线：`origin/main = 0de6d2bce5f1d8269c5f0a3917db0638d08abcbc`（PR #57 merge，2026-12-22T04:43:28Z）
- 远端：`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`
- 范围：**只读核查**。未执行任何 `docker image rm`、`docker rm`、`prune`、`--apply`、服务重启、DB/状态目录写入或生产配置修改。

## 1. 结论摘要

| 核查项 | 结论 | 说明 |
|---|---|---|
| Gate0（租约/工作区/远端/控制面） | **PASS** | 工作区为 `/work/bridge` 隔离 worktree；远端为 `stickland1101/bridge`；控制面 `hcss-ecs-47d5`；无越界写入 |
| 过渡镜像来源与清理前置条件书证 | **PASS** | 文档、测试、历史报告完整记录 `bridge-control-git:sha-37f345c-git` 的来源、正式镜像发布口径与 4 步切换/删除前置条件 |
| 当前生产是否仍运行过渡镜像 | **UNKNOWN** | executor 无 Docker CLI/socket，无法 `docker ps/inspect`；本机 `127.0.0.1:18996` 也不可达（curl rc=7），无法核 broker 版本 |
| 过渡镜像是否已删除 | **UNKNOWN（未证实已清理）** | 未发现任何“已删除/已切换”的执行回执；文档只给出待执行条件和命令；容器/镜像运行时不可观测。按 fail-closed 不能写成 PASS |
| prev / `-bak-*` 容器当前状态 | **UNKNOWN** | 无法枚举容器；仓内清理规则、命名与安全边界有明确书证；未见清理记录 |
| 旧镜像/回滚镜像清理机制 | **PASS（机制书证）** | live + 最新 2 个回滚镜像保护；PASS 部署才允许 `--apply`；FAILED/ROLLED_BACK/UNKNOWN 零删除；运行中镜像二次探测 |
| 可安全删除清单 | **PASS（仅列候选 + 门槛）** | 见 §5；本 lane 未删除任何对象；所有候选均需控制面 owner 只读复验后另行走授权清理 |
| 注册面/冲突面 | **PASS（均为 none）** | 本 lane 只新增一个报告文件，无代码、schema、env、registry 新增或修改 |
| 冒烟 | **N/A（纯只读调查）** | 无模块变更；已执行的只读校验命令与 rc 见 §7 |

**总体判定：`UNKNOWN`**。书证足以确定过渡镜像的来历、正式替代路径和删除门槛，但**不能证明清理已经发生，也不能证明当前镜像/容器已不再引用它**。因此本次交付为“证据 + 安全删除候选清单”，不把 UNKNOWN 写成 PASS，也不执行删除。

## 2. 书证（证据清单）

### 2.1 过渡镜像身份与来源

| 证据 | 内容 |
|---|---|
| `docs/cred-control-image-git-20261215.md:9` | 运行中的 broker 是过渡镜像 `bridge-control-git:sha-37f345c-git`；`37f345c`（ancestry2）本身的 control 阶段无 git，故手工装 git；正式镜像须等 beta→main 提升后由流水线构建 |
| `docs/cred-control-image-git-20261215.md:7-8` | 2026-12-15 时 `beta @ a8cdb58` control 阶段含 `apk add ... git ...` + `git --version` 构建期冒烟；`main @ 6e3c366` control 阶段不含 git，build/executor 阶段虽有 git 但整文件 grep 会误判 |
| `deploy/test_dockerfile_control_git.py:8-13` | 背景记录：`bridge-control-git:sha-37f345c-git` 是 hand-built transitional image，因正式 control 镜像无 git，而 broker push 路径运行时需要 git |
| `deploy/docker/smoke-test-control-cred.sh:119-126` | 第 10 步对构建出的 control 镜像执行 `git --version`，防止 `git` 回归只到 broker push 时才暴露 |
| `deploy/docker/Dockerfile:309,315,401`（`0de6d2b`） | 当前 main 的 `FROM alpine:3.22 AS control` 已含 `apk add ... git python3 ...`，并在构建期执行 `git --version >/dev/null 2>&1` |
| `reports/cred-broker-promisor-400-20261216.md:11-12,81,206` | 2026-12-16 生产仍运行 `bridge-control-git:sha-37f345c-git`，导致 deepen/promisor fetch 返回 HTTP 400（`expected 'acknowledgments'` / `expected 'packfile'`） |
| `reports/cred-broker-multirefspec-20261216.md:11,15-16,40-41,135-137` | 2026-12-16 生产仍运行 `37f345c`，multi-refspec fetch HTTP 400；代码分支无法单独修复，需走镜像提升/部署流程 |
| `reports/cred-beta-push-scope-20261216.md:16-20,191` | 2026-12-16 生产仍为 `sha-37f345c-git`，旧 `checkAncestry` 将合法 FF 误判 `non-fast-forward` 403；部署后应 `docker inspect` 确认不再是该镜像 |
| `reports/capability-refallow-blocker-20261216.md:118`、`reports/capability-repo-binding-20261216.md:44` | 同期的生产旧镜像旁证（“仍可能是旧 `bridge-control-git:sha-37f345c-git`”） |

**边界说明**：以上“生产仍在运行过渡镜像”是 **2026-12-15/16 的历史书证**，不是 2026-12-22 的现网事实。当前是否仍运行该镜像，因 executor 无 Docker 访问，只能记为 UNKNOWN。

### 2.2 正式镜像发布口径（为什么 beta 合入不等于完成切换）

- `docs/cred-control-image-git-20261215.md:24-26`：GHA 与 CNB **两条发布线都不由 `beta` push 触发**；只有提升到 `main` 或打 `v*` tag 才构建/发布正式镜像。
- `deploy/test_dockerfile_control_git.py:38-44`：GHA matrix 包含 `control`，触发 `main` push / `v*` tag；CNB 循环 `control relay`（control 优先），同样只在 `main` push / `v*` tag 推送；两者都不在 `beta` 触发。
- 因此，beta 上已有 git 修复并不意味着正式 GHCR/本地镜像已替换过渡镜像；**正式镜像构建 + 控制面切镜像部署**才是过渡镜像可删除的前置条件。

### 2.3 删除过渡镜像的既定前置条件

`docs/cred-control-image-git-20261215.md:47-66` 记录 4 步：

1. 将 beta 头提升到 main（或走 merge lane）——本 lane 不执行；
2. 等待 GHA/CNB 完成，核验新 tag：`docker pull ghcr.io/stickland1101/bridge-control:sha-${SHORT7}`，`docker run --rm --entrypoint git ... --version` 必须输出 git 版本；
3. 控制面切镜像：`export BRIDGE_CONTROL_IMAGE=ghcr.io/stickland1101/bridge-control:sha-${SHORT7}` → `docker compose -f deploy/docker/compose.control.yml pull` → `--profile cred-broker up -d cred-broker` → `exec cred-broker git --version` → `curl -fsS http://127.0.0.1:18996/healthz` 并做一次经 broker 的 push 金丝雀；
4. **金丝雀通过后才删过渡镜像**：
   ```bash
   docker ps -a --filter ancestor=bridge-control-git:sha-37f345c-git   # 应为空
   docker image rm bridge-control-git:sha-37f345c-git
   ```

补充回归检查（`reports/cred-beta-push-scope-20261216.md:189-200`）：部署后 `docker inspect` 确认 broker 镜像不是 `sha-37f345c-git`；`https://code.stickland.top/v1/cred/healthz` 期望 200；`https://code.stickland.top/v1/cred/v1/capability/self` 期望 401（不再 404）。`reports/broker-ref-policy-20261216.md:173-181` 也要求确认不再是过渡镜像，并回测 force/non-FF、main 直推、beta 删除等拒绝路径。

### 2.4 Git 拓扑与部署时间线（2026-12-22 核查）

| 对象 | 时间（UTC） | 说明 |
|---|---|---|
| `origin/main` | 2026-12-22T05:25Z 观测 | `0de6d2bce5f1d8269c5f0a3917db0638d08abcbc`，PR #57 merge，commit time 2026-12-22T04:43:28Z；parents `616fa1c` + `5b00853` |
| `origin/beta` | 2026-12-22T05:25Z / 05:34Z 观测 | `cec4f8de24b6230154a155206e754dbb1725b6db` |
| `616fa1c` | 2026-12-22T04:02:25Z | PR #56 merge；parents `af26006` + `9b9a9b97` |
| `af26006` | 2026-12-22T02:15:56Z | PR #55 merge；parents `d45605a` + `33067f60`（beta tip） |
| `d45605a` | 2026-12-21T23:44:30Z | PR #54 merge |
| `6e16c99` | 2026-12-21T14:40:58Z | 2026-12-21 部署锚点（`reports/owner-entrypoint-race-a-20261221.md`） |
| `f3d9634` | 2026-12-20T23:46:03Z | 2026-12-20/21 线上锚点（`reports/dedup-inventory-20261221/REPORT.md:6`） |
| `37f345c` | — | **本地浅克隆无此对象**（`git cat-file -t` 失败）；只能依赖既有文档/报告书证，无法重新 diff 其源码 |

部署时间线旁证：状态目录中 DB 备份文件名的 `pre<sha7>` 后缀与部署节奏一致：

- `bridge.db.bak-pred45605a-20261222`（12-21 23:48，342,802,432 B）
- `bridge.db.bak-preaf26006-20261222`（02:17，366,698,496 B）
- `bridge.db.bak-pre616fa1c-20261222`（04:04，390,053,888 B）

`0de6d2b`（04:43:28Z）之后在 05:37Z 前**未出现** `pre0de6d2b` 备份；不能据此断言 `sha-0de6d2b` 是否已构建、部署或运行。`reports/pipeline-wiring-20261222.md:208-209` 的 dry-run 示例使用 `bridge-control:sha-af26006`，只是配置示例，不等于生产当前容器 inspect 结果。

### 2.5 旧镜像 / 回滚镜像 / prev 容器清理机制

| 机制 | 书证 | 安全边界 |
|---|---|---|
| 镜像保留策略 | `deploy/disk-retention-policy.json:127-133`；`docs/disk-retention.md:24-25,204` | `protection.rollback_images`: `keep_live=true`、`keep_rollbacks=2`，由 `deploy/image-retention.py` 处理；live + 最新 2 个回滚镜像保护 |
| 镜像 retention 实现 | `deploy/image-retention.py:170-265` | 按 repo 分组；运行中/live 强制 `keep-live`；最新 `keep_rollbacks` 个非 live 为 `keep-rollback`；与边界同时间戳用 `keep-tied`；其余 `delete-candidate`。`--inventory` 为离线 dry-run，`--inventory --apply` 被拒绝；真实 docker `--apply` 前二次探测运行镜像；`docker image rm` 失败 exit 3；`BRIDGE_IMAGE_RETENTION_DISABLED` 零 docker 调用 |
| 部署链清理 | `deploy/deploy-cleanup.py:1-16,39,180-222,254-320,343-347`；`docs/disk-retention.md:27` | 仅 `--status PASS` 且 `--apply` 才删除；FAILED/ROLLED_BACK/UNKNOWN 零删除；镜像复用 image-retention 规划；DB snapshot 仅匹配 `^bridge-.+\.db$`，默认保留最新 1 份 + 当前 run；`-bak-*` 容器按 `-bak-[A-Za-z0-9_.-]+$` 识别，`docker rm -f` 删除；支持 `--keep-container` 保护名 |
| deploy-agent 调用 | `deploy/deploy_agent.py:769-802` | 仅 PASS 路径追加 `--apply`；超时 180s；清理失败只写报告，不把已成功部署反转为失败；FAILED/ROLLED_BACK/UNKNOWN 不调用破坏路径 |
| deploy-agent 命名/固定点 | `deploy/deploy_agent.py:1601-1602,1632,1733,2081,2169-2170` | 部署成功后将前一镜像打 `bridge-control:known-good`；`-bak-` 名称形如 `f"{cname}-bak-{run_id[:12]}"` 或 `f"{cname}-bak-{run_id[4:16]}"`；记录 `previous_image_ids` |
| deploy-agent DB snapshot | `deploy/deploy_agent.py:809-834,1448-1454` | 写入 `<state_dir>/db-backups/bridge-<run_id>.db`；`source.backup` → `PRAGMA wal_checkpoint(TRUNCATE)` → 只读 `PRAGMA integrity_check`；非 ok 抛 `DB snapshot integrity_check failed` 并使 `db_snapshot` 失败 rc=1 |
| deploy-bridge 回滚点 | `deploy/deploy-bridge.py:40-42,189-191,230-247,307-325` | 回滚点默认 `~/.local/state/bridge/deploy-rollback-point.json`；从 env 文件解析 `BRIDGE_CONTROL_IMAGE=` 作为 `previous_image_ref`；`OWNER_SERVICE=reconciler-owner`；`DEFAULT_ALLOWED_COUNTS=10,11` |
| 磁盘保留策略边界 | `deploy/disk-retention-policy.json:134-142`；`reports/disk-retention-20261222.md:47`；`reports/disk-memory-governance-20261218.md:206` | 旧镜像明确 `out_of_scope` 于 disk-retention，由 `image-retention.py` 单独负责；shadow 记录路径 `~/.local/state/bridge/disk-retention-shadow.json`；镜像清理在 12-18 时仍是手工步骤（`regenerable` 只输出 `docker image rm <id>` 且 `executed=false`） |

### 2.6 状态目录/隔离区/lane-inbox 观测

MCP 只读列举 `/home/collin/.local/state/bridge`（2026-12-22 05:28–05:37Z）：

- 存在：`bridge.db` 406,982,656 B、`bridge.db-wal` 13,105,752 B、`bridge.db-shm` 32,768 B；
- 存在 3 个 `bridge.db.bak-pre*` 备份：`pred45605a` 342,802,432 B、`preaf26006` 366,698,496 B、`pre616fa1c` 390,053,888 B，合计 **1,099,554,816 B（约 1.02 GiB）**；
- **不存在**：`disk-retention-shadow.json`、`deploy-rollback-point.json`、`migration-alerts.json`、`deploy-agent/`、`db-backups/`（MCP `workspace_read` 均 `FileNotFoundError`）；
- `/home/collin/.local/state/bridge/quarantine`：仅 `2026-11-19T00-00-00-000Z_corrupt.jsonl.1795099028`（107 B），**无任何镜像/容器条目**；
- `lane-inbox`（约 2535 个目录）按 `0de6d2b|616fa1c|af26006|6e16c99|DEPLOY-*|镜像.*部署` 搜索：**无过渡镜像部署/清理记录**（仅命中无关审计、镜像构建、merge/cleanup 其他 lane 记录）；
- `/home/collin/.config/bridge/cred-broker.json`：`data_addr=127.0.0.1:18996`，`admin_socket=/home/bridge/.local/state/bridge/cred-broker/admin.sock`，`capability_only=true`，`bundle_push=false`；
- `cred-broker/capabilities.json` 中存在 canary capability `id=788038b8fece`、`trace=tr-cred-canary-20261214`、`status=revoked`、`revoke_reason=canary-end`（仅证明历史金丝雀已回收，不证明当前镜像版本）。

### 2.7 运行时不可观测证据（为什么现网状态必须记 UNKNOWN）

- 沙箱 `hostname` 为 `680cc6b40cab`；`/proc/self/cgroup` 为 `0::/`；
- `command -v docker / ctr / nerdctl / podman / dockerd` 均为空；`/var/run/docker.sock`、`/run/docker.sock`、`/run/containerd/containerd.sock` 均 `No such file or directory`；
- `/proc/net/unix`（控制面视图）仍列出 `/run/docker.sock`（inode 14890）、containerd sockets；`/proc/1/root/etc/hostname` 为 `hcss-ecs-47d5`；`/proc/1/mountinfo` 显示 root 为 overlay，含多个 `/var/lib/docker/overlay2/l/<ID>` lowerdir 与 upperdir；`/proc/1/root/var/lib/docker`、`/proc/1/root/etc/docker/daemon.json` 从本沙箱 `FileNotFoundError`；
- `curl -sS --max-time 3 http://127.0.0.1:18996/healthz` → `curl: (7) Failed to connect ... Couldn't connect to server`，`http=000`；`/v1/capability/self` 同样 `self_http=000`；
- 因此本 executor **不能**读取运行中容器镜像、镜像列表、`docker ps -a`，也不能从本机验证 broker 数据面版本；必须由控制面 owner 执行 §6 只读命令。

## 3. 安全删除候选清单（本次未删除任何对象）

> 以下“候选”不等于已获删除授权；每一项都必须先在控制面只读复验，再由 keeper 在单独授权的清理窗口执行。本 lane 不运行删除命令。

| 候选 | 最小安全门槛（全部满足才可删） | 当前判定 |
|---|---|---|
| `bridge-control-git:sha-37f345c-git`（过渡镜像） | ① `docker ps -a --filter ancestor=bridge-control-git:sha-37f345c-git` 为空；② `cred-broker` 及其它 control 容器 `docker inspect` 均不再引用该镜像/tag；③ 新正式镜像已可运行 `git --version`；④ `/healthz` 200；⑤ 经 broker 的 push 金丝雀通过（且 capability/self 不再 404）；⑥ 记录删除前后 `docker image ls` 与 `docker image inspect` 证据 | **不满足/UNKNOWN**：当前无 Docker 观测，且无切换/金丝雀回执；不得删除 |
| 遗留 `*-bak-*` quarantine 容器 | ① 只读列出全部匹配 `-bak-[A-Za-z0-9_.-]+$` 的容器及状态/镜像；② 确认均为已退出的部署隔离备份，不是当前回滚或运行服务；③ 无进行中的回滚/事故；④ 由 `deploy-cleanup.py --status PASS` 链路处理或人工点名删除，且不删运行中容器 | **UNKNOWN**：当前无法枚举；且下述 §4.2 发现清理脚本不按运行状态过滤，禁止盲目 `--apply` |
| 超出 live + 最新 2 回滚的受管旧镜像（`bridge-*`） | ① 先跑 `deploy/image-retention.py` dry-run（不带 `--apply`）审阅 `delete-candidate`；② 确认保留当前 live、`keep-rollback`、`keep-tied`，并人工确认 `bridge-control:known-good` 目标不落在候选；③ 排除任何运行中容器引用；④ 单独授权后执行 | **UNKNOWN**：镜像列表不可见；本 lane 未运行 dry-run 删除路径 |
| `bridge.db.bak-pre*` 手工/启动备份 3 份（约 1.02 GiB） | **不属于镜像清理脚本范围**（`deploy-cleanup.py` 只处理 `<state_dir>/db-backups/bridge-*.db`）。若考虑删除，需 keeper 单独确认当前 DB 完整性、备份恢复需求与保留策略后再授权 | **不在本任务删除范围**；仅登记为相邻可回收空间候选 |
| 状态目录 `quarantine/2026-11-19...corrupt.jsonl`（107 B） | 与镜像/容器无关，不在任务范围 | **不提出删除** |

## 4. 新发现问题 / 风险

1. **过渡镜像清理状态无法证实（UNKNOWN）**：既有报告只能证明 2026-12-15/16 生产在运行 `bridge-control-git:sha-37f345c-git`；没有任何 12-21/22 的切换、金丝雀或删除回执。本 executor 无 Docker CLI/socket 且 broker 本地端口不可达，不能把“历史存在”当作“现已清理”。
2. **`deploy-cleanup.py` 的 `-bak-*` 清理不按运行状态过滤，且强制删除**：`_list_bak_containers()`（`deploy/deploy-cleanup.py:180-188`）只按名称正则筛选 `docker ps -a` 的所有容器，不检查 `Status`；`_cleanup_bak_containers()` 在 PASS+apply 时直接 `docker rm -f <name>`（`:212-221`）。若生产存在运行中的 `*-bak-*` 容器，`--status PASS --apply` 也会强删。建议在正式清理前先只读核对；必要时用 `--keep-container` 保护，或后续补充“仅删除非 running/exited 容器”的过滤与测试。
3. **`known-good` 标签无显式保护**：`deploy_agent.py:1601-1602` 会把前一镜像打上 `bridge-control:known-good`，但 `deploy/image-retention.py:170-265` 仅按 live + 最新 2 个非 live 镜像保留，未见 `known-good` 特判。若 `known-good` 指向的镜像落到最新 2 个回滚之外，dry-run 可能将其列为 `delete-candidate`；执行前需人工核对并保留该标签目标。
4. **清理/影子状态文件在状态目录缺失**：`~/.local/state/bridge/deploy-rollback-point.json`、`disk-retention-shadow.json`、`deploy-agent/`、`db-backups/`、`migration-alerts.json` 均不存在。不能据此证明部署链清理或 shadow 审阅曾运行；也不能证明 rollback point 已建立。
5. **`bridge.db.bak-pre*` 不在自动保留/清理策略内**：3 份备份合计 1,099,554,816 B，命名模式 `bridge.db.bak-pre<sha7>-<date>` 与 `deploy-cleanup.py` 的 `db-backups/bridge-*.db` 不同，当前脚本不会清理它们；若要回收需单独策略与授权。
6. **继承的 registry shadow 期限不一致（非本 lane 新产生）**：`deploy/disk-retention-policy.json:142` 的 `shadow.exit_date=2026-12-29` 超过 `docs/lifecycle-registry.md:77` 登记的 hard expiry `2026-12-28`（前序 `reports/disk-retention-prod-verify-20261222.md` 已判 FAIL）；这会影响相关保留/清理切换时间窗，需 keeper 处理，本 lane 不修改。
7. **浅克隆对象缺失**：`37f345c` 对象不在克隆中，无法复核过渡镜像对应的原始 Dockerfile；只能依赖 `docs/cred-control-image-git-20261215.md`、`deploy/test_dockerfile_control_git.py` 与历史报告书证。`origin/beta` 当前观测为 `cec4f8de…`，与 `origin/main@0de6d2b` 分叉，部署判断以 `origin/main` 发布线为准。

## 5. 注册面与冲突面检查清单

| 面 | 本 lane 结论 |
|---|---|
| 注册表（registry） | **无（none）**。未新增/修改服务、端口、生命周期 registry 行；仅新增报告文件。相关既有条目：`docs/lifecycle-registry.md:77`（disk-retention-dryrun-owner）、`:129`（retention-image-keep-2-rollbacks）、`:173`（image-retention-disabled） |
| 环境变量（env） | **无改动**。未新增/修改 env；相关既有变量（只列举未打印值）：`BRIDGE_CONTROL_IMAGE`（compose 默认 `bridge-control:local`）、`BRIDGE_CONTROL_ENV_FILE`、`BRIDGE_VERSION`、`BRIDGE_BIN`、`BRIDGE_DEPLOY_STATE_DIR`、`BRIDGE_STATE_DIR`（`deploy_agent.py:2310` 默认 `/home/collin/.local/state/bridge/deploy-agent`）、`BRIDGE_DEPLOY_CLEANUP_DISABLED`、`BRIDGE_IMAGE_RETENTION_DISABLED`、`BRIDGE_IMAGE_RETENTION_KEEP_ROLLBACKS`、`BRIDGE_IMAGE_RETENTION_REPO_PREFIX`、`BRIDGE_DISK_RETENTION_APPLY_ACK`、`BRIDGE_DISK_RETENTION_DISABLED` |
| 双写（dual-write） | **无新增**。既有双入口：旧部署脚本末尾非致命调用 `image-retention.py --apply`（`reports/disk-retention-20261222.md` §4 记录保留未改，幂等且同 live+2 规则）与 PASS 部署链 `deploy-cleanup.py` 复用同一规划；本 lane 未改任一入口。`image-retention.py` / `deploy-cleanup.py` 均有 `BRIDGE_*_DISABLED` 逃生阀 |
| Schema | **无（none）**。未新增/修改数据库表、JSON schema、状态文件 schema；相关既有 schema：`bridge-disk-retention-policy/v1`、`bridge-disk-retention-shadow/v1`、`bridge-image-inventory/v1` |
| 冲突面 | **无（none）**。只新增 `reports/transition-image-cleanup-verify-20261222.md`；不改代码、不动 `docs/lifecycle-registry.md`（该文件是前序并行 lane 唯一提及的冲突面，见 `reports/pipeline-wiring-20261222.md:104`），本 lane 不触碰 |

## 6. 控制面 owner 只读复验命令（本 lane 未执行）

> 以下命令全部只读；需要控制面宿主（`hcss-ecs-47d5` / 默认 `~/.local/state/bridge`）的 Docker 访问权限。执行前后请留存输出作为书证。

```bash
# A. 身份/运行时
hostname
docker version --format '{{.Server.Version}}'

# B. 镜像与容器全量只读快照
docker image ls --no-trunc --format '{{.ID}}\t{{.Repository}}:{{.Tag}}\t{{.CreatedAt}}\t{{.Size}}' \
  | grep -E 'bridge-|REPOSITORY'
docker ps -a --no-trunc --format '{{.Names}}\t{{.Image}}\t{{.ID}}\t{{.Status}}'

# C. 过渡镜像引用检查（删除前置条件 ④ 的只读证据）
docker ps -a --filter ancestor=bridge-control-git:sha-37f345c-git \
  --format '{{.Names}}\t{{.Image}}\t{{.Status}}'        # 期望为空
docker image inspect bridge-control-git:sha-37f345c-git \
  --format '{{.Id}} {{.RepoTags}} {{.Created}}' 2>&1      # 是否存在及 digest

# D. broker/control 实际镜像
docker inspect --format '{{.Name}} image={{.Config.Image}} id={{.Image}}' cred-broker 2>&1
docker compose -f deploy/docker/compose.control.yml --profile cred-broker ps

# E. broker 数据面与能力路由（版本切换后应满足）
docker compose -f deploy/docker/compose.control.yml exec cred-broker git --version
curl -sS -o /dev/null -w 'healthz=%{http_code}\n' http://127.0.0.1:18996/healthz
curl -sS -o /dev/null -w 'capself=%{http_code}\n' https://code.stickland.top/v1/cred/v1/capability/self  # 期望 401，不是 404
# 金丝雀 push 由 keeper 按既有部署流程执行；通过后再考虑删除过渡镜像

# F. prev / -bak-* 容器只读清单（不要删除运行中的）
docker ps -a --format '{{.Names}}\t{{.Status}}\t{{.Image}}' \
  | grep -E -- '-bak-[A-Za-z0-9_.-]+$' || true

# G. 只读 dry-run（不带 --apply；避免触发删除）
python3 deploy/image-retention.py --keep-rollbacks 2
python3 deploy/deploy-cleanup.py --status UNKNOWN \
  --state-dir "$HOME/.local/state/bridge/deploy-agent" \
  --keep-rollbacks 2
```

补充只读核查点：

- `~/.local/state/bridge/disk-retention-shadow.json` 是否存在及内容：本 executor MCP 查看为 `FileNotFoundError`，需 owner 在控制面确认；
- `~/.local/state/bridge/deploy-rollback-point.json` 是否存在：本 executor 查看为 `FileNotFoundError`；
- `~/.local/state/bridge/deploy-agent/db-backups/` 是否存在：本 executor 查看为 `FileNotFoundError`；
- 仅当 B/C/D/E 证明 broker 已不在过渡镜像、且金丝雀通过后，才执行文档既有命令：
  `docker image rm bridge-control-git:sha-37f345c-git`。

## 7. 冒烟 / 验证记录

本任务为**纯只读调查，无代码/模块变更**，因此无模块启动或接口 smoke 可跑；以下为本次实际执行的只读校验与阻塞记录（模块/命令/rc）：

| 检查项 | 命令（摘要） | 结果 / rc |
|---|---|---|
| Gate0 工作区/远端 | `pwd`; `git remote -v`; `git status --short --branch` | `/work/bridge-transition-image-cleanup-verify-20261222`；远端 `stickland1101/bridge`；`## fix/transition-image-cleanup-verify-20261222...origin/main`；rc=0 |
| 远端拓扑 | `git ls-remote origin refs/heads/fix/transition-image-cleanup-verify-20261222 refs/heads/main refs/heads/beta` | `main=0de6d2b…`、`beta=cec4f8d…`、本分支推送前不存在；rc=0 |
| 对象/父链 | `git cat-file -t 37f345c`；`git show -s --format='%H %P %ct %s' 0de6d2b 616fa1c af26006 d45605a 6e16c99 f3d9634` | `37f345c` 不存在（rc≠0）；其余 commit 及父链可读（rc=0） |
| 运行时探测 | `command -v docker ctr nerdctl podman dockerd`；`ls /var/run/docker.sock /run/docker.sock` | 无任何容器运行时；socket `No such file or directory`（rc≠0） |
| broker 本地端口 | `curl -sS --max-time 3 http://127.0.0.1:18996/healthz`；`/v1/capability/self` | 连接拒绝，`curl rc=7`，`http=000` / `self_http=000` |
| 状态文件只读 | MCP `workspace_read`/`workspace_list` on `~/.local/state/bridge` | 列出 DB/备份/锁等；目标状态文件 `FileNotFoundError`；未写入 |
| 历史书证复用 | 读取 `docs/cred-control-image-git-20261215.md`、`deploy/image-retention.py`、`deploy/deploy-cleanup.py`、`reports/cred-broker-*.md` 等 | 只读读取成功；无执行破坏性命令 |

**Lane 结束判定**：交付物为只读书证、候选清单与 owner 只读复验命令；未删除任何镜像/容器，未修改生产状态。
