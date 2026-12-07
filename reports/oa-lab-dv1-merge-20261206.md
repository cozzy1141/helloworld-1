# one-agent /lab DV-1 合入记录（merge knife）· 终稿

- 任务：DV-1 合入刀（串行 `main` 写者、本仓唯一 `main` 写者；**只合入不部署**；禁改其他链）
- 显式远端（不从租约文件推断）：`https://github.com/stickland1101/one-agent.git`
- 合入对象：`fix/oa-lab-dv1-20261206` @ `92f2617c762d4011602d22bbaa7a6c5aa2a36b59`（`3773 OA-LAB-DV1-FIX-DONE`）
- 复验锚（子代报告支，不合并）：`verify/oa-lab-dv1-step6-20261206` @ `311cc4e8f032623f47ca85dec2378b01f42cbfbc`
- 刀书：`prep/oa-lab-dv1-mergeprep-20261206` @ `f75a9ab689218e6af5ba68a2b86c7db624f0c320`（`reports/oa-lab-dv1-mergeprep-20261206.md`，本提交取回并随合入进 `main`；**未合并 prep 分支**）
- 执行面：主机名 `5d250028ebd0`；独占克隆 `/work/oa-dv1/clone`（全量 clone，未用 `--filter`），独立 detached worktree `/work/oa-dv1/wt-base`（`5610f10`）与 `/work/oa-dv1/wt-merge`（`076c808`）；模型面 `PI_PROVIDER=gptload`、`PI_MODEL=baidu/ernie-5.5-flash-preview:free`

## 0. Gate0（开工自证，任一子项失败即停）

| 项 | 实测 | 判定 |
|---|---|---|
| 落点租约 | `/work/credstage` 存在；`.git-credentials` mode=**600**、size=**397 B**、sha256 前缀 `c543bdee29e637e8`（仅元信息，值从未输出/未入仓/未入报告） | PASS |
| 目录权限分栏 | `/work/credstage` 目录 mode=**755**（刀书字面要求 0600；文件面 600 已护住读权限，如实登记不阻塞） | PASS（带登记） |
| 凭据面 | `git config --get credential.helper` → `store`；`~/.gitconfig` 仅 `credential.helper=store` | PASS |
| 显式远端连通 | `timeout 60 git ls-remote <显式 URL> refs/heads/main` → `076c8088c6cad397765dc84ccf5278830e62de8c`，`rc=0` | PASS |
| 主头对账 | 回读 `main` = `076c8088…`，与题面锚 `076c8088` 逐字一致 ⇒ **无漂移**，不触发重对账条款 | PASS |

## 1. 主头现状与合入面复核（实测）

- 开工回读 `main` = **`076c8088c6cad397765dc84ccf5278830e62de8c`**，树 `992d9e9ad8c33c426b557b4252a072b3a6a31855`；该提交即刀书 §3.2 规定的合入提交（parents = `5610f101…`（Q2 已落地）+ `92f2617c…`（fix 尖），author/committer `one-agent merge knife <merge-knife@localhost>`，2026-12-06 20:55:27 +0000）。
- **现状判定**：合入刀的代码面 FF 推送 `5610f10..076c808` 在本刀开工前已落地（非本会话所推，来源为前一合入刀执行体）。本刀**不重复合入、不二次推送代码**，只补齐刀书 §3.2 的收尾两件（预演报告 + 合入记录进 `main`），并对合入面做独立复核。
- 零冲突复核：`git merge-tree --write-tree --name-only 5610f10 92f2617` → `rc=0`，结果树 `992d9e9ad8c33c426b557b4252a072b3a6a31855`（= 现 `main` 树），无冲突文件输出行；`main:src/index.js` 冲突标记扫描 0 命中。
- 合入内容面：`git diff --stat 5610f10..076c808` = **5 文件 `+447/-4`**（`src/index.js` `+20/-4`、DV1 测试 2 件、DV1 报告 + 截图 2 件），与刀书情形 B「结果树 vs 当时 main = 候选原样 5 文件」逐字一致；无第三类文件。
- 符号并存（情形 B 硬判据）：`main:src/index.js` blob = **`964d301ba9f9542298fc4e9f0b526bb2ede036ec`**（刀书预测值），DV1 `frame-src … https://*.webcontainer-api.io`（L998）与 Q2 `ASSET_CSP … https://esm.sh`（L617）同文件并存；fix 侧 `src/index.js` blob = `6ce1b21b…`（基点 blob）。
- 提交边界：`57360ac` / `a4f4084` / `92f2617` 三者均为 `main` 祖先（`merge-base --is-ancestor` rc=0），无 squash、无 `-X ours/theirs`、无整文件取舍。
- 交叉树 `dafb3280…` 为 prep 执行机本地临时树（未推送、本机不可得），故以等价口径复核：① `main` 相对 `5610f10` 仅 DV1 五文件；② Q2 面（`package{,-lock}.json`、`public/index.html`、`src/app/*`、`src/execution/*`、`src/vite-env.d.ts`、Q2 测试/报告）blob 与 Q2 合入记录登记一致；③ `src/index.js` 双 CSP 串与相对入口/`process.cwd()` 改动同册。

