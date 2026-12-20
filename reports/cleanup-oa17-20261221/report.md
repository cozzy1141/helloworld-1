# CLEANUP-OA17 分支清理报告

- lane: `fix/cleanup-oa17-20261221`
- marker: `CLEANUP-OA17-DONE`
- repo: `one-agent`（remote `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`）
- 隔离目录: `/work/oa-cleanup17-0218`（唯一后缀 0218）
- 会话 / tmp: `/work/oa-cleanup17-0218/session`、`/work/oa-cleanup17-0218/tmp`
- 判定方式: `git ls-remote --heads` 全量快照 + `git merge-base --is-ancestor <branch> main|beta` 祖先分类

## Gate0

- 工作区：`/work/one-agent` 为 git 仓（`git rev-parse --is-inside-work-tree` -> `true`），执行工作区 `/work` 存在。
- host 证据：workspace_info `control_host=hcss-ecs-47d5`，`remote_root=/work/one-agent`；当前执行容器 hostname `fcfbb337914d`（非控制面）。按 Gate0 不在控制面 `hcss-ecs-47d5` 上写、且 `/work` 存在，进入执行流程。
- 磁盘：`df -h /work` -> 可用 107G（>= 20G，PASS）。
- clone：走 broker `insteadOf`（`https://github.com/` -> `https://code.stickland.top/v1/cred/v1/git/git/github/`），使用带凭据的 broker URL，未匿名直连 github.com。
  - 命令：`git clone --bare https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git repo.git` -> `CLONE_RC=0`

## ls-remote 全清单

- 清理前：`git ls-remote --heads origin` -> `PRE_RC=0`，19 个 head（快照 `session/pre-ls-remote.txt`）。
- 清理后：同一命令 -> `POST_RC=0`，18 个 head（快照 `session/post-ls-remote.txt`）。
- 保护 ref 仍在（清理后原文）：
  - `a33a38c47af332f01327d6342aa203517a469617	refs/heads/beta`
  - `3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main`

清理前全清单（`tip ref`，共 19）：

```
a33a38c47af332f01327d6342aa203517a469617 refs/heads/beta
d313f952fdf0e0cb3ee9039526fb7ceb4ff1c3f6 refs/heads/fix/oa-beta-verify14-20261221
cf617e6cc337c29667fbe9765fdd3d1c49da5e9c refs/heads/fix/oa-beta-verify15-20261221
ca177243af544a9bc402a46c3a6fb69413836dce refs/heads/fix/oa-modelsdev-refresh-20261220
885c3725015092be50b4311266fecea55c87e947 refs/heads/fix/one-agent-assets-stale-cleanup-20261219
798d61653b1e7425e3d00383aab818b3fdae36a1 refs/heads/fix/one-agent-bundle-backfill-20261215
2bc22a5c4556e879b4cd10869033c293d7186cff refs/heads/fix/one-agent-bundle-stale-audit-20261218
26d103981c6205909c98196b231271a2656e9979 refs/heads/fix/one-agent-eval-nowrite-20261215
08b57acc83ead8d253e7a88e99f206cad9318ce4 refs/heads/fix/one-agent-integration-20261215
06e08ae80188ecf5fa4b7aaae93940ed9c9979d1 refs/heads/fix/one-agent-integration2-20261215
f08231ff7fc70b3e1da3c4cea426e9665d1b657f refs/heads/fix/one-agent-integration3-20261215
cda0c4e8f510d4dd3352b48690fcf1003d1aad34 refs/heads/fix/one-agent-narrow-20261215
892878b700e3cc96864a000ae3e2880d20ea9664 refs/heads/fix/one-agent-pi-ai-browser-20261215
c56592c3f5201390f62651828de537b2608e5559 refs/heads/fix/one-agent-stale-bundle-cleanup-20261215
f5684726bbeb124e4d54acf8c91f720ab8b7d68e refs/heads/fix/one-agent-wave3-entry-20261215
2c4f93869f1de0a08b63202a2c8cdea9b6444026 refs/heads/investigate/one-agent-beta-ready-20261215
2e71e54bf07db9c0c929e24f3c4f6c200316cd75 refs/heads/investigate/one-agent-beta-ready-22a7974-20261215
3a8c24422b27be5cdafda9020de4a05da7d85845 refs/heads/main
fa511754e76ddbf9996704cda98ad6036c37c96f refs/heads/report/oa-beta-ready-20261214
```

