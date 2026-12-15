# Colab provider-status 概览数据源缺失根治（DASH-COLAB-PROVIDER-STATUS-0633-DONE）

- Lane：`lane-colabprov0633`
- 分支：`fix/dash-colab-provider-status-20261216`（仅推本分支；不碰 `main`，不合并/直推 `beta`，不部署）
- 隔离工作树：`/work/colabprov0633-0753785e/repo`
- 临时目录：`/tmp/lane-colabprov0633/`
- 基线：`colab-lab` `beta=6b1c968a7853aa6a0416eea65a45e3d80bf017ad`，`main=a3364534b5b8f5c06f7e7b36f5fe81d494129206`
- 日期：2026-12-15（UTC）
- marker：`DASH-COLAB-PROVIDER-STATUS-0633-DONE`

> 结论先行：**这不是 beta 里还缺一段产出端代码，而是「修复只在 beta、main 没晋级、GHCR latest 只从 main 构建、线上容器仍跑旧 main」的部署/版本晋级缺口。**
> 当前未部署，本报告不宣称线上已修复；§6 给 supervisor/主会话的部署命令，§7 单列部署后线上复验项。

> **迁移后复核（2026-12-15T23:10Z，host `1e45011c6950`）**：原执行端 `0753785ecbf3` 在提交/推送后租约迁移，原 `/work/colabprov0633-0753785e` 丢失；已从远端取回分支 `cfb3fd4` 并复核报告。期间两个 merge lane 已把两仓 beta 晋级 main：colab-lab `main=beta=6b1c968`、bridge `main=beta=ad49480`。但 GHCR latest 仍是旧 main 镜像（labels `a336453` / `6e3c366`，digest 未变），说明镜像重建/部署尚未完成。**P1 的「main 未晋级」部分已解除，剩余为「等 GHCR 重建 + supervisor 部署」。**

---

## 0. Gate0 与基线自证

- 执行端 `hostname=0753785ecbf3`（Colab runtime 容器，非控制面 `hcss-ecs-47d5`）；`/work` 可写，`df /work` 可用 **104G**（>20G 拒绝线）。
- 隔离 clone 目录 `/work/colabprov0633-0753785e/repo`；未写入其他 lane 的树。临时目录 `/tmp/lane-colabprov0633/`。
- **迁移后执行端**：`hostname=1e45011c6950`，隔离目录 `/work/colabprov0633-1e45011c/repo`，`df /work` 可用 **106G**；从远端分支 `cfb3fd4` 恢复，仅复跑测试与更新报告，未重做根因调查。
- 远端 `colab-lab`（开工及写报告前复核）：
  - `refs/heads/beta = 6b1c968a7853aa6a0416eea65a45e3d80bf017ad`
  - `refs/heads/main = a3364534b5b8f5c06f7e7b36f5fe81d494129206`
  - `refs/heads/fix/dash-colab-provider-status-20261216` 尚不存在。
- 本 lane 仅新增本报告；不改产品代码、不改测试、不执行 docker pull/restart。

## 1. 现象与线上实测

题述现象：canonical `provider-status` 目录只有新鲜 `kaggle.json` 与过期 `modelscope.json`、**没有 `colab.json`**，概览 Colab 0 / 会话 0。

本轮通过控制面 workspace 读取（`hcss-ecs-47d5` 的 `/home/collin`）复核到的情况：

1. **旧版 producer 实际只写 legacy 目录**：控制面宿主可见
   `/home/collin/.config/bridge/provider-status/colab.json` 存在且持续刷新：
   - `2026-12-15T22:58:14Z` 读取 `updated_at=1797375494`；
   - 34 秒后 `2026-12-15T22:58:48Z` 读取 `updated_at=1797375528`；
   - 文件大小约 87KB，说明旧进程仍在运行，并非没有 Colab 发布动作。
2. **但内容完全是旧 main 口径**（同一快照，`updated_at=1797375528`）：
   - `backends` 共 **200** 行：`active=4`（3 个 `health_ok=true`、1 个 `health_ok=false`）、`stopped=76`、`lost=70`、`failed=50`；
   - **全部 200 行 `sessions.active=0`**，包括正在承载本 lane 会话的 `colab-h`（本机进程 `bridge serve -name colab-h ...`）——直接证明是硬编码 0；
   - 非 active 行仍有 **100 行 `health_ok=true`**（49 stopped + 50 failed + 1 lost）；新 beta 口径对非 active 应为 `null`；
   - 所有行 `load`、`mem_pct` 均非真实值（全为 `null`），`sessions.max` 全为 `2`（来自配置上限，不是真实 `/v1/health`）。
