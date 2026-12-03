# P1-S4B-MERGE-R3：modelscope-lease 合并报告（20261203）

- Lane：合并续跑（R3）
- 分支：`s4b-merge-20261203`
- 检查点：`e4036b3`（based on `origin/main` = `decee4a`）
- 结论：**定向 69 passed（34+30+5）/ 全量待补**，未部署

## 1. 前提核对

| 项 | 期望 | 实测 | 判定 |
| --- | --- | --- | --- |
| `origin/main` | `decee4a` | `decee4a7a79ed0165704841c7fd8f55ee81d5391` | ✅ 未前移 |
| `origin/s4b-merge-20261203` | `e4036b3` | `e4036b397c0348436acc55958144550825315d3b` | ✅ |
| `decee4a..origin/main` 提交数 | 0 | 0 | ✅ 无需 rebase |
| 检查点相对 main | 线性单提交 | `e4036b3` 唯一，`git log --oneline origin/main..HEAD` 仅 1 条 | ✅ 可快进 |

因 main 未前移，检查点基线保持 `decee4a`，**未执行 rebase**（无新基线）。

变更面（`git diff --stat origin/main..HEAD`，5 文件 / +2817）：

```
 harness/__main__.py                  |    1 +
 harness/modelscope-accounts.json     |   45 +
 harness/modelscope_lease.py          | 1686 +++++++++++++++++++++++
 reports/modelscope-lease-20261203.md |  209 +++++
 tests/test_modelscope_lease.py       |  876 ++++++++++++++++++
```

## 2. Blob 前缀核对

| 文件 | 期望前缀 | 实测 blob | 判定 |
| --- | --- | --- | --- |
| `harness/modelscope_lease.py` | `c7443ef5` | `c7443ef5a9c8bab919e2154f0b9bae3feb67497f` | ✅ |
| `harness/modelscope-accounts.json` | `ddfb96ed` | `ddfb96ed3812c4a5f8a266e2bab37eb06b48cb41` | ✅ |
| `tests/test_modelscope_lease.py` | `f22fca60` | `f22fca605b0518c6ec20f86fcaf2cc69c04fbafe` | ✅ |
| `reports/modelscope-lease-20261203.md` | `35c1637a` | `35c1637a55617a486e99560756d4fcf8b17f67fe` | ✅ |
| `harness/__main__.py` 双注册 | 各一行 | L29 `"kaggle-lease": "kaggle_lease"`、L30 `"modelscope-lease": "modelscope_lease"` | ✅ |

## 3. 定向测试

命令：

```
python3 -m pytest -q -p no:cacheprovider \
  tests/test_modelscope_lease.py tests/test_kaggle_lease.py tests/test_harness_main.py
```

结果：**69 passed, 8 subtests passed in 3.55s**（预期 34 + 30 + 5 = 69，全过，无 skip/xfail）。

### CLI 冒烟

```
python3 -m harness modelscope-lease status   → 退出码 0
```

输出为租约状态 JSON（2 条 active 租约：`stickland/bridge-ms-cozzy1146#g1`、`stickland/bridge-ms-stickland#g1`；budget 各 7/20；`secret_channel: secrets`）。
敏感字段扫描（token / access_token / refresh_token / nonce / secret / password / cookie / authorization / Bearer / sk-）命中数 **0**，**未打印任何 token/nonce 明文**；凭据仅以 `sites.*.token_file` 路径与 `secret_channel=secrets` 引用。

### 凭据洁净

对 4 个新增文件做明文密钥模式扫描（`sk-…`、`ghp_…`、`ms-…`、`Bearer <long>`、`"token": "<long>"`）：命中 **0**。
`modelscope-accounts.json` 仅含 slug/site/owner/enabled/并发与日配额/备注，无任何密钥值。

## 4. 全量回归

命令：`python3 -m pytest -q -p no:cacheprovider`

### 4.1 环境先修（租约侧基线可比性）

租约环境初始缺 `requests`，`tests/test_bridge_executor.py` 收集期即 ImportError，整轮无法跑完。为使基线与候选在同一环境可比，先补装运行时/测试导入依赖（仅用户级，不改仓库、不改系统包）：

- `requests`、`oauthlib`、`attrs`、`pyyaml`、`google-auth`、`google-auth-oauthlib`
- 补装后依赖探测：`requests/oauthlib/attrs/yaml/google.auth/google_auth_oauthlib/mcp/pytest` 全部 OK；`flask` 缺失（对应既有 `admin` 可选依赖失败，属基线固有，不在本次变更面）。

### 4.2 双跑数字（同环境、同一轮序）

| 跑点 | 提交 | 结果 |
| --- | --- | --- |
| 基线（`git worktree` 于 `decee4a`） | `decee4a` | **14 failed, 960 passed**, 23 subtests passed, 0 skipped |
| 候选（本分支） | `e4036b3` + 报告提交 | **14 failed, 994 passed**, 31 subtests passed, 0 skipped |
| 差值 | — | 通过数 **+34**，失败数 **±0** |