## 逐支祖先判定

规则：`git merge-base --is-ancestor <branch-tip> main` 与 `... beta`；只有 main/beta 的祖先才可删，main/beta/在飞/供 PR 永不删。

```
branch                                             tip                                       main_ancestor  beta_ancestor  ahead_main  ahead_beta  decision
beta                                               a33a38c47af332f01327d6342aa203517a469617  no             YES            208         0           PROTECT(base)
fix/oa-beta-verify14-20261221                      d313f952fdf0e0cb3ee9039526fb7ceb4ff1c3f6  no             no             195         1           KEEP(unknown/in-flight)
fix/oa-beta-verify15-20261221                      cf617e6cc337c29667fbe9765fdd3d1c49da5e9c  no             no             201         1           KEEP(unknown/in-flight)
fix/oa-modelsdev-refresh-20261220                  ca177243af544a9bc402a46c3a6fb69413836dce  no             YES            166         0           DELETE-candidate
fix/one-agent-assets-stale-cleanup-20261219        885c3725015092be50b4311266fecea55c87e947  no             no             2           2           KEEP(unknown/in-flight)
fix/one-agent-bundle-backfill-20261215             798d61653b1e7425e3d00383aab818b3fdae36a1  no             no             2           2           KEEP(unknown/in-flight)
fix/one-agent-bundle-stale-audit-20261218          2bc22a5c4556e879b4cd10869033c293d7186cff  no             no             2           2           KEEP(unknown/in-flight)
fix/one-agent-eval-nowrite-20261215                26d103981c6205909c98196b231271a2656e9979  no             no             8           8           KEEP(unknown/in-flight)
fix/one-agent-integration-20261215                 08b57acc83ead8d253e7a88e99f206cad9318ce4  no             no             4           4           KEEP(unknown/in-flight)
fix/one-agent-integration2-20261215                06e08ae80188ecf5fa4b7aaae93940ed9c9979d1  no             no             7           7           KEEP(unknown/in-flight)
fix/one-agent-integration3-20261215                f08231ff7fc70b3e1da3c4cea426e9665d1b657f  no             no             9           9           KEEP(unknown/in-flight)
fix/one-agent-narrow-20261215                      cda0c4e8f510d4dd3352b48690fcf1003d1aad34  no             no             1           1           KEEP(unknown/in-flight)
fix/one-agent-pi-ai-browser-20261215               892878b700e3cc96864a000ae3e2880d20ea9664  no             no             1           1           KEEP(unknown/in-flight)
fix/one-agent-stale-bundle-cleanup-20261215        c56592c3f5201390f62651828de537b2608e5559  no             no             5           5           KEEP(unknown/in-flight)
fix/one-agent-wave3-entry-20261215                 f5684726bbeb124e4d54acf8c91f720ab8b7d68e  no             no             1           1           KEEP(unknown/in-flight)
investigate/one-agent-beta-ready-20261215          2c4f93869f1de0a08b63202a2c8cdea9b6444026  no             YES            1           0           DELETE-candidate
investigate/one-agent-beta-ready-22a7974-20261215  2e71e54bf07db9c0c929e24f3c4f6c200316cd75  no             YES            1           0           DELETE-candidate
main                                               3a8c24422b27be5cdafda9020de4a05da7d85845  YES            YES            0           0           PROTECT(base)
report/oa-beta-ready-20261214                      fa511754e76ddbf9996704cda98ad6036c37c96f  no             YES            1           0           DELETE-candidate
```

- main 祖先（除 main 自身）：0 支。
- beta 祖先（除 beta 自身）：4 支 -> 删除候选。
- 非 main/beta 祖先：14 支 -> 全部保留（UNKNOWN / 在飞），不盲删。
- main/beta：保护，永不删。
- 在飞：`fix/oa-beta-verify14-20261221`、`fix/oa-beta-verify15-20261221`（各领先 beta 1 个 commit，tip 为 2026-12-20 16:49 / 17:54 UTC）等非祖先支，全部保留。
- 供 PR：`git ls-remote origin 'refs/pull/*/head' 'refs/pull/*/merge'` -> `RC=0`，仅 18 条 `/head`、0 条 `/merge`；无任何远端分支 tip 命中 PR head（逐条比对为空）。无供 PR 分支。
- 无 `backup*` / `live*` 命名分支；保护策略仍按 main/beta/backup/live/in-flight/PR/protected 执行。

