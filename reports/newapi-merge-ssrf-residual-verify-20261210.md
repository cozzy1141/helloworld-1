# newapi 合入：migration/ssrf-residual-verify-20261202 → main

- 日期：2026-12-10（UTC）
- Lane：`ssrf merge`（租约容器，非控制面）
- 来源分支：`migration/ssrf-residual-verify-20261202` @ `8b29f0ac3c9f2ad17385f51a972a3dea31a07aaf`
- 起始 main 头（任务书给出）：`261acfe`
- 实际落点 main 头（推送时）：`31e792f`（`8bd2214` GAP-034 合入 + docs）
- 合入提交：`42bd04f`（merge commit，parents = `31e792f` + `8b29f0a`）
- 标记：**NEWAPI-MERGE-SSRF-RESIDUAL-VERIFY-DONE**
- 性质：branch-only 合入。未部署、未重启 harness、未改生产配置与凭据。分支未删除。

## Gate0（落点检查，零写盘通过）

| 项 | 证据 | 结论 |
|---|---|---|
| 主机判定 | `hostname` = `4d805bca856e`（12 位十六进制，租约容器 ID 形态）；`/.dockerenv` 存在（容器）；未出现控制面主机名 `hcss-ecs-47d5` | 租约容器，非控制面 |
| 工作目录 | `/work` 存在（14 项，含 `bridge`/`colab-lab`/`newapi`）；`/work/newapi` 为 git 仓库（`.git` + 工作树齐全） | PASS |
| 凭据 | `/work/gitcred-stage/.git-credentials` 存在（`-rw------- `, 128B）；全部远端操作使用 `-c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`，无匿名访问 | PASS |
| 仓库形态 | `origin` 已为 partial clone（`promisor=true`，`partialclonefilter=tree:0`），所有 fetch 显式 `--filter=tree:0 --no-tags` | 未全量取回 |

未落控制面主机、未做全量 clone、未碰禁止的四个分支。

## Step 1 — Step-6 复核（先复核，再合入）

### 1.1 头一致性（ls-remote + 显式 refspec fetch）

```
ls-remote origin:
  261acfe3c778c83eddd52462a6f63115c0e43b7c  refs/heads/main            (起始)
  8b29f0ac3c9f2ad17385f51a972a3dea31a07aaf  refs/heads/migration/ssrf-residual-verify-20261202
fetch --no-tags --filter=tree:0 origin +refs/heads/migration/ssrf-residual-verify-20261202:refs/lanecheck/ssrf-residual-verify
  → 8b29f0ac  （分支头与任务书一致）
```

`merge-base(8b29f0a, main@261acfe)` = `6cfe43d`（`migration/colab-20261126` 基线）。
分支独有提交 12 个；main 侧独有提交 285 个 → 分支自 12-02 起未再前进，main 已大幅前进。

### 1.2 分支独有内容 vs 当前 main

分支相对 merge-base 触碰 22 个路径。按 blob 逐一比对（仅这些路径，未做全量/逐文件 blob 扫描）：

**已等价（分支内容 main 已有）** — 源码/测试/报告 17 项：

| 文件 | 分支 blob vs main blob |
|---|---|
| `src/security/ssrf.js` | **完全相同**（`48b845f9`） |
| `src/relay/http.js` | **完全相同**（`67db927b`） |
| `src/channel_failover.js`, `src/relay/{audio,completions,embeddings,images,mjpoll,mjproxy,moderations,rerank}.js`, `src/relay_retry.js` | **完全相同** |
| `tests/test_ssrf_residual_fix.mjs` | **完全相同** |
| `CKPT-ssrf-residual-fix-20261202.txt`, `reports/newapi-ssrf-residual-fix-20261202.md` | **完全相同** |

**main 独有更多（分支行已被 main 覆盖）** — 5 个文件 blob 不同，但差异全部是 main 侧新增功能：

