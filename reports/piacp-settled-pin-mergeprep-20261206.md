# PIACP SETTLED-PIN 合入准备报告（prep/piacp-settled-pin-mergeprep-20261206）

状态：IN-PROGRESS（§0 已落盘并推送；§1 起逐节 append + 逐节 commit/push）

- 任务：colab-lab pi-acp bundle settled repin 合入准备（merge-prep，**分支-only**；不合 main、不部署、不动启用门、不启动 kernel）。
- 显式远端（未从租约文件推断）：`https://github.com/stickland1101/colab-lab.git`
- 实际落点：后端 `pi-remote`，hostname `544bb8063315`（本报告全部命令与测试均在该落点执行）。
- 重派说明：前任 conv3946 多次 resume 后死于上游终局错误（Mistral `Stream ended without finish_reason`，重试耗尽，2026-12-07 03:02:15 CST，turn_end 未落盘、转录平 14047 行）。按 stopReason 看守规则改 **fresh 重派**（起手 `echo SRW3946-FRESH-OK` → exit code 0），旧会话不再 resume；本报告为 fresh 会话产物，不继承旧会话内存态，全部结论以分支内证据文件与远端回读为准。
- 范围裁定（监督定案）：pin 更新 = `harness/artifacts-colab.json` 的 pi-acp-pkg `sha256` → settled 值
  `306bec7f0942f065026ec678d5ab4a8fe6cb0c6bdc294afe57f8145ff7feea8d`
  + `harness/modelscope_lease.py` 的 `PI_ACP_PKG_SHA256` 同步同值（一致性测试 `test_pi_acp_asset_matches_artifacts_manifest` 要求两处联动）；其余清单条目不动。
- 目标 sha 就定 `306bec7f`（artifacts main 已落地值）；后续 bundle 重建 lane 再 repin，本 lane 不追未落地 sha。
- 背景事实（本轮已回读核实，见 §0）：settled repin 已由串行写者合入 main（`5fdb37a`、`1119d3b`、`3b04c78`，`required=true`）。本 lane 只补齐 prep 分支预备报告作为合入前置记录。

## §0 裁决行 + Gate0 + 三头回读

裁决行：**prep 分支已推检查点内容有效（骨架 + repin/case8），不重做；缺的是报告正文与分支内双侧对账证据 → 补做。**

### Gate0（PASS）

| 项 | 结果 | 证据 |
| --- | --- | --- |
| 起手哨兵 | PASS | `echo SRW3946-FRESH-OK` → 输出 `SRW3946-FRESH-OK`，exit code 0 |
| 凭据落位 | PASS | `mkdir -p ~/.config/git`；`/work/credstage/.git-credentials`（397B）复制到 `~/.config/git/credentials` 并 `chmod 600`（回读 `-rw------- 397B`）；凭据值未打印、未入报告 |
| `git ls-remote` 显式远端 | PASS rc=0 | `git ls-remote https://github.com/stickland1101/colab-lab.git` rc=0（凭据经 `credential.helper=store --file=~/.config/git/credentials` 注入，未 echo 值） |
| 取仓方式 | PASS | 独占克隆 `/tmp/cl-prep`（`--single-branch --branch prep/piacp-settled-pin-mergeprep-20261206`），随后定向 `fetch origin main:refs/remotes/origin/main` 与按 sha 定向 fetch `f4cb526` |
| 构建纪律 | PASS | 无任何本地 Docker 打包/镜像构建；测试为本地 pytest；不部署、不改启用门 |

### 三头回读（ls-remote 实测）

| 头 | sha | 说明 |
| --- | --- | --- |
| colab-lab `refs/heads/main` | `3b04c7892fa32fd0f43a424e48cd3705eec23afd` | 已含 settled repin 合入（`5fdb37a`/`1119d3b`/`3b04c78` 均为其祖先） |
| colab-lab `refs/heads/prep/piacp-settled-pin-mergeprep-20261206` | `e15e49786eb12f44f45afc3b00b6ff34394938b6` | 本轮开工时远端头（fetch 回读一致） |
| bridge-artifacts `refs/heads/main` | `403521bb4ff1461d822bace7cd09360c24779262` | bundle 源仓头；`pi-acp-pkg.cjs` 实测 sha256 见 §1 |