## 2. 双侧全量对称差（本刀独立复跑，实测）

方法：同跑器 `tests/run_oa_wave3_full_suite.sh`（blob `89f1d5e7…` 双侧一致）、同 Node `v22.23.4`、`npm ci --ignore-scripts` rc=0（merge 侧共用 base 侧 `node_modules` 软链，两树 `package-lock.json` blob 同为 `4d56e4b6…`）、两侧隔离 `OUT` 顺序实跑（base 先、merge 后）。

| 项 | 基线 `5610f10`（合入前 main） | 合并结果 `076c808` |
|---|---|---|
| 全量计数 | **662 / 660 / 1 / 1**，rc=0（wall 394 s） | **667 / 666 / 0 / 1**，rc=0（wall 105 s） |
| 原始失败集 | `{T2: one unlock through the 14C2 UI opens the snapshot leg (locked -> ready)}` | `∅` |
| skip 集 | 1 项 `A4 R-c … [BLOCKED-CODEKNIFE]` | 同名同 1 项 |

- 时序例外定性（刀书条款）：基线侧 T2 单点红（`'loading' !== 'ready'`，`oa_s3_wiring.test.js:236`），以该侧已编译产物隔离重跑 `oa_s3_wiring.test.js` **2 次均 7/7 PASS** ⇒ 记 flake 放行，**有效失败集 = ∅**。
- 逐名对账（TAP `ok`/`not ok` 名称去重）：**失败集对称差（有效）= ∅**；**skip 集对称差 = ∅**；**`only_base` = ∅**；**`only_cand` 恰 DV1 五例**——`D1/D2: templates use relative entry args and a cwd-relative static root`、`D5: CONTAINER_CSP frame-src allows *.webcontainer-api.io preview domain`、`D3: run() normalises /workspace/-prefixed spawn args to relative paths`、`D3b: default template entries spawn relative (static + node), bare /workspace -> '.'`、`D4: extracted static server.js serves mounted files from cwd (real node)`。无既有断言被放宽或删除。

## 3. 合入后门禁（合并树 `076c808` 实跑）

| 门 | 实测 |
|---|---|
| `npm ci --ignore-scripts` | rc=0 |
| `npm run typecheck:app` | rc=0 |
| `bash tests/run_oa_lab_dv1_20261206.sh` | **5/5 pass**，rc=0 |
| `bash tests/run_oa_container_csp_fix_20261202.sh` | **10/10 pass**，rc=0 |
| `npm run build:wave3` | rc=0，入口 `wave3-app-BsEuSD5D.js` **1062937 B**，sha256 `d346ddb270644a07c24d7f7675784bb742531612e6ad1935ded05649a48caf1b`（与 Q2 合入记录 cand 侧登记逐字一致；情形 B 以 Q2 入口为准，不套情形 A 的 `C2Qllj32`） |
| grep 回读 | `src/index.js`：`args: ['server.js']`（L1534）、`args: ['main.js']`（L1623）、`const root = process.cwd()`（L1540）、`frame-src … *.webcontainer-api.io`（L998）在册；`src/**` 与入口 bundle 大写 `PLAN` 计数 **0** |
| 工作区 | 构建产物仅清 `public/assets` 未跟踪项，`git status` 干净（node_modules 软链为执行面，未入仓） |