| 文件 | 比对结论 |
|---|---|
| `src/index.js` | 分支新增行在 main 中**逐行 0 缺失**；`relayBaseUrlResolved` 分支 5 处 / main 7 处，`relayFetch` 分支 8 处 / main 11 处 |
| `src/security/index.js` | `validateChannelBaseUrlResolved` / `dnsPostResolveEnabled` / `isWorkerdRuntime` / `channelDnsResolver` 全部已在 main（含 workerd 正向检测注释）；main 另加 `ssrf_ops.js` 姿态日志（分支无） |
| `src/relay/pipeline.js` | 分支的 `validateChannelBaseUrlResolved` 预检已在 main（2 处）；main 另加 Q7 耗尽面（`relay_exhaustion.js`，分支无） |
| `src/realtime_ws.js` | main 的 `defaultConnectUpstream` 已走 `relayFetch`，并额外支持 `fetchImpl` / `webSocketFactory` / `ws:`→`http:` 映射（分支为更早形态） |
| `package.json` | `test:ssrf-residual` 与 `test:unit` 中的 `test_ssrf_residual_fix.mjs` 均已在 main；main 的 `test:unit` 链更长（后续 lane 追加） |

即：**分支源修复 100% 已等价进 main，且 main 为其严格超集**，不存在需要再引入的源码改动，也不存在与现 main 的功能冲突（冲突仅为 main 侧更新的文本重叠）。

**分支独有且 main 缺失（本次真正要合入的内容）** — 5 个文件：

1. `tests/api-collection/verify_ssrf_residual.mjs` — 独立复验 harness（进程内，`NEWAPI_ROOT` 可切换主体/基线，DoH + redirect 全部 stub，零外网）
2. `tests/api-collection/ssrf-residual-stub.mjs` — 绑定 `127.0.0.1:8899` 的本地 DoH/上游 stub + 拨号记录器
3. `tests/api-collection/ssrf-residual-workerd.collection.json` — 占位符 API 集合导出（6.2KB）
4. `reports/newapi-ssrf-residual-verify-20261202.md` — V1–V6 判定表与证据（304 行）
5. `reports/newapi-ssrf-residual-verify-20261202.rc.tsv` — 240 行 rc 证据表

`main:tests/api-collection/` 目录此时为空 → 该复验工具在 main 无任何等价物（这正是 12-09 保留分支的“独有工具代码”理由）。

### 1.3 结论

独有内容**仍需要**（main 无等价复验工具，且该工具在现 main 树上可跑通，见 §3）且**无源码冲突** → 继续 Step 2。合入范围限定为上述 5 个文件。

## Step 2 — 合入 + 测试

### 2.1 落点漂移与串行处理（实测）

复核期间 main 先后被其它 lane 推进：

```
261acfe                  (任务书起始头)
8bd2214  merge: 合入 migration/dbverify-gap034-20261130   ← 其它 lane 推送
31e792f  docs(merge): dbverify-gap034 合入报告            ← 其它 lane 推送
```

- 每次推送前均 `ls-remote` 实测远端头；首次构造的合并（parent `261acfe`）在检测到漂移后**丢弃重做**，最终合并 parent 取 `31e792f`。
- 推送使用 `--force-with-lease=refs/heads/main:31e792f…` 钉住期望值（非裸 force），远端若再动即被拒绝，符合“一次只推一个”。

### 2.2 为什么是 merge 而不是改写式 rebase（如实记录）

任务书 Step 2 写的是 rebase，但核实条款要求“分支头是 main 祖先”。两者不可同时满足于既有公开 main（`261acfe`→`31e792f` 已推送、不可改写，rebase 会生成新提交并使 `8b29f0a` 不再是祖先）。故采用 **branch 合入到 main 的 `--no-ff` merge**，等价达成目标：分支独有内容落地，`8b29f0a` 成为 main 祖先，main 历史不被改写。

冲突解决策略（5 个冲突文件 `package.json`, `src/index.js`, `src/realtime_ws.js`, `src/relay/pipeline.js`, `src/security/index.js`）：一律取 **main 侧**（`--ours`），依据见 §1.2 —— 分支侧内容已被 main 覆盖，取 main 侧不会丢失任何分支独有代码。

结果校验：

```
git diff --name-status 31e792f 42bd04f
A reports/newapi-ssrf-residual-verify-20261202.md
A reports/newapi-ssrf-residual-verify-20261202.rc.tsv
A tests/api-collection/ssrf-residual-stub.mjs
A tests/api-collection/ssrf-residual-workerd.collection.json
A tests/api-collection/verify_ssrf_residual.mjs
```

