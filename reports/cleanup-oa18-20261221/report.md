# CLEANUP-OA18 分支清理报告

- lane: `fix/cleanup-oa18-20261221`
- marker: `CLEANUP-OA18-DONE`
- repo: `one-agent`（remote `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`）
- 隔离目录: `/work/one-agent-cleanup-oa18-20261221`（唯一后缀 `cleanup-oa18-20261221`，未使用共享 checkout）
- 会话 / tmp: `/work/one-agent-cleanup-oa18-20261221/session`、`/work/one-agent-cleanup-oa18-20261221/tmp`
- 判定方式: `git ls-remote --heads` 全量快照 + `git merge-base --is-ancestor <branch> main|beta` 祖先分类

## Gate0

- 工作区：`/work` 存在；`/work/one-agent` 为 git 仓（`git rev-parse --is-inside-work-tree` -> `true`）。正面核对目标仓 checkout 存在，未仅凭 12 位 hex 判断沙箱。
- host 证据：workspace_info `control_host=hcss-ecs-47d5`，`remote_root=/work/one-agent`，`remote_cwd=/work/one-agent`；当前执行容器 hostname `a1140a648525`（非控制面）。按 Gate0 不在控制面 `hcss-ecs-47d5` 上写、且 `/work` 存在，进入执行流程。
- 磁盘：`df -h /work` -> 可用 107G（>= 20G，PASS）。
- clone：将租约已 provision 的 `/work/one-agent` 复制到隔离目录 `/work/one-agent-cleanup-oa18-20261221`，再在隔离目录内 fetch。已核对：
  - `git config --get credential.helper` -> `!cred-git-helper`
  - `git config --get-regexp 'url\..*\.insteadof'` -> 含 `https://github.com/` 与 `git@github.com:` 到 broker 的 rewrite
  - 未匿名克隆私仓，未直连 github 认证重试；remote 显示为 broker URL。

## ls-remote 全清单

- 清理前：`git ls-remote --heads origin` -> `PRE_RC=0`，22 个 head（快照 `session/pre-ls-remote.txt`）。
- 删除尝试后：同一命令 -> `POST_RC=0`，22 个 head（快照 `session/post-ls-remote.txt`），与清理前 `NO_DIFF`。
- 保护 ref 仍在（清理后原文）：
  - `5a57160c117d352504a596bf2cc7c61a63226c01	refs/heads/beta`
  - `3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main`

清理前全清单（`tip ref`，共 22）：

```
5a57160c117d352504a596bf2cc7c61a63226c01 refs/heads/beta
5c891de9b4268f30a3d1e68982a09617234ec662 refs/heads/fix/merge-oa-batch-cd-20261221
3de981ec3f4128922a264d30e99d402aefa0914f refs/heads/fix/merge-oa-batch-ce-20261221
d313f952fdf0e0cb3ee9039526fb7ceb4ff1c3f6 refs/heads/fix/oa-beta-verify14-20261221
cf617e6cc337c29667fbe9765fdd3d1c49da5e9c refs/heads/fix/oa-beta-verify15-20261221
dc27438880d891551f5bb8eb83a04adec2116e44 refs/heads/fix/oa-beta-verify21-20261221
c9a534783d98231ba550db77d62b1afc752e429c refs/heads/fix/oa-beta-verify22-20261221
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
branch                                             tip                                      main  beta  aheadM aheadB decision
investigate/one-agent-beta-ready-20261215          2c4f93869f1de0a08b63202a2c8cdea9b6444026 no    YES   727    0      DELETE-candidate
investigate/one-agent-beta-ready-22a7974-20261215  2e71e54bf07db9c0c929e24f3c4f6c200316cd75 no    YES   732    0      DELETE-candidate
report/oa-beta-ready-20261214                      fa511754e76ddbf9996704cda98ad6036c37c96f no    YES   694    0      DELETE-candidate
fix/merge-oa-batch-cd-20261221                     5c891de9b4268f30a3d1e68982a09617234ec662 no    no    981    1      KEEP-unknown
fix/merge-oa-batch-ce-20261221                     3de981ec3f4128922a264d30e99d402aefa0914f no    no    1      1      KEEP-unknown
fix/oa-beta-verify14-20261221                      d313f952fdf0e0cb3ee9039526fb7ceb4ff1c3f6 no    no    963    1      KEEP-unknown
fix/oa-beta-verify15-20261221                      cf617e6cc337c29667fbe9765fdd3d1c49da5e9c no    no    969    1      KEEP-unknown
fix/oa-beta-verify21-20261221                      dc27438880d891551f5bb8eb83a04adec2116e44 no    no    988    1      KEEP-unknown
fix/oa-beta-verify22-20261221                      c9a534783d98231ba550db77d62b1afc752e429c no    no    981    1      KEEP-unknown
fix/one-agent-assets-stale-cleanup-20261219        885c3725015092be50b4311266fecea55c87e947 no    no    695    2      KEEP-unknown
fix/one-agent-bundle-backfill-20261215             798d61653b1e7425e3d00383aab818b3fdae36a1 no    no    733    2      KEEP-unknown
fix/one-agent-bundle-stale-audit-20261218          2bc22a5c4556e879b4cd10869033c293d7186cff no    no    695    2      KEEP-unknown
fix/one-agent-eval-nowrite-20261215                26d103981c6205909c98196b231271a2656e9979 no    no    739    8      KEEP-unknown
fix/one-agent-integration-20261215                 08b57acc83ead8d253e7a88e99f206cad9318ce4 no    no    735    4      KEEP-unknown
fix/one-agent-integration2-20261215                06e08ae80188ecf5fa4b7aaae93940ed9c9979d1 no    no    738    7      KEEP-unknown
fix/one-agent-integration3-20261215                f08231ff7fc70b3e1da3c4cea426e9665d1b657f no    no    740    9      KEEP-unknown
fix/one-agent-narrow-20261215                      cda0c4e8f510d4dd3352b48690fcf1003d1aad34 no    no    732    1      KEEP-unknown
fix/one-agent-pi-ai-browser-20261215               892878b700e3cc96864a000ae3e2880d20ea9664 no    no    732    1      KEEP-unknown
fix/one-agent-stale-bundle-cleanup-20261215        c56592c3f5201390f62651828de537b2608e5559 no    no    736    5      KEEP-unknown
fix/one-agent-wave3-entry-20261215                 f5684726bbeb124e4d54acf8c91f720ab8b7d68e no    no    732    1      KEEP-unknown
beta                                               5a57160c117d352504a596bf2cc7c61a63226c01 no    YES   987    0      PROTECT(base)
main                                               3a8c24422b27be5cdafda9020de4a05da7d85845 YES   YES   0      0      PROTECT(base)
```

