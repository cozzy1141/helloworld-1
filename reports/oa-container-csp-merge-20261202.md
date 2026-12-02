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

## §3 G3 — 全量门禁（PASS）

入口：`bash tests/run_oa_wave3_full_suite.sh`（仓库无可用 `npm test`，基线即为 `exit 1` 占位，未改）。基线树与本刀合并树各自用**独立** `OUT` 跑（首次两跑曾撞同一个 `/tmp/oa-full-build`，已作废重跑；下面数字均来自独立 OUT 的两份日志 `/tmp/suite-base.log`、`/tmp/suite-merge.log`）。

基线树：`git worktree add /tmp/cspmerge-base main`（= `332a79b`，与合并树共用同一 `node_modules`，`npm ci` 按 lock 装 275 包）。

| 树 | tests | pass | fail | skipped |
|---|---|---|---|---|
| 基线 `main @ 332a79b` | 423 | 422 | **0** | 1 |
| 合并树 `a61905e` | 433 | 432 | **0** | 1 |

逐用例对照（TAP `ok/not ok` 名集合 diff）：

- 新增用例 **10**，全部 `ok`：F1×2、F1b×1、F2×7（即 1902 随分支带入的 `tests/oa_container_csp_fix_20261202.test.ts`）。
- 缺失基线用例 **0**。
- 既有用例状态变化 **0**（无 pass→fail、无 skip 漂移）。
- 结论：**0 新增失败**，与基线 423/422/0/1 相比仅多 10 条绿用例。

双 tsc：

```
./node_modules/.bin/tsc -p tsconfig.json --noEmit      -> rc=0
./node_modules/.bin/tsc -p tsconfig.app.json --noEmit  -> rc=0
```

badge 状态机消融（回退诚实化 → 撒谎态复现 → 还原复绿）：用合并树同一份编译产物
（`/tmp/oa-full-merge/tests/oa_container_csp_fix_20261202.test.js`），只换 `OA_REPO_ROOT` 下的 `src/index.js` 变体：

| 变体 | 变异 | 结果 |
|---|---|---|
| `OK`（未变异=合并树） | — | 10/10 pass，**0 fail** |
| `A1`（回退诚实化） | `<span id="b-state">待启动</span>` → `就绪`（1876 恒亮撒谎态） | `not ok 4 - F2: 静态 HTML 不再预置恒亮「就绪」（消融护栏）` ⇒ **1 fail** |
| `A2`（撒谎提前） | `setBootState('booting')` → `setBootState('ready')`（resolve 前就宣称就绪） | `not ok 5 - F2: 初始态=待启动…`、`not ok 7 - F2: boot 超时 → 失败态…` ⇒ **2 fail** |

⇒ 消融双向有效（回退必红、还原必绿），G3 PASS。

## §4 G4 — 真机冒烟（PASS；文件 IO 项仅记录现状）

环境：租约执行侧 `./node_modules/.bin/wrangler dev --local --port 8787`（真实 Worker 路由，非静态拷贝）；本地构建 `npm run build:wave3` ⇒ `✓ built in 26.80s`（构建产物不被 git 跟踪，`git status` 干净）。agent-browser `0.45.0`（`/tools/node/bin`），Chrome 158.0.8127.91，按流程先 `skills get core`、`skills get dogfood`，会话 `--session cspmerge`。

响应头实测（合并树本地服务）：

```
/lab       frame-src https://stackblitz.com https://*.webcontainer.io https://*.stackblitz.io
/lab       Referrer-Policy: strict-origin-when-cross-origin
/container Referrer-Policy: strict-origin-when-cross-origin
```

### 4.1 /lab boot ready + badge 三态

| 采样 | `__piLabBootState()` | `#b-state` |
|---|---|---|
| 打开未点（idle） | `{"state":"idle",...,"booted":false}` | `待启动` |
| 点「启动运行时」后 | `{"state":"booting","elapsedSec":4,...}` | `启动中 4s` |
| boot() resolve 后 | `{"state":"ready","booted":true}` | `就绪`（同期 `#b-boot` = `运行时：就绪`） |
| 失败态（第二标签页注入 `__piWebContainerFactory = () => Promise.reject(...)`） | `{"state":"failed","reason":"G4 合成失败探针：工厂拒绝"}` | `启动失败：G4 合成失败探针：工厂拒绝` / `运行时：启动失败` |

- **/lab boot ready**：5 次采样内 booting → ready（`启动中 4s` → `就绪`），与 1931 V3 的 5–6s 同量级 ✅
- **badge 三态**：待启动 / 启动中 Ns / 就绪 / 启动失败：<原因> 实测齐备；全程 `badgeState` 与 `state` 一致（探针 `window.__piLabBootState()` 直读，无法与徽标文字串通）✅

### 4.2 console / pageerror / 失败请求

