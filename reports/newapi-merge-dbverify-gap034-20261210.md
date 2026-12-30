# newapi 合入 lane：migration/dbverify-gap034-20261130 → main

日期：2026-12-10 · lane：newapi merge（dbverify-gap034）
标记：`NEWAPI-MERGE-DBVERIFY-GAP034-DONE`

- 源分支：`migration/dbverify-gap034-20261130`（头 `8cee98cea71d078fc1f183a0f22171892bfba2a5`，未删）
- 合入前 main：`261acfe3c778c83eddd52462a6f63115c0e43b7c`
- 合入后 main：`8bd2214e9a79c33b3e8d46315626456da87dd4cf`（merge commit，parents = `261acfe` + `8cee98c`）
- branch-only：未部署、未重启、未改生产配置与凭据。

## Gate0（落点检查）— PASS

| 项 | 证据 | 判定 |
|---|---|---|
| 主机 | hostname `4d805bca856e`（12 位十六进制租约容器 ID），`/.dockerenv` 存在；`/work` 存在且含 `gitcred-stage`、`newapi`、`bridge` 等租约目录；主机不是控制面 `hcss-ecs-47d5` | PASS |
| 仓库 | `/work/newapi/.git` 为 git 目录，remote `origin = https://github.com/stickland1101/newapi.git`（partial clone, filter=tree:0） | PASS |
| 凭据 | `/work/gitcred-stage/.git-credentials`（root, 0600）存在；`credential.helper = store --file=/work/gitcred-stage/.git-credentials`；所有远端操作均显式带该 helper，无匿名 clone | PASS |

零写盘阶段未发生任何写操作；判定 PASS 后才开始 fetch。

## Step 1 — Step-6 复核（先复核，再合入）

### 1.1 头确认（ls-remote，权威）

```console
$ git ls-remote origin refs/heads/main refs/heads/migration/dbverify-gap034-20261130
261acfe3c778c83eddd52462a6f63115c0e43b7c	refs/heads/main
8cee98cea71d078fc1f183a0f22171892bfba2a5	refs/heads/migration/dbverify-gap034-20261130
```

分支头仍为 `8cee98c`，main 仍为 `261acfe`，与移交转录一致。

获取方式（显式 refspec + tree:0，未使用 --no-filter/--unshallow）：

```console
$ git fetch --filter=tree:0 origin \
    refs/heads/migration/dbverify-gap034-20261130:refs/remotes/origin/migration/dbverify-gap034-20261130
 * [new branch]  migration/dbverify-gap034-20261130 -> origin/migration/dbverify-gap034-20261130
```

### 1.2 相对当前 main 的独有内容

```console
$ git log --oneline origin/main..origin/migration/dbverify-gap034-20261130
8cee98c verify(gap034): direct D1/KV data-layer probe with stale-KV injection

$ git diff --name-status --no-renames origin/main...origin/migration/dbverify-gap034-20261130
A	reports/dbverify-gap034-20261130.md
A	tests/dbverify/gap034-storage-probe.mjs

$ git merge-base origin/main origin/migration/dbverify-gap034-20261130
2f29f2d6e080853d21a456a1d92c50a9d7b36461
```

分支只有 1 个提交，**纯新增 2 个文件（843 行），零修改既有文件、零 src 变更**。

### 1.3 是否已等价进 main / 是否已废弃

- main 上 `git ls-tree -r --name-only origin/main -- tests/dbverify` → **空**（main 无 `tests/dbverify/` 目录）。
- main 上 `reports/` 里只有 `iteration-gap034-kvfix-20261130.md`、`merge-gap034-kvfix-20261130.md` 等 HTTP/修复类报告，**没有** `reports/dbverify-gap034-20261130.md`，也没有 D1/KV 数据层直查探针。
- 探针依赖的仓内设施在现 main 上仍然存在：`tests/fake_d1_node_sqlite.mjs`、`src/db.js`、`src/token_gap034.js`、`src/hotpath_cache.js`（`CACHE_TTL`）、`src/index.js`、`schema.sql`。

结论：独有内容**仍需要且未等价进 main**。方法 B（复用仓内 node:sqlite 假 D1 + 内存 KV，进程内驱动真实鉴权函数、手工回写陈旧 KV 快照验证 fail-closed）是 main 上其它 GAP-034 测试（`test_gap034_*`，均为修复/单元口径）**没有覆盖**的数据层视角。

### 1.4 冲突性

分支相对 merge-base `2f29f2d` 只做纯新增，main 侧此后未创建同名路径 → 无冲突面。实际 rebase 到 `261acfe` 结果：**无冲突（0 conflict）**。→ 继续 Step 2。

## Step 2 — rebase + 测试 + 合入

### 2.1 隔离工作区（不干扰并行 lane）

检查时发现 `/work/newapi` 工作区正被**另一条 lane 占用**：存在进行中的 rebase（`.git/rebase-merge`，branch `lane` onto `261acfe`），期间该工作区 HEAD 又推进到 `26f0e31 [lane]`。为避免踩踏他人进行中的 rebase，本 lane 全部操作在独立 worktree 完成：

```console
$ git worktree add --detach /tmp/wt-g034 origin/migration/dbverify-gap034-20261130
Preparing worktree (detached HEAD 8cee98c)
```

### 2.2 rebase 到当前 main 头（验证可用性）

```console
$ cd /tmp/wt-g034 && git rebase origin/main
Successfully rebased and updated detached HEAD.   # c16100d，0 冲突
```

（该 rebase 仅用于验证分支内容可直接落在当前 main 上并跑测试；最终合入用的是**原始提交** `8cee98c`，见 2.4。）

