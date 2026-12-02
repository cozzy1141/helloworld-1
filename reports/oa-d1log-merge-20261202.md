# OA D1 日志与归因修复合入报告（1856 F2/F3 + 1878 测试补强）

- 工作分支：`oa-d1log-merge-20261202`
- 合入 commit：`41fb553ebc1a8e0d011e799458841012b14bf11a`（merge --no-ff）
- 开工自证 commit：`8fd11ffe71a8fc28f8c673e9f01a60e54f46b223`
- 合成树：`6ea6e87a3245b2d5c0e540455a3a3e1ac0c1d78d`
- 源头：`oa-d1-log-fix-20261202 @ 8495566fd3470420da9ce7b6d6dd509672752e78`（含 `d9255bb` 1856 修复 + `b088cb1` 1878 测试补强 + `8495566` 报告）
- 基线主头：`197f7f90fbd86f811ab34f82830633a61da790a0`
- 开工 UTC：2026-12-02T02:09:11Z（`git ls-remote` 实测）

---

## G1 前置确认与漂移登记

| 项 | 实测值 | 判定 |
|---|---|---|
| `refs/heads/main`（开工） | `197f7f90fbd86f811ab34f82830633a61da790a0` | 与参考值一致，**无漂移** |
| `refs/heads/oa-d1-log-fix-20261202` | `8495566fd3470420da9ce7b6d6dd509672752e78` | 与任务给定一致 |
| `refs/heads/main`（推送前复查） | `197f7f90fbd86f811ab34f82830633a61da790a0` | 期间无推进 |
| 合并基 `merge-base` | `9ec439332cd5b01681307467c2d6d3e795525cce` | 源头从该点切出（早于 A4 合入） |

- 谱系：`git merge-base --is-ancestor main src` → **NO**（源头早于 A4 合入，故必须真合并，不能 FF）。
- 冲突预判：`git merge-tree --write-tree --messages main src` → rc=0，无冲突输出。
- 说明：`git diff --stat main..src` 里出现的 `src/**`、`tests/oa_a4_*` 删除项，是「源头尚未包含 A4 提交」造成的反向差集，**不是**本刀改动；真合并后这些文件保持 main 版本（见 G2 双证）。

## G2 合并策略与双证

**策略：在实测主头上 `merge --no-ff`**（非 rebase）。理由：源头自 `9ec43933` 切出，rebase 会重写 1856/1878 两个已收口 lane 的提交 sha 与自证链；`--no-ff` 保留两条父线且不改写历史，回滚可用 `git revert -m 1` 一键完成。

| 证 | 值 |
|---|---|
| 预测树（合并前 HEAD=`8fd11ff` × src=`8495566`） | `6ea6e87a3245b2d5c0e540455a3a3e1ac0c1d78d` |
| 真合并树（`HEAD^{tree}`） | `6ea6e87a3245b2d5c0e540455a3a3e1ac0c1d78d` |
| 一致 | **是（预测树 == 真合并树）** |
| 参照：`main` × `src` 纯预测树 | `53977050f9f32b16532a61fbbe89f6c85a45f22f` |
| `53977050..6ea6e87` 差集 | 仅 `A reports/oa-d1log-merge-20261202.ckpt`（开工自证文件），无其它差异 |

`git diff --stat main..HEAD`：

```
 reports/oa-d1-log-fix-20261202.md        |  85 ++++++
 reports/oa-d1log-merge-20261202.ckpt     |   8 +
 reports/oa-d1log-testfix-20261202.md     |  82 ++++++
 tests/oa_d1_log_fix_20261202.test.ts     | 501 +++++++++++++++++++++++++++++++
 tests/oa_d1_log_hash_20261202.test.ts    |  65 ++++
 tests/run_oa_d1_log_evidence_20261202.sh | 186 ++++++++++++
 tests/run_oa_d1_log_fix.sh               |  45 +++
 worker/src/d1log.ts                      | 317 +++++++++++++++++++
 worker/src/mcp-entry.ts                  |  10 +-
 worker/src/mcp.ts                        | 177 ++++++++---
 worker/src/proxy.ts                      | 166 ++++++++--
 worker/src/ratelimit.ts                  |  37 ++-
 12 files changed, 1595 insertions(+), 84 deletions(-)
```

- 仓库无 `worker/src/index.ts`；实际接线文件为 `mcp-entry.ts` / `mcp.ts` / `proxy.ts` / `ratelimit.ts`（全部在允许面内）。
- `package.json` / `package-lock.json`：**未改动**（`git diff main..HEAD -- package.json` 为空）。
- 无 `src/**`（A4 面）改动。

### A4 掩码清洗面 blob 对照（逐字节）

