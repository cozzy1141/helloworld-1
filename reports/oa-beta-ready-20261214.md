# one-agent beta→main 提升门禁复验（只读）

- 复验时间：2026-12-14T07:49Z（远端头以当时 `git ls-remote` 为准）
- 复验对象：`beta` = `666b198c2d2197ab50b5240587656652a3708f05`
- 对照 `main`：`f87044bbccb9bde56f3504462d207fbc78b6c3e2`
- 关系：`git rev-list --left-right --count origin/main...origin/beta` = `0 27`（main 是 beta 祖先，beta 领先 27 个提交）
- 隔离目录：`/work/one-agent-task-29`（独立初始化/克隆，未在 beta/main 工作区改动）
- 边界：未推 main、未合并、未部署、未写 secret、未改 beta/main

## 1. 门禁结果（按 `.github/workflows/deploy.yml` 的 `ci` 作业逐项）

| 门 | 命令 | 退出码 | 证据 |
| --- | --- | --- | --- |
| 安装依赖 | `npm ci` | 0 | 安装完成；npm 报 5 个依赖漏洞（1 moderate / 4 high），仅提示 |
| tsc 项目 | `npx tsc -p tsconfig.json` | 0 | 无输出 |
| app 类型检查 | `npm run typecheck:app` | 0 | 无输出 |
| Worker 类型检查 | `npx tsc worker/src/*.ts --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --skipLibCheck --allowImportingTsExtensions --types node --lib ES2022,DOM` | 0 | 无输出 |
| 生成并切换 Wave3 bundle | `bash scripts/build-wave3-release.sh` | 0 | 入口切到 `/assets/wave3-app-Bqk1W1L_.js` |
| Worker dry-run | `npx wrangler deploy --dry-run --outdir /tmp/dryrun-oa` | 0 | `Total Upload: 176.01 KiB / gzip: 50.14 KiB`；KV/D1/ASSETS 绑定齐全 |
| catalog 一致性 | 导入 `catalog-data-v3.js` 后统计 `DATA` | 0 | `catalog OK: 2311 models`（门限 >=1000） |
| 主 JS 引用一致 | 从 `public/index.html` 解析唯一 `type="module"` 入口并检查文件存在 | 0 | `wave3-app-Bqk1W1L_.js` 存在 |
| 全量 TS 套件 | `bash tests/run_oa_wave3_full_suite.sh` | 0 | `tests 786 / pass 784 / fail 0 / cancelled 0 / skipped 2 / todo 0` |
| eval 参考门 | `node eval/runner.mjs --mode reference` | 0 | `total=50 pass=50 fail=0`；`Tier A 10/10 + Tier B 40/40`；regression gate PASS |
| MCP 白名单接线 | `bash tests/run_mcp_kv_wiring_20261205.sh` | 0 | `5/5 pass` |
| Python 回测（29 个脚本） | 见第 2 节 | 0 | 首轮 28/29 绿；`stream-idle-v32` 首轮 24/26，连续重跑 3 次均 26/26 |

### 首轮唯一红点（已判定为 flake，不掩盖）

`python3 tests/stream_idle_backtest.py --js tests/fixtures/legacy-index/index-6b43af336f.js --out reports/stream-idle-backtest-v32`

- 首轮：exit 1，`24/26 PASS`；失败为 `T1 完整流不误报`（事件 `["start","error"]`）与 `T1 只请求 1 次`（`requests=undefined`）。
- 单独重跑 3 次：均 exit 0，`26/26 PASS`。
- 判定：时序敏感 flake，非稳定代码回归；仍如实记录为「首轮红、复跑绿」。

## 2. Python 回测明细（退出码均为 0）

`hook-v18 14/14`、`ext-conflict-v19 11/11`、`delivery-v20 10/10`、`longtask-v21 7/7`、`compact 21/21`、`multisession-v23 15/15`、`subagent-v26 21/21`、`cache-v27 9/9`、`multisession-ui-v27 23/23`、`catalog-v28 11/11`、`todo-v28 30/30`、`proxy-v29 全过`、`stream-trunc-v31 33/33`、`loop-v33 36/36`、`stream-idle-v32 复跑 26/26`、`read-paging-v36 45/45`、`edit-v37 75/75`、`edit-e2e-v37 新产物 3/3`（其中 baseline 负向用例按预期 FAIL，整体 exit 0）、`grep-v38 74/74`、`usage-v39 23/23`、`budget-v40 21/21`、`budget-v41 20/20`、`session-v42 22/22 + v41 负向 2/2`、`tool-budget-v45 20/20`、`tool-pair-v46 61/61`、`fs-lock-v47 38/38`、`py-warm-v48 38/38`、`tool-timeout-v34 46/46`、`stream-ui-v35 37/37`。