## 删除动作

删除前实时快照：`git ls-remote --heads origin` -> `PRE_RC=0`，19 head；4 个候选均为 beta 祖先（上表 `merge-base --is-ancestor` rc=0）。

1. `git push origin --delete fix/oa-modelsdev-refresh-20261220`
   - `DELETE_RC=0`
   - 原文：
     ```
     To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git
      - [deleted]         fix/oa-modelsdev-refresh-20261220
     ```
   - 复核：清理后 ls-remote 中该 ref 已消失。

2. `git push origin --delete investigate/one-agent-beta-ready-20261215`
   - `DELETE_RC=1`（重试 2 次仍失败，共 3 次尝试）
   - 原文：
     ```
     error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
     send-pack: unexpected disconnect while reading sideband packet
     fatal: the remote end hung up unexpectedly
     Everything up-to-date
     ```

3. `git push origin --delete investigate/one-agent-beta-ready-22a7974-20261215`
   - `DELETE_RC=1`（重试 2 次仍失败，共 3 次尝试）
   - 原文：
     ```
     error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
     send-pack: unexpected disconnect while reading sideband packet
     fatal: the remote end hung up unexpectedly
     Everything up-to-date
     ```

4. `git push origin --delete report/oa-beta-ready-20261214`
   - `DELETE_RC=1`（重试 2 次仍失败，共 3 次尝试）
   - 原文：
     ```
     error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
     send-pack: unexpected disconnect while reading sideband packet
     fatal: the remote end hung up unexpectedly
     Everything up-to-date
     ```

## 403 列清单（复核后仍存在）

格式：`branch tip attempts rc`

```
investigate/one-agent-beta-ready-20261215         2c4f93869f1de0a08b63202a2c8cdea9b6444026 3 rc=1
investigate/one-agent-beta-ready-22a7974-20261215 2e71e54bf07db9c0c929e24f3c4f6c200316cd75 3 rc=1
report/oa-beta-ready-20261214                      fa511754e76ddbf9996704cda98ad6036c37c96f 3 rc=1
```

- 403 原因为 broker/远端拒绝删除（HTTP 403），非本地权限错误；未使用 force push，未触碰 main/beta。
- 清理后复核：`git ls-remote --heads origin` -> `POST_RC=0`，18 head；上述 3 支仍在，`fix/oa-modelsdev-refresh-20261220` 已消失；main/beta tip 未变。

## 新问题

- `BROKER-DELETE-403`: 3 个已确认 beta 祖先分支（`investigate/one-agent-beta-ready-20261215`、`investigate/one-agent-beta-ready-22a7974-20261215`、`report/oa-beta-ready-20261214`）删除被 broker HTTP 403 拒绝，各重试 3 次仍失败；建议 broker 恢复后重试，禁止 force push main/beta。
- lane_notify：`kind=blocked`，seq=1。

## 冒烟

- 模块：本任务为纯报告/分支清理，未改动任何源码模块；无 unit 可跑（仅 unit 不算，故不冒充）。
- 命令与结果原文：
  - `git push origin fix/cleanup-oa17-20261221` -> `PUSH_RC=0`
  - `git ls-remote --heads origin refs/heads/fix/cleanup-oa17-20261221` -> `LS_REMOTE_SELF_RC=0`（输出见结算节）
  - `git push origin --delete fix/oa-modelsdev-refresh-20261220` -> `DELETE_RC=0`
  - `git push origin --delete <3 支>` -> `DELETE_RC=1`（HTTP 403，见上）
  - `git ls-remote --heads origin` -> `POST_RC=0`（18 head）
- 说明：纯报告任务；上述 CLI 冒烟即真实执行结果。

## 结算

- 已删：1 支（`fix/oa-modelsdev-refresh-20261220`，beta 祖先，rc=0）。
- 403 未删：3 支（已列清单，lane_notify blocked）。
- 保留：main、beta、14 支非祖先（在飞/UNKNOWN）、无供 PR 支。
- 本分支：`fix/cleanup-oa17-20261221`，基于 beta `a33a38c`，报告已提交并推送；待合 beta（本 lane 不直推 main）。

## done marker

CLEANUP-OA17-DONE