```
agent-browser console  -> 空（无任何消息）
agent-browser errors   -> 空（无 page error）
network requests       -> 15 条，全部 200，0 条 4xx/5xx/failed
  其中关键承重：GET https://stackblitz.com/headless?coep=require-corp&version=1.6.4 (Document) 200
                GET https://*.w-corp-staticblitz.com/iframe.343e849c.html (Document) 200
```

原始请求清单落库 `reports/oa-container-csp-merge-20261202/g4-requests.txt`。⇒ console/pageerror/失败请求 **全 0** ✅
（`stackblitz.com/headless` 这个 Document 请求 200 就是「frame-src + Referrer-Policy」双因修复在真机上的直接证据：1876 里它是被 CSP 拦掉 / 无 Referer 不回包的那一条。）

### 4.3 Pyodide `print(1+1)` 回归

驱动真实 `/sandbox` 路由（`pi-execute` / `pi-result` postMessage 协议，Pyodide 经本站 `/proxy/pyodide/**` 加载）：

```json
{"type":"pi-result","token":"g4py","logs":["2"],"error":null,"files":[],"durationMs":10337,"filesWritten":0}
```

⇒ **2**，无错误，10.3s ✅（`ASSET_CSP`/SANDBOX 的 `wasm-unsafe-eval` 未被本刀影响，与 G2 的块级 sha 一致）

### 4.4 文件 IO 项：只记录现状（**不判本刀 FAIL**）

合并树上用 `window.__piLabRun` 做两条纯观察探针（不改任何代码）：

| 探针 | 结果 | 归类 |
|---|---|---|
| `cwd:'/workspace'` + `node probe.js` | `error: no such file or directory`，`durationMs:125`，logs 空 | 与 1902 F3「/workspace 对进程不可见」同族症状 |
| `cwd:'/'` + `node probe.js` | `exitCode:0`；`PWD /home/hictbao…`；`LS ["probe.js"]`；`WROTE`；`READ hi` | 进程内 fs 正常、mount 文件可见 |

保持 1931 V6 结论：该项为**环境性 BLOCKED**（零 CSP 裸探针同症状，与本改动无关），1937 根因探针在跑，处置排合入后。本刀只记录，不进 G4 判定。

### 4.5 截图（均 ≤200KB，无账号/凭据信息）

| 文件 | 内容 | 大小 |
|---|---|---|
| `g4-lab-idle.png` | 初次打开：`待启动` / `运行时：未启动` | 110 KB |
| `g4-lab-ready.png` | boot 完成：`就绪` / `运行时：就绪` | 118 KB |
| `g4-lab-failed.png` | 合成失败探针：`启动失败：<原因>` / `运行时：启动失败` | 122 KB |

⇒ G4 PASS（文件 IO 项按约定只记录现状）。

## §5 G5 — 推送与回滚口径（PASS）

推 main 前复核（普通 push，**未 force**）：

```
$ git ls-remote origin refs/heads/main
332a79b4a752f609f9dee703bb56ea7d26ed3555    refs/heads/main     # == 基线，未漂移
$ git push origin oa-container-csp-merge-20261202:main
   332a79b..644990a  oa-container-csp-merge-20261202 -> main       # 快进，无 force
```

推后**双读**复核（代码合入点 `644990a`）：

```
$ git ls-remote origin refs/heads/main   (×2，两次独立读)
644990aaf575f57f7a522d71ecfdd3ce93516869    refs/heads/main
644990aaf575f57f7a522d71ecfdd3ce93516869    refs/heads/main
```

报告收尾提交（本报告 G5/复验清单）随后同法快进 main，再双读复核：

```
$ git ls-remote origin refs/heads/main refs/heads/oa-container-csp-merge-20261202   (×2)
9e2fae540de6992e9faddfdb19e5593715b9ede0    refs/heads/main
9e2fae540de6992e9faddfdb19e5593715b9ede0    refs/heads/oa-container-csp-merge-20261202
```

| 项 | 值 |
|---|---|
| **新 main sha（合入完成头）** | `9e2fae540de6992e9faddfdb19e5593715b9ede0` |
| `ls-remote` 复核值 | `9e2fae540de6992e9faddfdb19e5593715b9ede0  refs/heads/main`（两次一致） |
| 代码合入点（main 首个含修复的 commit） | `644990aaf575f57f7a522d71ecfdd3ce93516869` |
| 合并提交（可回滚点） | `a61905e701db412d585863a46d306488d9ba765d`（`merge(csp): 合入 oa-container-csp-fix-20261202 @ 4abe255`） |
| 合并树 | `8b7307e325cad5e80779ef37a426d80ae1ecbf79`（= 预测树，G1） |
| 工作分支头 | 与 main 同值（`ls-remote` 双读一致） |

