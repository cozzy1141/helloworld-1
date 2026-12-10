# OKX 磁盘预检 /work 缺失回归修复（2026-12-10，branch-only）

- 分支：`fix/okx-preflight-work-missing-20261210`（从 `origin/main` = `68f983e`）
- 范围：仅 colab-lab 仓；不动 bridge / 租约调度，不部署、不重启
- 结论：`okx_disk_preflight` 在 `/work` 不存在时改为**跳过**并记 info，绝不再抛错
  杀死 bootstrap；`/work` 存在时阈值与 BLOCKED 语义完全不变

## 1. 回归根因

`harness/colab_templates.py::_BOOTSTRAP_TEMPLATE` 内的 `okx_disk_preflight()`：

```python
try:
    free = shutil.disk_usage("/work").free / (1024.0 ** 3)
except OSError as exc:          # FileNotFoundError 也是 OSError
    fail("BLOCKED: /work 可用空间探测失败: %s" % exc)   # -> SystemExit(1)
```

新租约上 `/work` 由 bootstrap 后面的 `ensure_roots()` 才创建，闸门却排在
`assert_cpu()` 之后的第一位（任何 clone/下载之前）。于是 `/work` 不存在时
`FileNotFoundError` 被当成“探测失败”，`fail()` → `SystemExit(1)`，
bootstrap 启动数秒即死（2026-12-10 实测 `95bafcb7a11e` / `266745ce6e4d`）。

## 2. 改了什么

`harness/colab_templates.py`

1. 新增模板常量 `OKX_WORK_DIR = "/work"`（探测路径唯一来源，默认值不变）。
2. `okx_disk_preflight(path=OKX_WORK_DIR, usage_fn=None)`：
   - 新增 `usage_fn` 注入点，与 `harness/okx_hygiene.check_free_space` 既有风格一致，
     便于确定性测试（不读真实磁盘）。
   - `FileNotFoundError` / `NotADirectoryError`（路径还不存在）→ 打印
     `__BRIDGE_INFO__ OKX 磁盘预检跳过：… 不存在（新租约尚未创建）`，
     返回 `{"path":…, "free_gib": None, "min_free_gib": 20.0, "ok": True,
     "skipped": True, "reason": "path-missing"}`，**不 fail、不退出**。
   - 其它 `OSError`（如权限）仍走原 `BLOCKED` 分支，保持原语义、不静默放行。
   - 余量 `< OKX_MIN_FREE_GIB`（20 GiB）仍 `fail("BLOCKED: … 可用 x GiB < 20 GiB …")`，
     消息里补上了路径，行为不变。
   - 正常通过时返回 `{"path", "free_gib", "min_free_gib", "ok": True, "skipped": False}`。
3. bootstrap 调用点 `disk_preflight = okx_disk_preflight()` 未动（仍无参、仍在
   `node_version = expose_node()` 之前），`__BRIDGE_DISK_PREFLIGHT__` JSON 行照旧输出。

不改 `harness/okx_hygiene.py`：`clone_lane()` 的 `check_free_space("/work")` 运行在
bootstrap `ensure_roots()` 之后（`/work` 已存在），本次回归不经过该路径。

## 3. 测试

新增 `tests/test_okx_preflight_work_missing.py`（7 个用例，全部通过）。做法是从
`executor_lease.build_bootstrap()` 渲染出的真实 bootstrap 源码里用 `ast` 抽出
`fail` / `okx_disk_preflight` 再 exec，**测的就是生产渲染结果**，不在测试进程里跑
bootstrap 顶层代码、不联网、不读真实 `/work`：

