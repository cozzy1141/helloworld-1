BRANCH-DELETE-VERIFY-DONE

# Branch delete verify — bridge remote branch inventory / true delete (2026-12-24)

- 分支: `fix/branch-delete-verify-20261224`
- 仓库: `bridge`，工作目录: `/work/bridge`，独立 worktree: `/tmp/branch-delete-verify-20261224-vyfG2x`
- 基线: `02af4fc3906491071951aaa20bddd9a6ffafc338`（本地 main；是 live main `4a29a5f0` 的祖先，落后 292 个提交）
- 执行时间(UTC): 2026-12-24T01:00:46Z
- 性质: 纯核查 + 真实远端分支清理；未修改任何源码模块，故无模块冒烟（如实记录）。

## 1. Gate0

```text
hostname: iZt4ne9ksbcci0hfki66o3Z
pwd: /work/bridge
git remote -v (脱敏):
origin  https://github.com/stickland1101/bridge.git (fetch) [tree:0]
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git (push)
insteadOf 注入（/home/collin/.gitconfig）:
  url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadOf = git@github.com:
  url.https://code.stickland.top/v1/cred/v1/git/git/github/.pushInsteadOf = https://github.com/
  url.https://code.stickland.top/v1/cred/v1/git/git/github/.pushInsteadOf = git@github.com:
partial clone: remote.origin.promisor=true; remote.origin.partialclonefilter=tree:0
ls-remote beta/main (删前):
1ffacc8f7cee57c6939e1dce9fd8510312988333	refs/heads/beta
4a29a5f0895c122442adfda7ff089e9c22168bde	refs/heads/main
ls-remote beta/main (删后):
1ffacc8f7cee57c6939e1dce9fd8510312988333	refs/heads/beta
4a29a5f0895c122442adfda7ff089e9c22168bde	refs/heads/main
```

- checkout 缺失处理：分支 `fix/branch-delete-verify-20261224` 本地/远端均不存在；先检查 insteadOf 注入（已存在），再用 `git worktree add -b fix/branch-delete-verify-20261224 <独立/tmp目录> 02af4fc3` 创建独立 worktree。
- 对象/取回约束：全部 491 个远端分支头提交已在本地对象库（`git cat-file --batch-check` 结果 491 个 commit，missing=0）；祖先判断全部使用已有对象完成，未执行 fetch/clone/pull/--unshallow/--no-filter/find-object/批量 blob。

## 2. 盘点与分类（删前）

- 删前远端分支总数: **491** (`git ls-remote --heads origin | wc -l`)
- 分类规则: 逐支用 `git merge-base --is-ancestor <head> <live beta>` 与 `<live main>`；head 为 beta 或 main 祖先即 merged；否则 unmerged。protected 为 beta/main。
- 分类结果: **merged-only 130**（全部同时是 beta 与 main 祖先） / **unmerged 359**（独有提交均 >0） / **protected 2**（beta、main）
- merged-only 前缀分布: feat 13、fix 117；均在 broker 可删除源命名空间内。

## 3. 真删与复核

- 删除方式: 逐支执行 `git push origin --delete <branch>`（经 broker 远端；未使用 force、未绕行、未调用管理员旁路）。
- 真删结果: **130 / 130 成功（rc=0）**；broker 403 次数: **0**（无 403 错误原文需记录）。
- 删除后远端分支总数: **361** (`git ls-remote --heads origin | wc -l`)；删前 491 − 真删 130 = 361。
- 注: 上述 361 为清理完成、本报告分支推送前的删后支数；本报告分支 `fix/branch-delete-verify-20261224` 推送后最终远端为 **362**（361 保留 + 1 本报告分支）。
- 删后复核: 130 个已删分支在 `ls-remote --heads origin` 中仍出现数 = **0**；359 个未合分支 + 2 个 protected 缺失数 = **0**；新增分支数 = **0**；beta/main 头未变。
- 单支删除日志: `/tmp/branch_delete_log_20261224.tsv`（全量 130 行 rc=0）；完整删除清单见附录 A。

## 4. 保留清单（unmerged / 独有 > 0，不删；359 支）

独有数定义: `git rev-list --count <head> ^<live beta> ^<live main>`；最近提交时间为该分支头提交的 committer 时间（UTC）。