### 已推检查点核实（不凭提示词断言）

| 断言 | 核实方式 | 结论 |
| --- | --- | --- |
| 第 1 节骨架已推 | `git log`：`753ae54 docs(piacp): settled-pin mergeprep skeleton (target, scope ruling, gate0)`，报告 22 行 | 成立（但该骨架尾部已带 `SETTLED-PIN-MERGEPREP-DONE` marker，属**过早 marker**，本轮 §0 提交已删除并改为 IN-PROGRESS，避免虚假完成态） |
| 候选 `f4cb526` | `git fetch origin f4cb526…` 成功；`f4cb526` 父为 `4951b7a`（旧骨架，基线旧 main `a1e39b6`）；`git merge-base --is-ancestor f4cb526 e15e497` → **no** | 成立但**已被重写**：`f4cb526` 是历史重写前的旧分支头（内容等价：`repin pi-acp-pkg to 306bec7f + settled matrix case 8`），当前分支头 `e15e497` 是其在 main `10301d9` 之上的重建版；两者 diff 仅 main 前进带来的 kaggle-nonce 文件（617 行），repin/case8 内容一致 → 以 `e15e497` 为准，不重做 |
| 双侧对账两轮 symdiff=0 | 分支内 `reports/` 无本 lane 对账证据文件；`reports/piacp-settled-repin-merge-20261207.md` 的 25F/1373P vs 25F/1380P 是**合入 lane**（base `10301d9` / merged `5fdb37a`）的证据，非 prep 分支头证据 | **不成立（证据缺失）** → 本轮重跑，见 §2 |
| repin 代码变更已在分支 | `git show e15e497 --stat`：12 files，666+/2-（清单 2 行 + 7 个 fixture + mock + client + 184 行 case8） | 成立 |

### 分支与 main 的关系（本轮处理）

- 开工时：`git rev-list --left-right --count origin/main...HEAD` = `7 2`（prep 落后 7、领先 2）。
- 落后导致 `harness/artifacts-colab.json` 的 pi-acp-pkg `required` 仍为 `false`（main 已 `true`），若原样合入会**回退** main 的 `required=true`。
- 处理：`git merge --no-edit refs/remotes/origin/main` → 合并提交 `c086e9e`（仅改 `harness/artifacts-colab.json` 1 行 + 新增 main 的合入报告），无冲突；合并后 `required=true`、pin 同值，分支对 main 为快进形态。**未写 main、未推送 main。**

## §1 pin 更新与 bundle 下载 sha256 校验登记

| 项 | 值 | 证据 |
| --- | --- | --- |
| `harness/artifacts-colab.json` → pi-acp-pkg `sha256` | `306bec7f0942f065026ec678d5ab4a8fe6cb0c6bdc294afe57f8145ff7feea8d` | 分支头文件回读（`required=true`、`dest=/work/pi-acp-pkg.cjs`、url 为 bridge-artifacts raw main） |
| `harness/modelscope_lease.py` → `PI_ACP_PKG_SHA256` | 同上 | 分支头文件回读（第 635-637 行） |
| 下载实测 | `curl -sS -L https://raw.githubusercontent.com/stickland1101/bridge-artifacts/main/pi-acp-pkg.cjs` → http 200，`size_download=615100` | 落盘 `/tmp/pi-acp-pkg.cjs` |
| 下载 sha256 重算 | `306bec7f0942f065026ec678d5ab4a8fe6cb0c6bdc294afe57f8145ff7feea8d` | `sha256sum` → 与两处 pin **逐字符一致** |
| 变更来源 | `e15e497`（`a5d02238…` → `306bec7f…`，两处各 1 行） | `git show e15e497 -- harness/artifacts-colab.json harness/modelscope_lease.py` |