## 4. 推送与回读

- 本刀对 `main` 的唯一写入 = 本收尾提交（`git checkout f75a9ab -- reports/oa-lab-dv1-mergeprep-20261206.md` 取回预演报告 + 本合入记录），**普通 push、禁 force**；`fix`/`verify`/`prep`/Q2 源头零改写。
- 推送后 `ls-remote` 回读：`main` = 本提交自身（自指 hash 不写入本报告，以会话终报与远端回读为准）；`fix` = `92f2617c…`、`verify/oa-lab-dv1-step6-20261206` = `311cc4e8…`、`prep/oa-lab-dv1-mergeprep-20261206` = `f75a9ab6…`（四值 `rc=0`）。

## 5. 流水线与部署（如实分栏，禁冒充）

- push `main` 将触发 `.github/workflows/deploy.yml`（`ci` → `deploy-production`（environment: production）→ `scripts/deploy-ci.sh` 记录回滚点 → `wrangler deploy` → `scripts/verify_online.sh`）。
- 合入提交 `076c808` 对应 run `47700638914` 的终态（completed/success，`ci` + `deploy-production` 均 success）由复验 lane `verify/oa-dv1-postmerge-20261206` 登记；本刀无 GitHub API 凭据（API 匿名回读 404），**未独立回读该 run，不冒称**。
- 本刀**禁部署**：未本地执行 `wrangler deploy`、未手改线上、未跑线上真机（agent-browser B1–B5 不在本刀范围）；本报告 push 触发的新 run 以 GitHub 侧终态为准。

## 6. 残留（沿 3773/3828，只登记不顺修）

- `/container` 默认参数绝对路径假设；模板切换 `143` 串扰（复跑即绿）。

## 7. 回滚点

| 点 | 值 |
|---|---|
| 合入前 main（基线） | `5610f101375919b0b8cb912e4efed3dd6bb0a5fb` |
| 合入提交（现 main 代码面） | `076c8088c6cad397765dc84ccf5278830e62de8c`，树 `992d9e9ad8c33c426b557b4252a072b3a6a31855` |
| fix 源尖（未改写） | `92f2617c762d4011602d22bbaa7a6c5aa2a36b59` |
| 复验锚（未改写） | `311cc4e8f032623f47ca85dec2378b01f42cbfbc` |
| 预演报告来源（未合并） | `f75a9ab689218e6af5ba68a2b86c7db624f0c320` |
| 代码回滚 | `git revert -m 1 076c8088…` 后照常推送（由同一 CI/CD 重部署回退树） |

## 结论

| 门 | 判定 | 依据 |
|---|---|---|
| Gate0（租约/凭据/连通/主头对账） | PASS | §0 实测；`ls-remote` rc=0、主头 = 题面锚 `076c8088` |
| merge-tree 零冲突复核 | PASS | `5610f10 × 92f2617` rc=0、树 = `main` 树 `992d9e9a…`、冲突 0 |
| 合入面等价性（情形 B） | PASS | 5 文件 `+447/-4`；`src/index.js` = `964d301b…`、双 CSP 并存；三提交边界保留 |
| 双侧全量对称差 | PASS | `only_base=∅`、`only_cand`=DV1 五例、失败集（有效）∅、skip 对称差 ∅；T2 隔离 7/7×2 记 flake |
| 合入后门禁 | PASS | typecheck rc=0、定向 5/5 + 10/10、build 入口 `BsEuSD5D` 与 Q2 登记同、PLAN=0 |
| 一次 FF 推 main（禁 force） | DONE | 代码面 `5610f10..076c808` 已 FF 落地（前刀）；本刀收尾提交 FF 推送、回读一致 |
| 部署 / 线上真机 | 不在本刀范围（未执行） | 题面「只合入不部署」；run 终态由复验 lane 登记，本刀未冒充 |

- 本刀对 `fix`/`verify`/`prep`/Q2 各源头零写入；`main` 仅追加本收尾提交。
- 凭据值全程未输出、未落盘、未入仓。

OA-LAB-DV1-MERGE-DONE