| 支名 | 头 | 独有数 | 最近提交时间(UTC) |
|---|---|---:|---|
| `feat/channel-probe-ticker-db-20261223` | `00f01702e1465208de418b0db8073dfdd85462ce` | 2 | 2026-12-23T13:23:55Z |
| `feat/cred-broker-mirror-singleflight-20261223` | `7a54dbcbd3e164c203fee16e2ea1f949a0f37dc3` | 3 | 2026-12-23T13:01:57Z |
| `feat/cred-direct-executor-probe-r2-20261223` | `25cd63f28081045ef43e451470cb5c6b85832162` | 2 | 2026-12-23T13:18:33Z |
| `feat/deploy-version-handshake-20261217` | `f0ed77c849a37cc9f54b5a944741fa84db87be61` | 3 | 2026-12-17T16:00:25Z |
| `feat/fullchain-kernel-s0-20261223` | `2c65b8508a53c3ff7ca1beb5ae96dcda8f4a40b8` | 1 | 2026-12-23T05:46:11Z |
| `feat/infra-perf-gpt62sol-20261216` | `670bbd9ba0f1ab6174eb07d3d73c581497a6665a` | 1 | 2026-12-16T12:13:08Z |
| `feat/instabox-bridge-sched-r2-20261223` | `e6f3d864696c09484f885577ce44878897515d52` | 1 | 2026-12-23T14:53:36Z |
| `feat/instabox-bridge-sched-r3-20261224` | `4387f51dd46d76b2c0821fb37d5daa8daec39dbe` | 4 | 2026-12-23T17:13:59Z |
| `feat/lane-queue-live-20261217` | `6bd50c2d0016892634d29a7e08f609ff5a2611c3` | 2 | 2026-12-17T11:20:23Z |
| `feat/oss-failsafe-shadow-r2-20261223` | `7b6833639468516ac83a159aecf99ac1a21f007e` | 1 | 2026-12-23T12:53:51Z |
| `feat/second-deploy-gpt62sol-20261216` | `88911d2494197e1b6704afccdff498a033449e8b` | 3 | 2026-12-16T14:45:12Z |
| `feat/task-tracking-s2-claim-20261223` | `58f5c5bc4038f6816f2228b62b71498943d578ae` | 3 | 2026-12-23T06:16:43Z |
| `feat/trunk-admin-land-20261223` | `dc021207741a5c4aa62591b442e0065f0d409d39` | 2 | 2026-12-22T19:11:20Z |
| `feat/unicom-win-probe-20261217` | `3793c114b8a932dcef07f33e262ccb6eb2623caa` | 1 | 2026-12-17T11:19:56Z |
| `fix/acp-sync-limit-20261217` | `94cdcfb96b3c738023c09a524ab0ffba3d398a58` | 1 | 2026-12-17T07:54:24Z |
| `fix/api-errclass-extract-20261223` | `f0e8dba30c6804ae65ce0c8e4a93d5f501bcca2d` | 2 | 2026-12-22T20:22:31Z |
| `fix/audit-7626-rebuild-20261221` | `2fdad7a514e7ffc2d6018314c628fabbf13a6017` | 1 | 2026-12-21T16:01:41Z |
| `fix/audit-8063-r2-20261223` | `26441a32093ec6ffe7a91db2a352c5ea6609e97a` | 1 | 2026-12-22T22:49:12Z |
| `fix/audit-beta176a35c-20261222` | `6ab5be230b490e1225e71a161cf8cfc57fae351e` | 2 | 2026-12-21T20:45:45Z |
| `fix/audit-machine-gate2-20261221` | `60f5be5ab536ae8fab91d8ec751282579476152b` | 2 | 2026-12-21T11:58:19Z |
| `fix/audit-merge1048-20261222` | `dd27d316716374821232a5a43b87b4cbff9e515b` | 1 | 2026-12-22T03:21:49Z |
| `fix/audit-migration-terminal-7746-20261222` | `61e56d873857303b2190e54ae07f386ce2b285ad` | 2 | 2026-12-22T00:23:42Z |
| `fix/audit-next-train-7714-7720-20261222` | `e338c1f5fe939088eb2bfb27f819212265c1781c` | 1 | 2026-12-21T21:19:10Z |
| `fix/audit-next-train2-7723-7727-20261222` | `401ac6a4bfd5234cb803f7b4e7e7450694c59e72` | 2 | 2026-12-21T22:28:33Z |
| `fix/audit-next-train3-7734-7725-7736-20261222` | `a0d77b89946e0232b156c45e91ce561201012723` | 2 | 2026-12-21T22:57:56Z |
| `fix/audit-next-train4-7741-7742-20261222` | `10be8c84dfff0f9684d7a1c9004b1a693e5076c9` | 2 | 2026-12-21T23:41:13Z |
| `fix/audit-pipeline-queue-union-7764-20261222` | `267525bfc25d9eca37b80f5f5984f767297a2d0d` | 2 | 2026-12-22T01:50:06Z |
| `fix/audit-relay-keepersnap-7766-20261222` | `096a530fa6d617ec7cd35e4e480990f3f51353f9` | 2 | 2026-12-22T01:20:03Z |
| `fix/audit-sample-7570-7586-20261221` | `ed8b64df17be56ca13f53ff0a2c1ed1bb9341231` | 2 | 2026-12-21T12:54:41Z |
| `fix/audit-sample-7571-7574-20261221` | `993ff885328c0e013ce62f413c58e3512cfab603` | 2 | 2026-12-21T12:49:46Z |
| `fix/audit-sample-7572-7597b-20261221` | `5eff1cd3624fe9d91c1dc041fb345dfbb0458204` | 3 | 2026-12-21T14:40:15Z |
| `fix/audit-sample-7576-7589-20261221` | `c46f84328d9f6f66275a1333213f6dbb900cd0e0` | 2 | 2026-12-21T12:52:45Z |
| `fix/audit-sample-7578-7595-20261221` | `d806e50a62778e778dc8cc5f3f7a74419d5da802` | 2 | 2026-12-21T13:52:01Z |
| `fix/audit-sample-7587-7592-20261221` | `637966a7f1b53e2c336db8e05bad9facccdf60b9` | 2 | 2026-12-21T14:03:55Z |
| `fix/audit-sample-7594-7599-20261221` | `5e481edfe8dca7bf59ed5950c6adf99808ae6351` | 2 | 2026-12-21T14:08:26Z |
| `fix/audit-sample-7600-7617-20261221` | `56b8219d306aeaf7175a445ff8cd0abeb2dbf77b` | 2 | 2026-12-21T14:22:32Z |
| `fix/audit-sample-7603-7618-20261221` | `13044f62aa966030edc13aeb518aa3449344dcf7` | 4 | 2026-12-21T15:23:19Z |
| `fix/audit-sample-7613-7637-20261221` | `69936f3a243b5bc71e63a95e9038da5acfc7f451` | 2 | 2026-12-21T16:17:10Z |
| `fix/audit-sample-7621-7632-20261221` | `35aa0c0423af3317e5448dc20193f56d9d3f60a0` | 3 | 2026-12-21T16:08:44Z |
| `fix/audit-sample-7624-20261221` | `4865b98141004de0a31db65a9562762ca37d987b` | 3 | 2026-12-21T15:01:29Z |
| `fix/audit-sample-7626-7635-20261221` | `f421338f9ca78a4e22d3ecceaf075be948a6eec6` | 4 | 2026-12-21T15:46:02Z |
| `fix/audit-sample-7638-7641-20261221` | `51731fe8e5a8cd938e1cf4349ec219367f73fbc9` | 2 | 2026-12-21T16:06:02Z |
| `fix/audit-sample-7639-7657-20261222` | `c74b022b95551014c4e91039de43cd4d07d13c24` | 1 | 2026-12-21T16:27:20Z |
| `fix/audit-sample-7639-7657b-20261222` | `cf48272b15c13087dc76a04434b0ab31864eb920` | 4 | 2026-12-21T17:08:59Z |
| `fix/audit-sample-7642-7653-20261222` | `bbd77e3aaa080107a4a9e2547fc9c4dc8462a16d` | 3 | 2026-12-21T16:26:38Z |
| `fix/audit-sample-7645-7656-20261222` | `e732ba4bd8bb9558c8dfd1e541b521731627ebf0` | 4 | 2026-12-21T17:21:41Z |
| `fix/audit-sample-7659-7661-20261222` | `4f07201b632174c2906a388e631951b55d978131` | 4 | 2026-12-21T17:16:51Z |
| `fix/audit-sample-7678-7676-20261222` | `20217d04f7c4e62c4247635b02bc794f3f26d5d2` | 1 | 2026-12-21T17:30:35Z |
| `fix/audit-sample-7678-7676-b-20261222` | `a59e0eda7207e1684c61ab562841a4437a98d97a` | 3 | 2026-12-21T18:20:11Z |
| `fix/audit-sample-7701-7703-20261222` | `ca205f9e818bee677bfb92171d1b2e692687200f` | 2 | 2026-12-21T19:10:42Z |
| `fix/audit-sample-7704-7706-20261222` | `f0b5a18437ea07c3895549cd05794e9510dafbd2` | 1 | 2026-12-21T19:35:47Z |
| `fix/audit-settle-20261223-0033` | `69d0c35d653ffe63d052af81a4b49f5597746078` | 1 | 2026-12-22T17:08:12Z |
| `fix/audit-settle1733-20261222` | `e2a31e6f8e7cd6391b5a759536cc1816e7a77fc9` | 2 | 2026-12-22T10:02:08Z |
| `fix/audit-settle1803-20261222` | `24330b9094fbcb136111104bbc8eceb8517036fd` | 2 | 2026-12-22T10:34:49Z |
| `fix/audit-settle1903-20261222` | `3686f34d8878d4ad564b5739177e124672a683ac` | 1 | 2026-12-22T12:10:53Z |
| `fix/audit-settle2018-20261222` | `ad292f4a3d163e6900f72bac05d9a502889806e5` | 1 | 2026-12-22T13:27:08Z |
| `fix/audit-settle2118-r2-20261222` | `1ce9fd1859872ebff48db70c1f6bd4051a219e57` | 1 | 2026-12-22T14:21:02Z |
| `fix/audit-settle2203-20261222` | `6ce3c7d4fe530fbfa1ce2bc54a6a9eec01599a59` | 1 | 2026-12-22T15:43:13Z |
| `fix/audit-settled-r2-1103-20261223` | `62301303a6af9f05ce9249fe827a8ef67c6e7211` | 2 | 2026-12-23T03:50:47Z |
| `fix/audit-settled-r3-1203-20261223` | `ca05f8aac0e463badc55df3bbd5f68d9059f80ff` | 1 | 2026-12-23T04:31:52Z |
| `fix/audit-train-changes-7880-20261222` | `d40eb59e3269e73268d943c6867920e8357334f1` | 2 | 2026-12-22T08:49:36Z |
| `fix/audit-train1248-20261222` | `7751bc69e4c0417825c0100a4ec8e9dc9a2d49b3` | 2 | 2026-12-22T05:55:34Z |
| `fix/audit-train1403-20261222` | `e14bc5ad5ceb95112cd984407ce70d5ab8fa5a57` | 1 | 2026-12-22T07:48:44Z |
| `fix/audit-true-verify-20261218` | `d35e67a62d90522b66be75e847713750e9e33b13` | 2 | 2026-12-18T04:29:33Z |
| `fix/backtest-check-gate-post-20261216` | `b3b9a229f05b45bd54595d661244f834201da75f` | 1 | 2026-12-16T04:42:36Z |
| `fix/backtest-env-separation-v2-20261216` | `3a79ee61ed3c51d0e12b0d4e29dc8a5896dc92ac` | 1 | 2026-12-16T04:01:44Z |
| `fix/backtest-env-separation-v3-20261216` | `62741b82f92935a9afaafd4b8341015fc2008cdf` | 1 | 2026-12-16T05:18:56Z |
| `fix/beta-promote-schema-rollback-20261221` | `976056051cb892fc6def97441b41d5f057a92faf` | 2 | 2026-12-21T04:19:02Z |
| `fix/branch-cleanup-batch19-20261220` | `039a4a7d878c3c7d57182c7f5cd9becfc1ebf1b3` | 1 | 2026-12-19T16:22:16Z |
| `fix/branch-cleanup-inventory-20261223` | `3e8ef1849024034a3b4c089c8194d7edb10c8689` | 2 | 2026-12-22T21:39:41Z |
| `fix/branch-delete-merged-gate-20261223` | `7d943c28159e107be6996244408f80744d8f5601` | 5 | 2026-12-22T22:16:26Z |
| `fix/branch-delete-propose-r2-20261222` | `5c752a20a79dd1dbe8613d2ecdeb0853b620a2d6` | 4 | 2026-12-22T09:16:13Z |
| `fix/branch-delete-shadow-20261223` | `8db81ff3d82c38d7b1ceb14c843088340c503f28` | 2 | 2026-12-22T18:41:07Z |
| `fix/branch-delete-shadow-apply-20261223` | `65c85283ee5257f609e84c803c802e2a38706d4d` | 7 | 2026-12-22T22:45:04Z |
| `fix/branch-delete-shadow-cutover-20261223` | `d4bd0ca0e19eb4b1c8549025abca9aacb2f69a47` | 11 | 2026-12-22T23:53:29Z |
| `fix/branch-delete-shadow-r2-20261223` | `70607a5874ad60d39e7c81aac320bfe6d040d5e6` | 9 | 2026-12-22T23:27:48Z |
| `fix/branch-delete-trueswitch-gate-20261223` | `b7adf837de06d15882bd439fd010ff844b317ef2` | 4 | 2026-12-22T20:10:51Z |
| `fix/branch-metrics-cli-envelope-20261222` | `135caeb374a42e990558cd3dc5b9cf41246abe8e` | 7 | 2026-12-22T12:52:19Z |
| `fix/branch-metrics-dash-r2-20261222` | `c09b084684b600ffcdddfa1d841f8486f841638d` | 6 | 2026-12-22T10:56:14Z |
| `fix/branch-metrics-dash2-20261222` | `b16f062cbcf0e5d89744e0d941781f2fb96deffd` | 2 | 2026-12-22T08:28:20Z |
| `fix/branch-metrics-rebase-20261222` | `0a5367298b985ecfe2bb502b0b072fbdb01cb786` | 2 | 2026-12-22T11:49:17Z |
| `fix/branch-naming-sla2-20261222` | `d2ea306bae79996669ff696e056030293239979b` | 4 | 2026-12-22T08:57:11Z |
| `fix/bridge-baseline-red2-20261221` | `0c5c9c75aff6fe740d0b1bdb4b05a9375402dc47` | 1 | 2026-12-21T12:15:11Z |
| `fix/bridge-beta-b8c7-train-20261223` | `59a93b99879190c43e42485eb7a047d72236e0ff` | 1 | 2026-12-22T23:00:31Z |
| `fix/bridge-beta-main-divergence-20261221` | `a13467a096d9a07fe90fa6ad3522d20e351d33a3` | 1 | 2026-12-21T01:39:16Z |
| `fix/bridge-beta-promote-precheck2-20261221` | `eec24b1712d0b1b88d75aaffbd8472a4ee5c5988` | 1 | 2026-12-21T04:33:24Z |
| `fix/bridge-beta-promote-preflight-20261218` | `292d7a5f40025fbe65c2dbcc4c86e491e34e0941` | 1 | 2026-12-18T14:38:05Z |
| `fix/bridge-beta-promote-preflight2-20261218` | `69cdf68d6c51749590a184cac20e72e5d2e59a2b` | 2 | 2026-12-18T15:44:12Z |
| `fix/bridge-beta-promote-rehearsal-20261218` | `3f68e18fc173ef182111633bd0dbc1e365e60dad` | 1 | 2026-12-18T16:09:45Z |
| `fix/bridge-beta-promote-verify-2233-20261219` | `301cb21cf66ee4b4227426c32ba5e2189da05320` | 1 | 2026-12-19T14:55:00Z |
| `fix/bridge-beta-train-check-20261223` | `0ee449236a11d5354d131aad21e7968f5bbbe981` | 1 | 2026-12-22T22:07:04Z |
| `fix/bridge-configload-coldstart-20261221` | `8b2458d6df17d00b31a2ba6b56dd2727159b69bc` | 1 | 2026-12-21T07:30:11Z |
| `fix/bridge-configload-coldstart2-20261221` | `8fe367fe094f11eb98b499e4d695f9c123d0d659` | 1 | 2026-12-21T07:18:49Z |
| `fix/bridge-deadman-wiring-prep-20261221` | `7cf264575e8bcff76b88370e89dc143d581a546f` | 2 | 2026-12-21T06:07:26Z |
| `fix/bridge-dedup-registry-structure-20261221` | `6c8e8403bda1af304908cf65b1f879e090d77a34` | 1 | 2026-12-21T07:09:26Z |
| `fix/bridge-defaults-no-cap-guard-20261221` | `c671565d7631b1b7b1fad9741ec1d243b86c9969` | 3 | 2026-12-21T07:08:35Z |
| `fix/bridge-fault-injection-3scenes-20261221` | `040fefbd7c5d981bae007c955713df5c247dccc7` | 2 | 2026-12-21T07:21:09Z |
| `fix/bridge-lane-queue-internal-20261216` | `0cbf0ab384480aaf54bfb5242c40e35979b766b6` | 1 | 2026-12-15T17:33:30Z |
| `fix/broker-entry-investigate-widen-v2-20261216` | `f69df4708f53bc093d85ee2da3d7940f03cfbcd1` | 1 | 2026-12-16T05:18:29Z |
| `fix/broker-fetch-http400-20261222` | `a5b72257428040a2c4019c179ed8a987e945be48` | 2 | 2026-12-22T13:34:38Z |
| `fix/broker-ref-policy-sync-20261216` | `e71d3b73f47b00a4284310c79d08ac7a813f5963` | 1 | 2026-12-16T07:28:03Z |
| `fix/canary-02af4fc-verify-0918-20261223` | `300cfe5fb81309b1cd4932db26753176fa6cd9a0` | 1 | 2026-12-23T01:33:56Z |
| `fix/canary-6e16c99-verify-20261221` | `621081d6a0504fd7301aa60e9278c18e2ad68429` | 1 | 2026-12-21T15:39:25Z |
| `fix/canary-merge-4c29f40-20261217` | `4523e6a40096e1b47cb1f3cd55a1f04aed721848` | 5 | 2026-12-17T15:29:02Z |
| `fix/canary-next-train-acceptance-20261222` | `2c287d4a00584a5fcc93e984dc533aa9cbe56cc1` | 3 | 2026-12-21T23:07:04Z |
| `fix/canary-owner-deploy-manifest-20261221` | `83664ac7976c185169f3c6d6ae9c13eb074ea7e5` | 2 | 2026-12-21T12:30:50Z |
| `fix/canary-pool-20261218-1600` | `75bb9f54cf3ceae1643054a1db480150e3a1400d` | 1 | 2026-12-18T08:00:31Z |
| `fix/capability-binding-live-20261216` | `eba7d64ec776f9c16eff25f841e46e0a33a46613` | 1 | 2026-12-16T07:24:38Z |
| `fix/capmint-placement-v2-20261217` | `04af980c5ac5f70799780be040465f7ac3bf6f45` | 12 | 2026-12-17T04:55:55Z |
| `fix/channel-health-next-0848-20261223` | `0593a267778212dc59ea60c0b78817bcb0c90fe5` | 1 | 2026-12-23T01:49:11Z |
| `fix/channel-health-wiring-r2-20261223` | `e1dda32ffff36b2503846f5344d90d8cb3a694cf` | 1 | 2026-12-22T18:36:20Z |
| `fix/check-sh-entry-20261221` | `79ec174d43838613d7f7de6c8a7cf9aee1bf1430` | 2 | 2026-12-21T06:08:40Z |
| `fix/check-tracking-db-20261221` | `7cf264575e8bcff76b88370e89dc143d581a546f` | 2 | 2026-12-21T06:07:26Z |
| `fix/check-user-feedback-clean-20261215` | `2bfbd2dc46fadb6434e71825d36546c734f25c21` | 1 | 2026-12-15T12:43:53Z |
| `fix/checkout-tmp-gate-v3-20261217` | `c0e3fa65fc8888b364dd02971ff2955c47f4c5ac` | 1 | 2026-12-17T08:10:02Z |
| `fix/cleanup-bridge39-20261221` | `91de6a227ae8c3f8f33ec4fa67c1bf1639a758fd` | 1 | 2026-12-20T18:41:28Z |
| `fix/collect-dash-cron-solidify-20261223` | `4bfc49e0b2055692cfd7b5101157d32353f13bf4` | 1 | 2026-12-22T17:56:14Z |
| `fix/contains-batch-20261220` | `99990f5c3c061b97aefa3273fd3c82eda0be72cf` | 1 | 2026-12-20T10:29:33Z |
| `fix/contains-unknown2-20261221` | `3c552cff82a48f25aaaa7adc7aac512e4eff7c2a` | 1 | 2026-12-20T19:42:49Z |
| `fix/cooldown-reprobe-deadlock-20261218` | `d92ede169a69033501c5eed1471aa666e6904a9a` | 1 | 2026-12-18T09:24:25Z |
| `fix/cred-beta-push-retest-20261216` | `ed46bc702b873b5fbc4b252030f6afe869f6666d` | 4 | 2026-12-15T23:41:13Z |
| `fix/cred-beta-push-retest-probe-20261218` | `a24d8279e9212119efff428c23e1c48ef28d6c60` | 1 | 2026-12-17T16:45:35Z |
| `fix/cred-beta-push-retest2-20261216` | `1ef71721f297924d5619c49e8badec015396e0fc` | 2 | 2026-12-16T01:10:02Z |
| `fix/cred-broker-secret-import-20261214` | `a04f61b8bf9287f6b23c8b550b7666cf6b2ffc18` | 1 | 2026-12-14T04:19:10Z |
| `fix/cred-canary-successor-verify-20261223` | `e11d84b45d16e352fe05ea25b4606c449be72d1b` | 1 | 2026-12-22T19:55:25Z |
| `fix/cred-canary-v11-20261215` | `25b5c86e11ce7759d3c78702c059607da69ca443` | 1 | 2026-12-15T07:28:40Z |
| `fix/cred-delete-stale-comments-20261218` | `e8057ccfc86f8e818b1ed4aabfb89585d4745099` | 1 | 2026-12-18T07:16:02Z |
| `fix/cred-delete-stale-comments-rebase-20261218` | `4cacd036f5a313284805ab920ee7ff048cf91ace` | 1 | 2026-12-18T14:11:45Z |
| `fix/cred-delete-stale-comments-rebase3-20261218` | `f325944ab46127dab46dea78f3393f406f432443` | 1 | 2026-12-18T15:24:01Z |
| `fix/cred-deploy-retest-20261217` | `0cd704050381fe6fe0053eecf6d52e72d78dd869` | 1 | 2026-12-17T06:26:26Z |
| `fix/cred-derive-live-debug-20261215` | `bb78d9a78ec9c584add3a79127673635ccfa1544` | 1 | 2026-12-15T04:31:29Z |
| `fix/cred-direct-canary-gate-20261223` | `091330afaceb2fc9dfc6c0067fbe7b748be998bf` | 2 | 2026-12-22T19:35:36Z |
| `fix/cred-direct-canary-r2-20261223` | `db6646cd985f9153f0d61bdb693db72d85103104` | 4 | 2026-12-22T23:28:07Z |
| `fix/cred-direct-enable-gate-20261223` | `9b23e56de450c4f405e0200e566f457c187c94b4` | 1 | 2026-12-22T22:19:52Z |
| `fix/cred-direct-flag-r3-0748-20261223` | `81688828774513c9afa945459dbb0fdc417cfdd7` | 6 | 2026-12-23T00:33:49Z |
| `fix/cred-direct-flag-rollback-drill-20261223` | `2c75904243d001ca0686540257ef830b108df7ea` | 1 | 2026-12-22T20:25:20Z |
| `fix/cred-direct-manifest-window-20261222` | `60aab85a98376499eb1ce77518e04114282a6894` | 2 | 2026-12-22T15:58:33Z |
| `fix/cred-direct-manifest-window-r2-20261222` | `4e5c025cf5b7e2098ffc400695617558d70dc508` | 2 | 2026-12-22T15:58:22Z |
| `fix/cred-direct-s1-mint-20261222` | `72e12df5f87cc3387b9c8bf57f5852bea33ba1bc` | 3 | 2026-12-22T15:55:45Z |
| `fix/cred-flag-canary-next-0948-20261223` | `0534c71ca6f497d2204ba85713d4b2bb56166fd4` | 3 | 2026-12-23T02:47:35Z |
| `fix/cred-flag-next-0833-20261223` | `3afe0c97da203a4909191d9382cf06368eb410ba` | 2 | 2026-12-23T00:53:18Z |
| `fix/cred-install-rewrite-20261218-rebased-beta` | `63ce06c1d0ad9c8840d0f237233ed4bbaea205a5` | 4 | 2026-12-18T09:16:24Z |
| `fix/cred-lease-exact-repo-v2-20261216` | `e7b2bf107a1dbd7434e4959767340f22d75aa036` | 3 | 2026-12-16T02:17:36Z |
| `fix/cred-max-prod-verify-20261223` | `92dd37cfa6cd187dfa8731c5039ea5ffd9b41ecc` | 3 | 2026-12-22T21:47:05Z |
| `fix/cred-max-recheck-prep-20261223` | `3ebd636a26683faca318054e96e0575471944ee9` | 2 | 2026-12-22T20:09:22Z |
| `fix/cred-max-resign-runbook-20261223` | `898e3dc5d40aade195bfa9f97053359e530cd955` | 2 | 2026-12-22T23:31:16Z |
| `fix/cred-max-resign-verify-0733-20261223` | `6107aa9bbae50e2e7bdc47b2892c6db9cc39171e` | 1 | 2026-12-22T23:56:39Z |
| `fix/cred-max-source-1148-20261223` | `26120f649923d407919e10f36faadb41a48600b1` | 3 | 2026-12-23T04:29:47Z |
| `fix/cred-max-verify-1133-20261223` | `fb4b1e1f4e7c9edfd2638fe23b98c7923d345fed` | 1 | 2026-12-23T03:50:28Z |
| `fix/cred-mint-audit-fix-20261223` | `29ec0c6a54e6d2b8c9f7d3a388c00facd7ab6cb6` | 3 | 2026-12-22T18:21:29Z |
| `fix/cred-multirepo-v2-20261217` | `887013088eab30692696fce09401395ddd3329e8` | 1 | 2026-12-17T05:58:40Z |
| `fix/cred-promoter-shadow-20261221` | `abd55e7522c40f001059acd06735d50c41a15c86` | 2 | 2026-12-21T07:18:39Z |
| `fix/cred-push-rulesets-gate-20261223` | `eca1fee1951bd4babc3825f35a11aa5dcdabe255` | 1 | 2026-12-22T19:32:51Z |
| `fix/cred-relay-rebase-beta-20261218` | `e69675f6584938627fb86b49dfea71762c1311fd` | 6 | 2026-12-18T09:30:26Z |
| `fix/cred-resign-max-verify-20261223` | `8689105f4d9975faa34d0f88111e7e75a8cf9ba9` | 2 | 2026-12-22T21:15:40Z |
| `fix/cred-resign-refresh-e2e-20261218` | `4dd6028e19c161d4b88de4cf08d57e41e93d68f4` | 2 | 2026-12-17T19:47:49Z |
| `fix/cred-secrets-db-merge-gate-20261223` | `d17d28b47b2b79674b902c166f28820e88633f6f` | 2 | 2026-12-22T19:48:41Z |
| `fix/cred-single-window-e2e-gate-20261223` | `adadf3fdb5f21bb4ee9c01eaacbc485e26727cb8` | 1 | 2026-12-22T19:35:58Z |
| `fix/dash-applied-diff-reconcile-20261223` | `79463c0ce6524ca2aba0a8ae01635ff676679e4c` | 3 | 2026-12-22T22:09:45Z |
| `fix/dash-applied-verify-successor-20261223` | `ab5d893215bc78337732b511b43bf7cb18b9ec97` | 1 | 2026-12-22T20:08:07Z |
| `fix/dash-bypool-reconcile-20261221` | `81ff6ac020394978595e5763f42ad42901084b29` | 1 | 2026-12-20T18:48:04Z |
| `fix/dash-bypool-reconcile2-20261221` | `c4517e9cab7d620ac069539d28ed5984acaa943a` | 3 | 2026-12-20T19:22:13Z |
| `fix/dash-collect-incomplete-20261222` | `5784f49dcf4a9d2f1f737e6d2d475b294ea58400` | 2 | 2026-12-22T05:52:09Z |
| `fix/dash-cutover-applied-verify-20261223` | `afc2b05883025d69fd1ab660dc84bad85b54fd99` | 2 | 2026-12-22T19:31:53Z |
| `fix/dash-cutover-verify-20261223` | `0ef17a5251c30000eb2ea2cb2df64099ef82368f` | 1 | 2026-12-22T18:55:32Z |
| `fix/dash-envelope-missing-pool-20261218` | `7429fd45d7f41884bc82a3ca1f129284ac294ed1` | 1 | 2026-12-18T14:03:07Z |
| `fix/dash-execqueue-readonly-20261217` | `4da7f24d5168c5ba9d7414aac68702634868056c` | 2 | 2026-12-17T05:59:29Z |
| `fix/dash-firstbuild-backtest-20261216` | `6e308e806a48e4f61db80fae0e3956fca966fe31` | 3 | 2026-12-16T02:00:53Z |
| `fix/dash-overview-backtest-harness-20261216` | `1c78c0e13666718244e5f3e8da1b593ec81acf88` | 2 | 2026-12-16T07:28:03Z |
| `fix/dash-provider-envelope-pool-20261218` | `aaa79b7976191bf6c419fbbe14488cbf6d1f1373` | 1 | 2026-12-18T09:10:29Z |
| `fix/dash-session-count-20261216` | `9b02b369080e17715cd220167c2439a721b24573` | 3 | 2026-12-15T21:21:22Z |
| `fix/dash-snapshots-writer-20261222` | `e29a136087f663a9871f23739ba3b35899a59f61` | 4 | 2026-12-22T17:31:53Z |
| `fix/deploy-acpbin-sync-20261217` | `2547eb6003f4374d3237c8366c4033016ce673ae` | 1 | 2026-12-17T08:08:52Z |
| `fix/deploy-broker-readiness-20261223` | `a6d9c2215c573f349c52a0bbd52d4ab2479ee3a3` | 3 | 2026-12-22T21:51:17Z |
| `fix/deploy-drain-requeue-20261221` | `3facf473164531f8318078492bfe65a01c9667ea` | 2 | 2026-12-20T18:29:01Z |
| `fix/deploy-race-readiness-20261223` | `7d334b3a0ea0cd21f8deca942ea4cff9c5e038b3` | 1 | 2026-12-23T12:58:49Z |
| `fix/disk-alert-multiwriter-20261222` | `6535ce8a61efa22cfe93c2cf6a6493af1f7c151c` | 4 | 2026-12-21T23:28:00Z |
| `fix/disk-alert-recovery-20261222` | `70ed882753f881b798e2f06961becde01a316a22` | 2 | 2026-12-21T22:29:23Z |
| `fix/disk-emergency-41g-20261223` | `d52d0fccdf6f7614c77399d6101ff796e719c347` | 2 | 2026-12-22T23:27:41Z |
| `fix/disk-growth-audit-0803-20261223` | `93428ee59813ec78cdae064ad6563f9b4ecad819` | 1 | 2026-12-23T00:36:07Z |
| `fix/disk-memory-governance-20261216` | `04be93433b2736703f77b2c0b22f14a1aff48c1a` | 1 | 2026-12-15T19:45:48Z |
| `fix/disk-retention-apply-0733-20261223` | `7ecac4e04fa30ea2a4cdab70e79b763b8d621524` | 3 | 2026-12-23T00:09:06Z |
| `fix/disk-retention-apply-gate-20261222` | `ad3f73cae154496c44a6dbfe4a208914ce2b62ac` | 2 | 2026-12-22T06:06:45Z |
| `fix/disk-retention-next-1203-20261223` | `9862328e0baba5216ec83fa0974206ecd8c12860` | 4 | 2026-12-23T04:57:06Z |
| `fix/disk-retention-prod-verify-20261222` | `990f320a398fadc06d4cdf9c5a52090a974182dd` | 2 | 2026-12-22T05:09:17Z |
| `fix/disk-retention-verify-0833-20261223` | `85853c34b05bb5db334a28059d206ecfae73bf48` | 5 | 2026-12-23T00:46:53Z |
| `fix/disk-retention-wire2-20261221` | `d874fb2e8f5c1dfdd1b0c1b3f866705262a6d101` | 3 | 2026-12-21T12:24:54Z |
| `fix/disk-session-git-next-1118-20261223` | `1f9fb26dac9e1149ee4da367ccfa5d11e360abf3` | 2 | 2026-12-23T03:48:42Z |
| `fix/dispatch-capability-repo-binding-20261218` | `228772b51dfd9d992f956a7329b47daad0569854` | 2 | 2026-12-18T08:38:33Z |
| `fix/double-heartbeat-20261216` | `227ee6a52cb44d637adffe1e43e02f7cc45e36fc` | 1 | 2026-12-16T06:25:06Z |
| `fix/double-heartbeat-v2-20261216` | `f05e7d36d110f35d01223a22d3f70b6bb1e6f63d` | 4 | 2026-12-16T07:18:08Z |
| `fix/double-heartbeat-v4-20261216` | `984a87cdc9a8a4129daa852ac629c19a04a04353` | 2 | 2026-12-16T10:36:55Z |
| `fix/double-heartbeat-v5-20261216` | `99d3877fe61b2cbb6aef0e853f021a821b2669f9` | 4 | 2026-12-16T12:31:00Z |
| `fix/empty-workspace-regress-20261218` | `c6152b97365e7873eebf1db2183b426075970ccc` | 2 | 2026-12-17T20:08:40Z |
| `fix/emptyws-writecheck-20261218` | `a0376d27ee3f973512f3eae9db74f182ea1e24fd` | 1 | 2026-12-17T20:00:25Z |
| `fix/instabox-canary-next-0948-20261223` | `f12152db4c2628a4db54a4c42a6b177f2011a151` | 2 | 2026-12-23T02:54:42Z |
| `fix/instabox-executor-shadow-20261223` | `62013b6cee055d5f097e91aa616e697daf91a0b2` | 1 | 2026-12-22T19:10:04Z |
| `fix/jscpd-baseline-shadow-20261221` | `0168a7966b214bdc8559e98d94e48b1144972c40` | 3 | 2026-12-21T06:06:03Z |
| `fix/keeper-inbox-wake-integration-v2-20261216` | `ddb06e3ec375c45d65da409936bf8a8185e3ddb2` | 4 | 2026-12-16T08:27:05Z |
| `fix/lane-hibernate-wake-20261216` | `ef9253434603134c2443a961b78f2548b9d917e0` | 1 | 2026-12-16T06:16:55Z |
| `fix/lane-hibernate-wake-v2-20261216` | `c34df563591d6faf6f678277a88d9227347d8fa5` | 2 | 2026-12-16T07:18:32Z |
| `fix/lane-hibernate-wake-v3-20261216` | `6be4569ed71a11c3bdc9510b5900fbd8ee838e02` | 4 | 2026-12-16T10:30:08Z |
| `fix/lane-hibernate-wake-v4-20261216` | `9865c971e54179f0c4ced4a1eaa3a3a3ad59bcf6` | 5 | 2026-12-16T12:30:26Z |
| `fix/lane-interrupt-s0-acceptance-20261222` | `17964bd5857cc029275573e40bfbfc4183967b7a` | 2 | 2026-12-22T09:57:55Z |
| `fix/lane-notify-migration-verify-20261216` | `20ebd0621eaebb92210dc078fa3d477afa615a95` | 2 | 2026-12-15T22:58:46Z |
| `fix/lane-notify-migration-verify-v2-20261216` | `149e8b4df1a2f8df110e7739afb9131150a655a7` | 2 | 2026-12-16T01:54:48Z |
| `fix/lane-outcome-verify-gate-20261221` | `db7bb3a83068bd47a6afdcaeca26a13c2fe3bb4f` | 1 | 2026-12-21T07:53:34Z |
| `fix/lane-outcomes-quality-db-20261221` | `6d4491f43ad593a0d8bc7fd00bc8d00ebbf849cf` | 5 | 2026-12-21T13:01:46Z |
| `fix/lane-queue-depends-on-20261216` | `8062c1b0d93c7036940929ae2d9117e3504a0ccd` | 2 | 2026-12-16T06:11:49Z |
| `fix/laneq-auto-settle-20261219` | `cf9fd87f927a37c4c00394d0f926d4deade31e57` | 4 | 2026-12-18T18:05:35Z |
| `fix/laneq-dispatch-sink-20261219` | `58bfdbfb6c5738a6762640677684a61f92bdc0ac` | 2 | 2026-12-18T17:56:58Z |
| `fix/laneq-inflight-ledger-20261219` | `9aadab954c47c0cf42403ec9f7440119a1b87689` | 2 | 2026-12-18T18:44:34Z |
| `fix/lanequeue-mvp-backtest-20261216` | `34569fbaf0972fbaa9f22f685f977f0f723aa710` | 4 | 2026-12-16T02:10:38Z |
| `fix/mcp-relay-conn-limit-20261217` | `5756a4cc178031959f9c6c53d6608f3ee564f298` | 1 | 2026-12-17T05:53:30Z |
| `fix/mcp-tunnel-failopen-20261215` | `561f174911ea25fb9e2178680d6a86e9d7385972` | 1 | 2026-12-15T21:19:53Z |
| `fix/mem-admit-cgroup-psi-20261221` | `d5811b90dffb2e5e6b3cf7b346be4eaedf10e6a3` | 2 | 2026-12-21T08:25:37Z |
| `fix/mem-admit-cgroup-psi-c-20261222` | `8ed7a0742f104e6f37df12ad54b8c3172928e885` | 3 | 2026-12-21T21:54:20Z |
| `fix/merge-bridge-batch-20261222-1133` | `4de255e88f3ace9810009669592a315f299ef21a` | 1 | 2026-12-22T03:41:22Z |
| `fix/merge-bridge-batch-20261222-1230` | `614132b9cd978b554e718fadd0f4531f7c31eec6` | 1 | 2026-12-22T04:30:40Z |
| `fix/merge-bridge-batch-20261222-1248` | `a847e1522b1c8c9668e3d512b130aa501ac4c4d0` | 1 | 2026-12-22T05:08:20Z |
| `fix/merge-bridge-batch-20261222-1314` | `33b821a758c30cb97bc9530d6b3de3f7fa2fe3dd` | 1 | 2026-12-22T05:24:02Z |
| `fix/merge-bridge-batch-20261222-1418` | `bd12ca7cbcfe9f6b697451eabc3dc7d5dd117c0f` | 1 | 2026-12-22T07:03:45Z |
| `fix/merge-bridge-batch-20261222-1833` | `0de681e6083396df4cd25701989c75472e8d50d4` | 1 | 2026-12-22T11:06:01Z |
| `fix/merge-bridge-batch-20261222-1903` | `ca55a1bdf0f4f258b64dd0e51f61cd4605c02f2a` | 1 | 2026-12-22T11:18:32Z |
| `fix/merge-bridge-batch-20261222-1918` | `e05af2f78b6f17e70a008d31f73a47dc3767645c` | 1 | 2026-12-22T11:43:15Z |
| `fix/merge-bridge-batch-20261222-2018` | `560d760ea69046b5da5c6997c3ad26457e01449d` | 8 | 2026-12-22T12:54:42Z |
| `fix/merge-bridge-batch-20261223-0033` | `77241711f61fcbc8092a8cf08dc6ebf6d28fb3ce` | 1 | 2026-12-22T17:04:34Z |
| `fix/merge-bridge-batch-20261223-0103` | `112708625bd99e8d175a85545a93422edb229052` | 1 | 2026-12-22T17:33:50Z |
| `fix/merge-bridge-batch-20261223-0133` | `f8faaefb141270005513de65df3b636050fa8676` | 1 | 2026-12-22T17:51:19Z |
| `fix/merge-bridge-batch-20261223-0218` | `4dbb8d80bcd989b575e005717c83d588fa60b8ad` | 1 | 2026-12-22T20:20:10Z |
| `fix/merge-bridge-batch-ce-20261219` | `5d8a8f124e70d09196c6120e38c2d08ad48787c7` | 1 | 2026-12-19T14:08:00Z |
| `fix/merge-bridge-batch-cj-20261220` | `71e27cb5da51361cf1e06b5ad4d4bfec97ab184a` | 1 | 2026-12-19T16:42:49Z |
| `fix/merge-bridge-batch-co-20261220` | `e5e494174b5c45fa25a7e9dec736c9b830a01bf6` | 1 | 2026-12-19T18:20:11Z |
| `fix/merge-bridge-batch-cr-20261220` | `abe8945ecc71f0cde68db8f1c0dc264a9dab0664` | 1 | 2026-12-19T19:23:41Z |
| `fix/merge-bridge-batch-cs-20261220` | `52f4ff77672d85d559e6c5e06e1872e4438a22c0` | 1 | 2026-12-19T20:22:05Z |
| `fix/merge-bridge-batch-cv-20261220` | `c3a6fe78484d91040953b21b585f3dc4a0a51032` | 1 | 2026-12-19T21:50:05Z |
| `fix/merge-bridge-batch-do-20261220` | `79f459826338b52005fc90e4e176530c5acbe330` | 1 | 2026-12-20T08:57:15Z |
| `fix/merge-bridge-batch-dp-20261220` | `c1eee9a17ce1bf36322cd70bda03a4dbb9646de8` | 1 | 2026-12-20T10:07:26Z |
| `fix/merge-bridge-batch-dq-20261220` | `749d65470ab22d1e4e1f79cba1125a40a392f236` | 1 | 2026-12-20T09:55:46Z |
| `fix/merge-bridge-batch-dt-20261220` | `e162024e20de07dcbc950ed9806303df149b49d8` | 1 | 2026-12-20T10:28:38Z |
| `fix/merge-bridge-batch-dx-20261220` | `178d3df974d0b60cfff9710558f46396ddcb9857` | 2 | 2026-12-20T13:49:40Z |
| `fix/merge-bridge-batch-en-20261221` | `e546f4b62de3c8c4253f7b8784b0ebda8fe0d58a` | 1 | 2026-12-20T20:40:34Z |
| `fix/merge-bridge-batch-fa-20261221` | `ce703c0738806e54cc3f31e79ab4c7f5fdca694a` | 1 | 2026-12-21T01:21:46Z |
| `fix/merge-bridge-batch-fg-20261221` | `8786dcdcfc9f6230ea03512ba583e0baddf9a35c` | 1 | 2026-12-21T02:52:06Z |
| `fix/merge-bridge-batch-fi-20261221` | `eebde91b3e7ce89400edc08612d39be9d35de9ee` | 1 | 2026-12-21T03:59:52Z |
| `fix/merge-bridge-r5-20261223` | `5d04821822986c4c29f7127ba0184ce10f938c09` | 1 | 2026-12-23T15:19:04Z |
| `fix/merge-conflict-8380-8266-20261223` | `3340036dee70e7c8440caa5fee6d43f2e47cf43d` | 6 | 2026-12-23T14:58:15Z |
| `fix/merge-lane-delete-branch-20261222` | `0f8efa001c4df80f0cbded64af3a198aa8c2abb8` | 2 | 2026-12-22T06:15:59Z |
| `fix/merge-owner-race-a-20261222` | `3323f7134021b86db15c94252d8dd4a3e3afede7` | 2 | 2026-12-21T16:41:27Z |
| `fix/merge-pipeline-batch0-20261222` | `c1abaee10a38da9ba8dd9b586e7ac2b419876bbd` | 5 | 2026-12-21T18:41:01Z |
| `fix/merge-pool-retention-20261222` | `90b09a3f9e61b1a602ecb683a8cbdce652fe01f5` | 2 | 2026-12-21T18:01:14Z |
| `fix/merge-pool-retention-b-20261222` | `020f9ff268786b583a0ac231f69286d44a0fee79` | 3 | 2026-12-21T18:15:35Z |
| `fix/merge-queue-bindings-20261222` | `4c4253f5c7f1fd6fbd3f6c5581295c737bbb1211` | 2 | 2026-12-21T19:06:10Z |
| `fix/merge-queue-bridgedb2-20261221` | `b7c5594eff4d36a532d9adc8fc78363717004aef` | 10 | 2026-12-21T12:58:21Z |
| `fix/merge-queue-serial-20261221` | `b535f3445854c5209ab44bf0fd2130f0dec03027` | 6 | 2026-12-21T08:52:48Z |
| `fix/merge-rehearsal-b-20261221` | `8d18525b13b9c732fca1028d0d36bab0bc2839aa` | 3 | 2026-12-21T12:22:12Z |
| `fix/merge-train-next11-20261221` | `f5b66bd84cdb27be4bc69febc3461f5d37ad6544` | 3 | 2026-12-21T14:13:36Z |
| `fix/migrate-cred-coords-20261217` | `f20504194f6e6895d5955725bf9b36d44ba123f9` | 1 | 2026-12-17T08:05:50Z |
| `fix/migration-checkpoint-autopush-20261221` | `17ed5de94267ad18a5a5386ebca40c2a73fd4e53` | 3 | 2026-12-21T13:00:42Z |
| `fix/migration-exhausted-cooldown-20261216` | `cdb6e6a74377b6596d8e903f68896ccdf1c2dad6` | 1 | 2026-12-16T12:05:55Z |
| `fix/migration-exhausted-terminal-20261221` | `d27117ddcb48adc99efb87eea2c0ba9b4c2f47da` | 1 | 2026-12-21T11:52:35Z |
| `fix/migration-exhausted-terminal3-20261221` | `8ad5c859537d4fc9991de2d99c645cf8e204e067` | 4 | 2026-12-21T14:04:46Z |
| `fix/migration-exhausted-terminal4-20261221` | `d81c654cb9681b6614fa90e06da90f1d38c64613` | 8 | 2026-12-21T16:27:02Z |
| `fix/next-train-merge-batch1-20261222` | `4924ed163ec237035f3969a48a730276834cc7cd` | 1 | 2026-12-22T00:53:08Z |
| `fix/next-train-merge-batch2-20261222` | `193f55a6023c9b12de4142b4149730f526516ddc` | 1 | 2026-12-22T01:28:07Z |
| `fix/next-train-trial-merge-20261222` | `c4eb18fd4afab18fbf6450380e14b544a4de14b6` | 14 | 2026-12-22T00:03:20Z |
| `fix/owner-entrypoint-race-b-20261221` | `8c4708c45a3536e275a90869baad358699227ae0` | 9 | 2026-12-21T16:22:17Z |
| `fix/path-selfcheck-g-20261218` | `9db12e98a097252cad5341d65dfa6a230e709d09` | 1 | 2026-12-18T04:07:30Z |
| `fix/pi-acp-dist-publish3-20261222` | `08cc532b7ee83df7c5358defa36b000c988bb005` | 2 | 2026-12-22T08:46:49Z |
| `fix/pi-acp-dist-sync-20261218` | `6c18f47b38b2c228a89d4f0545d7198305d01f9d` | 1 | 2026-12-18T09:08:00Z |
| `fix/pi-acp-dist-sync-20261222` | `c8f2d4e566913f5e4390ffc781f2856723897fe8` | 2 | 2026-12-22T05:27:40Z |
| `fix/pipeline-autoclaim-drill-prep-20261223` | `99abc76ebe6cf9617e35a74826493518a4ba5777` | 1 | 2026-12-22T23:22:01Z |
| `fix/pipeline-autodeploy-wiring-check-20261223` | `69f43d25f1d377e699c19502c2978b136c3f33f4` | 3 | 2026-12-22T22:30:55Z |
| `fix/pipeline-badimage-drill-20261223` | `800b325f5b5fec3b1846d8b3fc0f856026f66677` | 1 | 2026-12-23T00:05:07Z |
| `fix/pipeline-deploy-drill-prep-20261223` | `e142b1039002ae08cf927396eef86cdc5d7d91c1` | 1 | 2026-12-22T19:32:46Z |
| `fix/pipeline-deploy-drill-r2-20261223` | `991730219e46d09b0bf76064af6db1869b053c86` | 3 | 2026-12-22T21:35:44Z |
| `fix/pipeline-events-retention-gate-20261223` | `ab5ea6c2f3149f8643e60f6df5ec8cc6746a3a89` | 1 | 2026-12-22T21:37:29Z |
| `fix/pipeline-precursor-c-20261222` | `b55f923b03b5086b6d432e8a4684ec685d491ca8` | 1 | 2026-12-21T19:28:47Z |
| `fix/pipeline-train-rows-check-20261223` | `d646e683cda40b86c19a091b891be6f10493b824` | 2 | 2026-12-22T23:39:35Z |
| `fix/pool-collapse-colabh-20261221` | `a03f6ba2a8a2f44e9edb2f95652a27ceca755e85` | 3 | 2026-12-21T14:06:29Z |
| `fix/pool-recovery-probe-20261215-1355` | `d47babf1e5c73a56042f2ba1983018290633ce24` | 1 | 2026-12-15T05:39:53Z |
| `fix/quarantine-pr-preflight-20261218` | `e2739dafed7a31b1d1054e3cb03d0e2a96b4efc2` | 2 | 2026-12-18T15:41:22Z |
| `fix/relay-agents-true-rows-20261222` | `f0cfe50e3b57fca0a457766a75be716c3d7eccce` | 3 | 2026-12-21T20:32:52Z |
| `fix/relay-backends-hotreload-20261216` | `8b25d2fefe7b5aa9dc7019d82efc0a34d7b20c0a` | 1 | 2026-12-16T12:25:04Z |
| `fix/relay-closefin-retest-20261218` | `03e48dad15973138990c62ad08bed4593d92aa79` | 1 | 2026-12-18T11:38:54Z |
| `fix/relay-detach-backend-stream-20261219` | `28865652552a8a7a9d128b2aede4da7967abd740` | 1 | 2026-12-18T22:29:40Z |
| `fix/relay-entrypoint-perm-test-20261218` | `1849a41c79efbf044290d749ae122c7a3d438933` | 1 | 2026-12-18T06:52:00Z |
| `fix/relay-entrypoint-perm-test-20261218-rebased-beta` | `5287380ac7f8b1e2c51e4110edbe1f84b3b7c993` | 3 | 2026-12-18T09:16:25Z |
| `fix/relay-fencereject-race-20261222` | `3465cad6e420f6022a41c2fcae25c7fd8b0509fc` | 2 | 2026-12-22T05:59:43Z |
| `fix/relay-keepersnap-union-20261222` | `002e5463472d04343ab6924816176bdd726b3700` | 9 | 2026-12-22T00:36:11Z |
| `fix/relay-lease-register-reject-verify-20261218` | `21669141ece9c3131101b9d3f1322264fb743435` | 1 | 2026-12-18T02:24:05Z |
| `fix/relay-stream-drop-20261218b` | `e3ddf6686396e3b0de1a480b07bba37cb3e95c1e` | 1 | 2026-12-18T15:43:43Z |
| `fix/relay-supply-r5-20261223` | `4da24193cf3e44bb3df3f8aa6ef762eb0215b34b` | 2 | 2026-12-22T23:37:17Z |
| `fix/relay-test-race-streamup-20261222` | `0f29f6bcb0069608b111b24a643e2c5e1b727670` | 2 | 2026-12-22T06:27:13Z |
| `fix/resource-profiles-record4-20261221` | `f57e01fb624951d08e621064eae01a26f4fc48a9` | 4 | 2026-12-21T13:03:06Z |
| `fix/retention-apply-confirm-20261222` | `e1571fce63e094a10bfe777697a2297a894f0b5f` | 2 | 2026-12-22T09:28:00Z |
| `fix/retention-delete-to-main-20261219` | `97ad6c843714751cb8969bfc05c5d58f8a441939` | 4 | 2026-12-18T16:28:36Z |
| `fix/schema-v12-rollback-verify-20261221` | `658c45059fdf670faf9a23b58e534837208dc063` | 3 | 2026-12-21T06:26:13Z |
| `fix/schema-v14-rebase-20261222` | `b03d05e839a2402ada9bbffae31d8dba863dd99d` | 4 | 2026-12-22T11:57:26Z |
| `fix/schema-v14-unify-20261221` | `69b2978d18f575affd00bf5b2158616506ee2e9a` | 4 | 2026-12-21T16:25:09Z |
| `fix/session-backups-retention-20261217` | `19eb31c1d9d896474c403f1dd2719442520b1927` | 1 | 2026-12-17T15:51:17Z |
| `fix/session-git-apply-1218-20261223` | `3732677b97c6cc729f71fa47bc6244b2c89dfdff` | 4 | 2026-12-23T05:07:17Z |
| `fix/silent-autoretry-redaction-20261221` | `1d158d16a90214cb6005e4a4cca727e3344466b9` | 1 | 2026-12-21T08:41:38Z |
| `fix/smoke-recheck-gates-20261223` | `f21cf8869bd4455ca47bc894414fb3e72c5fe473` | 1 | 2026-12-22T20:12:43Z |
| `fix/smoke-recheck-r2-20261223` | `bf4fa93c14e1772d5a1c734c405d6cc3af34698a` | 2 | 2026-12-22T22:08:54Z |
| `fix/spawn-canary-20261220-0402` | `f27f19022ef6920efa8dc73d115d523ca44ae6f4` | 1 | 2026-12-19T20:09:02Z |
| `fix/spawn-canary-20261220-0452` | `65d28429d1ce6b65b57d240590ef1c739a086f06` | 1 | 2026-12-19T20:52:57Z |
| `fix/spawn-canary-20261220-3442365` | `d76b6ba6c5c08aea79978292093891ad7cb79f04` | 2 | 2026-12-20T11:28:47Z |
| `fix/spawn-canary-20261220-d1fe1e0` | `6c04509b2a48e7a840829ed6c9f6a6ee528e6a4e` | 1 | 2026-12-20T13:25:14Z |
| `fix/spawn-canary-20261220-d7847e4` | `5efc29b59a3b4f8ede8942ffc8ff080a46fdf77a` | 1 | 2026-12-20T13:52:08Z |
| `fix/spawn-canary-20261220-pool-recover-0645` | `6c1358356052fa1d2499379b82afc2beddd8b117` | 1 | 2026-12-19T22:50:22Z |
| `fix/spawn-canary-20261220-poolrecover-1110` | `cd2500e670872eecdb71a8d186ad8a356ba20e5c` | 1 | 2026-12-20T03:12:01Z |
| `fix/spawn-canary-20261221-f3d9634` | `23f0abfd176cd33964bd1f70c9bba767e965c1d4` | 1 | 2026-12-21T00:01:53Z |
| `fix/spawn-canary-20261221-f71f9ec` | `cb88e534d8833f3115060329dde5c435223fcfed` | 1 | 2026-12-20T21:35:31Z |
| `fix/spawn-canary-count-next-0903-20261223` | `c9105181ece2d793ae48277f2dcee0387dfa7191` | 1 | 2026-12-23T02:06:30Z |
| `fix/spawn-count-gate-r2-20261223` | `9220d320904382ce52287033775659fb07003b49` | 3 | 2026-12-22T23:23:58Z |
| `fix/spawn-orphan-rate-s0-20261223` | `856358a046d6168cf6304746414794903a26fef6` | 2 | 2026-12-22T19:56:25Z |
| `fix/spawn-p0-canary-count-prep-20261223` | `7037e1eb2f0c8c5da27f4d76fb693a85857b8e65` | 1 | 2026-12-22T20:34:11Z |
| `fix/spawn-p0-canary-smoke-recheck-20261223` | `9f4cf56d3c6492c883e1c6824ead82313ddf220e` | 2 | 2026-12-22T21:45:31Z |
| `fix/spawn-p0-train-d8bae-20261223` | `af118f013448cf13a29aaa50be2baf0a9b680b77` | 1 | 2026-12-22T23:56:52Z |
| `fix/spawn-verdict-table-20261220` | `604b3053671b42083fa4b2a2fadfc67c58c61682` | 2 | 2026-12-20T12:13:20Z |
| `fix/stale-investigate-comments-20261218` | `37a57b8bcaad52f163c03774b7b26cb9c5abcae4` | 1 | 2026-12-17T18:46:53Z |
| `fix/storage-dockerfile-layers-20261223` | `ce357c0ce7ba47ea14f14b52430bfe5b2f8f7596` | 1 | 2026-12-23T05:38:56Z |
| `fix/storage-dockerfile-layers-r2-20261223` | `6c612bfa13e47b6f06156e9b43dcc0e97e1bfb1c` | 3 | 2026-12-23T12:46:56Z |
| `fix/storage-snapshot-zstd-r2-20261223` | `44c1926fe0767daaf0ac0001360ffb6ff2e14f6e` | 4 | 2026-12-23T13:05:09Z |
| `fix/task-tracking-s1-schema-shadow-20261223` | `0509916b0ebd1a8986ec10a4097fd38d43e28ee8` | 1 | 2026-12-22T19:30:26Z |
| `fix/temp-key-s1-pool-20261223` | `090976dc1086f0badb04121b8ebd08e7de9a9ae8` | 2 | 2026-12-22T20:12:33Z |
| `fix/temp-key-s2-classify-shadow-20261223` | `633d187e5a817918e2ba37617f8760e1d125c4fb` | 2 | 2026-12-22T19:57:34Z |
| `fix/temp-key-s3-apply-20261223` | `355bae5af92fdff1c79692f65668582a34a862e5` | 9 | 2026-12-22T23:31:28Z |
| `fix/temp-key-s3-autoremove-gate-20261223` | `e7aaaae8dd7a35008777e1bbea0e584e51f76a3b` | 8 | 2026-12-22T21:46:12Z |
| `fix/temp-key-s3-next-0733-20261223` | `a936b3ab53d1ba29c8b8b6b895f64769509e35a8` | 11 | 2026-12-23T00:02:18Z |
| `fix/temp-key-s3-verify-0833-20261223` | `e6654f0bbd4a65871cf184d26d426af1121e25ec` | 12 | 2026-12-23T00:53:30Z |
| `fix/temp-model-wanai-observe-20261222` | `741b03a54e15808b113e03e58702521192bbacec` | 1 | 2026-12-22T13:44:50Z |
| `fix/tempkey-s3-verify-next-0948-20261223` | `abe1d5cee06f53e1a70b2fba15efcc614573fcf9` | 17 | 2026-12-23T02:56:51Z |
| `fix/tool-result-truncate-16k-20261224` | `7080ce505608a29a78687a45d5872fc4619cf444` | 3 | 2026-12-23T18:26:21Z |
| `fix/tool-unclosed-watchdog-20261221` | `bd607bf033901516361616af8f8463f613f67f1e` | 2 | 2026-12-21T08:54:39Z |
| `fix/train-changes-rootfix-20261222` | `9b549163e6ab5d5be459de4b6cca4837be3f92e3` | 2 | 2026-12-22T08:55:09Z |
| `fix/transcript-archive-disk-20261219` | `bf9845ca35aea9016d206a9f020245302864bb5f` | 2 | 2026-12-18T16:47:01Z |
| `fix/transcript-local-share-a0b-20261221` | `c9bee05ced899f2069837db29f5553bb2ea41040` | 2 | 2026-12-21T07:45:29Z |
| `fix/trunk-flag-rebase-20261222` | `7440b5e613af7c7eb5d34c1cfc0a97f1da0c34bf` | 5 | 2026-12-22T11:50:49Z |
| `fix/trunk-flag-registry-20261222` | `dacc53583030983954e12b2455ad5d6f075e0eee` | 4 | 2026-12-22T10:28:49Z |
| `fix/unicom-canary-align-20261223` | `ffb3fad4859b33cecc2ce736dbf10fb7fbebbc69` | 2 | 2026-12-22T18:58:54Z |
| `fix/unicom-canary-next-1003-20261223` | `ed3302b7d5e2e1a7328532e2b13dd1fee0639248` | 2 | 2026-12-23T02:52:57Z |
| `fix/unicom-canary-next-20261222` | `114a04bbb0ca7a5bc84042dcba2f9005e6d9cc19` | 1 | 2026-12-21T21:54:10Z |
| `fix/unicom-true-canary-20261222` | `ab3f18312ae29c63d386e1c4aa8657692b20aa68` | 4 | 2026-12-22T09:35:42Z |
| `fix/unicom-windows-lane-paths-20261219` | `a4668cdc268ec7b29ac9172f36b3176547ab8850` | 1 | 2026-12-19T11:40:36Z |
| `fix/windows-exe-self-uninstall-20261216` | `8acda9fbbb2670371f1efd7b6b41f2e3ca1706d7` | 1 | 2026-12-16T01:22:54Z |
| `fix/windows-exe-self-uninstall-v2-20261216` | `d1979e08029208478e91f640a72edb0aa25e9287` | 2 | 2026-12-16T02:03:49Z |
| `fix/windows-exe-vet-20261217` | `2a28dec134cf9ef7e87478bdfe94889005a2cead` | 1 | 2026-12-17T15:31:51Z |
| `fix/wip-early-push-broker-hint-20261221` | `24b8d7aa221f09ba70d2e0315e359afb4ddc38f6` | 1 | 2026-12-21T09:11:56Z |
| `fix/zombie-close-verify-20261218` | `289d7be19433366620e0e8e60ec3e4919760cef3` | 1 | 2026-12-18T16:03:45Z |
| `fix/zombie-session-audit-20261218` | `4d86ff5a10fce5dc6e8d709ba33853fd9bca04d3` | 2 | 2026-12-18T09:45:29Z |
| `fix/zombie-session-close-20261218b` | `d56395c609053f6aeb8e4b0dca3d3a8e7a8cf5c9` | 4 | 2026-12-18T10:53:31Z |
| `investigate/bridge-beta-ready-9cb3104-20261215` | `4f7abbb687562f51dada19a7a642d6527e9d5188` | 1 | 2026-12-15T04:01:54Z |
| `investigate/bridge-beta-ready-dba1e135-20261215` | `969491bf1deedfe60aebd0e1aa1faeb3e2782906` | 1 | 2026-12-15T06:04:50Z |
| `investigate/bridge-control-image-49b66bb-20261215` | `402d1ff5dd9772caa69c62ac029926999005daad` | 1 | 2026-12-15T04:10:26Z |
| `investigate/bridge-deploy-ready-2f7a154-20261215` | `1794a73717e5f5c4ccbf1e86c0eba6a3bc8feb80` | 1 | 2026-12-15T02:09:01Z |
| `investigate/bridge-deploy-ready-49b66bb-20261215` | `b90b46ba53e0fc5ee3ebece01b367b067e42881d` | 2 | 2026-12-15T03:19:56Z |
| `investigate/bridge-image-ready-49b66bb-20261215` | `a7d82ec42c69c0e2166d690b3a95de7141049fff` | 1 | 2026-12-15T03:44:36Z |

