# Kaggle nonce channel fix2 收口报告

- 分支：`fix/kaggle-nonce-channel-20261203`
- 修复检查点：`eec0048`
- 基线：`d56aa9e`
- 显式远端：`https://github.com/stickland1101/colab-lab.git`
- 范围：仅分支修复与离线验证；未合并 main、未部署、未执行 Kaggle 写 API。

## 修复内容

### 缺陷 1：dataset claim 文档精确四字段

`kaggle/bootstrap.py::read_claim_dataset()` 现在要求 JSON 对象的键集合精确等于：

`{claim_url, claim_backend, lease_id, nonce}`

缺失字段、额外字段、非字符串字段或空字符串字段均返回空配置。定向测试覆盖精确四字段接受与额外字段拒绝，并保留既有缺失字段行为。

### 缺陷 2：移除 relay token 直读旁路

删除 `read_relay_token` 及其专属 `TOKEN_ENV`、`TOKEN_PATHS`、`ALLOW_DATASET_TOKEN` 常量和兼容参数残留。relay token 只在 claim 响应解析后流入内存，并在 `start_bridge()` 中赋给 serve 子进程环境变量；没有独立环境变量或文件读取旁路。

模块静态扫描结果：

- `kaggle/bootstrap.py`：`read_relay_token`、`TOKEN_ENV`、`TOKEN_PATHS`、`ALLOW_DATASET_TOKEN` 均不存在。
- `harness/kaggle_lease.py`：没有 relay token 读取或持久化路径。
- relay token 字段只出现在 claim 响应处理与 `start_bridge()` 的子进程环境赋值相关位置。
- 未在报告或代码中写入任何 token、nonce 或凭据值。

模块 docstring 已更新为三源 claim 契约：environment 成对字段 → Kaggle `UserSecretsClient` → 私有 dataset 四字段文档；nonce 单次使用并受 TTL 约束；relay token 只经 claim 响应进入 serve 子进程环境，永不写入 dataset 或 kernel 代码。

## 测试

### 定向

命令：`python -m pytest -q tests/test_claim.py tests/test_kaggle_lease.py`

结果：**71 passed**。

覆盖新增断言：额外字段 dataset 被拒绝、精确四字段 dataset 被接受、`read_relay_token` 符号不存在；既有 claim 与 Kaggle lease 定向测试全部通过。

### 双侧全量第一轮

两侧使用同一 Python 环境与参数：`python -m pytest -q --junitxml=...`。JUnit 与日志落盘于各自 clone 的 `artifacts/`。

| 树 | collected | passed | failed | skipped | 退出状态 |
|---|---:|---:|---:|---:|---:|
| 修复树 `eec0048` | 1128 | 1103 | 25 | 0 | 1 |
| 基线 `d56aa9e` | 1118 | 1092 | 26 | 0 | 1 |

首轮按 nodeid 排序比较：

- `failure_only_branch = []`
- `failure_only_base` 只有 `tests.test_rotation_controller.ChurnP0ControllerTest::test_legacy_active_name_resolves_to_mapped_proxy_target`

该基线侧独有节点随后在两侧单独复跑均为 1 passed，定性为瞬态端口冲突环境漂移。

### 双侧全量复跑

在上述瞬态节点复跑通过后，两侧使用相同参数再次完整运行并完成 JUnit/log 落盘；由于仍有两侧共同的既有失败，pytest 进程退出状态均为 1。

| 树 | collected | passed | failed | skipped | 退出状态 |
|---|---:|---:|---:|---:|---:|
| 修复树 `eec0048` | 1128 | 1103 | 25 | 0 | 1 |
| 基线 `d56aa9e` | 1118 | 1093 | 25 | 0 | 1 |

复跑失败集按 nodeid 排序比较：

- `failure_only_branch = []`
- `failure_only_base = []`
- `rerun_equal = True`
- 修复树新增失败：**0**

复跑两侧共同的 25 个失败属于当前执行环境既有依赖、运行时或隔离条件差异；没有新增 Kaggle nonce 定向失败。复跑 JUnit 与日志保存在本地 `artifacts/`，未纳入提交。

## 结论

两项 V2 缺陷已在 `eec0048` 修复。定向测试 71 项全绿；双侧全量复跑的排序失败集完全相等，修复树新增失败为 0。修复分支保持 branch-only，未合 main、未部署、未执行 Kaggle kernel push。
