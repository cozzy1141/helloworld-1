# pi-acp retry-settled 重做合入报告（2026-12-11）

- Lane：`COLAB-PIACP-REDO-20261211-DONE`（4475 重做分支；旧分支 `fix/piacp-retry-settled-20261205` @ `b887447` 已废弃，不合入、不改动）。
- 新分支：`fix/piacp-retry-settled-20261211-redo`，从当前 main `75cc56b505d814b0405dbe657011ff68ffd54b72` 新建。
- 目标：仅 `main`；只合入并推送，不删分支、不部署、不重启。

## 1. Gate0 / 落点与盘面

- `hostname` = `8764b222579c`（租约容器，非控制面 `hcss-ecs-47d5`）。
- `/work/gitcred-stage/.git-credentials` 存在（0600）；`/work` 存在；`/work/bridge` 与 `/work/colab-lab` 存在但均非 git 仓库，按 Gate0 规则以“凭据存在且目标仓库可新建”判定通过。
- `df -h /work`：overlay 108G、可用 99G（9% 使用），远高于 2G 门槛 → 不触发 `DISK-LOW`。
- 隔离工作区：`/work/colab-piacp-redo`，`tree:0 --no-checkout --single-branch -b main` 新建；显式 tree:0 fetch 旧分支 ref；未使用共享 `/work/colab-lab`，未做全量 clone/fetch。
- 会话临时目录：`/tmp/lane-colab-piacp-redo/`。
- `git ls-remote`：合入前 `main` = `75cc56b505d814b0405dbe657011ff68ffd54b72`（与任务给定一致）；旧分支 tip = `b8874478f4890b8f64c24a92a54752ec4c0607f7`；新分支合入前不存在。

## 2. 旧分支改动逐项裁决（未静默丢弃）

旧分支相对 merge-base `168c5a9` 共 6 个提交、22 个新增文件。用 `git diff --name-status` / 定向 `git diff` 对 main 逐路径核对：

| 旧分支路径 | 裁决 |
| --- | --- |
| `tests/piacp_acp_client.py` | main 与旧分支**逐字节相同**（定向 diff 为空）→ 保留 main，无需改动。 |
| `tests/fixtures/piacp_mock_pi.mjs` | 同上，逐字节相同 → 保留 main。 |
| `tests/fixtures/piacp-retry/{recover_180,exhaust_180,noretry_180,wedged_180,recover_152,exhaust_152}.json` | 6 个 fixture 在 main 中已逐字节相同 → 保留 main。 |
| `tests/test_piacp_retry_settled.py` | **保留 main 新版**：main 多 `test_settled_inside_retry_backoff_suppressed` guard test（+24 行），旧版会回归删除该用例，禁止取旧版。 |
| bundle pin | 任务描述的 `306bec7f` 为历史 pin；main 现行活 pin 为 `1477fc85…`（`harness/artifacts-colab.json` 与 `harness/modelscope_lease.py:PI_ACP_PKG_SHA256` 两处一致，且 `/work/pi-acp-pkg.cjs` 实测同值）。以 main 为准，不改 pin。artifacts 外部提供，不在仓内。 |
| `artifacts/piacp-bundle/{PROVENANCE.md,pi-acp-pkg.cjs,pi-acp-pkg.cjs.sha256}`（旧分支独有） | **不采用**：其 bundle 是 `a5d02238…` → `a452473b…` 的 branch-only 重建物，PROVENANCE 自述“NOT a release / 不合 main / 不动生产 pin”。main 测试默认 bundle 路径正是 `artifacts/piacp-bundle/pi-acp-pkg.cjs`，入库会静默覆盖现行 `1477fc85` 活 pin 并回归 guard test（实测：旧 bundle 跑 main 新版测试 6 passed / 1 failed，guard 在 154ms 误收尾）。 |
| `artifacts/piacp-retry-settled-20261205/real-pi-events-*.txt`、`reports/piacp-retry-settled-20261205.md`、`tests/manual/{piacp_retry_settled_evidence.py,stub_provider.py}`、`tools/{piacp_retry_settled.py,piacp_retry_settled_source_variant.py}`（旧分支独有） | **不采用**：全部为旧 pin 谱系下的分支内证据/工具；报告头部带 `PIACP-RETRY-DONE`、自述“分支-only，不合 main、不部署、不动生产 pin”，与用户对该 DONE marker 的废弃裁决冲突。main 已有 `reports/piacp-settled-repin-merge-20261207.md`、`reports/piacp-pin-align-merge-20261207.md` 等现行记录取代之。此处显式列出原因，不作静默丢弃。 |

## 3. 本次实际改动与失败修复

- 基线（main 头 + `PIACP_BUNDLE=/work/pi-acp-pkg.cjs`，sha `1477fc85…`）：
  `2 failed, 5 passed, 1 skipped in 104.56s`。失败项：`test_retry_exhaust_visible_pi152`、`test_retry_exhaust_visible_pi180`，`stop_reason` 为 `None`。
- 根因：现行 bundle 把失败回合以 JSON-RPC error 返回（`error.data.stopReason == "error"`），而 `tests/piacp_acp_client.py` 只读取 `result.stopReason`。bundle 侧错误文本与 `_meta.piAcp.error`（kind=`auto_retry_exhausted`）均正常，属客户端读取形状不兼容，非断言放宽。
- 修复：客户端在收到 id=3 响应时兼容 `error.data.stopReason`（优先 `result.stopReason`）；所有重试收尾断言保持原样。未改 bundle、未改 pin、未改 fixture、未改测试断言。
- 候选结果：`python3 -m pytest -q tests/test_piacp_retry_settled.py` → **7 passed, 1 skipped**（skip 为可选 `PIACP_BUNDLE_BASE` 旧 bundle 对照，main 既有条件 skip）。
- 邻接回归：`python3 -m pytest -q tests/test_modelscope_lease.py tests/test_kaggle_bootstrap_pi_acp_mjs.py tests/test_piacp_retry_settled.py` → **96 passed, 1 skipped, 8 subtests passed**（2 条 Python 3.14 tar filter DeprecationWarning，与本刀无关）。

## 4. 合入方式

- 新分支基于 main `75cc56b5`，无 force push；优先 fast-forward 合入 main。
- 合入前后 main 头、远端核实与祖先关系见 lane 最终报告；本刀不删分支、不触其他仓库、不做控制面操作。