| 用例 | 覆盖 |
| --- | --- |
| `test_work_missing_skips_without_killing_bootstrap` | 真实 `shutil.disk_usage` + 不存在的临时目录 → `skipped=True`，无 `SystemExit`，只有 `__BRIDGE_INFO__` |
| `test_work_missing_via_usage_fn_skips_too` | 探测函数抛 `FileNotFoundError` → 同样跳过，无 `__BRIDGE_ERROR__` |
| `test_work_present_with_enough_space_passes` | 余量 100 GiB → 返回 `ok/skipped=False`，字典逐键断言 |
| `test_work_present_but_insufficient_space_still_blocks` | 余量 1 GiB → `SystemExit(1)` + `BLOCKED` + `< 20.00 GiB` |
| `test_other_oserror_still_blocks` | `PermissionError` → 仍 `BLOCKED`（不静默放行） |
| `test_default_path_and_bootstrap_call_unchanged` | 默认 `/work`、调用点仍在任何 clone 之前、渲染结果可 `compile` |
| `test_rendered_preflight_runs_against_real_filesystem` | 真实目录 + 真实 `disk_usage` → 真检查、不误判 skipped |

`tests/test_okx_disk_hygiene.py`：仅把既有断言
`"def okx_disk_preflight():"` 更新为新签名
`"def okx_disk_preflight(path=OKX_WORK_DIR, usage_fn=None):"`（该断言只校验函数存在）。

### 结果（在推送提交 `423f152` 的干净 worktree 上复跑，不含同目录其它 lane 的未提交改动）

```
$ python3 -m pytest -q tests/test_okx_preflight_work_missing.py tests/test_okx_disk_hygiene.py
13 passed

$ python3 -m pytest -q tests/test_bootstrap_credstage.py tests/test_bootstrap_sha_hardfail.py \
    tests/test_codex_bootstrap_install_20261209.py tests/test_kaggle_bootstrap_pi_acp_mjs.py \
    tests/test_kaggle_bootstrap_register_wiring.py tests/test_plug_provider_bootstrap.py
25 passed

$ python3 -m pytest -q      # 全量，干净提交
25 failed, 1626 passed, 8 skipped, 66 subtests passed
```

全量 25 个失败与 `68f983e` 基线**完全一致**（同一批文件、同样数量），全部是既存
环境性失败，与本改动无关：

- `ModuleNotFoundError: No module named 'mcp_server_colab_exec'`
  （`test_login_*` / `test_run_remote` / `test_remote_runner` / `test_colab_auth`）；
- 依赖 `HOME` / 可选依赖探测的断言（`test_env_report`、`test_config`，本机 `HOME=/tmp`）。

注意：本工作区 `/work/colab-lab` 里有**另一个 lane 未提交的** `harness/executor_lease.py`
+ `tests/test_executor_lease.py`（`GitCredentialsMissing` 预检）。它们会把共享
worktree 里的失败数抬到 41（多出 16 个 lease/admin/rotation 失败，报
`executor_lease.GitCredentialsMissing: … /home/collin/newapi/.secrets/git-credentials`）。
本 lane 未改、未 stage、未提交这两个文件；上表数字来自只含本 lane 提交的干净 worktree。
早期 `test_okx_disk_hygiene.py::{test_clone_lane_…, test_sweep_…}` 报
`RuntimeError: 找不到可用的 okx 源仓库`（本机当时没有 `/work/okx` 老克隆）；
`/work/okx` 就位后这两个既存用例也通过。

## 4. 真实渲染冒烟

```
default /work -> {'path': '/work', 'free_gib': 104.257, 'min_free_gib': 20.0, 'ok': True, 'skipped': False}
__BRIDGE_INFO__ OKX 磁盘预检跳过：/definitely-not-here 不存在（新租约尚未创建）
missing dir   -> {'path': '/definitely-not-here', 'free_gib': None, 'min_free_gib': 20.0, 'ok': True, 'skipped': True, 'reason': 'path-missing'}
```

即 `/work` 缺失时 bootstrap 继续往下走（`ensure_roots()` 随后会创建 `/work`），
存在时空量判断照旧。

## 5. 影响与后续

- 逆向操作（回滚 68f983e）可以不再需要：本修复补上后，OKX 磁盘闸门可以重新部署。
- 若控制面/别处将来要解析 `__BRIDGE_DISK_PREFLIGHT__`：跳过分支的 `free_gib`
  为 `null`、并带 `skipped: true`；已在仓内做过 grep，目前没有解析方。
- 未部署、未重启、未合入 `main`；只推送本分支待审。
