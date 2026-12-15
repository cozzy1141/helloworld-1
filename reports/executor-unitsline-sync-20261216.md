# Executor units-line deploy sync (2026-12-16)

Lane: `lane-unitsline0633`
Branch: `fix/executor-unitsline-deploy-sync-20261216`
Base beta: `6b1c968a7853aa6a0416eea65a45e3d80bf017ad` (`Merge fix/kaggle-stagger-verify-20261216@27267fd into beta`)
Completion marker: `EXECUTOR-UNITSLINE-SYNC-0633-DONE`

## Gate0

- host `0753785ecbf3`（不是控制面 `hcss-ecs-47d5`），uid=0，`/work` 存在
- 隔离目录 `/work/executor-unitsline-sync-0633-0753785e`；临时目录
  `/tmp/lane-lane-unitsline0633/`；未共享其他 lane 的 checkout
- `/` overlay 约 106G 可用（>=20G）
- 远端 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`
  经 broker 凭据访问；未打印/修改凭据值
- 本 lane 无法访问控制面主机/容器，未对生产环境做任何写入

## Backtest 口径（5377）

在本次租约的 `/work/.executor/` 只读复核：

- 目录含 `evidence.json`、`state.json`、`executor.snapshot.json`、`units/`、`cache/`，
  **没有** `evidence.line`（`ls -la /work/.executor/evidence.line` 为 No such file）
- `evidence.json`：
  - `ts_iso=2026-12-15T21:58:22Z`
  - `marker=__EXECUTOR_UNITS__`
  - `profile=default`
  - `config_source=image`，`config_path=/app/executor.yaml`
  - `config_sha256=ba535f2da24659e99277cc1a456e2555f1218b6890f2a31ed79c154e0a2aa7c0`
  - `unit_count=2`
  - **无** `evidence_line` / `evidence_line_path` / `evidence_line_ok` 字段
- `state.json` **无**任何 `evidence_line*` 字段（也没有 `evidence_line_ok`/`evidence_line_error`）
- 对照 beta：`703a323c2f0827d81a89811ff10de1796b46930a`
  （`executor: emit units evidence line with source/profile and persist sibling`）
  与 `f12fb4b49bda1df78a2979ab6b2b713d831df543` 已在 beta 历史中，相关测试
  也通过；因此“beta 代码缺失”不成立，缺口在**控制面 bootstrap 实际嵌入的 loader 源文件**。

## 根因

1. `harness/executor_lease.py::_executor_bundle()`（line 2193）在 line 2264 直接读取
   `Path(executor_loader.__file__).read_text(encoding="utf-8")` 作为 bootstrap 的 loader 源码。
2. `build_bootstrap()`（line 2330）在每次新租约认领 / `restart_serve` 时重新调用
   `_executor_bundle()`，没有进程级缓存；所以控制面 checkout/镜像里的
   `executor_loader.py` 是什么版本，新租约就嵌入什么版本。
3. 5377 的新租约 evidence 没有 `evidence_line*`，且 beta 已有
   `EVIDENCE_LINE_FILE_NAME`/`units_evidence_payload`/`_persist_evidence_line`
   （`harness/executor_loader.py:47/780/817`），说明控制面正在使用的
   `executor_loader.py` 仍是 pre-`703a323`。
4. 控制面同步链路没有自动把 beta 更新到运行中的 loader：本仓
   `.github/workflows/docker.yml` 仅在 push `main` / `v*` 构建并推送镜像，
   合并到 beta 不会自动重建/更新控制面。

### 离线复现真实旧 loader

从本仓库 git 对象取出 `703a323^:harness/executor_loader.py`（1311 行，无
`EVIDENCE_LINE`），临时放到
`/tmp/lane-lane-unitsline0633/stale_executor_loader.py`（sha256 `a66dace69c73...`）：

- 临时把 `executor_lease.executor_loader.__file__` 指向该文件后调用
  `_executor_bundle(LeaseConfig())`：
  `bundle_source_has_EVIDENCE_LINE=False`，embedded source sha256 `a66dace69c73...`
  ——与 5377 的现象一致
- `sync_executor_loader.py --check --target <该文件>`：
  `contract: FAIL (evidence.line=False evidence_json_line=False state_ok=None)`，
  `status: STALE`，rc=1

## 可执行同步路径（本次修复）

新增 `harness/sync_executor_loader.py`（不修改现有 loader/lease 运行时逻辑）：

- 默认 `--check` 只读；`--apply` / `--rollback` 必须显式指定
- **行为探针**：在隔离子进程里用空 profile 真实执行
  `ExecutorLoader.install()`，要求 stdout 恰好一行 `__EXECUTOR_UNITS__=`、同目录生成
  `evidence.line`、`evidence.json` 带 `evidence_line`/`evidence_line_path`、
  `state.json.evidence_line_ok=true`；探针失败（包括旧 loader）绝不覆盖
- **原子替换**：同目录临时文件 + fsync + `os.replace`，保留 mode/owner；
  目标路径不解析 symlink（保证 `/proc/<pid>/root/...` 写到运行中容器而不是宿主根）
- **备份与回滚**：默认备份
  `/tmp/executor_loader.py.bak-<旧sha12>-<UTC>-<pid>`；替换后再探针，失败自动还原；
  `--rollback --backup <path>` 可恢复
- **防降级**：目标已能产出 `evidence.line` 但字节与候选不同，`--apply` 默认拒绝，
  需显式 `--force`
- 支持 `--target <live file>` 与 `--target-repo <repo root>`；文档给出控制面宿主
  checkout 与容器 `/proc/<pid>/root/app/...` 两种目标路径
- 生效边界：`_executor_bundle()` 每次 bootstrap 重新读盘，替换后**下一条新租约**
  即嵌入新 loader，无需重启；已在运行的租约不改写
- 持久化注意：`/proc/<pid>/root/app/...` 热替换只对当前容器可写层生效；容器从旧镜像
  重建会恢复旧 loader。长期仍需把修复合入发镜像分支并重建镜像（或更新控制面
  checkout），重建后重跑 `--check`

使用说明已写入 `docs/EXECUTOR.md` §11.8。

### 离线验证同步链路

对上面真实旧 loader 执行：

1. `--apply` 成功，备份路径打印，目标 sha256 变为
   `a471b7049cd1a4f2923f961addaab850a21a5a7f43b3327ba6f52e334cc42af0`
2. 再次把 `executor_loader.__file__` 指向目标并调用 `_executor_bundle()`：
   `bundle_source_has_EVIDENCE_LINE=True`、`bundle_source_has_units_payload=True`，
   embedded source sha256 `a471b7049cd1...`
3. 对嵌入源码再跑行为探针：`embedded_probe_contract=True`、
   `embedded_evidence_line_ok=True`（真实产出 `evidence.line`）
4. `--check` 输出 `status: UP_TO_DATE`，rc=0

以上均为离线临时目录模拟，**不是**生产控制面执行。

## 测试结果

新增 `tests/test_executor_loader_sync_20261216.py`（6 个离线用例），覆盖：
新 loader 探针通过；pre-703a323 loader 探针拒绝；check→apply→rollback；
已具备 evidence.line 的目标无 `--force` 拒绝覆盖；旧 source 拒绝覆盖并保留 target；
同步后 `_executor_bundle()` 立即嵌入新 loader 且嵌入源码真实产出 evidence.line。

目标测试命令：

```
python3 -m pytest -q \
  tests/test_executor_loader_sync_20261216.py \
  tests/test_executor_units_line_20261215.py \
  tests/test_executor_evidence_line_warn_20261215.py \
  tests/test_executor_evidence_persist_20261214.py \
  tests/test_executor_lease.py \
  tests/test_executor_loader_phase1_20261212.py \
  tests/test_executor_runtime_config_20261214.py