3. **canonical 状态目录在宿主不存在**：`/home/collin/.local/state/colab-lab` 不存在；旧 main 的
   `LeaseManager._publish` 把 `preferred=Path(state_file).parent` 传给 `publish_status`，只落到
   `~/.config/bridge/provider-status/colab.json`，从不写 `config.state_dir()/provider-status/colab.json`。
   容器按 Dockerfile 示例使用 `/home/colab/.local/state/colab-lab/provider-status`（可能位于容器卷/挂载内）；因此从 canonical 状态目录看就是「没有 colab 文件」，与题述一致。
4. 旧 main 的产出端行为（`git show a336453:harness/executor_lease.py`）与实测逐项吻合：
   - `publish_status("colab", preferred=Path(path).parent)` → 只写 legacy；
   - `sessions: {"active": 0, "max": cfg.max_sessions}` → active 恒 0；
   - `health_ok: not row["degraded"] and row["probe_failures"] == 0` → 终态行也会被合成 true；
   - 写失败静默；空池/无租约变更时没有周期心跳。

## 2. 根因链：修复已在 beta，但 main / 镜像 / 线上部署没有晋级

### 2.1 审计时 colab-lab 产出端修复已在 beta，不在旧 main

`f1e517e`（lane-colabps0042，marker `COLAB-PROVIDER-STATUS-0042-DONE`，"fix(colab): align colab.json provider-status producer with kaggle"）已由 `8a2006b` 合入 beta：

- `git merge-base --is-ancestor f1e517e origin/beta` → rc=0（在 beta）；
- `git merge-base --is-ancestor f1e517e a336453` → rc=1（不在 main）；
- `git merge-base --is-ancestor 8a2006b a336453` → rc=1；
- `git rev-list --left-right --count a336453...origin/beta` → **`0 31`**（beta 领先 main 31 个 commit，main 全含于 beta）。

> 迁移后复核（23:10Z）：`origin/main` 已前进到 `6b1c968`（与 beta 相同），`a336453` 基线保留为审计时现场；产出端修复已随 main 晋级。

`f1e517e` 的核心修复（4 文件 +646/−61）：

- 抽出 `_publish_provider_status`：`admin_app` main 把 canonical `provider_status_dir` 设为 `config.state_dir()/provider-status`（跟随 `COLAB_LAB_STATE`），同时双写 legacy `state_file` 同级目录；`COLAB_LAB_PROVIDER_STATUS_DIR` 仍最高优先；
- 接线时真实探测 serve 面 `/v1/health`（2s 超时、30s 缓存、并行），取真实 `sessions.active` / `sessions.max` / `load` / `mem_pct`；
- `health_ok` 三态：非 active → `null`；active draining/探针失败 → `false`；真实健康文档 → `true`；仅面未接线才合成回退；
- 空池经 monitor loop + rotation tick 周期 `publish_provider_status` 写新鲜文件；
- 写失败记 `_provider_status_last_error` + 节流 warning，不再静默；`sessions.max` 无真实来源时保持 `null`（不写 0）；
- 新增 `tests/test_colab_provider_status_20261216.py` 锁定上述行为。

### 2.2 bridge dash 消费端修复同样只在 beta

bridge 仓库（控制面 clone 复核）：

- `beta = ad49480697706b20f1150f2c763bb04e6232259e`，`main = 6e3c366013fb35ae85cf3a8b534da1e691c54e2f`；
- `9b1be45`（DASH-OVERVIEW-COLAB 多目录发现/租约卡合并）、`74d88d1`、`8e4c6b5`（dedupe）、`14cdd0f`、`826fb12`、`0d769b0`（dash-session-count-v2）**全部不是 main 祖先、全部在 beta**；
- main 缺少对 `~/.config/bridge/provider-status` / `$COLAB_LAB_STATE/provider-status` / `COLAB_LAB_PROVIDER_STATUS_DIR` 的完整消费，以及 `sessions.max:null` 未知容量与「数据源缺失」/「会话上限未知」展示修复。

### 2.3 审计时 GHCR latest 镜像标签直接证明线上跑的是旧 main，不是 beta

匿名 registry API 读取 `latest` manifest/config label（2026-12-15 复核）：