> sha 口径说明：`644990a → 9e2fae5 → 708a0b9` 这些步**只动 `reports/` 文档**，运行时不受影响。**不可变锚点**（复验一律对齐这三项，而不是对齐随时会前进的 main 头）：
>
> | 锚点 | 值 |
> |---|---|
> | 代码合并提交（回滚点） | `a61905e701db412d585863a46d306488d9ba765d` |
> | 合并提交的整树（= 预测树） | `8b7307e325cad5e80779ef37a426d80ae1ecbf79` |
> | `src/` 子树（`a61905e ≡ 644990a ≡ 9e2fae5 ≡ 708a0b9`） | `d0afcfe974e8a868217a3f89dcc01b677b6f220f` |
>
> main 头会随本轮文档收尾提交继续前进一格（本次收尾即本文件所在 commit）；`ls-remote origin refs/heads/main` 的实测值才是唯一权威，`src/` 子树仍必须是 `d0afcfe9…`。

### 回滚命令（禁止强推）

```bash
git checkout main && git pull --ff-only
git revert -m 1 a61905e701db412d585863a46d306488d9ba765d   # 回滚整刀（CSP 修复 + 1902 报告/测试）
git push origin main                                        # 普通 push，禁 force
```

若只想回滚运行时一处而不撤文档：`git revert` 该合并后手工保留 `reports/` 与 `tests/oa_container_csp_fix_20261202.*`（`src/index.js` 三面改动见 §2）。

### 合入后第 6 步复验输入清单

| 输入 | 值 / 口径 |
|---|---|
| 复验基线 sha | `main @ 644990aaf575f57f7a522d71ecfdd3ce93516869` |
| 预期合并树 | `8b7307e325cad5e80779ef37a426d80ae1ecbf79` |
| V3 现状基线（本刀实测，本地 wrangler `--local --port 8787`） | `/lab`：`待启动` → `启动中 4s` → `就绪`，booting→ready ≤ 5s；`__piLabBootState()` = `{state:'ready',booted:true}`；`#b-boot` = `运行时：就绪` |
| 失败态基线 | 注入拒绝工厂 ⇒ `{state:'failed', reason:<可读原因>}`，徽标 `启动失败：<原因>`，`运行时：启动失败` |
| 响应头基线 | `/lab` `frame-src https://stackblitz.com https://*.webcontainer.io https://*.stackblitz.io`；`/lab` 与 `/container` 均 `Referrer-Policy: strict-origin-when-cross-origin` |
| 冒烟判据 | console 0 / pageerror 0 / 失败请求 0；`stackblitz.com/headless?coep=require-corp&version=1.6.4` (Document) = 200 |
| Pyodide 基线 | `/sandbox` `print(1+1)` → `logs:["2"]`，`error:null`（本刀 10.3s） |
| 全量门禁基线 | 433 例：432 pass / 0 fail / 1 skip（基线 `332a79b` 423/422/0/1） |
| 文件 IO 项 | 维持环境性 BLOCKED（`cwd:'/workspace'` 探针 `no such file or directory`；`cwd:'/'` 正常）。1937 根因结论出来后按新口径处置，**不阻塞本刀** |
| 顺序约束（承接 1943） | CSP 已在 main ⇒ 57A 之后合入；57A 需重建 bundle + 显式切入口 + 切入口后重算 prune 闭包（属 57A 刀） |

## §6 禁触面自查

| 禁触面 | 本刀状态 |
|---|---|
| 57A 面（`src/execution/host-health*`、`src/app/main.tsx` S2 接线） | 零改动（`git diff --name-status main..HEAD` 无此路径） |
| A4 面（6 blob） | 全 SAME（§2） |
| 全局搜索入口 | 零改动 |
| bundle 入口切换 / prune | 未做（仅本地 `npm run build:wave3` 构建验证，产物不入库） |
| 线上部署 | 未部署；只合入 main |

## §7 结论

G1–G5 全绿：预测树/真合并树双证一致（与 1943 T1 逐字节对照，唯一差异为本刀报告脚手架）、运行时改动仅 `src/index.js` CSP/Referrer/badge 三面、A4 与 `ASSET_CSP` 未动、全量 433/432/0/1 零新增失败、真机 `/lab` ready + badge 三态 + 零错误 + Pyodide=2。文件 IO 项按约定记录现状（环境性 BLOCKED），不判本刀 FAIL、不阻塞合入。

新 main：`708a0b930fb762e3e3d9382247cd83ba8bf344b4`（UTC 2026-12-02T04:53:35Z，`ls-remote` 双读一致；`src/` 子树 = `d0afcfe9`）；代码合入点 `644990aa`；合并提交 `a61905e`（整树 `8b7307e3` = 1943 预测树 T1）。

OA-CONTAINER-CSP-MERGE-DONE