```

结果：**249 passed, 23 subtests passed in 95.58s**（含新文件 6 passed）。

## 部署后在线复核（未执行，需在控制面/新租约侧完成）

本 lane 不声称生产已修复；以下项目必须在部署同步后单独验证：

1. 在含修复的 beta checkout 运行
   `sync_executor_loader.py --check --target <控制面实际取源文件>`，记录 source/target
   sha256 并确认为 `UP_TO_DATE`（rc=0）。
2. 执行 `--apply`（或按流程重建/更新控制面镜像与 checkout）后，再跑一次 `--check`；
   记录备份路径。
3. **触发一条全新的租约**（不要复用已有租约），检查其 `/work/.executor/`：
   - `evidence.line` 存在且非空，内容以 `__EXECUTOR_UNITS__=` 开头
   - `evidence.json` 含 `evidence_line`、`evidence_line_path`（及 `config_source` /
     `profile` / `unit_count` 等原字段）
   - `state.json` 含 `evidence_line_ok=true`、`evidence_line_path`，且
     `evidence_line_error` 为空/缺失
   - 不再出现只有 `evidence.json` 而没有 `evidence.line` 的 5377 形态
4. 控制面日志中不再出现 `__EXECUTOR_EVIDENCE__` 的 `evidence.line` 落盘失败告警；
   必要时确认本次 bootstrap 日志来自新 loader。
5. 若采用 `/proc/<pid>/root/app/...` 热同步：验证下一条新租约生效后，另需确认
   控制面镜像/checkout 已持久化包含修复；容器重建后再次执行第 1 步，防止回退。

## 新问题

- **beta 到控制面运行中 loader 的部署链路仍未自动同步**：证据为
  `.github/workflows/docker.yml` 仅在 push `main` / `v*` 构建镜像，beta 合并后
  控制面 checkout/镜像不会自动更新；本次只提供经行为探针校验的单文件同步/回滚工具，
  `/proc/<pid>/root` 热替换还会在容器从旧镜像重建时回退。影响：若只合并 beta 而不
  更新控制面或重建镜像，新租约仍会嵌入旧 loader，5377 现象可复发。建议：按流程把
  beta 合入发镜像分支并重建镜像（或更新控制面 checkout），部署后运行
  `sync_executor_loader.py --check` 作为门禁；长期可在控制面部署步骤中加入该检查。
