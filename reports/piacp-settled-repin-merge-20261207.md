# pi-acp bundle settled repin 串行合入报告

- 任务：colab-lab pi-acp bundle settled repin 串行合入 main（本仓唯一写者；只合入，不部署、不重启服务、不启动 kernel、不改启用门/probe/spec）
- 显式远端：`https://github.com/stickland1101/colab-lab.git`（未从租约文件推断；`/work/colab-lab` 非 git 工作树）
- 前提头（main）：`10301d926ca610f55c38ede5867b84bd1e8f286b`
- 合入分支：`merge/piacp-settled-repin-20261207`
- 候选：
  - `fix/piacp-pin-306bec7f-20261206` @`bbb38f7a215dc2c0fab4e27263bd25b0651b771e`
  - `prep/piacp-settled-pin-mergeprep-20261206` @`f4cb526be17f6ae968880a2dad17b6b61b35272c`
- bridge 只读核对：`internal/artifact/agents.json` pi-acp-pkg sha256 = `306bec7f0942f065026ec678d5ab4a8fe6cb0c6bdc294afe57f8145ff7feea8d`

## 状态

状态: DONE（Gate0 / 候选裁决 / 合入 / 清单断言 / 双侧全量 symdiff0 / 定向测试 / FF main 已过）

## Gate0（已确认）

1. `mkdir -p ~/.config/git` 已建；凭据采用 `~/.config/git/credentials`（0600，源 `/work/credstage/.git-credentials`，复制后 sha256 一致），值未打印；显式远端 `git ls-remote` rc=0。
2. `git ls-remote` 复核 `refs/heads/main` = `10301d926ca610f55c38ede5867b84bd1e8f286b`，与前提头一致，未漂移。
3. bridge 只读克隆（`--depth 1`，head `c063c1146364ed04a368efcddcfcaa2f25e9ed0a`）核对 `internal/artifact/agents.json`：pi-acp-pkg sha256 与 `306bec7f…` 一致，未变。
4. 完整克隆显式远端（未 sparse 排除 `kaggle/`），候选分支已 fetch；骨架 `d08ccf6` 先推远端可见后再干活。

## 候选裁决

### fix/piacp-pin-306bec7f-20261206 @bbb38f7（采用其 repin 代码变更）

- 采用 `harness/artifacts-colab.json` 的 pi-acp-pkg 两行变更：`sha256` `a5d02238…` → `306bec7f…`，`required` `false` → `true`。
- 不采用该分支其余 diff：其基线为旧 main `a1e39b6`，相对前提头 `10301d9` 会反向删除已合入的 kaggle-nonce dataset-ready 代码与测试（`harness/kaggle_lease.py`、`kaggle/bootstrap.py`、`tests/test_kaggle_lease.py`、`tests/test_claim.py` 等，619 行删除）。这些删除与本次 repin 无关，若整分支合入会污染合入面并回退既有功能，故只取最小 repin hunk。
- 两个候选的 repin 代码变更只取一份：本刀以 fix 的 artifacts 清单变更为主，未重复合入第二份清单 repin。

### prep/piacp-settled-pin-mergeprep-20261206 @f4cb526（采用 case8；部分采用一致性 pin）

- case8 采用：`tests/test_piacp_retry_settled.py` + `tests/piacp_acp_client.py` + `tests/fixtures/piacp_mock_pi.mjs` + `tests/fixtures/piacp-retry/*.json`（7 场景）。
  - 干净适用：这些均为前提头上不存在的新文件，`git checkout f4cb526 -- …` 无冲突；探针在 `10301d9` 工作树上以 `PIACP_BUNDLE=/work/pi-acp-pkg.cjs` 跑通 `7 passed, 1 skipped`（skip 为可选旧 bundle 对照 `PIACP_BUNDLE_BASE` 未设）。
  - 非重复：前提头 `tests/` 内无 pi-acp retry/settled 覆盖（仅 `test_executor_lease.py`/`test_modelscope_lease.py` 提及 pi-acp 资产，不覆盖退避期收尾语义）。
  - 合入后定向复跑同样 `7 passed, 1 skipped in 54.63s`。