| 文件 | main blob | 合入树 HEAD blob | 判定 |
|---|---|---|---|
| `src/execution/secret-redaction.ts`（含 `CREDENTIAL_SHAPES`） | `026d358e26feff8d3cec6483accbe8e97ca133e3` | `026d358e26feff8d3cec6483accbe8e97ca133e3` | **完全一致** |
| `src/execution/secret-sink.ts` | `2544f423d035…` | `2544f423d035…` | 完全一致 |
| `worker/src/ratelimit.ts`（128 上限） | `6ac91a30b806fca0e8bee70507aa6f368a9e6252` | `be31fe740b63c65ea29dd47ebdf916ac0ddca2bf` | blob 变（文档注释 + `export`），**128 行逐字节不变** |

- `CREDENTIAL_SHAPES` 常量块按文本抽取做 sha256：main 与 HEAD 均为 `477980297a0016af6a25782fb4473800c5e5188cec7e7a5fe0d5be81f447945c` → **BYTE_IDENTICAL**。
- 128 上限行：`return header ? header.slice(0, 128) : "";`（main 第 135 行 / HEAD 第 152 行），字节内容一致；ratelimit.ts 的差异全部为注释与 `clientIp` 的 `export` 关键字（1856 F1/F5/F6 文档化），**未改上限语义、未改清洗逻辑**。

## G3 门禁（全部实跑）

### 3.1 TS 双门

| 门 | 命令 | rc |
|---|---|---|
| 项目 tsconfig | `tsc -p tsconfig.json --noEmit` | **0** |
| 应用 tsconfig | `tsc -p tsconfig.app.json --noEmit` | **0** |

（消融还原后复跑，仍 rc=0/0。）

### 3.2 全量单测（合成树 vs main 基线，逐用例名）

入口：`bash tests/run_oa_wave3_full_suite.sh`（仓库无可用 `npm test`，该脚本为既有全量入口；`npm test` 在基线即为 `exit 1` 占位，未改动）。

| 树 | rc | tests | pass | fail | skipped | `not ok` |
|---|---|---|---|---|---|---|
| main `197f7f90`（基线，独立 worktree 实跑） | 0 | 405 | 404 | 0 | 1 | 0 |
| 合入树 `41fb553` | 0 | **423** | **422** | **0** | 1 | **0** |

逐名对比（按 TAP 顶层用例名）：

| 指标 | 值 |
|---|---|
| 基线用例仍存在 | **405 / 405**（baseline-only = **0**） |
| 新增用例 | **18** |
| 同名用例状态漂移（PASS↔FAIL↔SKIP） | **0** |
| 新增失败 | **0** |
| merge 侧 `not ok` | **0** |
| 唯一 skip（两侧一致） | `A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]`（既有，非本刀引入） |

18 个新增用例：16 个来自 1856（F2 429/400×2 面、F3 `client_hash`、F4 缺表/绑定/prepare 告警、F1/F5/F6 文档断言、`clientHashFor`/`sha256Hex16`）+ 2 个来自 1878 的 F4 settle 语义用例。423 = 基线 405 + 18。

### 3.3 D1 侧行为回归（本地 miniflare/workerd 实测，非生产）

命令：`bash tests/run_oa_d1_log_evidence_20261202.sh`（`wrangler dev --local` = workerd + 本地 D1，独占到端口 18877/18878/18879）。

| 侧 | burst | 响应 | rows_total | rows_429 | rows_400 | client_hash 命中 | null hash | 明文 IP 行 | 缺表告警 |
|---|---|---|---|---|---|---|---|---|---|
| main 红侧 | 60 | 52 ok / 8×429 / 400 | 54 | **0** | **0** | **0/54 = 0%** | 54 | 0 | 0 |
| 合入树 绿侧 | 60 | 52 ok / 8×429 / 400 | **63** | **8** | **1** | **63/63 = 100%** | **0** | **0** | 0 |
| 合入树 缺表（`--no-schema`，DROP TABLE logs） | 60 | 57 ok / 3×429 / 400 | n/a（表已删） | n/a | n/a | n/a | n/a | n/a | **1**（`D1_LOG_FAILED`，按 reason 去重） |

- 绿侧 63 行 = 52×200/502 + 8×429 + 1×400 + 2 个伪造 cfip 探测 = 63；`distinct client_hash = 3`（真实 IP + 2 个伪造值）。
- 缺表告警原文：`{"pi_log":1,"level":"warn",...,"code":"D1_LOG_FAILED","source":"code_proxy","reason":"D1_ERROR: no such table: logs: SQLITE_ERROR","status":502}`，计数 **1**（不重复刷屏）。
- 首次证据跑曾撞上**另一并发 lane 占用 8788 端口**的残留 workerd，读到 0 行（该 server 不是本次 D1 库）；改独占端口后复跑得上述结果，首跑数据作废、未计入。

### 3.4 settle 语义（1878 新增 F4 用例 + 消融）

目标文件：`tests/oa_d1_log_fix_20261202.test.ts`，入口 `bash tests/run_oa_d1_log_fix.sh`（18/18 绿）。