| 镜像 | latest manifest digest | created | version | revision |
|---|---|---|---|---|
| `ghcr.io/stickland1101/colab-lab:latest` | `sha256:15f1c6afbcffdefc13cf859c1fde52a9c4c31917d2ad32a6baee92934cacfbbf` | `2026-12-15T03:39:38Z` | `a336453` | `a3364534b5b8f5c06f7e7b36f5fe81d494129206` |
| `ghcr.io/stickland1101/bridge-control:latest` | `sha256:26b4f6c2572e7c1391ddd0311d1ceacaec8bd399ab1ad1abf729e96057627e2d` | `2026-12-15T06:02:55Z` | `6e3c366` | （未设 revision label） |

两镜像的 `version` 恰好等于各自仓库的 `main` head（`a336453` / `6e3c366`），而这两个 main 都不含对应 beta 修复。构建链：

- `colab-lab/.github/workflows/docker.yml` 只在 push `main`、push `v*` tag 时构建并推送 `ghcr.io/stickland1101/colab-lab`（PR main 仅 build 不 push）；短 sha tag 为裸短 sha；
- bridge 的 `bridge-control` 镜像同样由 main/tag 发布流程构建；beta 合入不会触发生产镜像更新。

> 迁移后复核（2026-12-15T23:09Z）：两仓 main 已晋级，但 GHCR `latest` manifest digest 与上表一致（`sha256:15f1c6af...` / `sha256:26b4f6c2...`），labels 仍为 `a336453` / `6e3c366`；截至复核时尚未看到新 main 构建产物，不能把「main 已晋级」当成「镜像已可部署」。

**闭环根因**：`fix/colab-provider-status-20261216`（f1e517e）只合了 colab beta，`fix/dash-overview-colab-source-20261215` 等只合了 bridge beta → 两仓 main 未晋级 → GHCR latest 仍构建自旧 main → 线上 colab-lab 跑旧 main（只写 legacy、active 硬编码 0、health 合成、无 canonical 文件），线上 bridge-control 也缺 dash 消费修复 → 概览 Colab 数据源缺失 / 0 / 会话 0。
这与 `reports/cred-broker-multirefspec-20261216.md` 的「beta 已修、线上旧镜像」模式同源，是系统性晋级/部署滞后，不是本分支还需新增产品修复。

## 3. 影响面

- **线上（部署前持续存在）**：canonical `provider-status` 无 `colab.json`；即便 legacy 文件存在也全量 `sessions.active=0`、非 active `health_ok` 误报 true、无真实 load/mem；dash Colab 在线/会话/容量与健康度均不可信。
- **代码基线（beta）**：产出端与消费端修复均已在各自 beta，并已有对应测试；本 lane 未发现需要在 beta 上再改的产品缺陷。
- **部署后影响**：colab-lab 新镜像会同时写 canonical + legacy 并发布真实会话/健康/负载；bridge-control 新镜像会正确发现多目录文件、合并同 provider 数据并把未知 `max` 显示为未知而非 0。

## 4. 本轮改动

**仅新增本报告文件 `reports/dash-colab-provider-status-20261216.md`**；无产品代码、无测试改动。
原因：产出端修复 `f1e517e` 与消费端修复均已在 beta；本 lane 任务是查清产出/同步链为何线上不产 colab 文件，结论为版本晋级/部署缺口，按任务要求给出证据、部署命令与部署后验收步骤。

## 5. 回测口径与本地验证

**回测口径**：在 `colab-lab` beta `6b1c968` 上运行产出端/契约相关测试，验证 beta 代码行为正确；**本地 PASS 不等于线上已修复**。线上复验项见 §7，未部署前不称已修复。

命令与结果（2026-12-15，执行端容器）：

```bash
cd /work/colabprov0633-1e45011c/repo  # 迁移后复跑；原执行端为 /work/colabprov0633-0753785e/repo
python3 -m pytest \
  tests/test_colab_provider_status_20261216.py \
  tests/test_provider_status_tracking.py \
  tests/test_kaggle_provider_sessions_max_20261215.py \
  -q --durations=10
# 29 passed in 17.09s (PYTEST_EXIT=0；2026-12-15T23:09Z 迁移后复跑)
```

覆盖点：

- `tests/test_colab_provider_status_20261216.py`（13 用例）：真实 `/v1/health` 的 `sessions.active/max/load/mem`、`health_ok` 三态、空池无 state_file 也写新鲜文件、周期节流/强制发布、canonical+legacy 双写、env 覆盖仍双写、写失败不静默且不抛出、原子写 0600 无 tmp 残留、rotation 替身无方法时安全跳过；
- `tests/test_provider_status_tracking.py`（10 用例）：同名 backend 按 instance_id 区分、事件去重/限频、状态翻转、suppressed 计数；
- `tests/test_kaggle_provider_sessions_max_20261215.py`（6 用例）：kaggle 真实容量来源与 `null` 未知容量归一化、既有字段无回归。