- 一致性 pin 采用：`harness/modelscope_lease.py` 的 `PI_ACP_PKG_SHA256` 同步为 `306bec7f…`。理由：既有 `tests/test_modelscope_lease.py::test_pi_acp_asset_matches_artifacts_manifest` 断言该常量与 `harness/artifacts-colab.json` 的 pi-acp-pkg sha256 完全一致；若只改清单不改该常量，定向测试必失败。该改动是本次“原子对齐”的必要一致性面，不是第二份独立 repin。
- 不采用该分支其余 diff：同 fix，f4cb526 也基于旧 main，含 kaggle-nonce 反向删除；只取 case8 与一致性 pin。
- 说明：任务给定的 diff 面示例未单列 `harness/modelscope_lease.py`；为满足“覆盖 artifacts 清单的测试全过”与既有一致性断言，本刀将其纳入，并在合入面如实列明。

## 合入面 diff

- 方式：自前提头建本地 port 分支（仅含上述裁决改动），在合入分支上 `git merge --no-ff`。
- `git merge-tree --write-tree HEAD port/piacp-settled-repin-20261207` 预测树：`e436842a84470d6ac841a69a602056a89bd2c1e9`。
- 实际 merge 提交 `5fdb37af51e13fdc6adfdb9d394c716efcff2a2c` 的树：`e436842a84470d6ac841a69a602056a89bd2c1e9`，与预测一致，无冲突。
- `git diff --stat 10301d9..HEAD`：

```
 harness/artifacts-colab.json                       |   4 +-
 harness/modelscope_lease.py                        |   2 +-
 reports/piacp-settled-repin-merge-20261207.md      |  37 ++++
 tests/fixtures/piacp-retry/exhaust_152.json        |  26 +++
 tests/fixtures/piacp-retry/exhaust_180.json        |  28 +++
 tests/fixtures/piacp-retry/noretry_180.json        |  16 ++
 tests/fixtures/piacp-retry/recover_152.json        |  24 +++
 tests/fixtures/piacp-retry/recover_180.json        |  32 +++
 .../piacp-retry/settled_in_backoff_180.json        |  26 +++
 tests/fixtures/piacp-retry/wedged_180.json         |  14 ++
 tests/fixtures/piacp_mock_pi.mjs                   |  89 +++++++
 tests/piacp_acp_client.py                          | 225 +++++++++++++++++++++
 tests/test_piacp_retry_settled.py                  | 184 +++++++++++++++++
 13 files changed, 704 insertions(+), 3 deletions(-)
```

- 无 `harness/kaggle_lease.py`、`kaggle/bootstrap.py`、`tests/test_kaggle_lease.py`、`tests/test_claim.py` 等无关删除；未改 sched/backends/probe/spec/启用门。

## 清单断言与 sha 重算

- `harness/artifacts-colab.json` JSON 解析合法；pi-acp-pkg 条目：
  - `sha256` = `306bec7f0942f065026ec678d5ab4a8fe6cb0c6bdc294afe57f8145ff7feea8d`
  - `required` = `true`
  - `url` = `https://raw.githubusercontent.com/stickland1101/bridge-artifacts/main/pi-acp-pkg.cjs`
  - `dest` = `/work/pi-acp-pkg.cjs`
- 下载 bridge-artifacts raw `pi-acp-pkg.cjs` 重算：sha256 = `306bec7f0942f065026ec678d5ab4a8fe6cb0c6bdc294afe57f8145ff7feea8d`，大小 `615100` 字节，与 pin 一致。
- `harness/modelscope_lease.py` 的 `PI_ACP_PKG_SHA256` = 同值。

## 双侧全量对账

| 侧 | 头 | 结果 | 日志 | 失败集 |
| --- | --- | --- | --- | --- |
| baseline | `10301d926ca610f55c38ede5867b84bd1e8f286b` | `25 failed, 1373 passed in 1089.06s` | `/work/piacp-base-full.log` | `/work/piacp-base-fails.txt`（25 行） |
| merged | `5fdb37af51e13fdc6adfdb9d394c716efcff2a2c`（merge 提交，树 `e436842a…`） | `25 failed, 1380 passed, 1 skipped in 820.63s` | `/work/piacp-merged-full.log` | `/work/piacp-merged-fails.txt`（25 行） |