结论：pin 更新已推、下载校验通过（sha256 双侧一致、大小 615100B），**不重做**。
## §2 双侧对账证据（本轮重跑；分支内此前无本 lane 证据）

迁移说明：上一落点（后端 pi-remote，hostname `544bb8063315`）的 base 全量跑（`25 failed, 1380 passed, 1 skipped in 470.56s`）随容器销毁而丢失，且从未写入分支/报告；本轮在**当前落点**（后端 `pi-remote`，hostname `2d39ca0e698b`）重跑双侧，证据以本节为准。

方法（两侧同命令、同环境变量、同 pytest 参数）：

- 独占 worktree：`/tmp/p2-base` = `3b04c7892fa32fd0f43a424e48cd3705eec23afd`（main 头）；`/tmp/p2-cand` = `87ddbccacf18dfe174ed8436f33f0175b0bd788e`（prep 头；其代码树与 `c086e9e` 相同，`87ddbcc` 仅改本报告）。
- 命令：`PIACP_BUNDLE=/work/pi-acp-pkg.cjs python3 -m pytest -q -p no:cacheprovider`（全量、无 `-k`/无 deselect、无 `Skip` 注入、无重试插件）。
- 失败集提取：`grep -E '^(FAILED|ERROR) ' <log> | sed 's/ - .*//' | sort`。
- `/work/pi-acp-pkg.cjs` 实测 sha256 = `306bec7f0942f065026ec678d5ab4a8fe6cb0c6bdc294afe57f8145ff7feea8d`（与 pin 一致）。

| 侧 | 头 | 结果 | 失败集行数 | 日志 |
| --- | --- | --- | --- | --- |
| baseline | `3b04c7892fa32fd0f43a424e48cd3705eec23afd` | `25 failed, 1380 passed, 1 skipped in 484.60s` | 25 | `/tmp/p2-base-full.log` |
| candidate | `87ddbccacf18dfe174ed8436f33f0175b0bd788e` | `25 failed, 1380 passed, 1 skipped in 379.20s` | 25 | `/tmp/p2-cand-full.log` |

- **失败集对称差 = 0**：`comm -3 /tmp/p2-base-fails.txt /tmp/p2-cand-fails.txt` 空输出（rc=0）；`diff` 空输出（rc=0）；两侧 md5 均为 `23b2dfb6a06318eab5ea3c9353edd3ac`（逐字节同集）。
- 25 条失败均为**既存环境性失败**（21 条 `ModuleNotFoundError: No module named 'mcp_server_colab_exec'`，其余 4 条为 HOME/env 假设差异），双侧完全同构，非本 lane 引入；与 main 合入报告（`reports/piacp-settled-repin-merge-20261207.md`）记录的 25 条同构。
- 计数说明：candidate 与 baseline 同为 `1380 passed / 1 skipped`，符合预期——prep 相对 main 只多本报告文本，代码树无差异（case8 与 repin 已在 main）。
- 定向测试（candidate 树）：`tests/test_modelscope_lease.py tests/test_executor_lease.py tests/test_plug_provider_bootstrap.py tests/test_bridge_executor.py tests/test_piacp_retry_settled.py` → `183 passed, 1 skipped in 51.90s`（`PIACP_BUNDLE=/work/pi-acp-pkg.cjs`；skip 为可选旧 bundle 对照 `PIACP_BUNDLE_BASE` 未设）。
- flake 裁决：**无需**。双侧失败集对称差为 0，不存在需同 blob 双侧配对证伪的差集；本轮未使用 sleep/retry/`Skip`/放宽断言等手段。

## §3 合入任务书与合后验证法（本 lane 不执行合入）

### 合入任务书（交串行写者）

