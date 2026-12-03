# S3 bootstrap 补修合入 main — 合并报告（2026-12-03）

本刀仅做**合入**：把 `s3-bootstrap-fix-20261203 @75bc205` 合入 `origin/main` 并推远端。
**未部署、未拉/建任何 Docker 镜像、未本地打包**（部署统一走 S5 GHCR 车）。无任何密钥/token/nonce
明文被读取或写入本报告。

## 1. 前提守卫（Gate0）

`git ls-remote` 核对（开工与合并前两次一致）：

| ref | commit |
|---|---|
| `refs/heads/main` | `7d6a5cb7355546ab6b7ee783b4d0f798d3228887` |
| `refs/heads/s3-bootstrap-fix-20261203` | `75bc2059b4acc309d0e774fcc3331dad46ce5394` |
| `refs/heads/feat/lease-params-h1-20261203` | `1006cf9b4960b316cc20e8e846f40b1c6b830978` |

- `1006cf9`（H1）**是** main 祖先：`git merge-base --is-ancestor 1006cf9 origin/main` → 是。
- `75bc205` **不是** main 祖先（main 尚未合入）：`--is-ancestor` → 否。故本刀执行合入，非重复合入。
- 无停工条件触发。

## 2. 合并（merge-tree 预演 + 实际合并）

- 合并基：`d0c110d`（75bc205 与 main 的 merge-base）。
- 预演：`git merge-tree --write-tree origin/main 75bc205` → **RC=0，干净**，结果树 `7f757842a910c88a29c79fde1d1b7d476cda00d1`。
- 实际合并：`git merge --no-ff 75bc205`，`ort` 策略，**无冲突**（RC=0），改动文件恰好 5 个：

```
 harness/kaggle_lease.py              |  45 ++++-
 harness/modelscope_lease.py          | 281 +++++++++++++++++++++++++++--
 reports/s3-bootstrap-fix-20261203.md | 298 ++++++++++++++++++++++++++++++++
 tests/test_kaggle_lease.py           |  95 ++++++++++-
 tests/test_modelscope_lease.py       | 323 ++++++++++++++++++++++++++++++++++-
```

- **合并提交**：`e8c5d9c36cb517b18c357280318e111e14900221`
  - 父提交：`7d6a5cb7355546ab6b7ee783b4d0f798d3228887`（main 前头）+ `75bc2059b4acc309d0e774fcc3331dad46ce5394`（分支）。
  - 合并树 `git rev-parse HEAD^{tree}` = `7f757842…`，与 merge-tree 预演树**逐字节一致**。
  - `75bc205` 现为合并提交祖先（`--is-ancestor 75bc205 HEAD` → 是）。

## 3. 全量回归：双侧失败集 diff（同一环境）

环境：`PYTHONPATH=/work/deps-a23ba5`（mcp<2 = 1.30.0 栈）+ `mcp-server-colab-exec 0.1.0`，
命令 `python3 -m pytest -q -p no:cacheprovider --junitxml=…`。junitxml 落盘，失败集由 XML
解析（failure+error）后归一化排序，tail 仅作参考。

| 侧 | collected | failed | passed |
|---|---|---|---|
| 基线 main（`7d6a5cb`，此即 F0） | 1095 | **4** | 1091 |
| 合并树（`e8c5d9c`，F1） | 1118 | **4** | 1114 |

- **通过数增量：+23**（1091→1114），collected 增量 **+23**（1095→1118），与复验预期 +23 量级吻合。
- **失败集 diff：空**（F1 无新增失败，F0 无被解决项，逐条一致）。

F0 = F1（4 条，逐条相同）：

```
tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
tests/test_env_report.py::CollectHostTest::test_keys_present
tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
```

> 说明：此 4F 集与本仓 H1 合并基线证据 `reports/h1-base-failsets-388e5f3.txt` **完全一致**，
> 属既有环境相关失败（本机 `/content` 存在、可选依赖探测状态、clean-env 默认值），与本次合入无关。
> 任务书里的“约 9F”是 d0c110d 时代旧口径；H1 落地后基线已变（4F/1091P），以本刀实测 diff 为准。
> `test_cpu_runner` 本刀**未红**（见 §4），故无需 flake 重跑 3 次定性。

## 4. 定向套件（合并树，逐个 passed）

| 套件 | 结果 |
|---|---|
| `tests/test_modelscope_lease.py` | **52 passed** |
| `tests/test_kaggle_lease.py` | **35 passed** |
| `tests/test_claim.py`（claim 相关） | **26 passed** |
| `tests/test_cpu_runner.py`（cpu_runner 相关） | **19 passed**（未红，无 flake） |
| `tests/test_admin_lease_routes.py` | 14 passed |
| `tests/test_executor_lease.py` | 84 passed |
| `tests/test_lease_params.py` | 35 passed |
| `tests/test_rotation_dual_lease.py` | 25 passed |

全部 RC=0，bootstrap 相关四件套（modelscope/kaggle/claim/cpu_runner）全绿。

## 5. 合并树抽查：V2 wrapper 与 V5-A 注入

**V2 — pi-acp 包装器 shebang + 0755**（生成 app.py 模板 `APP_PY_TEMPLATE` 内，逐条命中）：

- wrapper 首行 `#!/usr/bin/env node`（shebang 存在）。
- `createRequire(import.meta.url)` 加载 CJS bundle（`.mjs` 桥接 `.cjs`）。
- `os.chmod(PI_ACP_MJS, 0o755)` 强制可执行位。
- `_dest_mode`：`.mjs`/`.sh` → `0o755`，`.cjs` → `0o644`。
- 并由 `tests/test_modelscope_lease.py:748-755/775/787` 实际渲染落盘后 `stat` 断言 0755 + shebang 首行，测试全绿。

**V5-A — 每代 BRIDGE_LEASE_ID / BRIDGE_RUNTIME_ID 注入**：

- `StudioNonceChannel.inject(...)` 每代把 `BRIDGE_LEASE_ID`、`BRIDGE_RUNTIME_ID` 通过 secrets/variables
  通道注入（第 2 代重新注入新 id，wake 同代沿用既有 id；不落空间文件）。
- 运行时实测：gen1 注入 `BRIDGE_LEASE_ID=LEASE-42 / BRIDGE_RUNTIME_ID=modelscope-runtime-7`；
  gen2 注入 `LEASE-99 / modelscope-runtime-8` —— 逐代刷新，键序为
  `BRIDGE_CLAIM_NONCE, BRIDGE_CLAIM_URL, BRIDGE_CLAIM_BACKEND, BRIDGE_LEASE_ID, BRIDGE_RUNTIME_ID`。
- 执行端 `/v1/health` 侧 env 归一化：`env["BRIDGE_LEASE_ID"]/["BRIDGE_RUNTIME_ID"]` 显式写空串兜底，
  避免继承上一代；由 `tests/test_modelscope_lease.py:606-610/677-679/912` 覆盖，全绿。

结论：两项修复在合并树上均**存在且行为正确**，与分支自测/独立复验口径一致。

## 6. 声明

- 本刀**未部署**、**未拉/建 Docker 镜像**、**未本地打包**（部署留 S5 GHCR 统一车）。
- 未读取/打印任何密钥、token、nonce 明文；未做 env 全量转储。
- 合并提交所含树 = merge-tree 预演树；`75bc205` 祖先关系成立。

## 7. 参考

- 分支修复记录：`reports/s3-bootstrap-fix-20261203.md`（随合并进入 main）。
- H1 基线失败集证据：`reports/h1-base-failsets-388e5f3.txt`。
