# 14C2 上架刀 — public 闭包重建 + 入口切换 + 新闭包真机复跑

- 工作分支: `oa-14c2-release-bundle-20261202`（本轮唯一写 main 者）
- 独占克隆: `/work/one-agent/lane-14c2release-20261202-130337`（`--filter=tree:0` + sparse cone；**未用** blob:none）
- 范围: **只做 bundle 上架**（重建 `public/**` + 切 `public/index.html` 入口 + 部署产物入仓 + 新闭包真机复跑）；
  **不做 vault 部署切换**（`OA_SECRET_SOURCE` 保持 env 默认、env 兜底不动；部署切换为后续独立刀，含回滚）
- 不碰接线面：不改 `src/app/wave3-app.tsx` 传参、不改 S3 面板语义
- 开工 UTC: 2026-12-02T13:06:27Z
- 末行 marker: `OA-14C2-RELEASE-BUNDLE-DONE` / `-PARTIAL`

## §0 开工自证与环境

| 项 | 实测 |
|---|---|
| `git ls-remote refs/heads/main` | `8c82244b6b2f28533c4b960b75a62566685c1e07` — 与派发值一致（无漂移） |
| 工作分支开工前 | `refs/heads/oa-14c2-release-bundle-20261202` 不存在（新建，无占用） |
| 本地 HEAD | `8c82244b6b2f28533c4b960b75a62566685c1e07`（checkout `-b` 自 main） |
| 取树方式 | `git clone --filter=tree:0 --sparse`；`git sparse-checkout set src worker tests public scripts skills prompts eval .github eslint-rules reports` |
| sparse cone 含 `skills/` | **是**（`skills/` 与 `eslint-rules/`、`scripts/` 均在 cone 内，套件 fixture 需要） |
| 运行位置 | **Colab 租约 remote 侧**（workdir `/work/one-agent`，folderId 31）；无 `COLAB_RELEASE_TAG`/`/etc/colab` 标记，经 codeg workspace bridge 在租约执行器上运行（非 local） |
| 后端 | `PI_PROVIDER=gptload` / `PI_MODEL=deepseek-flash`（会话实际取值，如实登记） |
| 纪律 | `gc.auto=0`、`maintenance.auto=false`；无 gc/repack/prune/fsck；普通 push（禁 force）；凭据只经 `credential.helper=store` |

（各门禁结果分段追加并 push；本节先落开工自证。）

## §G1 谱系与改动面 — PASS（只 public/** + 入口 + 报告）

- 基线 main（开工/构建前两次 `ls-remote`）：`8c82244b6b2f28533c4b960b75a62566685c1e07`，无漂移。
- 本刀改动面（`git diff HEAD --name-status`，HEAD = 上架前 main 树）：
  - `D public/assets/wave3-app-*.js` **14 个**旧闭包块（旧入口 + 13 个被替换块）
  - `A public/assets/wave3-app-*.js` **14 个**新闭包块（新入口 + 13 个新块）
  - `M public/index.html` **1 行**（入口 `wave3-app-DalPTGS5.js` → `wave3-app-CIj6jIZg.js`）
  - `A reports/oa-14c2-release-bundle-20261202.md`（本报告）
- 非 public 面改动：`git diff HEAD --name-only | grep -v '^public/'` = **NONE**；`src/**`、`worker/**`、`package*.json`、`vite.config.ts`、`tsconfig*.json`、`wrangler.toml`、`eslint.config.mjs`、`schema.sql`、`.github`、`.gitignore` 文件级 diff **0**。
- 未动接线面：`src/app/wave3-app.tsx`、S3 面板 4 文件 blob 与 main **SAME**（未改传参/语义）。
- 未做部署切换：`OA_SECRET_SOURCE` 默认 env 未改；env 兜底未改（G6 窗口期说明见后）。

## §G2 重建可复现 + 闭包 prune — PASS

### 决定论构建（同一树、同一 `node_modules`，两次独立重建）

| 项 | 第 1 次 | 第 2 次 | 判定 |
|---|---|---|---|
| `tsc -p tsconfig.app.json --noEmit` | rc=0 | rc=0 | PASS |
| `tsc -p tsconfig.json --noEmit` | rc=0 | — | PASS |
| `npm run build:wave3` | rc=0（21.7s） | rc=0 | PASS |
| 新入口 | `wave3-app-CIj6jIZg.js` 1,001,179 B | 同 | 同名同长 |
| 入口 sha256 | `12def61681d30602…c9f9513d8` | 同值 | **逐字节同** |
| 14 个新增产物逐文件 sha256 | 快照 | 同 14 行 | **14/14 逐字节同** |

> 决定论口径：两次构建之间 `git clean` 清掉全部未跟踪产物后重建，产物集合与每个文件的 sha256 完全一致（entry blob sha 两次一致）。

### 新闭包

- 从新入口递归重算（正则到不动点）：**18 chunks / 2,179,024 B**（旧闭包 18 / 2,158,928 B）。
- 共享中枢 4 块保留未删：`client-TztknZZ0`、`openai-prompt-cache-h_V5PL7P`、`openrouter-cost-Dn0t07DV`、`sanitize-unicode-cmozpu7l`。
- 旧闭包独有 **14 块 / 1,762,204 B** 全部 `git rm`：旧入口 `DalPTGS5` + 13 个被替换块。
- prune 后 `public/assets/wave3-app-*.js` = **18**，闭包外 wave3-app 块 = **0**，闭包内引用缺失 = **0**（dangling 0）。
- OBS-A：`public/assets/index-*.js` **35 个 legacy 块保留未动**（只登记，不混入本次清理）；`catalog-data-v3.js`、`pi-tiktoken.js`、`providers/` 等白名单同样未动。

### 新闭包内容守恒

| 检查 | 计数 |
|---|---|
| `vault-unlock-panel`（新入口 / 全闭包） | **2 / 2**（≥1，14C2 面板已进 bundle） |
| A4 error testid：`settings-save-error` | 1 |
| A4 error testid：`mcp-config-error` | 1 |
| A4 error testid：`mcp-call-result`（error/ok 两分支） | 2 |
| A4 error testid：`mcp-failures` | 1 |
| 14C2 错误面：`vault-unlock-error` / `vault-unlock-session-error` | 1 / 1 |
| S3 面板：`snapshot-vault-panel` | 1 |
| idle 口径：`15*60*1e3` / `9e5` | 1 / 3（`idleTimeoutMs` 计算链在） |
| `OA_SECRET_SOURCE`（仅字符串引用，默认仍 env） | 2 |

### 入口 404 / 旧块口径

- `public/index.html` 唯一引用新入口；旧入口 `wave3-app-DalPTGS5.js` 已从树中删除，源站按既有 `handleAsset` 口径返回 **404 + `Cache-Control: no-store`**（57A 收窄的缓存头；真机/静态服务复验见 G4）。
- `index.html` 其余行（含 CSP 相关外部脚本、CSS 引用）零改动。
