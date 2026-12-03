# OA-VAULT G0 入口修复合入报告（merge run r1）

- 任务：one-agent vault 入口 G0 修复合入刀（本轮唯一写 main 者，串行）
- 合入分支：`oa-vault-g0-merge-20261203`
- 源分支：`oa-vault-entryfix-20261203` @ `d009547`（2533 DONE，报告 `reports/oa-vault-g0fix-r3-20261203.md`）
- main 基线：`ae6d76d`（1958 已落地；2533 基线 `a4350826`，须先 rebase 到 `ae6d76d`）
- 租约：`/work/one-agent/oa-vg0`；取仓：`tree:0` + sparse（depth 1）
- 范围：仅 src + 测试 + 报告面；`public/` 本刀不重建（上架按 2549 任务书另行一次完成）

## 段0 骨架（PENDING）
- Gate0 凭据一次判定：`/work/credstage` 存在 → helper 配置后单次 `ls-remote` 自证 main 头。
- 本段建立分支与报告头，随后进入段1 rebase。

（待续）
## 段1 — rebase `d009547` → `ae6d76d`（DONE，零冲突）

```
git checkout -B rebase-tmp d009547 && git rebase ae6d76d
→ Successfully rebased and updated refs/heads/rebase-tmp.  5/5 commits, 冲突 0
```

- 5 提交原样重放：`段0 骨架` / `段0 接力自证` / `段0 rebase 自证` / `段1 G0 入口常量解开` / `段2 真机抽验`。
- **冲突逐文件登记：无**（0 conflict；`G0 面` 文件在 `a4350826..ae6d76d` 区间内零改动，故无交叠）。
- **`public/` 显式剔除**：源分支 `段1` 提交附带 14 个自建 bundle（`public/assets/wave3-app-*`，全部为纯新增）。
  按本刀纪律「`public/` 不重建、只合 src+测试+报告面」，合入链用 `update-index --force-remove` 将这 14 条
  从索引剔除，使 `git diff ae6d76d HEAD -- public` **= 0**（main 的 live bundle 原样保留，上架留给 2549）。
- 随后线性追加到已推的段0 骨架（`9ca9f0b`）之上，快进推送 `9ca9f0b..af189a8`。

### 面隔离复核

| 项 | 方法 | 结果 |
|---|---|---|
| 1958 面（`a4350826..ae6d76d`，32 文件）与 G0 面（本刀 21 文件）交叠 | `comm -12` | **∅ 空集** ⇒ 交叠处无可触碰字节 |
| A4 面 8 文件 blob | 对 `ae6d76d` 逐一比对前 12 位 | ✅ **8/8 SAME** |
| `worker/src` | `git diff ae6d76d HEAD -- worker/src` | ✅ **0 行** |
| `public/` | `git diff ae6d76d HEAD -- public` | ✅ **0 行** |
| A4 面门禁 | `OUT=/tmp/g0-a4 bash tests/run_oa_a4_secret_seen_eviction.sh` | ✅ **rc=0**（2 tests / 1 pass / 0 fail / 1 skip）|

A4 面 8 文件（本刀 HEAD blob 前 12 位，与 `ae6d76d` 逐一相等）：

```
src/execution/secret-redaction.ts  026d358e26fe   worker/src/mcp.ts        d61552ee48eb
worker/src/allowlist.ts            708a85bd74c6   worker/src/proxy.ts      b70eb8675856
worker/src/d1log.ts                6e201977cb85   worker/src/ratelimit.ts  be31fe740b63
worker/src/mcp-entry.ts            f90d59107334   worker/src/schedules.ts  8647d414b258
```

## 段2 — 门禁（全绿）

运行环境：`/home/collin/one-agent`（租约独占），`node v24.23.0`，`typescript 5.9.3`，
`NODE_OPTIONS=--max-old-space-size=4096`（容器默认堆 132MB，tsc OOM，需提堆；非代码问题）。

| 门禁 | 命令 | 基线 `ae6d76d` | 本刀 `af189a8` | 结论 |
|---|---|---|---|---|
| 全量套件 | `OUT=… bash tests/run_oa_wave3_full_suite.sh` | **535 tests / 534 pass / 0 fail / 1 skip**, rc=0 | **541 tests / 540 pass / 0 fail / 1 skip**, rc=0 | ✅ **新增 FAIL = 0**（`not ok` 行 0；新增 6 测试全绿）|
| tsc（root） | `tsc -p tsconfig.json` | — | rc=**0**，输出 0 字节 | ✅ |
| tsc（app） | `tsc -p tsconfig.app.json` | — | rc=**0**，输出 0 字节 | ✅ |
| 入口产物断言（默认） | `vite build --outDir /tmp/g0-art` + `oa_vault_entry_bundle_assert.py --expect vault` | — | **PASS 6/6**：`??"env"`=**0**、`??"vault"`=**1**、`INVALID_SECRET_SOURCE`=1、`__OA_SECRET_SOURCE__`=1、`i0("")`=1 | ✅ |
| 入口产物断言（回滚） | `OA_SECRET_SOURCE=env vite build` + `--expect env` | — | **PASS 7/7**：`i0("env")`=1、`i0("vault")`=0 | ✅ |
| 回滚树等价 | `git diff --binary ae6d76d..HEAD` 反向 apply 到 HEAD 索引 → `write-tree` | `ae6d76d^{tree}`=`2669ab453eaa…` | reverse tree=`2669ab453eaa…` | ✅ **ROLLBACK-EQUIVALENT** |

- 产物断言在**临时 outDir**（`/tmp/g0-art`、`/tmp/g0-art-env`）构建，**未写 `public/`**（`git status public` 空）；
  重新构建出的 entry 哈希 `wave3-app-BZUnn3qe.js` 与源分支提交的 bundle 同名，构建可复现。
- 套件环境补记：稀疏集须含 `worker/ public/ skills/`，缺任一项会产生 15 / 2 例环境性失败；
  补齐后基线精确复现 1958 记录的 535/534/0/1。