### 4.1 Protected 保留（2 支）

| 支名 | 头 | 处理 |
|---|---|---|
| `beta` | `1ffacc8f7cee57c6939e1dce9fd8510312988333` | protected，未删 |
| `main` | `4a29a5f0895c122442adfda7ff089e9c22168bde` | protected，未删 |

## 5. 冒烟 / 新问题

- 冒烟: 本任务为纯核查与真实远端分支删除，未修改任何代码模块，因此无“修改模块”可跑；实际执行的清理路径为 130 次真实 `git push origin --delete` + `ls-remote` 删前/删后复核，结果如上。
- 新问题: 无（未触发 lane_notify）。

## 附录 A. 已真删的 130 个 merged-only 分支（删前头 / rc）

| 支名 | 删前头 | rc |
|---|---|---:|
| `feat/branch-delete-gate-r2-20261223` | `528c8ffb4643c0f8ea8ca201aab68bcdebf27019` | 0 |
| `feat/context-metering-t0t1-20261224` | `83ed6342a07bb5e537a9570e799dd0c2d2795dc7` | 0 |
| `feat/cpa-ds-canary-20261223` | `13083a8cae499984c89419e586c9a012636a8572` | 0 |
| `feat/dynamic-routing-cutover-20261223` | `52ec95cdbb31765616c611d060a02b7c3dd2aa2a` | 0 |
| `feat/per-face-bytes-r2-20261223` | `c78a345368725372bf2d59701276cc394d2a5954` | 0 |
| `feat/push-shadow-wire-r3-20261224` | `7266953c928733fe946f928c3f8ac8504f0bfbd9` | 0 |
| `feat/routing-single-pool-20261223` | `bcf8e74c5a31dd24b4f69a6e6ca49ff0de32f9a6` | 0 |
| `feat/subq-default-canary-20261223` | `a4e33fb309410892aeca21363165e36fb387488c` | 0 |
| `feat/task-tracking-s2-claim-r2-20261223` | `a6127991691d5e05fa636b5bab59a0a354010a21` | 0 |
| `feat/task-tracking-state-machine-20261223` | `f67929ad34bf1ee3a6ea8dfead8d11e09ddfc694` | 0 |
| `feat/temp-key-s2-classify-20261223` | `c97e856a6832321b5628c08db899327eb52bf23c` | 0 |
| `feat/traffic-clone-tier-r2-20261223` | `1ee0af68ededb3190368a5346c682198263261d3` | 0 |
| `feat/unified-retention-20261223` | `22f8aad4bd03e9f893de34f4eee123db44ff8693` | 0 |
| `fix/artifact-spawn-oa-20261223` | `a7c1d6a6ac5251ae0df0f7d7d34875e90900a003` | 0 |
| `fix/audit-settled-r4-1233-20261223` | `51076b9d69a5c876c11b67aa0fb7321b0e429f02` | 0 |
| `fix/branch-delete-propose2-20261222` | `54a7a5734c8e411d58d9029bb3fac655697e39b0` | 0 |
| `fix/branch-inventory-1218-20261223` | `7afe2cb2b702a9b0a39e9da48330fb44d47ebf37` | 0 |
| `fix/branch-naming-sla-r2-20261222` | `27036243a5cadd99585476a28592d11ab324fedc` | 0 |
| `fix/bridge-beta-promote-decision-20261221` | `3d9473a069ed7eb5385f0581d326fc22223495fd` | 0 |
| `fix/bridge-db-backup-retention-20261224` | `ff072f9fc212fab68ad50a1e817c87f0f9027fd3` | 0 |
| `fix/bridge-push-fd-conflict-r2-20261224` | `c4f933fdafc2c7e0f3f892cc7253c709f85069ac` | 0 |
| `fix/bridge-push-fd-leak-20261223` | `32fd7ba1f35284642d660411aed0ab68af12337c` | 0 |
| `fix/channel-health-probe-ticker-20261223` | `24d6c38532e0cf169c83562b03c8d2662a5bf835` | 0 |
| `fix/channel-health-router-consume-20261223` | `faa4b0a946373587d6d1f185395b59ff353ab639` | 0 |
| `fix/channel-health-wire-1218-20261223` | `b0363f62d4ba6c3997d36b8b830deef6d87da437` | 0 |
| `fix/cleanup-bridge41-20261221` | `d7847e40723a06cfa32e2fc6a07ec839c2d4918e` | 0 |
| `fix/colab-vault-mirror-failopen-r3-20261224` | `2a5557a0fa1ade748978fe3ea5e2b3bb3d1f6ed0` | 0 |
| `fix/collect-solidify-enable-20261222` | `e5cb35daad7370aa9139e346723ff713d01c2066` | 0 |
| `fix/conflict-8388-20261223` | `8941d2def3dc99479e2665f42b317fda6e58129e` | 0 |
| `fix/conflict-8391-20261223` | `c03d231834a544cc9f3128e5b2676f3e73dfeffd` | 0 |
| `fix/cred-bytes-coverage-r2-20261223` | `6d3dd137cd02da1cbe0020c83ccc5bba9e1a748f` | 0 |
| `fix/cred-direct-fetch-canary-20261222` | `554c5905c5c796b51f864bc8f2fd0e9deab312b8` | 0 |
| `fix/cred-direct-flag-canary-20261223` | `6a5f63c739d65495fffcac98be6f36c939a976b6` | 0 |
| `fix/cred-direct-merge-deploy-r2-20261222` | `62c645ada8eaeb49128729558efbeed4ee112a4f` | 0 |
| `fix/cred-direct-s0-verify-20261222` | `7588abd46b52711293fdef8c6d8f2628e8983428` | 0 |
| `fix/cred-direct-s1-mint-r2-20261222` | `10491073ef6de4ad2d83e14bb10ed8abe7d47b44` | 0 |
| `fix/cred-flag-canary-r2-1218-20261223` | `bc257819e0607d854819b45390b5cb841e25da81` | 0 |
| `fix/cred-flag-next-1048-20261223` | `a102a06d634fa2384fdf3e8f36f5023be0652798` | 0 |
| `fix/cred-helper-direct-fetch-r7-20261223` | `27a7034fdcdf978dc7774804c0f6efe9cccefef3` | 0 |
| `fix/cred-max-next-1003-20261223` | `36cc15020f14b063f147a4ea93367c830f94cc0b` | 0 |
| `fix/cred-resign-precheck-20261221-1797822688` | `f3d96344f2c4161f9efa5454f066d4bbc948657c` | 0 |
| `fix/cred-traffic-bytes-s0-20261222` | `76c48600d7b0f312f72d4a096dee08e6716e2451` | 0 |
| `fix/cred-traffic-s1-clone-tier-20261223` | `5bc42bdec22c4e9084ca1c85ab3567e2cdce3759` | 0 |
| `fix/cred-traffic-verify-20261222` | `50e064f5aa10ad0d777b13a017d5ed5ca2b2c9f0` | 0 |
| `fix/dash-applied-check-0848-20261223` | `f269940802d45ecffa292e60e2036adf7554f649` | 0 |
| `fix/dash-applied-fix-r2-1233-20261223` | `0eee34b60bd8f2c03fa634e18cc40d68467bc752` | 0 |
| `fix/dash-applied-next-1103-20261223` | `ce59841de318ad934d571a6709cb89e188cc1769` | 0 |
| `fix/dash-busy-next-1218-20261223` | `ecc20c30993abdc068294189392e616b62917917` | 0 |
| `fix/dash-bypool-verify2-20261221` | `e1314872622e62228d9a6ef1b7a0534810fd15bd` | 0 |
| `fix/dash-cutover-solidify-r2-0803-20261223` | `1bb93a4e583b325c841b86f1ba5661f77802c796` | 0 |
| `fix/dash-cutover-timer-solidify-20261223` | `a9965c0abdbb9c8f22f135afbf99ded7e43c3d8f` | 0 |
| `fix/dash-cutover-verify-r2-20261223` | `72df66d4560a9406989fb2d79f60fc03020d540e` | 0 |
| `fix/dash-db-cutover-r2-1303-20261223` | `8f2364c3fa96053e1143f5df0a5c216b1ec5d550` | 0 |
| `fix/dash-db-cutover-r3-20261223` | `aadc874410919a9e4a3ccecc52c39669814af8ac` | 0 |
| `fix/dash-snapshots-applied-r2-20261223` | `1847281ac43ea239feee0bce221f5662516700ab` | 0 |
| `fix/disk-p0-next-1018-20261223` | `df1c0f1dca9aaa94beab2971101592bd61862f08` | 0 |
| `fix/disk-retention-20261222` | `ff318ee4c584e15bd402aeeb79ce4dcefcd1660a` | 0 |
| `fix/disk-retention-apply-next-0948-20261223` | `918470d3a027ed8e00cd7fdbb02c6adc1053331d` | 0 |
| `fix/disk-retention-apply-r2-20261223` | `daa3e7491404ee3e4f92b2090fe211f177ec3844` | 0 |
| `fix/disk-retention-enable-gate-20261223` | `41fe011ef837c37e2e0b9a90ec788384d2313077` | 0 |
| `fix/disk-retention-enable-r2-20261223` | `4e5731de62d4d76d462cb911ef319b77debe2dcf` | 0 |
| `fix/disk-retention-prod-gate-20261223` | `2d56c833cf1ac946f80b0074a519c2ca83d0fe5e` | 0 |
| `fix/disk-retention-r2-1218-20261223` | `bf3b6391fe6465025e888c603a994b41eb565896` | 0 |
| `fix/disk-retention-rebase-20261222` | `92d1dcafc8acae9ab4f1d463b6c09b91ebb47e5d` | 0 |
| `fix/disk-session-git-prune-0903-20261223` | `ae4ba5dc4a785b2943fb9a54078e3d189781ab59` | 0 |
| `fix/eth-rx-github-pages-loop-20261224` | `cc9de18b2c460d80b44963959b4eeaa14df98385` | 0 |
| `fix/eth-rx-github-pages-loop-r2-20261224` | `85e3be57816ca12dc04ea61a5f2d993f6c113934` | 0 |
| `fix/lane-interrupt-s1-20261222` | `89125c3061329e6e44de7fa96564e9bda5d7aabc` | 0 |
| `fix/lane-interrupt-s2-r2-20261222` | `78bcbab0ce573fd81ebf16b6482c56da852a743c` | 0 |
| `fix/lane-queue-enable-r2-20261223` | `5f934fe1535863f81d883e6414f4b2cf87814309` | 0 |
| `fix/lane-queue-true-scheduling-20261222` | `0e2c7294beead6946704d940ba88eebbdb15019d` | 0 |
| `fix/lease-supply-watermark-verify-20261221` | `971f062aa4480030a99c6bfa1b905147ec021b61` | 0 |
| `fix/lease-watermark-alert-20261221` | `e27651b2bae71574d6799fe4f7a241f42c195dfe` | 0 |
| `fix/lifecycle-registry-audit-fix-20261222` | `782416fe6d086ead63060113aedc86313a10ab63` | 0 |
| `fix/lifecycle-registry-env-20261222` | `28c14f5a8ab35c2ab16a1a66f9071d268a43c8cc` | 0 |
| `fix/lifecycle-registry-env-b-20261222` | `0ef766987a98e480691ebd8e41bcb8fb7f2776fa` | 0 |
| `fix/mem-admit-cgroup-psi-b-20261222` | `449736a8cd2aeabe0eeb88a5629d6b57d283c679` | 0 |
| `fix/merge-bridge-batch-20261222-1348` | `f0bf229d3fbddc4bf0ba059288b6f8f93df84e9e` | 0 |
| `fix/merge-bridge-batch-20261222-1503` | `d2213836e622e6fc734128236a6d71ce49a08889` | 0 |
| `fix/merge-bridge-batch-20261222-1648` | `0294cdf1ff167f7a3a34d015ccab827ac0efe5cc` | 0 |
| `fix/merge-bridge-batch-20261222-1948` | `358e4f7937e6c7479b6f30b808e1e6ba461d8ba0` | 0 |
| `fix/merge-bridge-batch-20261223-0348` | `418f5b65e99593b75a05e752d165463eb88a9ed7` | 0 |
| `fix/merge-bridge-batch-20261223-0548` | `b8c7d011f1835a916d0c04cb28c3c456a1ce99e8` | 0 |
| `fix/merge-bridge-batch-20261223-0633` | `d8bae8d26546fe53a5fedae41e4f0a721c48da0f` | 0 |
| `fix/merge-bridge-batch-ep-20261221` | `b029b680ab5369dd4879c0ec3f1d19d4144a0b65` | 0 |
| `fix/merge-bridge-batch-ez-20261221` | `d9c1f0bc63b4d4605e413b6bd41f3cdba11cc817` | 0 |
| `fix/merge-bridge-batch-r17-20261224` | `55d237c8754d5ab7c58732aa56003935bfe7333c` | 0 |
| `fix/merge-bridge-batch-r18-20261224` | `790e47f1de2d009f11208ea2b1671dd56984615b` | 0 |
| `fix/merge-bridge-batch-r19-20261224` | `3a04d9adc3cda2f30892a58a87bb61afcec71180` | 0 |
| `fix/merge-bridge-conflict-0933-20261223` | `4bfd38679382410fbf41a620e327ec831c2db6ae` | 0 |
| `fix/merge-bridge-next-0648-20261223` | `b30a096e78295dfa1208caa0b090438dedebb6a2` | 0 |
| `fix/merge-bridge-next-0848-20261223` | `3898d918b09f40e6449d6d3d3bc47fe3e3e10751` | 0 |
| `fix/merge-bridge-next-1103-20261223` | `0a6e950085e6179bd40e1ec0d1c34f8c6a2ad5e5` | 0 |
| `fix/merge-bridge-next-1133-20261223` | `75851e64d0c2c4c0a8015aa98f4d10b7d0659c1d` | 0 |
| `fix/merge-bridge-next-1233-20261223` | `677607999ba9130792fc7149fdfe945034c08ba0` | 0 |
| `fix/merge-delete-branch-checkpoint-20261222` | `20085f2a346ff8dccd32865ece82ee588fc16eb5` | 0 |
| `fix/merge-delete-branch-next-20261222` | `5d3adef598b6cfc4981a9545764bb4b73b95ec63` | 0 |
| `fix/merge-fd-r3-20261223` | `9c1b83070bfe9977311c0654a145d75308c700fa` | 0 |
| `fix/migration-exhausted-terminal-20261222` | `1be08e26d9d491559488e74425452c61e522c5d4` | 0 |
| `fix/next-train-merge-7773-beta-20261222` | `ca060e45c7b4c9dfe5d44d9a4402fdc59f8bad28` | 0 |
| `fix/okx-spawn-rootfix-20261221` | `2b6356a7806bfbb5f4c8485584a349d544561a81` | 0 |
| `fix/pipeline-tables-owner-20261222` | `ea0321c41ea931bc4ce722dee9f1ee43cb1d999f` | 0 |
| `fix/pipeline-tables-owner-b-20261222` | `1db40fb33f6e42aa149efd2903f658b7968851d5` | 0 |
| `fix/queue-bindings-prod-rows-20261222` | `febb697fab28f527cee82ed3109e2997e1b40543` | 0 |
| `fix/reconciler-owner-wiring2-20261221` | `25067a60c960e3f74fbde3c1eadc9ae9cfd61052` | 0 |
| `fix/relay-supply-r6-20261223` | `3989951d7283b93d028359391a34ce19fc3e58fe` | 0 |
| `fix/relay-thin-next-1018-20261223` | `fffb5dd4441e6997fcb65062e4c40a7d96134c9b` | 0 |
| `fix/relay-thin-r2-1218-20261223` | `2a2a5525da9c166af1f1adc5b616f7e7e37cd288` | 0 |
| `fix/resource-profiles-record-20261221` | `f3d96344f2c4161f9efa5454f066d4bbc948657c` | 0 |
| `fix/retention-apply-prod-20261223` | `42a5ee71fd404d05b476c3f7b9bbd3d7f5784b36` | 0 |
| `fix/session-git-fix-r2-1233-20261223` | `a826de181d49617d0a29dfc63b640b44b28fa5c0` | 0 |
| `fix/spawn-checkout-candidate-failover-r2-20261224` | `cbbfe3b304b9312aa3db409597c619933924a39f` | 0 |
| `fix/spawn-count-r2-1148-20261223` | `f64e30d3a7d6ed022379da47b7733519461b6f89` | 0 |
| `fix/spawn-rootfix-deploy-precheck-20261221` | `226ba83a5dfa1cddb96e376b943f11636f51287c` | 0 |
| `fix/stale-lane-snapshot-cleanup-20261222` | `545e249c89032d0bf18fda61696ceec853fc18f9` | 0 |
| `fix/storage-snapshot-zstd-r5-20261224` | `0b81861bf8ee792a9923998ef457a57277ddb67f` | 0 |
| `fix/task-tracking-s0-20261222` | `07a49b8ef5f45a904e2cf092825cac9bfb96176b` | 0 |
| `fix/task-tracking-s0-rates-r2-20261223` | `ed5fcde6939d767c85d32ef13a331be774f35346` | 0 |
| `fix/task-tracking-s1-shadow-diff-r2-0803-20261223` | `af64008fe8f37ae4bf8e33607a6fa714e793b7f2` | 0 |
| `fix/task-tracking-s1-shadow-diff-r3-20261223` | `5fd5d2ae125f763c5b4ad43ebb6aaf2e12d62974` | 0 |
| `fix/tempkey-conflict-1133-20261223` | `c7f8a220be3cbe517c50111ae214ef35c4870043` | 0 |
| `fix/tool-result-truncate-dedup-r2-20261223` | `5a71953592382a4590ef1b669b065c29253abf4e` | 0 |
| `fix/trunk-docs-channel-20261222` | `7e09f657d65719663fcab20f84b8be018d57afaf` | 0 |
| `fix/trunk-gate-rebase-20261222` | `9cec3ed0c16409d13310b0349fdfdc241c5ec054` | 0 |
| `fix/trunk-queue-gate-20261222` | `e40d37331836eadcf15054ae868240d1b621e9ff` | 0 |
| `fix/trunk-queue-gate2-20261222` | `aaac21eff47bcd21c8ddfc17b666feca6cbd58b9` | 0 |
| `fix/tunnel-sync-incremental-r2-20261223` | `6e5a7cba78eb3351db8b399ac2b89f288c1f1ec4` | 0 |
| `fix/tunnel-tool-truncate-r2-20261223` | `24ea003226b05cc6ae1abb73252cad76e596a288` | 0 |
| `fix/unicom-backend-align-20261222` | `e5a1c65bd1d3d1e5e045992394e50f1d477a55c3` | 0 |
| `fix/wsync-four-repo-checkout-20261223` | `0f7bf14bf80a5920ecf83d0ec44e7938c227e666` | 0 |
