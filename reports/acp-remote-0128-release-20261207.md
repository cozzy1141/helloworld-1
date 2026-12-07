# bridge acp-remote 0.1.28 发布报告（build + release only）

- 日期：2026-12-07
- 分支：`release/acp-remote-0.1.28-20261207`
- 唯一合法远端（显式）：`https://github.com/stickland1101/bridge`（未从租约文件推断）
- 前提 main（派发/开工实读一致）：`e9d269a0554f5d9192934a7459725ad9eea5dda4`
- 上一版：`0.1.27`（发布车 `reports/acp-remote-0127-release-20261207.md`）
- 本车范围：仅升版 + 构建 + 发布 + 报告；携带已合入 main 的错误路径假关修复（merge `c19f4870c6b5c1071a7a8c457e069046c4c7324a`，候选 `6e18641a2b096d205c7800f6e4ad8a1e06a0b46b`，第6步复验 PASS `838ab2f65b801ec91c5ac9a3412e6461f41b29ab`）。不改守卫语义/启用门/probe/spec 语义；控制面部署与冒烟由监督在 DONE 后执行，本刀不部署、不重启生产容器。

## 0. Gate0

- 凭据：`mkdir -p ~/.config/git` → `cp /work/credstage/.git-credentials ~/.config/git/credentials` → `chmod 600`；`credential.helper=store`。
- `GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/bridge refs/heads/main` → rc=0，`e9d269a0554f5d9192934a7459725ad9eea5dda4`（== 派发前提 main，无漂移）。
- `gh auth status`（使用 credential token，仅报状态）→ rc=0，`github.com` / 账号 `stickland1101` / `GH_TOKEN` / Active account=true；未打印 token 值。

## 1. S0 骨架

- 从开工实读 main `e9d269a` 建分支 `release/acp-remote-0.1.28-20261207`（worktree `/work/bridge-release-0128`）。
- 骨架报告先行提交并推送；回读结果见下方“骨架回读”追加段。

## 2. S1 钉子盘点（基线 `e9d269a`）

命令：`git grep -n '0\.1\.27' -- .`（排除本报告）；`git grep -n -i -E 'antigravityACPRemoteSHA256|acp-remote.*sha|sha256.*acp-remote|ACPRemoteSHA' -- .`；`git grep -n -E 'pi-acp-pkg|1477fc85' -- .`。合计 `0.1.27` 命中 29 行：3 行 code-pin、26 行历史报告/文档；无测试夹具含 `0.1.27`（`cmd/acp-remote/deferred_frame_test.go:5,72` 的夹具为 `0.1.21`，非发布钉子）。

### 2.1 须随本车升版/回填的 code-pin（实查 3 处）

| 文件:行 | 基线内容 | 本车处置 |
| --- | --- | --- |
| `internal/agents/spec.go:116` | `Version: "0.1.27"`（RenderAntigravitySpec 渲染版本） | 升 `0.1.28` |
| `internal/agents/spec.go:219` | `out.Version = "0.1.27"`（RenderSpec 兜底版本） | 升 `0.1.28` |
| `internal/agents/driver_antigravity.go:59-62` | 注释「0.1.27 发布：GH run 47712457126 …」+ `antigravityACPRemoteSHA256 = "72968c13…c6c3e"` | 注释改指 0.1.28；sha 常量先置 64-zeros 占位，S4 用真实 artifact sha 回填 |

> sha 相关钉子全仓仅 `antigravityACPRemoteSHA256` 一处 code-pin（被 `spec.go:138` 与 `driver_test.go:95` 引用）；其余命中均为历史报告或 workflow/Makefile 的构建期 sha 计算逻辑，非版本钉子。

### 2.2 历史引用（保留不动）

`reports/acp-remote-0127-release-20261207.md`（多行，含上一版 sha/tag/部署清单）、`reports/acp-stopreason-merge-20261207.md:67`、`reports/acp-stopreason-valid-20261206.md:97,101,187`、`reports/transcript-sync-genericize-merge-20261207.md:6`；以及各历史报告中的旧 acp-remote sha（0.1.20/0.1.24/0.1.26 等）均为历史事实，保留不改。

### 2.3 pi-acp bundle 三 pin 回读核验（本修复未触 bundle，三 pin 保持不变）

| pin | 远端/文件 | 实读值 | 结论 |
| --- | --- | --- | --- |
| colab pin | `stickland1101/colab-lab@main`（`f68aff00…`）`harness/artifacts-colab.json:27-32` | `pi-acp-pkg` sha256=`1477fc8511ebbb9c8f2277b2ba2d49f8b7b0d370392edf99383676e5e4c3f549`，`required=true` | 未漂移 ✅（只读核验，未写 colab-lab） |
| modelscope pin | 同上 `harness/modelscope_lease.py:635-636` | `PI_ACP_PKG_SHA256 = "1477fc85…f549"` | 未漂移 ✅ |
| bridge pin | `internal/artifact/agents.json:25-31` | `pi-acp-pkg` sha256=`1477fc8511ebbb9c8f2277b2ba2d49f8b7b0d370392edf99383676e5e4c3f549`，`required=true`，url/dest 不变 | 未漂移 ✅ |

三 pin 全为 `1477fc85…f549` 且与任务书一致；未发现漂移，未做任何改动。

<!-- SECTIONS-BELOW -->
