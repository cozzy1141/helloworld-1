# 决策 D 分支合入 main（2026-12-01）

- 分支：`oa-decision-d-entry-20261201` @ `0f35fea`
- 合入目标：`main`（合前 `origin/main` = `0198d281`，与任务给定一致，未动）
- 合并方式：**快进（`--ff-only`），无冲突、无合并提交**
- 合并后 `main` = `0f35fead1640060e7439a0803371651886a250f5`（推送成功，已 ls-remote 自证）

## 1. 开工首检（硬性）

| 项 | 结果 |
|---|---|
| 网关探活 | `GET http://127.0.0.1:8787/v1/models` → **401**，0.28 s（< 1 s） |
| Retrying 迹象 | 无（未出现 5xx/超时/重试日志），未触发停机条款 |

说明：8787 是本 lane 的 workerd 代理/网关端口；`/v1/models` 无凭据即 401 为预期态。首检通过后才动 main。

## 2. 只读核对（合并前）

```
$ git rev-parse --short origin/main          → 0198d28  (merge Pyodide minimal wiring …)
$ git rev-parse --short HEAD                 → 0f35fea  (docs(report): … OA-DECISION-D-DONE)
$ git merge-base --is-ancestor origin/main HEAD → YES
$ git rev-list --left-right --count origin/main...HEAD → 0   7
```

- 祖先关系成立：`origin/main` 是分支头的祖先 → **可快进**，不存在冲突面。
- 分支头提交链：`0f35fea` ← `02e9582`（冒烟证据）← `b0ef2fe`（切入口 + prune 88 个旧 bundle）← `0463e79`（合 `oa-globalsearch-real` @14a34a81）。
- 一处如实登记：本地 `main` ref 在本 worktree 里停在 `1d81a8c`（浅克隆下的另一浅根，`git branch -vv` 显示 ahead 1/behind 1）。本仓为 **shallow 克隆**，该 ref 与 `origin/main` 的祖先关系在本地不可判；按"远端为准"将其重新钉到 `origin/main`（`git branch -f main origin/main` → `0198d28`）后再建干净 worktree，**未做任何 fetch/clone**，也未改写远端历史。

## 3. 合并前门禁（在分支树 `/work/one-agent/d-entry` 复跑）

| 门禁 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `./node_modules/.bin/tsc -p tsconfig.app.json` | **rc=0** |
| 全量测试 | `bash tests/run_oa_wave3_full_suite.sh` | **1..299 / pass 299 / fail 0**，rc=0（284.9 s wall，5m54s） |
| 构建 | `npm run build:wave3` | **rc=0**（1m43s），产出 `public/assets/wave3-app-CcLfw5ci.js` 953.22 kB（落盘 956,977 B） |
| 构建确定性 | build 后 `git status --porcelain` | **空**（重建未改动任何已提交字节，bundle 内容与 index.html 均不变） |

结论：三门禁全绿，且分支树在门禁后仍干净 → 合入的字节即已验证的字节。

## 4. 合并执行

```
$ git worktree add /work/one-agent/d-main-merge main      # 干净 worktree，从 0198d28 起
$ git merge --ff-only oa-decision-d-entry-20261201        # rc=0，Fast-forward
$ git rev-parse HEAD                                      # 0f35fea…250f5
```

- **无冲突**（快进，未产生 `--no-ff` 合并提交，故无需报告冲突面）。
- 合并后工作树 `git status` 干净；`HEAD^{tree}` 与分支树 tree 完全一致：`3adaef4a08443c5db8bab39a20a073d560201814`（双侧同值）。
- 变更面（`0198d28..0f35fea`）：103 files，+2083 / −5137；其中 75 个删除几乎全为 prune 掉的 `wave3-app-*` 旧 bundle，源码侧净增 `src/app/globalSearch.ts`、`src/ui/GlobalSearch.tsx`、`tests/global_search.test.ts`。
- `public/index.html` 相对旧 main **只有 1 行变化**（第 42 行入口）：

```diff
-    <script type="module" crossorigin src="/assets/wave3-app-anthropic-messages-bIZorxZJ.js"></script>
+    <script type="module" crossorigin src="/assets/wave3-app-CcLfw5ci.js"></script>
```

