# pi-acp pin 对齐合入报告（2026-12-07）

本刀：colab-lab pi-acp pin 对齐合入（本仓唯一 main 写者）。合入后不部署、不重启服务，GHCR 车由监督执行。
显式远端（唯一依据）：`https://github.com/stickland1101/colab-lab.git`。

## 0. 漂移真相三项（监督 2026-12-07 05:2x 实测，本刀据此，勿再按 306bec7f 验证）

1. bridge-artifacts 现服务新 bundle：`sha256=1477fc8511ebbb9c8f2277b2ba2d49f8b7b0d370392edf99383676e5e4c3f549`（615756B，监督 curl 下载 `sha256sum` 实测）。
2. colab main 漂移提交头 `504fe8df7a14a6cdc6a519484ceef21054265b39`：`harness/artifacts-colab.json` 的 pi-acp-pkg 已是 `1477fc85…`、`required=true`（与服务一致）；但 `harness/modelscope_lease.py` 的 `PI_ACP_PKG_SHA256` 仍残留旧值 `306bec7f…`（漂移提交只改一处 pin，遗漏第二处）。
3. bridge 侧 `internal/artifact/agents.json` 仍 `306bec7f…`；bridge 仓对齐归 stopReason 段3 分支，本刀不碰 bridge 仓（见 §6 待办）。

结论：main 的活 pin 存在“清单已新、代码常量仍旧”的内部不一致，本刀将代码常量对齐到 `1477fc85…`。

## 1. 前提与三头回读（Gate0 v3）

- Gate0 v3：`/work/credstage/.git-credentials` stat=600；复制到 `~/.config/git/credentials` 与 `~/.git-credentials`（均 600）；`credential.helper=store`；`GIT_TERMINAL_PROMPT=0 git ls-remote` rc=0。
- 三头回读（`git ls-remote` 显式远端）：
  - `refs/heads/main` = `504fe8df7a14a6cdc6a519484ceef21054265b39`（未再漂移，与预期一致）
  - `refs/heads/prep/piacp-settled-pin-mergeprep-20261206` = `f7a3b5716756285f97ec6ba28870f18867b13a37`（与预期一致）
  - `refs/heads/merge/piacp-pin-align-20261207` = 合入前不存在（本刀新建）

## 2. 骨架与对齐提交

- 骨架（空提交，先推）：`85c9dc9` `chore(piacp): pin-align skeleton (branch merge/piacp-pin-align-20261207, base main 504fe8d)`
- 对齐提交：`659745c` `fix(piacp): align modelscope_lease PI_ACP_PKG_SHA256 to 1477fc85 (match artifacts-colab.json); import prep 3988 report verbatim`
  - `harness/modelscope_lease.py`：`PI_ACP_PKG_SHA256` `306bec7f…` → `1477fc8511ebbb9c8f2277b2ba2d49f8b7b0d370392edf99383676e5e4c3f549`（活 pin，必须改）。
  - `harness/artifacts-colab.json`：已是 `1477fc85…`、`required=true`，本刀不改（回读确认未回退）。
  - `reports/piacp-settled-pin-mergeprep-20261206.md`：从 prep `f7a3b57` 逐字并入（原文保留，其断言为 3b04c78 时点历史事实，非现时断言）。

## 3. 306bec7f 全仓登记表（合入后 main 树 `659745c` 逐处判定）

活 pin（代码/配置）中的 `306bec7f`：0 处（已全部对齐为 `1477fc85…`）。
残留 `306bec7f` 仅存在于历史报告文本，逐处判定为“历史记录，保留不改写”：

| 文件 | 行 | 性质 | 判定 |
| --- | --- | --- | --- |
| reports/piacp-settled-pin-mergeprep-20261206.md | 10,12,42,56,59,60,72,103 | prep 3988 报告（3b04c78 时点历史事实） | 保留原文（禁止改写冒充现时断言，见 §5 取代说明） |
| reports/piacp-settled-repin-merge-20261207.md | 8,10,20,25,27,37,70,74,114 | 前序 settled-repin 合入报告（历史事实） | 保留原文（历史记录） |

（登记方式：`git grep -n '306bec7f' 659745c -- .`，共 17 处，全部落在上述两个历史报告文件内。）