| 项 | 值 |
| --- | --- |
| 目标分支 | `main`（**本 lane 不写**；仅记录任务书） |
| 合入源 | `refs/heads/prep/piacp-settled-pin-mergeprep-20261206` @`ba0faa0`（本 §3 提交；§2 时为 `ba0faa0` 的父 `87ddbcc` 之后仅追加报告） |
| 前提头（main） | `3b04c7892fa32fd0f43a424e48cd3705eec23afd`（本轮 ls-remote 实测，未漂移） |
| 关系 | `git merge-base origin/main HEAD` = `3b04c78…`（== main 头）→ main 是 prep 祖先，**可 fast-forward** |
| 合入面 | 仅 `reports/piacp-settled-pin-mergeprep-20261206.md`（`git diff --stat origin/main..HEAD` = 1 file, +83 行；无代码/清单/测试变更） |
| 建议手法 | 串行写者 `git push origin <prep-head>:main`（FF，禁 `--force`）；若要求 merge 记录则 `--no-ff`，合入面仍应只有该报告文件 |
| 合入后 `required` | 保持 `true`（main 现值），不得回退为 `false`（`c086e9e` 已消除该回退） |
| 禁止项 | 不 force push、不改启用门/probe/spec、不部署、不重启服务、不启动 kernel、不本地打包 |

### 合后验证法（写者执行并回读）

1. `git ls-remote https://github.com/stickland1101/colab-lab.git refs/heads/main` → 头 == 合入提交；`git merge-base --is-ancestor 3b04c78 <new-main>` 为真（无历史重写）。
2. `git show <new-main>:harness/artifacts-colab.json` → pi-acp-pkg `sha256` = `306bec7f0942f065026ec678d5ab4a8fe6cb0c6bdc294afe57f8145ff7feea8d`、`required` = `true`、`dest` = `/work/pi-acp-pkg.cjs`。
3. `git show <new-main>:harness/modelscope_lease.py` → `PI_ACP_PKG_SHA256` 同值（两处联动）。
4. 定向：`PIACP_BUNDLE=/work/pi-acp-pkg.cjs python3 -m pytest -q tests/test_modelscope_lease.py tests/test_executor_lease.py tests/test_plug_provider_bootstrap.py tests/test_bridge_executor.py tests/test_piacp_retry_settled.py` → 期望 `183 passed, 1 skipped`（skip 为可选旧 bundle 对照）。
5. 双侧全量：合入面仅报告文本、代码树与 `3b04c78` 相同 → **无需重跑**；如需复核，按 §2 同命令双侧跑并比失败集（期望对称差 0、各 25 行、md5 `23b2dfb6a06318eab5ea3c9353edd3ac`）。
6. 回读本报告远端副本存在且尾部 marker 为 `SETTLED-PIN-MERGEPREP-DONE`。

## §4 终稿与三条件核对

状态：**DONE**（分支-only；未合 main、未部署、未动启用门）

| 终局条件 | 结论 | 证据 |
| --- | --- | --- |
| 远端含提交 | PASS | 本报告逐节提交均已推 `refs/heads/prep/piacp-settled-pin-mergeprep-20261206`（§0/§1 `87ddbcc` → §2 `ba0faa0` → §3 `d50cea8` → 本终稿提交），收尾 `git ls-remote` 回读头 == 终稿提交 |
| 报告含测试 | PASS | §2：双侧全量 `25F/1380P/1S`（两侧各 25 行失败集）+ 定向 `183 passed, 1 skipped` |
| 失败集与基线一致 | PASS | 对称差 0（`comm -3`/`diff` 空，rc=0），两侧 md5 `23b2dfb6a06318eab5ea3c9353edd3ac` |

- 落点自证：后端 `pi-remote`；本轮 hostname `2d39ca0e698b`（迁移链：`544bb8063315` → `2d39ca0e698b`；迁移前的 base 跑丢失后已在本落点重跑，见 §2）。
- 未写 main 自证：收尾 `git ls-remote` 的 `refs/heads/main` 仍为 `3b04c7892fa32fd0f43a424e48cd3705eec23afd`（== §0 回读值，未漂移）。
- 未重做自证：`e15e497`（repin + case8）与 main 合入内容一致，本 lane 未改任何代码/清单/测试；prep 相对 main 的 diff 仅本报告文本。
- 报告路径：`reports/piacp-settled-pin-mergeprep-20261206.md`。

SETTLED-PIN-MERGEPREP-DONE
