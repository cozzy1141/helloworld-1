# bridge pi-acp settled 抑制修复合入准备（检查点 0）

Date: 2026-12-06
Lane: pi-acp settled suppression mergeprep（分支-only 预演；不写 main、不部署、不动 pin）
Destination remote: `https://github.com/stickland1101/bridge.git`
Destination main @ Gate0: `18e733aa77b5119161bb50398da8369ce505f7e2` (18e733a)
Prep branch: `merge/piacp-settled-mergeprep-20261206`

## Source identity（回读原任务书/报告，不从租约文件推断）

- Source remote: `https://github.com/stickland1101/colab-lab.git`
- Source branch: `fix/piacp-retry-settled-20261205`
- Source head @ Gate0: `b8874478f4890b8f64c24a92a54752ec4c0607f7` (b8874478f4)
- Source 段0 skeleton: `aebb115131185e7b2d0517b2e78d14173859571d` (aebb115)
- Source base: `168c5a9ccf3224051d6981b0954d0c4151f4f26a` (168c5a9)
- Source report: `reports/piacp-retry-settled-20261205.md` @ b8874478f4
- Readback note: `aebb115` resolves to the **colab-lab** segment-0 skeleton, not a bridge ref; bridge has no `fix/piacp-retry-settled-20261205` and no `aebb115`. `3289` is not a bridge ref either.

## Gate0 readback

- `mkdir -p ~/.config/git`; creds staged from `/work/credstage/.git-credentials` to `~/.config/git/credentials` (0600) with `~/.git-credentials` fallback (0600); values not printed.
- `git config --global credential.helper 'store --file .../credentials'` effective (plain `store` also set).
- `timeout 60 git ls-remote <bridge> refs/heads/main` -> `18e733a...` (matches task).
- `timeout 60 git ls-remote <bridge> refs/heads/fix/piacp-retry-settled-20261205` -> absent.
- `timeout 60 git ls-remote <colab-lab> refs/heads/main refs/heads/fix/...` -> main `e9ddb0344b`; source head `b8874478f4`.

## Landing path（以源报告结论为准）

源修复是 **跨仓库** 分支：它落在 colab-lab，不在 bridge。源报告 §结论建议的合入方式是：

1. 以 `tools/piacp_retry_settled_source_variant.py` 为基线，落到 bridge 的 `deploy/docker/pi-acp-mcp-patched-dist.js`；
2. `scripts/build-pi-acp-pkg.sh` 重建 bundle；
3. 再把新 sha256 写入 pin（本检查点不做，留给后续块的任务书）。

因此，把 colab-lab 分支直接 `git rebase` 到 bridge main 不适用（两边根树不同：colab-lab main `e9ddb0344b` vs bridge main `18e733a`，无共同祖先）。本检查点的“merge-tree 干跑”按 **bridge 侧 source-variant 端口** 做。

## Merge-tree dry-run conflict surface（≤40 行）

Basis: bridge main 18e733a + source-variant patch @ b8874478f4.

- Dist: `deploy/docker/pi-acp-mcp-patched-dist.js` blob `f35d2383...` sha256 `795a8624...`.
- Patch anchors（每处应恰好命中 1 次）:

| # | anchor | main 18e733a |
|---|---|---|
| 1 | `var SESSION_STATS_TIMEOUT_MS = 1e3;` | 1/1 OK |
| 2 | `turnError = null;` + current-turn comment + `pendingTurn = null;` | **0/1 DRIFT** |
| 3 | `async settleTurn() {` | 1/1 OK |
| 4 | `case "auto_retry_start": {` | 1/1 OK |
| 5 | `case "agent_end": {` | 1/1 OK |

- Drift detail: main 18e733a 在 `turnError = null;` 与 `// Current in-flight turn...` 之间新增了 `turnEmpty = false;`（empty-turn / silent-interrupt 相关工作）。把这一行加入 anchor #2 后，5 处 anchor 全部 1/1。
- Rebased dry-run: patch rc=0；patched dist sha256 `7e4903c5...`；`node --check` rc=0；diff vs main = 1 file, +113/-2。
- `git merge-tree --write-tree main scratch/piacp-port-20261206`（local port commit `3f48904`）-> rc=0, tree `18bfce0`, **0 conflicts**。
- Semantic watch（非 git 冲突）: `turnEmpty` 相对 colab-lab base 是新增状态；端口必须保留它，双侧对账时需补 empty-turn/silent-interrupt 回归。
- 本块未做: bundle 重建（报告预期 source-variant bundle sha `08c5641a...`）、双侧测试对账、pin 切换任务书。

## Replay point（main 漂移）

MEM 3530（`merge/mem-20261206`）合入在流。若 MEM 落地后 bridge main 越过 18e733a，本检查点必须重演：

1. 对显式远端重跑 Gate0，记录新 main SHA；
2. 重新 fetch main，逐条复核 5 个 anchor（重点 #2 的 `turnEmpty` 行）；
3. 重跑 rebased port + merge-tree，并把本 prep 分支 rebase 到新 main；
4. 在本节补记 old->new main 与新增 anchor 漂移。

**不要把 18e733a 的 merge-tree 结果直接复用到漂移后的 main。**

## Checkpoint

- 本提交：骨架 + merge-tree 干跑清单（仅本文件）。
- Push: `merge/piacp-settled-mergeprep-20261206`（远端回读见 closeout）。
- Next block: 在 prep 分支落 rebased port 提交，做 colab-lab 7 用例矩阵 + bridge 全量对账，写 pin 切换任务书，终稿 `PIACP-SETTLED-MERGEPREP-DONE`。