- 边界核对：`git diff --name-only 0198d28..HEAD | grep -Ei 'csp|worker|wrangler|_headers|schema'` → **none**。即 CSP 未改、Worker 逻辑未改、`_headers`/白名单文件未动、bundle 内容未手工改（仅构建产物替换 + prune）。纯前端约束不变：执行仍走 WebContainer + Pyodide，Worker 只做代理/网关/D1；已删的 UI 入口（invitations/experts/skills/connectors/library）未被复活，MCP 工具注册表未删。
- 合并后复检：在 main 树再跑 `tsc -p tsconfig.app.json` → **rc=0**；`public/index.html:42` 指向 `wave3-app-CcLfw5ci.js`，该文件在位（956,977 B）。

## 5. push 与自证

```
$ git push origin main
   0198d28..0f35fea  main -> main            # rc=0

$ git ls-remote origin refs/heads/main
0f35fead1640060e7439a0803371651886a250f5	refs/heads/main
$ git rev-parse main
0f35fead1640060e7439a0803371651886a250f5

$ git ls-remote origin refs/heads/oa-decision-d-entry-20261201
0f35fead1640060e7439a0803371651886a250f5	refs/heads/oa-decision-d-entry-20261201
```

远端 main 与本地 main 同值 `0f35fea`，分支 ref 亦在远端同点 → push 自证成立。

## 6. 线上入口核对（只读，如实）

- 部署触发方式：`.github/workflows/deploy.yml` 中 `on: push: branches: [main]`（另有 `workflow_dispatch`）；即 **push 到 main → 先跑 CI 校验（构建 + catalog + 九层回测）→ 通过后 `deploy-production` 自动部署**。无 Docker 镜像步骤。
- push 前基线（只读抓取 `https://agent.stickland.top/index.html`，HTTP 200）：第 42 行仍为旧入口 `assets/wave3-app-anthropic-messages-bIZorxZJ.js`。
- push 后（17:14–17:16 CST 连续 6 次、每 20 s 轮询）：第 42 行**仍为 `bIZorxZJ`**，未随 main 切换。合理解释是 CI + 部署尚未跑完（本仓库该流水线含构建与九层回测，耗时分钟级），**不臆断已上线**。
- 结论（待最终轮询结果见 §6.1）：**代码侧 main 已切到新入口；线上入口在本次核对窗口内尚未切换**。

### 6.1 线上最终状态（已切换，实测）

- **17:20:44 CST 起线上入口已随 main 切换**（push 于 17:13 完成，自动部署约 7 分钟后生效；17:14–17:20 期间仍为旧入口，未提前宣称）。
- 线上 `index.html:42` 实测：`<script type="module" crossorigin src="/assets/wave3-app-CcLfw5ci.js"></script>` —— 与新 main 完全一致。
- 线上 bundle 实测：`GET /assets/wave3-app-CcLfw5ci.js` → **HTTP 200，956,977 B**，`sha256=910776f1…426574` 与本地 `public/assets/wave3-app-CcLfw5ci.js` **逐字节一致**。
- 被 prune 的旧入口 `GET /assets/wave3-app-anthropic-messages-bIZorxZJ.js` → **HTTP 404**（源站已无该文件，符合 88 个旧 bundle 已删的预期）。
- 结论：**线上入口已切换，且线上资产与 main 提交的字节一致**。旧 immutable 路径在源站已 404；CDN 边缘缓存是否仍命中仍需按 §7 登记处理。

## 7. 遗留（仅登记，未执行）

- 旧 immutable URL 的 CDN purge：`/assets/wave3-app-anthropic-messages-bIZorxZJ.js` 等被 purge 的 88 个旧 bundle 路径属于 immutable 缓存命名，是否需在 CDN 侧主动 purge 需运维凭据；**本 lane 无凭据，未执行、未声称已 purge**。登记为待办。
- 旧链白名单文件（`index-*.js` 等 1595 未动项）本次保持未动，符合边界。

## 8. 证据文件

- `/work/one-agent/d-entry`（分支树，门禁执行地）
- `/work/one-agent/d-main-merge`（main 干净 worktree，合并与 push 执行地）
- 分支内既有证据：`reports/oa-decision-d-entry-20261201.md`、`reports/oa-decision-d-entry-20261201/evidence.json`（12/12 浏览器冒烟）

OA-DECISION-D-MERGE-DONE