## 4. 双侧对账（基线 main 504fe8d vs 候选 659745c，全量 pytest）

- 基线 `504fe8d` 全量：`26 failed, 1372 passed, 8 skipped in 330.67s`。
- 候选 `659745c` 全量：`26 failed, 1372 passed, 8 skipped in 327.22s`。
- 两侧共有失败（环境性，与本刀无关）：`mcp_server_colab_exec` 模块缺失导致的 `test_colab_auth / test_login_* / test_run_remote / test_remote_runner`、`test_admin_app::test_check_optional_deps_reports_status`、`test_config::test_defaults_with_clean_env`、`test_env_report`（2）等，共 25 项，两侧完全一致。
- 原始失败集对称差 = 2：
  1. 基线独有 `tests/test_modelscope_lease.py::GeneratedAppBootstrapTest::test_pi_acp_asset_matches_artifacts_manifest`：基线确定性失败（清单 1477fc85 ≠ 代码常量 306bec7f），候选确定性通过（两处均 1477fc85）。双侧隔离复跑：基线 2/2 失败、候选 2/2 通过 → 这是本刀要修复的真实不一致（候选严格更优，非回归）。
  2. 候选独有 `tests/test_executor_lease.py::LeaseManagerTest::test_maybe_rotate_switches_before_expiry`：flake 证伪——同 blob 双侧隔离复跑各 3 次，基线 3/3 通过、候选 3/3 通过 → 顺序/时序依赖的 flake，非真实差异（未用 sleep/retry/Skip/放宽断言）。
- 结论：证伪 flake 后，候选相对基线**无新增真实失败**；唯一非 flake 差异是基线既存失败被本刀修复。对账通过。

## 5. 定向测试（PIACP_BUNDLE=/work/pi-acp-pkg.cjs）

`python3 -m pytest -q tests/test_modelscope_lease.py tests/test_executor_lease.py tests/test_plug_provider_bootstrap.py tests/test_bridge_executor.py tests/test_piacp_retry_settled.py`
→ `183 passed, 1 skipped in ~55s`（候选树与合入后 main 树各复跑一次，结果一致）。
- 唯一 skip：`tests/test_piacp_retry_settled.py:170` — 需设置 `PIACP_BUNDLE_BASE` 指向修复前 bundle 才启用；本刀无该前置，属条件性 skip，非掩盖失败。

## 6. 合后验证（新 main 树 `659745c`）

1. `git ls-remote` main 头 = `659745c3b32ddc571b2f08e3c6f837f47f0c2290` == 合入提交；`git merge-base --is-ancestor 504fe8d 659745c` = TRUE。
2. `git show 659745c:harness/artifacts-colab.json` pi-acp-pkg：`sha256=1477fc8511ebbb9c8f2277b2ba2d49f8b7b0d370392edf99383676e5e4c3f549`、`required=true`、`dest=/work/pi-acp-pkg.cjs`。
3. `git show 659745c:harness/modelscope_lease.py` `PI_ACP_PKG_SHA256` = `1477fc8511ebbb9c8f2277b2ba2d49f8b7b0d370392edf99383676e5e4c3f549`（与清单逐字符一致）。两处 pin 均 == 1477fc85 全值。
4. 合入后 main 树定向复跑：`183 passed, 1 skipped`（同 §5）。
5. 代码树 diff 证据：`git diff 504fe8d 659745c --stat` = `harness/modelscope_lease.py (2 行) + reports/piacp-settled-pin-mergeprep-20261206.md (124 行)`，无其他改动。

## 7. 取代说明与待办

- 取代：prep 3988 报告 `reports/piacp-settled-pin-mergeprep-20261206.md` §3 中的 `306bec7f…` 验证项，系 3b04c78 时点历史事实，**已被本刀 `1477fc85…` 对齐取代**；该报告原文保留不改写，现时 pin 以本报告 §6 为准。
- bridge 侧待办（归 stopReason 段3 分支，本刀不碰 bridge 仓）：`internal/artifact/agents.json` 仍 `306bec7f…`，待该分支对齐；合入后由监督做新鲜租约 bootstrap 探针。
- 部署/GHCR 车由监督执行；本刀不部署、不重启、不起 kernel、不本地打包、不 force push、未打印任何密钥/token。

SETTLED-PIN-ALIGN-MERGE-DONE