未运行线上部署/重启（lane 边界：部署归 supervisor/主会话）。

## 6. 部署步骤（supervisor/主会话执行；lane 不 pull/重启容器）

> 关键：截至 23:09Z GHCR `:latest` 仍是旧 main 镜像（colab-lab `a336453` / bridge-control `6e3c366`）。两仓 main 虽已晋级，但在 GitHub Actions 重建完成前，直接 pull `:latest` 仍拿不到修复。

1. **两仓 beta 晋级 main —— 已于 2026-12-15T23:10Z 前完成（迁移后复核）**：
   - `colab-lab`：`main=beta=6b1c968a7853aa6a0416eea65a45e3d80bf017ad`（含 `f1e517e`/`8a2006b`）；
   - `bridge`：`main=beta=ad49480697706b20f1150f2c763bb04e6232259e`（含 `9b1be45`、`74d88d1`、`8e4c6b5`、`14cdd0f`、`826fb12`、`0d769b0`）；
   - 本节保留审计时的晋级步骤；当前下一步是等两仓 push main 触发的镜像构建 workflow 成功，记录新的短 sha 与 manifest digest。
2. **核对新镜像 label 再部署**（防止又部署到旧 main 构建）：
   - `ghcr.io/stickland1101/colab-lab:<新main短sha>` 的 `org.opencontainers.image.revision` = 新 colab-lab main 完整 sha；
   - `ghcr.io/stickland1101/bridge-control:<新main短sha>` 的 `version/revision` 对应新 bridge main。
3. **supervisor 拉取并重建容器**（历史口径，参考 `reports/hibernate-suspend-ttl-merge-20261202.md:178-184`、`reports/rootfix-l2fix3-fast-failover-20261202.md:235`、`reports/kaggle-queue-patience-merge-20261205.md:61-65`）：

```bash
docker pull ghcr.io/stickland1101/colab-lab:<新main短sha>
cd ~/colab && docker compose -f <既有 compose 文件> up -d --no-build colab-lab

# bridge-control 同法按控制面既有 compose/服务重建（不要只换 colab-lab：
# dash 消费端修复也在 bridge beta，需要一并部署 bridge-control 新镜像）：
docker pull ghcr.io/stickland1101/bridge-control:<新main短sha>
# 用控制面既有 bridge compose/服务配置 up -d --no-build bridge-control
```

> 实际 compose 文件路径/服务名以控制面既有部署为准；本 lane 不执行上述命令。旧镜像 digest（回滚保留）：colab-lab `sha256:15f1c6af...`、bridge-control `sha256:26b4f6c2...`。

## 7. 部署后线上复验项（未执行，单列；全部通过后才可称线上修复）

以下项目前**均未执行**，由 supervisor/主会话在部署后逐项记录证据：

1. **运行镜像版本**
   - `docker inspect` 运行中 `colab-lab` / `bridge-control` 容器的镜像 digest，与刚拉取的新 digest 一致；镜像 label `revision` 等于新 main 完整 sha（不再是 `a336453` / `6e3c366`）。
2. **产出文件双落点与原子性**
   - canonical：容器内 `$COLAB_LAB_STATE/provider-status/colab.json`（默认 `/home/colab/.local/state/colab-lab/provider-status/colab.json`，或实际 `COLAB_LAB_STATE` 指向处）存在；
   - legacy：控制面宿主 `~/.config/bridge/provider-status/colab.json`（以及实际 `state_file` 同级目录）存在；
   - 两处 `updated_at` 均为 int64 且新鲜（<120s；即使无租约变更，空池周期心跳也应刷新）；文件权限 0600，目录无 `.tmp*` 残留，JSON 可被 Go `encoding/json` 完整解析。
3. **schema 与真实值（对照旧快照的 4 个坏点）**
   - 当前承载会话的 active 后端（如 `colab-h`）`sessions.active >= 1`（不再全 0）；
   - `sessions.max` 为真实正整数，或健康源缺失时为 `null`（**绝不能是 0**）；
   - 非 active 行（stopped/lost/failed 等）`health_ok` 为 `null`（不再是 true）；active 行按真实探针/draining 为 bool；
   - active 且 `/v1/health` 可达时 `load` / `mem_pct` 有真实值（或按契约字段出现），`lease.remaining_s` 随时间递减且与 `expires_at` 一致；
   - `events` 滚动不超过上限且带 `instance_id`，同名多租约不串。