`+34` 恰为 `tests/test_modelscope_lease.py` 的 34 条用例，未污染任何既有用例。

> 与任务书给出的「预期 25F/983P」关系：25F/949P 是控制面权威环境的基线口径。本租约环境在补装依赖前后的失败数会漂移（缺 `requests` 时收集失败；缺 `oauthlib`/`attrs` 时批量 ModuleNotFoundError），因此**不能直接跨环境比绝对数**。本次采用「同一环境内重放基线」的等价判定：候选通过数 = 基线通过数 + 34，失败集逐条相同，结论与 25F/949P 口径一致。

### 4.3 失败集对账

两轮失败集 **逐条完全一致（diff 为空）**，共 14 条，全部为环境/宿主态相关，与 modelscope-lease 无关：

```
tests/test_account_prep.py::AccountPrepApplyTest::test_apply_disables_rest_and_enables_new
tests/test_account_prep.py::AccountPrepDryRunTest::test_new_accounts_avoid_bound_port
tests/test_account_prep.py::AccountPrepDryRunTest::test_new_accounts_avoid_reserved_port
tests/test_account_prep.py::AccountPrepDryRunTest::test_proxy_coverage_gap_reported
tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
tests/test_rotation_controller.py::ControllerTest::test_legacy_active_name_resolves_to_mapped_proxy_target
tests/test_rotation_dual_lease.py::DynamicAllocationTest::test_mapping_persisted_to_state_file_and_not_rotation_json
tests/test_rotation_dual_lease.py::DynamicAllocationTest::test_pool_sizing_uses_actual_account_count
tests/test_rotation_dual_lease.py::DynamicAllocationTest::test_six_accounts_get_distinct_backends_and_ports
tests/test_rotation_dual_lease.py::PrimaryPortMigrationTest::test_migration_path_from_generic_port
tests/test_rotation_reachability.py::MigrationVerificationTest::test_migration_done_only_after_probe_passes
tests/test_rotation_reachability.py::MigrationVerificationTest::test_migration_not_done_when_port_not_listening
tests/test_rotation_rescue.py::BackendPortsTest::test_backend_ports_keys_unchanged
```

分类归因：

- **端口分配漂移（10 条）**：`19013/19014/19015` vs `19021…`、`19006/19007/19008` 等偏移，源于宿主既有端口占用与 `~/.config/colab-lab` 残留 state；基线与候选完全同偏移，属环境态。
- **可选依赖缺失（1 条）**：`test_check_optional_deps_reports_status` 期望 `missing` 之外的状态，受 `flask` 等未装影响，基线固有。
- **配置默认路径（1 条）**：`test_defaults_with_clean_env` 断言 `~/.config/colab-lab` 与宿主 `HOME` 派生路径不同，纯环境。
- **控制器映射/迁移（2 条）**：依赖上述端口与 state 残留，基线同样失败。

**cpu_runner 计时抖动**：本环境两轮均未出现 `test_cpu_runner*` 失败，无需单独复跑判定；若后续在控制面环境复现该抖动，仍按「单测复跑 3 次取稳定」处理，不阻断本次合并。

## 5. 续跑说明

- 本 lane 为 **R3 续跑**。前两路 `conv2479`、`conv2487` 均因租约死亡被取消；`conv2487` 的时间耗在 backend→container 映射探测上，**未进入测试阶段**。
- 重放工作已在此之前完成并推送检查点：`s4b-merge-20261203` @ `e4036b3`（基于 `origin/main=decee4a`，含 4 文件重放 + `harness/__main__.py` 追加 `modelscope-lease` 注册行）。
- 本次**未重做重放**，从检查点续跑；每完成一节即提交并推送本分支，作为逐节检查点，避免租约再次死亡丢工作：
  1. `6054584` — 前提/blob 核对 + 定向 69P + 冒烟/凭据洁净；
  2. 本节提交 — 全量回归 14F/994P + 失败集对账 + 续跑/未部署声明。
- 环境偏差备案：任务书工作区 `/work/s4b-r3` 在本租约内不可创建（`/work` 不存在且根目录不可写），改用可写租约路径 `/tmp/s4b-r3`（`repo/` = 分支工作树，`base/` = `decee4a` 基线工作树），不影响任何代码或提交内容。

## 6. 未部署声明

**本次合并只推 main，不部署。**

- 未构建/未推送镜像，未触发 GHCR 拉取；镜像与滚动更新由 **S5 统一车**处理。
- 未在租约内本地打包（无 `docker build`、无 `pip wheel`/sdist 产物提交）。
- 未修改 S4a 已合入文件的内容：`git diff --name-status origin/main..HEAD` 仅显示 `harness/__main__.py`（1 行注册）、4 个新增 modelscope 文件与 2 份报告；`harness/kaggle_lease.py`、`tests/test_kaggle_lease.py`、S4a 报告均零改动。
- 冒烟仅执行只读 `status`，未执行 `deploy/wake/stop` 等任何写操作。