净效果 = main 树 + 5 个独有文件（源树与 main 完全一致，0 源码改动）。

### 2.3 测试（在合入后的 `42bd04f` 树上，独立 worktree 执行）

| 套件 | 结果 |
|---|---|
| `tests/test_ssrf_residual_fix.mjs` | 16 passed, 0 failed |
| `tests/test_ssrf_baseurl_fix.mjs` | 9 passed, 0 failed |
| `tests/test_ssrf_r6_fix.mjs` | 19 passed, 0 failed |
| `tests/test_ssrf_ops_hatches.mjs` | 10 passed, 0 failed |
| `tests/test_security.mjs` | 297 passed, 0 failed |
| `tests/test_gap020_security.mjs` | 27 passed, 0 failed |
| `tests/test_gap054_relay_pipeline.mjs` | 13/13 passed |
| `tests/test_realtime_ws_gap009.mjs` | 23 passed, 0 failed |
| **合入的复验 harness** `NEWAPI_ROOT=<merged> node tests/api-collection/verify_ssrf_residual.mjs` | **28 passed, 0 failed**（V1×12、V2×9、V3×6、V6×1 全绿；V3f 明确标注为 fake-green，不作为通过证据） |

harness 在**当前 main 树**上 28/28 通过，反证“该工具仍有效、非废弃”，也反证 main 的 DNS 后置门/逐跳校验仍生效：
`EVIDENCE_JSON {"root":"/work/newapi-ssrf","pass":28,"fail":0,…}`。

### 2.4 推送

```
git push --force-with-lease=refs/heads/main:31e792fafd… origin HEAD:refs/heads/main
   31e792f..42bd04f  HEAD -> main      （成功，无重试）
```

分支未删除（远端 `migration/ssrf-residual-verify-20261202` 仍在 `8b29f0a`）。

## 核实（合入后实测，非转录）

```
ls-remote origin refs/heads/main
  42bd04fb635a0a7d61e262e875e181e5502c6fd3  refs/heads/main
ls-remote origin refs/heads/migration/ssrf-residual-verify-20261202
  8b29f0ac3c9f2ad17385f51a972a3dea31a07aaf  refs/heads/migration/ssrf-residual-verify-20261202

git merge-base --is-ancestor 8b29f0a refs/verify/remote-main  →  ANCESTOR: YES
git merge-base 8b29f0a 42bd04f                                →  8b29f0ac3c9f2ad17385f51a972a3dea31a07aaf  （即自身）
git log -1 --format=%P 42bd04f  →  31e792fafd… 8b29f0ac3c…   （父提交含分支头）
```

结论：分支头 `8b29f0a` 现为 main（`42bd04f`）祖先；`git diff 31e792f..42bd04f` 仅 5 个新增文件。

## 合规自检

- 未 fetch/clone/pull `--no-filter` / `--unshallow`；未使用 `--find-object`；未做逐文件批量 blob 比对（仅比对分支触碰的 22 个路径 + 分支新增行的存在性）。
- 未匿名访问私仓：全部远端操作带 staged credential helper。
- 未触碰 `migration/colab-20261126`、`fix/newapi-r2-gap024-20261206`、`feat/log-self-stat-1.12.0`、`investigate/group3-mrl-20261208`。
- 未部署、未重启 harness、未改生产配置与凭据。
- 环境纪律：本次仅在 `/work/newapi`（共享检出）与 `/work/newapi-ssrf`（本 lane 的 linked worktree，用于隔离其它 lane 的并发改动）操作；共享检出已归还 `main`，未提交他 lane 的未跟踪文件。

## 遗留

1. 分支 `migration/ssrf-residual-verify-20261202` 保留未删（按任务书由监督决定）。
2. 共享检出 `/work/newapi` 存在其它 lane 的并发活动（复核期间 main 被推进两次、并有 lane 在其上跑 `test:unit`）；本 lane 已用 linked worktree 隔离，未见互相破坏。
3. 合并方式为 merge（非改写式 rebase），原因见 §2.2；若监督坚持线性历史，需另行决定是否 squash/改写公开 main。