## 3. 结论：beta 是否可提升 main

**可提升。** 666b198 在隔离环境按 deploy.yml 的 ci 门全部通过；无稳定红灯。唯一红点为 `stream-idle-v32` 首轮时序 flake，连续 3 次复跑 26/26 绿。是否推 main 由主人/在飞 lane 决定；本报告不代为推送。

### 新 bundle 与线上对照

| 项 | 值 |
| --- | --- |
| beta 构建入口 | `wave3-app-Bqk1W1L_.js` |
| beta bundle size | `6,772,218` bytes |
| beta bundle sha256 | `853ca901ddad890e902fc13ad885e593874e3d89bfc612ba2201374800e43595` |
| main/f87044b 构建入口 | `wave3-app-DnlQ1-1E.js` |
| main/f87044b 构建 sha256 | `d3e92c0b86b7c726f81da477be01e0bfc35bc685cfc03e19280a218314ab3ea2` |
| 线上 agent.stickland.top 入口 | `wave3-app-DnlQ1-1E.js` |
| 线上 bundle sha256 | `d3e92c0b86b7c726f81da477be01e0bfc35bc685cfc03e19280a218314ab3ea2` |

结论：线上当前就是 main/f87044b 的构建产物；beta 的 bundle 比线上大 29,032 bytes（+0.43%），尚未部署。

## 4. 五仓只读快照（2026-12-14T07:49Z）

| 仓库 | beta | main | 备注 |
| --- | --- | --- | --- |
| bridge | `1c65721` | `1c65721` | beta=main；batch-1438 已推 beta，随后 main 也到同点（本 lane 未参与） |
| colab-lab | `5544a3c` | `5544a3c` | beta=main；`fix/foresight-mcp-executor-20261214` 未合入 |
| one-agent | `666b198` | `f87044b` | beta 领先 27；本次门禁对象 |
| newapi | `c0b357a` | `c763087` | beta 领先 27、落后 0；线上 commit = main |
| okx | 无 beta | `8a00167` | 合入目标 `crawl/full-20261126`，审计期间由 `61c51f0` 前移到 `c039cb4` |

## 5. 在飞 lane 与已知待办核对

- **one-agent beta→main lane 4674**：主会话声明的在飞 lane；本次未重复派发/未推 main。codeg session broker 在本执行端不可用（`get_session_info` 返回 broker round-trip 失败），故未能读取该 lane 会话正文；分支/目标以 ls-remote 为准。
- **bridge main f329fce 镜像**：main 已从 f329fce 前移到 `1c65721`。GHCR 07:49Z 快照：`bridge-relay:sha-1c65721`、`bridge-executor:sha-1c65721` 已存在，`bridge-control:sha-1c65721` 仍为 `sha-c7bb34d`；07:51Z 复查 control 也已出现 `sha-1c65721`，三镜像齐。f329fce 三镜像均无 tag（主头已越过它）。结论：1c65721 镜像构建已完成；部署是否已发生仍未复验。
- **one-agent 线上仍旧包**：已证线上 = main/f87044b 构建（见第 3 节），不是 beta。
- **newapi 线上 commit 标记待证**：已证 `GET https://newapi.stickland.top/api/status` 返回 `commit=c7630878b17923d69506e42675ca96728d937340`，等于 main，不是 beta c0b357a。
- **Kaggle agents≥2 待 successor 出队验收**：colab-lab 仓内只有 successor lead time/槽位修复与历史报告，未找到本次「agents≥2 已达成、successor 已出队」的运行时验收证据；该项仍需运行态验收，本轮未触碰。
- **受保护分支**：newapi 待删分支、`investigate/newapi-key-simtest-20261211`、okx `crawl/p4d-inventory-20261203` / `crawl/recent-20261208`、colab-lab 备份分支均未改未删。

## 6. 本轮未做

- 未推 main、未合并、未部署、未跑 `wrangler deploy`（只 dry-run）。
- 未改 beta/main，未改生产配置/凭据。
- 未处理 newapi/okx/colab-lab 的在飞工作区（各自有未提交改动，避免冲突）。