| 消融 | 操作（`worker/src/proxy.ts` `settleLog()`） | 结果 |
|---|---|---|
| 基线 | 不动 | 18 pass / 0 fail |
| A：删 `await task` | `await task` → `void task` | **`not ok 10 - F4 settle: with no waitUntil slot the response awaits the D1 task`**；17 pass / 1 fail → 必红 ✅ |
| B：删 `waitUntil` 分支 | `if (deps.waitUntil){…}` → `void deps.waitUntil` | **`not ok 11 - F4 settle: a waitUntil slot takes the task off the response path…`**；17 pass / 1 fail → 必红 ✅ |
| 还原 | `cp` 备份回写 | `git diff` 空；`HEAD:worker/src/proxy.ts` blob = `b70eb86758562e6bf51e68b1eea4d66aa58730c4`；18/18 复绿 |

两半各被一个用例单独钉住，消融不再「删了也全绿」。

## CANNOT-TELL（不宣称已验）

1. **生产 D1 落库**：全部数据来自本地 miniflare/workerd mock D1；生产 D1 未连接、未查询 → CANNOT-TELL。
2. **边缘 `cf-connecting-ip` 权威性**：miniflare 无边缘，`cf-connecting-ip` 只是客户端可设置/可覆盖的请求头；生产边缘是否真正不可伪造 → CANNOT-TELL（仓库无 Cloudflare 凭据，未触生产）。
3. **真实 429 比例/限流效果**：本地 burst 的 8×429 是 40-token 桶 + 60 并发的测试夹具，不代表线上分布 → CANNOT-TELL。
4. **生产 `client_hash` 命中率**：绿侧 100% 仅限本地 mock；线上历史行的 null 率与回填情况 → CANNOT-TELL。
5. **上游可达性**：探针返回 502（`UPSTREAM_ERROR`）为本地网络环境所致，与 D1 修复无关；未据此判断上游健康。
6. **`npm test`**：仓库该脚本是 `exit 1` 占位，真实门禁是全量脚本；未改 `package.json`。

## 未越界声明（G5）

- 未实施 A4 ③ 关闭，未落 R-b 可见化（等 owner）。
- 未改清洗逻辑、未改 128 上限、未改 `CREDENTIAL_SHAPES`。
- 未动其它 lane 分支；未 kill 其它 lane 的进程（端口冲突改为让路）。
- 未跑部署、未部署、未触生产；未强推。

## 推送与自证（G4）

| 项 | 值 |
|---|---|
| 工作分支 | `oa-d1log-merge-20261202` |
| 推送方式 | 工作分支普通 push；`main` 以 `--ff-only` 前进后普通 `git push origin main`（无 `--force`） |
| 强制项 | 全程未使用 `--force` / `--force-with-lease` |
| 推送后 `git ls-remote` 自证 | 见紧随其后的「推送后自证」小节（由推送后实测填写，附原始输出） |

## 推送后自证（post-push `git ls-remote`，原始输出）

第一轮：工作分支 `8fd11ff..8e432a3`，主头 `197f7f9..8e432a3`（fast-forward，普通 push）。

```
$ timeout 90 git ls-remote https://github.com/stickland1101/one-agent.git \
    refs/heads/main refs/heads/oa-d1log-merge-20261202 refs/heads/oa-d1-log-fix-20261202
8e432a3535bd717e6389d18c2d8f286018278c6a	refs/heads/main
8495566fd3470420da9ce7b6d6dd509672752e78	refs/heads/oa-d1-log-fix-20261202
8e432a3535bd717e6389d18c2d8f286018278c6a	refs/heads/oa-d1log-merge-20261202
```

- 主头：`197f7f90fbd86f811ab34f82830633a61da790a0` → **`8e432a3535bd717e6389d18c2d8f286018278c6a`**（普通 push，无 `--force`；推送前实测主头仍为 `197f7f90`，无并发推进）。
- 合入 commit `41fb553ebc1a8e0d011e799458841012b14bf11a` 已成 main 祖先，合成树 `6ea6e87a3245b2d5c0e540455a3a3e1ac0c1d78d` 即 main 树。
- 本条自证记录会以一个后续 docs 提交（commit message `docs(d1log-merge): post-push ls-remote self-attestation`）落到 main；该提交自身的新 head 可用同一条 `git ls-remote` 再核。

## 回滚预案

1. 首选（保留历史、可审计）：`git revert -m 1 41fb553ebc1a8e0d011e799458841012b14bf11a` 后普通 `git push`。
   - `-m 1` 的第一父 = `8fd11ffe71a8fc28f8c673e9f01a60e54f46b223`（main `197f7f90` + 开工自证文件），效果等于撤销本次 11 文件合入。
2. 或在 main 上做一次反向提交（`git revert --no-commit` + 手工解冲突后提交），同样普通 push。
3. **禁 `--force` / `--force-with-lease`**；若 revert 冲突 → 停手出 PARTIAL，不改写远端历史。

---

OA-D1LOG-MERGE-DONE
