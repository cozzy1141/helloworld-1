# 新租约 bootstrap staging 完整性：okx_hygiene + gitcred 自检（OKX-HYGIENE-STAGING-20261215）

分支：`fix/lease-staging-okx-hygiene-20261215`（base `beta` = `7837290`，只推本分支，未合入 beta/main，未部署、未重启容器）。
范围：修复“租约轮换后新 lease 缺 `okx_hygiene` 模块、缺 `/work/gitcred-stage`
或 capability 不可用，导致 OKX lane 整轮 Gate0-2 失败/浪费”的 staging 完整性问题。
不写入真实凭据；不改 cred-broker enabled 状态。

## Gate0

- 主机：`55a79afdfda1`（非 `hcss-ecs-47d5`），`/work` 存在且可写。
- `df /`：overlay 108G，已用 12G，**可用 97G**（>=20G）。
- staged 凭据 `git ls-remote origin refs/heads/beta`（仓库 `colab-lab`）：rc=0，
  `beta=7837290f980095141fd59f12d5363f91471fe8ab`。
- 隔离目录 `/work/colab-okx-staging-1006`；临时文件仅在 `/tmp/lane-okx-staging-1006/`。
- 未读取/输出任何凭据值。

## 根因

1. 租约 bootstrap（`colab_templates._BOOTSTRAP_TEMPLATE` / `provider_bootstrap`）
   只负责 bridge 二进制、cred shims、git 凭据和 `okx_lane_sweep()` 维护 cell，
   **从未把 `okx_hygiene` 模块下发/落盘到新租约**。`okx_hygiene.lane_instructions()`
   默认指向 `/work/colab-lab/harness`，但新轮换租约没有 colab-lab checkout
   （实测租约只有 `/work/.colab-lab/pi-acp-pkg.sha256`），于是“无 okx_hygiene 模块”。
2. git 凭据 staging 失败时 bootstrap 虽会 `fail()`，但没有统一的 staging 自检
   证据行，无法从一次 bootstrap 输出直接区分“harness 模块缺失 / gitcred 缺失 /
   capability 缺 key”；同时 provider generic 默认关闭 staging 的路径与租约路径
   缺少同一份 `ready` 口径。

## 改动

| 文件 | 改动 |
| --- | --- |
| `harness/staging_bundle.py`（新） | 租约 staging 清单：`STAGE_DIR=/work/.colab-lab/harness`，`STAGED_HARNESS_MODULES=("okx_hygiene.py",)`；`stage_sources()` 读取非秘密模块源码并做 base64 编码（避免裸源码中的 `disk_usage` 等字符串进入 bootstrap cell 文本）。 |
| `harness/colab_templates.py` | 新增 `_STAGING_BUNDLE_TEMPLATE`：`stage_harness_modules()` 原子写入模块（0644，记录 path/bytes/sha256）；`staging_self_check()` 统一校验 harness 模块 + gitcred（staged：`src` 且 `ls_remote_rc==0`；capability：7 个 key 且 `helper_found`），只 stat/读既有结果，不读写凭据内容。colab bootstrap 在 gitcred 之后执行 staging、打印 `__BRIDGE_STAGING__`；任何缺失先打 `STAGING-INCOMPLETE` 与 `ready=false`，再 `fail("staging incomplete: ...")`，gitcred 失败也保留原 `__BRIDGE_GITCRED__ failed ...` 与 `__BRIDGE_ERROR__` 且不报 ready。 |
| `harness/provider_bootstrap.py` | kernel-blocking 渲染同样拼接 staging 模板、注入 `HARNESS_STAGE_DIR/HARNESS_STAGE_SOURCES`，并在 gitcred 后执行同一自检/告警/失败门；未配置 staging 的 generic 路径记 `gitcred.mode=disabled, ready=true` 保持兼容。 |
| `harness/executor_lease.py` | `_executor_render_values()` 注入 `HARNESS_STAGE_DIR/HARNESS_STAGE_SOURCES`，使 colab 租约 bootstrap 自带 `okx_hygiene.py`。 |
| `harness/okx_hygiene.py` | `lane_instructions()` 新增 `DEFAULT_HARNESS_DIR`/`STAGED_HARNESS_DIR`：未显式指定且任务独占 clone 不存在时，若 staging 目录已有 `okx_hygiene.py` 则优先使用。 |
| `docs/OKX-LANE-CHECKOUT.md` | 记录 `/work/.colab-lab/harness` 预置、`__BRIDGE_STAGING__` 证据行与缺失时不报 ready 的行为。 |
| `tests/test_lease_staging_bundle_20261215.py`（新） | 回归测试覆盖：staging 完整（capability 7 key+helper / staged ls-remote rc=0 / base64 解码落盘）、staging 缺失（缺模块、缺 gitcred、缺 key/helper、写盘失败）均 `ready=false` 且 `missing` 明确；generic disabled 不误报；colab 与 kernel-blocking 渲染含 staging 模板且可编译；`lane_instructions` 优先 staged 路径。 |
| `reports/lease-staging-okx-hygiene-20261215.md` | 本报告。 |

## 测试证据（离线，本机）

新回归：

- `python3 -m pytest -q tests/test_lease_staging_bundle_20261215.py`：`10 passed`。

相关套件（改动后）：

- `python3 -m pytest -q tests/test_lease_staging_bundle_20261215.py tests/test_bootstrap_credstage.py tests/test_colab_cred_helper_install_20261215.py tests/test_okx_disk_gate_layer_20261211.py tests/test_executor_lease.py tests/test_plug_provider_bootstrap.py tests/test_gitcred_capability.py tests/test_bootstrap_sha_hardfail.py tests/test_okx_sweep_lifecycle_20261211.py tests/test_codex_bootstrap_install_20261209.py tests/test_lease_bridge_refresh_20261215.py`：`283 passed, 23 subtests passed`。

OKX-HYGIENE-STAGING-DONE