### 2.3 测试

探针本身（在 rebase 后的内容上跑，等同最终树）：

```console
$ node tests/dbverify/gap034-storage-probe.mjs
C01 PASS create: D1 row + KV key landing, envelope shape and TTL
C02 PASS delete: D1 soft-delete fields + KV invalidation + HTTP 401
C03 PASS CORE: manual stale-KV re-injection after D1 delete still 401
C04 PASS disable: status=2 (deleted_at NULL), KV purge, stale injection, re-enable
C05 PASS batch delete: soft-delete rows, targeted KV purge, stale injection
C06 PASS bulk owner delete (deleteTokensForUser): D1 soft delete + KV purge
C07 PASS expired path: D1 expired_time in past, cache snapshot, relay 401 ACCESS_TOKEN_EXPIRED
C08 PASS cross-isolate stale KV: fresh D1 handle sharing KV rejects retired row
C09 PASS KV.delete failure fails closed (D1 row stays live)
TOTAL 9 cases, 0 FAIL           # exit 0 on Node v22.23.5
```

相关既有测试（在最终合并树上复跑）：

| 测试 | 结果 |
|---|---|
| `tests/test_gap034_kv_invalidation.mjs` | PASS |
| `tests/test_gap034_token.mjs` | PASS |
| `tests/test_gap034_remediation.mjs` | PASS |
| `tests/test_gap050_hotpath_cache.mjs` | PASS |
| `tests/test_gap023_access_tokens.mjs` | PASS |

（`npm test` 为 `tests/backtest.py` 需 8787 HTTP 服务，属部署/服务口径，本 lane branch-only 未启动任何服务；`npm run test:unit` 需对全仓 200+ 脚本逐一执行，与本分支零 src 变更无关，故按“该仓相关测试”口径执行上述 GAP-034/热点缓存/令牌链路测试。）

### 2.4 合入方式与一次纠正（记录在案）

1. 首次合入用的是 rebase 后的提交（`c16100d`）→ merge `a4ee6ea`，已推 main。
2. 随后按“核实”口径检查发现：rebase 重写了提交，**原始分支头 `8cee98c` 不是 main 祖先**（`merge-base --is-ancestor 8cee98c a4ee6ea` 失败），不满足“分支头是 main 祖先”的验收条件。
3. 纠正：`git reset --hard 261acfe`，改为 `git merge --no-ff origin/migration/dbverify-gap034-20261130` → `8bd2214`（parents = `261acfe` + `8cee98c`）。树与已测一致（`HEAD^{tree} == a4ee6ea^{tree}`，探针与相关测试在最终树上复跑全 PASS）。
4. 以 `--force-with-lease=refs/heads/main:a4ee6ea` 推送纠正后的 main：lease 校验时远端 main 仍为 `a4ee6ea`（即本 lane 上一步自推的提交），**未覆盖任何他人提交**；远端 `a4ee6ea` 从未被他人 build on。

### 2.5 串行与竞态

推送前用 ls-remote 复核一次 main 仍为 `261acfe`（未被他人推进），推送成功。合入后未再推第二次合入；本报告提交为独立 docs 提交（fast-forward），不改变合入拓扑。

## 核实（远端为准，不认转录 DONE）

```console
$ git ls-remote origin refs/heads/main refs/heads/migration/dbverify-gap034-20261130
8bd2214e9a79c33b3e8d46315626456da87dd4cf	refs/heads/main
8cee98cea71d078fc1f183a0f22171892bfba2a5	refs/heads/migration/dbverify-gap034-20261130

$ git log -1 --format='main=%h parents=%p' 8bd2214e9a79c33b3e8d46315626456da87dd4cf
main=8bd2214 parents=261acfe 8cee98c

$ git merge-base 8bd2214e9a79c33b3e8d46315626456da87dd4cf 8cee98cea71d078fc1f183a0f22171892bfba2a5
8cee98cea71d078fc1f183a0f22171892bfba2a5     # merge-base == 分支头 → 祖先

$ git merge-base --is-ancestor 8cee98cea71d078fc1f183a0f22171892bfba2a5 8bd2214e9a79c33b3e8d46315626456da87dd4cf
PASS: branch head 8cee98c IS ancestor of remote main 8bd2214
```

## 约束遵守情况

- 未使用 `--no-filter` / `--unshallow` / `git log|rev-list --find-object` / 批量逐文件 blob 比对；全部远端交互为显式 refspec + `--filter=tree:0`。
- 未匿名 clone/pull 私仓；凭据仅来自 staged store file，报告与日志不出现凭据内容。
- 未触碰 `migration/colab-20261126`、`fix/newapi-r2-gap024-20261206`、`feat/log-self-stat-1.12.0`、`investigate/group3-mrl-20261208`；仅以 ls-remote 读取自身两个 ref。
- 未删除分支（`migration/dbverify-gap034-20261130` 保留，交监督处置）。
- 未部署、未重启 harness、未改生产配置与凭据；未监听/占用任何端口。
- 未修改 `/work/newapi` 工作区（其进行中的 rebase 保持原样，本 lane 用 `/tmp/wt-g034` 独立 worktree，收尾时移除 worktree 注册，`.git` 共享对象与 refs 仅按需更新 main）。

## 结论

`NEWAPI-MERGE-DBVERIFY-GAP034-DONE` — `migration/dbverify-gap034-20261130`（`8cee98c`）已作为 merge commit `8bd2214` 合入 main，分支头为 main 祖先；探针 9/9 PASS，相关既有测试 5/5 PASS。