4. **dash 概览（用户可见验收）**
   - 概览 Colab 池 `online > 0`（当前有 active 租约时），会话数非 0 且与执行端实际会话一致；
   - `sessions.max:null` 时显示「会话上限未知」/不完整说明，而不是 0；「数据源缺失」徽标消失；
   - 连续空闲 >120s 后文件仍新鲜、不因 stale 被标 degraded；来源路径显示读取到 colab provider-status。
5. **日志与租约回归**
   - colab-lab admin/rotation 日志无反复 `provider_status_publish_failed`；若出现则记录 `_provider_status_last_error` 与原因；
   - `colab-lease.json` 正常更新，租约调度/轮转无异常；`kaggle.json` 等既有 provider 文件不受影响。
6. **回测口径归档**
   - 将部署后实测 JSON 快照、容器 image digest、dash 截图/接口结果附到回执；在此之前本报告结论仅为「根因定位 + 部署建议」，不是「线上已修复」。

## 8. 新问题（已通过 lane_notify milestone 上报）

### P1（部分解除，剩余为构建/部署）— 两仓 main 晋级 + GHCR latest 只从 main 构建

- **现象/证据**：审计时 colab-lab `main=a336453` 缺 `f1e517e`/`8a2006b`（beta 领先 31 commit）；bridge `main=6e3c366` 缺 `9b1be45`/`74d88d1`/`8e4c6b5`/`14cdd0f`/`826fb12`/`0d769b0`；GHCR latest label 分别为 `a336453`/`6e3c366`。
- **迁移后状态（23:10Z）**：两仓 main 已与 beta 拉平（`6b1c968` / `ad49480`），P1 的「main 未晋级」部分解除；但 GHCR latest 仍是旧镜像（labels `a336453`/`6e3c366`，digest 未变）。剩余工作：等 Actions 重建、核对新镜像 label/digest，再由 supervisor 部署两容器。
- **影响**：即使 beta 测试全绿，线上继续跑旧 producer（legacy only + active=0 + 合成 health）与旧 dash 消费端，Colab 概览数据源缺失/0 持续。
- **建议**：两仓 main 晋级已完成；下一步等 Actions 重建镜像并核对 label 后，由 supervisor 按 §6 部署两容器；不要仅 pull 当前 `:latest`（仍是旧 digest）。

### P2（部署前需确认）— canonical 状态目录的挂载/可见性

- **现象/证据**：控制面宿主 `/home/collin/.local/state/colab-lab` 不存在，而 legacy `/home/collin/.config/bridge/provider-status/colab.json` 持续刷新；Dockerfile 示例把 `~/.local/state/colab-lab` 挂到 `/home/colab/.local/state/colab-lab`，实际控制面可能使用容器卷或不同 `COLAB_LAB_STATE`。
- **影响**：新 producer 会写 canonical+legacy；若 bridge/dash 进程只读 canonical 或 env 覆盖到旧目录，可能仍发现不到新文件。
- **建议**：部署时确认 colab-lab 容器 `COLAB_LAB_STATE`、bridge 进程 `COLAB_LAB_STATE` / `COLAB_LAB_PROVIDER_STATUS_DIR` / `BRIDGE_PROVIDER_STATUS_DIR` 与实际挂载一致；按 §7.2 同时检查 canonical（容器内/卷内）与 legacy（宿主）两处文件。

### P3（独立遗留）— `modelscope.json` 过期

- 题述目录中 `modelscope.json` 过期属于 modelscope 发布心跳问题，与本 lane colab 产出端/部署缺口无关；本报告未改 modelscope。部署 colab-lab 后若仍 stale，需由 modelscope 对应 lane 单独核查，不影响 colab.json 新鲜度验收。

---

**最终结论**：`colab-lab` beta 已含产出端修复 `f1e517e`（`8a2006b` 合入），bridge beta 已含 dash 消费端修复；两仓 main 已于 23:10Z 前晋级到 beta（`6b1c968` / `ad49480`）。线上剩余缺口是 **GHCR 新镜像重建/核对 → supervisor 部署**。本分支仅交付根因证据、部署命令与部署后验收清单；相关本地测试 **29 passed**，**线上复验待部署后执行**。
`DASH-COLAB-PROVIDER-STATUS-0633-DONE`