- baseline 与任务预期一致：`25F/1373P`。
- merged 比 baseline 多 `+7` passed、多 `1 skipped`：来自本次移植的 case8（`PIACP_BUNDLE=/work/pi-acp-pkg.cjs` 全量跑时 7 passed；1 skipped 为可选旧 bundle 对照 `PIACP_BUNDLE_BASE` 未设）。
- **失败集对称差 = 0**：`diff /work/piacp-base-fails.txt /work/piacp-merged-fails.txt` 空输出（rc=0）；`comm -3` 亦空输出（rc=0）；两侧各 25 条、逐条同名同序。
- 25 条失败均为既存环境性失败（`ModuleNotFoundError: No module named 'mcp_server_colab_exec'` 及 HOME 假设差异等），baseline 与 merged 完全同构，非本次合入引入。
- 说明：全量 merged 跑在 merge 提交 `5fdb37a` 上；其后的 `ed4bc0b` 仅改本报告，代码树不变，不影响测试结论。

## flake 裁决

无需 flake 裁决：双侧失败集对称差为 0，未出现差集；不存在需要同侧隔离重跑或代码 diff 证明的失败差异。

## 定向测试

- artifacts/bootstrap 相关：`tests/test_executor_lease.py`、`tests/test_modelscope_lease.py`、`tests/test_plug_provider_bootstrap.py`、`tests/test_bridge_executor.py` → `176 passed in 7.81s`。
- case8：`tests/test_piacp_retry_settled.py` → `7 passed, 1 skipped in 54.63s`（`PIACP_BUNDLE=/work/pi-acp-pkg.cjs`；skip 为可选旧 bundle 对照）。
- 探针（前提头 + case8 文件）：`7 passed, 1 skipped in 49.42s`。

## FF 回读

- 推前 `git ls-remote` 复核 `refs/heads/main` = `10301d926ca610f55c38ede5867b84bd1e8f286b`（== 前提头，未漂移）。
- 无 force FF：`git push origin 1119d3b1216426b156b198d235cf47a6c732b5d5:main` → `10301d9..1119d3b`。
- 推后回读 `refs/heads/main` = `1119d3b1216426b156b198d235cf47a6c732b5d5`（== 合入头）。
- 本报告终稿 commit 后再次回读终态 main（见下）。

## 终态回读（本会话补记）

- 本报告终稿 commit = `84442a60cbedf0ae3faecab98dbd1dfacb3ba8ee`（`docs(piacp): settled repin merge final report - FF main 1119d3b`），已推 `origin/main`：`1119d3b..84442a6`。
- 终稿后 `git ls-remote origin refs/heads/main` = `84442a60cbedf0ae3faecab98dbd1dfacb3ba8ee`（== 终稿 commit，未漂移）。
- 本会话复核（只读，未重做合入、未改代码）：
  - `1119d3b`、`5fdb37a`、`ed4bc0b`、`d08ccf6`、`41b2374` 均为 `origin/main` 祖先。
  - 合入提交 `5fdb37a` 树 = `e436842a84470d6ac841a69a602056a89bd2c1e9`，与 `merge-tree` 预测一致。
  - `harness/artifacts-colab.json` pi-acp-pkg `sha256` = `306bec7f0942f065026ec678d5ab4a8fe6cb0c6bdc294afe57f8145ff7feea8d`、`required` = `true`；`harness/modelscope_lease.py` 的 `PI_ACP_PKG_SHA256` 同值。
  - 双侧失败集 `diff` 空输出（各 25 行，对称差 0）。
- 本补记提交仅补证据回读，不改代码、不重做合入；其后 main 头 = 本提交，最终远端头以收尾 `git ls-remote` 回读为准。
- 报告路径：`reports/piacp-settled-repin-merge-20261207.md`。

PIACP-SETTLED-REPIN-MERGE-DONE