- main 祖先（除 main 自身）：0 支。
- beta 祖先（除 beta 自身）：3 支 -> 删除候选。
- 非 main/beta 祖先：19 支 -> 全部保留（UNKNOWN / 在飞），不盲删。
- main/beta：保护，永不删。
- 在飞：`fix/oa-beta-verify14/15/21/22-20261221`、`fix/merge-oa-batch-cd/ce-20261221` 等非祖先支（多数各领先 beta 1 个 commit），全部保留。
- 供 PR：`git ls-remote origin 'refs/pull/*/head' 'refs/pull/*/merge'` -> `PR_RC=0`，18 条 `/head`、0 条 `/merge`；逐条比对无任何远端分支 tip 命中 PR head。无供 PR 分支。
- 无 `backup*` / `live*` 命名分支；保护策略按 main/beta/backup/live/in-flight/PR/protected 执行。

## 删除动作

删除前实时快照：`git ls-remote --heads origin` -> `PRE_RC=0`，22 head；3 个候选均为 beta 祖先（`merge-base --is-ancestor` rc=0）。

1. `git push origin --delete investigate/one-agent-beta-ready-20261215`
   - `DELETE_RC=1`
   - 原文：
     ```
     error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
     send-pack: unexpected disconnect while reading sideband packet
     fatal: the remote end hung up unexpectedly
     Everything up-to-date
     ```
2. `git push origin --delete investigate/one-agent-beta-ready-22a7974-20261215`
   - `DELETE_RC=1`
   - 原文：同上（HTTP 403 / sideband disconnect / remote end hung up）。
3. `git push origin --delete report/oa-beta-ready-20261214`
   - `DELETE_RC=1`
   - 原文：同上（HTTP 403 / sideband disconnect / remote end hung up）。

## 403 列清单（复核后仍存在）

格式：`branch tip attempts rc`

```
investigate/one-agent-beta-ready-20261215         2c4f93869f1de0a08b63202a2c8cdea9b6444026 1 rc=1
investigate/one-agent-beta-ready-22a7974-20261215 2e71e54bf07db9c0c929e24f3c4f6c200316cd75 1 rc=1
report/oa-beta-ready-20261214                      fa511754e76ddbf9996704cda98ad6036c37c96f 1 rc=1
```

- 403 为 broker/远端拒绝删除（HTTP 403），非本地权限错误；未 force push，未触碰 main/beta。
- 清理后复核：`git ls-remote --heads origin` -> `POST_RC=0`，22 head，与删除前无差异；main/beta tip 未变。
- 与 OA17 报告一致：这 3 支上一轮各重试 3 次仍 403，本轮复测仍 403，未继续无意义重试。

## 新问题

- `BROKER-DELETE-403`（延续 OA17，未解决）：3 个已确认 beta 祖先分支删除被 broker HTTP 403 拒绝。建议 broker/远端权限恢复后重试；禁止 force push main/beta。
- lane_notify：`kind=blocked`，seq=1（`cleanup-oa18-20261221`）。

## 冒烟

- 模块：本任务为纯报告/分支清理，未改动任何源码模块；无模块冒烟可跑（仅 unit/build 不算，故不冒充）。
- 已真实执行的 CLI 冒烟（确切命令 + 结果原文脱敏）：
  - `git ls-remote --heads origin` -> `PRE_RC=0`（22 head）
  - `git push origin --delete <3 支>` -> `DELETE_RC=1`（HTTP 403 原文见上）
  - `git ls-remote --heads origin` -> `POST_RC=0`（22 head，`NO_DIFF`）
  - `git ls-remote origin 'refs/pull/*/head' 'refs/pull/*/merge'` -> `PR_RC=0`（18 head，0 merge）
- 说明：纯报告任务，无源码冒烟。

## 结算

- 已删：0 支（本轮候选均被 broker 403 拒绝）。
- 403 未删：3 支（已列清单，lane_notify blocked）。
- 保留：main、beta、19 支非祖先（在飞/UNKNOWN）、无供 PR 支。
- 本分支：`fix/cleanup-oa18-20261221`，基于 beta `5a57160`，报告提交并推送；待合 beta（本 lane 不直推 main）。
- 推送后自核：`git ls-remote --heads origin refs/heads/fix/cleanup-oa18-20261221` 头与本地 HEAD 一致，且该头 `reports/cleanup-oa18-20261221/report.md` 含 marker `CLEANUP-OA18-DONE`。

## done marker

CLEANUP-OA18-DONE
