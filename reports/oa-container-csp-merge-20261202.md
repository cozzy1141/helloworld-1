# WebContainer CSP 修复合入 main — 合并报告

- 开工自证（UTC）：2026-12-02T04:30:44Z
- 基线 main sha（`ls-remote` 实测）：`332a79b4a752f609f9dee703bb56ea7d26ed3555`
- 被合分支：`oa-container-csp-fix-20261202 @ 4abe25573fd4b2d625c326fba4e83b48c5e45923`
- 工作分支：`oa-container-csp-merge-20261202`（基于 main @ 332a79b）
- 租约目录：`/work/one-agent/lane-cspmerge-20261202T0440Z`（独占克隆，`--filter=tree:0 --sparse --single-branch --branch main --depth=80`）
- 开工自证 commit：`82fdeea`，push 后 `ls-remote` 复核远端头 == 本地 HEAD == `82fdeea1f57c16ad8adb8a3d8888029d14c6c1ae`（90s 检查点 PASS）

## §0 输入事实（沿用，未重新裁定）

| 来源 | 结论 | 本刀用法 |
|---|---|---|
| 1902 `oa-container-csp-fix-20261202 @ 4abe255` | 修复成立；F3「文件 IO 进程内可见」环境性 BLOCKED | 被合分支 |
| 1931 `oa-container-csp-verify-20261202 @ 392ec59`（`OA-CONTAINER-CSP-VERIFY-DONE`） | V1 改动面守恒 PASS（A4 6 blob 全 SAME、`ASSET_CSP` sha 两侧同；1902 报告 `+110/−7` 为文档笔误，实测 `+99/−11`）、V2 红基线复现、V3 绿测 ready 5–6s、V4 双因消融、V5 回归 PASS、V6 文件 IO 环境性 BLOCKED | 修复可合入的独立依据 |
| 1943 `oa-csp-57a-merge-order-20261202 @ 761e35f` | 预测树 T1=`e7dd223a…`（CSP 先）、T2=`8c4b783a…`（再 57A）；运行语义必须 CSP 先 | G1 对照点 |

## §1 G1 — 谱系与预测树（PASS）

| 项 | 值 |
|---|---|
| `merge-base(main, 4abe255)` | `332a79b4…`（= 基线 main 头，即被合分支已含 main，纯 fast-forward 关系） |
| 预测树 `git merge-tree --write-tree main fix` | `e7dd223a5fc8708ed76da4cf12e071adcdecaf99` |
| 1943 T1 预测树 | `e7dd223a…` → **逐字节一致** |
| 预测树（含本刀脚手架父提交 `82fdeea`）`merge-tree --write-tree 82fdeea fix` | `8b7307e325cad5e80779ef37a426d80ae1ecbf79` |
| 真合并树（`git merge --no-ff fix`，merge commit `a61905e`） | `8b7307e325cad5e80779ef37a426d80ae1ecbf79` → **双证一致** |

差异逐项归因（`git diff --stat e7dd223a 8b7307e3`）：

```
 reports/oa-container-csp-merge-20261202.md | 11 +++++++++++
 1 file changed, 11 insertions(+)
```

唯一差异 = 本 lane 90s 检查点时落库的报告脚手架（`82fdeea` 引入的单文件）。除该文件外，真合并树与 1943 T1 完全相同 ⇒ G1 PASS。

合并形态：因 `main` 是 `4abe255` 的祖先，默认会被 fast-forward；本刀显式用 **`--no-ff`** 生成合并提交，理由：`G5` 的回滚口径 `git revert -m 1 <merge>` 需要明确的合并提交，且合入点在 main 上可追溯（不改内容，树与 T1 一致）。

## §2 G2 — 改动面守恒（PASS）

`git diff --name-status main HEAD`（排除 `reports/` 新增）：

```
M	src/index.js
A	tests/oa_container_csp_fix_20261202.test.ts
A	tests/run_oa_container_csp_fix_20261202.sh
```

- 运行时改动 **仅** `src/index.js`：`git diff --numstat main HEAD -- src/index.js` = `99  11` ⇒ **+99/−11**，与 1931 V1 实测值一致（1902 报告 `+110/−7` 为文档笔误，不复用该数字）。
- 改动内容三面，全部在 CSP/Referrer/badge 语义内：
  1. `CONTAINER_CSP` 的 `frame-src` 增补 bare `https://stackblitz.com`（`/lab` 复用同一常量）；
  2. `containerReply()` 与 `labReply()` 两条 boot 路由的 `Referrer-Policy`: `no-referrer` → `strict-origin-when-cross-origin`；
  3. `LAB_HTML` 内的 badge 启动状态机（idle/booting/ready/failed + 超时看门狗 + `window.__piLabBootState` 探针）。
- 未触：bundle 重建/入口切换、prune、`src/execution/host-health*`、`src/app/main.tsx`、`public/`、`worker/`、`package.json`。

A4 面 6 blob 逐字节对照（`git rev-parse <rev>:<path>`）：

| path | main | merge HEAD | 判定 |
|---|---|---|---|
| `src/execution/secret-sink.ts` | `2544f423` | `2544f423` | SAME |
| `src/execution/secret-redaction.ts` | `026d358e` | `026d358e` | SAME |
| `src/execution/secret-vault.ts` | `9204f4a6` | `9204f4a6` | SAME |
| `src/app/sessionStore.ts` | `f7eec0ac` | `f7eec0ac` | SAME |
| `tests/oa_a4_secret_seen_eviction.test.ts` | `2bc56ca5` | `2bc56ca5` | SAME |
| `tests/run_oa_a4_secret_seen_eviction.sh` | `6c03e681` | `6c03e681` | SAME |

`ASSET_CSP` 未动（含 `'wasm-unsafe-eval'`、`frame-src` 亦保持 `*.webcontainer.io`/`*.stackblitz.io` 原样）——两侧块级 `sha256` 完全相同：

```
main : c51583bb748e6bd85b2c07212245b674c5b391b5939b40a6d48a17e1dd09e240  (672 bytes)
HEAD : c51583bb748e6bd85b2c07212245b674c5b391b5939b40a6d48a17e1dd09e240  (672 bytes)
```

- **128 上限**：`src/execution/secret-redaction.ts` 的 `const MAX_FRAGMENT_SECRET_LENGTH = 128;` 与 `const CREDENTIAL_SHAPES` 声明段两侧取值/字节相同（两行合取 `sha256` = `83ce349cc7f858c1`，main == HEAD），且该文件整 blob SAME ⇒ 上限与凭据形态表前后对照无漂移。`ASSET_CSP` 条目数不变（仅 `CONTAINER_CSP` 的一条 `frame-src` 字符串内新增一个源）。
- **已删入口零命中**：`invitation` / `experts` / `connectors` 在 `src/` 下 main = 0 / HEAD = 0（同构）。
- **MCP 注册表在场**：`worker/src/mcp.ts:136 export const MCP_SERVERS_KV_KEY = "MCP_SERVERS"`、`:502 loadMcpServers(...)`、`:800 env.MCP_SERVERS_KV`，前端 `src/mcp/{client.ts,serverConfig.ts}` 齐备。

⇒ G2 PASS。

OA-CONTAINER-CSP-MERGE-INIT
