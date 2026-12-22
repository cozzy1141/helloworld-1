# CLEANUP-OA19 分支清理报告

- lane: `fix/cleanup-oa19-20261221`
- marker: `CLEANUP-OA19-DONE`
- repo: `one-agent`（remote 经 broker rewrite：`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`）
- 隔离 worktree: `/tmp/lane-cleanup-oa19-20261221/wt`（唯一后缀 `cleanup-oa19-20261221`）
- 会话目录: `/tmp/lane-cleanup-oa19-20261221/session`
- 判定方式: `git ls-remote --heads` 快照 + `git merge-base --is-ancestor <branch-tip> main|beta` 祖先分类

## Gate0

- 工作区：`/work` 存在，目标仓 checkout `/work/one-agent` 存在（`git rev-parse --is-inside-work-tree` -> `true`）；未仅凭 12 位 hex hostname 判断沙箱。
- hostname：`9efa393d72f7`（12 位 hex，仅记录，不作沙箱证据）。
- 磁盘：`df -h /work` -> `overlay 108G ... Avail 107G Use% 2%`（>= 20G，PASS）。
- 凭据与 rewrite：
  - `git config --get credential.helper` -> `!cred-git-helper`
  - `git config --get-regexp 'url\..*\.insteadof'` -> 含 `https://github.com/`、`git@github.com:` 到 broker 的 rewrite
- 未匿名克隆私仓；隔离 worktree 由已 provision 的 `/work/one-agent` 创建。

## ls-remote 全清单（清理前）

`git ls-remote --heads origin` -> `PRE_RC=0`，27 个 head（快照 `session/pre-ls-remote.txt`）：

```
9805abe29ee16422041de06068a23cda15596217	refs/heads/beta
5c891de9b4268f30a3d1e68982a09617234ec662	refs/heads/fix/merge-oa-batch-cd-20261221
3de981ec3f4128922a264d30e99d402aefa0914f	refs/heads/fix/merge-oa-batch-ce-20261221
9805abe29ee16422041de06068a23cda15596217	refs/heads/fix/merge-oa-batch-cf-20261221
d313f952fdf0e0cb3ee9039526fb7ceb4ff1c3f6	refs/heads/fix/oa-beta-verify14-20261221
cf617e6cc337c29667fbe9765fdd3d1c49da5e9c	refs/heads/fix/oa-beta-verify15-20261221
672c102503bc545ff8571ef6e45be34a438459d1	refs/heads/fix/oa-beta-verify22-20261221
a475c08a5a1f47e4629fd1f95ea4f2b49198c2a0	refs/heads/fix/oa-beta-verify23-20261221
892d14160408d7d94b8cf1eca8fc12f2d2c0aa76	refs/heads/fix/oa-beta-verify24-20261221
448c8e9c5067c1cba0c4e20fdb747e92ba70bc38	refs/heads/fix/oa-beta-verify25-20261221
2a37313f8134b4e08c40f1be71ea29f01dc3ae32	refs/heads/fix/oa-beta-verify26-20261221
7f75ac8a35acc9c79455ac59b262b9fba3bf0416	refs/heads/fix/oa-modelsdev-verify-20261221
885c3725015092be50b4311266fecea55c87e947	refs/heads/fix/one-agent-assets-stale-cleanup-20261219
798d61653b1e7425e3d00383aab818b3fdae36a1	refs/heads/fix/one-agent-bundle-backfill-20261215
2bc22a5c4556e879b4cd10869033c293d7186cff	refs/heads/fix/one-agent-bundle-stale-audit-20261218
26d103981c6205909c98196b231271a2656e9979	refs/heads/fix/one-agent-eval-nowrite-20261215
08b57acc83ead8d253e7a88e99f206cad9318ce4	refs/heads/fix/one-agent-integration-20261215
06e08ae80188ecf5fa4b7aaae93940ed9c9979d1	refs/heads/fix/one-agent-integration2-20261215
f08231ff7fc70b3e1da3c4cea426e9665d1b657f	refs/heads/fix/one-agent-integration3-20261215
cda0c4e8f510d4dd3352b48690fcf1003d1aad34	refs/heads/fix/one-agent-narrow-20261215
892878b700e3cc96864a000ae3e2880d20ea9664	refs/heads/fix/one-agent-pi-ai-browser-20261215
c56592c3f5201390f62651828de537b2608e5559	refs/heads/fix/one-agent-stale-bundle-cleanup-20261215
f5684726bbeb124e4d54acf8c91f720ab8b7d68e	refs/heads/fix/one-agent-wave3-entry-20261215
2c4f93869f1de0a08b63202a2c8cdea9b6444026	refs/heads/investigate/one-agent-beta-ready-20261215
2e71e54bf07db9c0c929e24f3c4f6c200316cd75	refs/heads/investigate/one-agent-beta-ready-22a7974-20261215
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
fa511754e76ddbf9996704cda98ad6036c37c96f	refs/heads/report/oa-beta-ready-20261214
```

## 祖先判定

规则：只有 `main` 或 `beta` 的祖先才可删；`main`/`beta`/`live`/在飞/供 PR 永不删；独有不明不删并列入 UNKNOWN。

```
| branch | tip | main | beta | aheadM | behindM | aheadB | decision |
|---|---|---|---|---|---|---|---|
| beta | 9805abe | no | YES | 223 | 0 | 0 | PROTECT-base |
| fix/merge-oa-batch-cd-20261221 | 5c891de | no | no | 213 | 0 | 1 | KEEP-UNKNOWN |
| fix/merge-oa-batch-ce-20261221 | 3de981e | no | no | 1 | 0 | 1 | KEEP-UNKNOWN |
| fix/merge-oa-batch-cf-20261221 | 9805abe | no | YES | 223 | 0 | 0 | KEEP-inflight(merge-batch) |
| fix/oa-beta-verify14-20261221 | d313f95 | no | no | 195 | 0 | 1 | KEEP-UNKNOWN |
| fix/oa-beta-verify15-20261221 | cf617e6 | no | no | 201 | 0 | 1 | KEEP-UNKNOWN |
| fix/oa-beta-verify22-20261221 | 672c102 | no | no | 214 | 0 | 2 | KEEP-UNKNOWN |
| fix/oa-beta-verify23-20261221 | a475c08 | no | no | 1 | 0 | 1 | KEEP-UNKNOWN |
| fix/oa-beta-verify24-20261221 | 892d141 | no | no | 1 | 0 | 1 | KEEP-UNKNOWN |
| fix/oa-beta-verify25-20261221 | 448c8e9 | no | no | 225 | 0 | 2 | KEEP-UNKNOWN |
| fix/oa-beta-verify26-20261221 | 2a37313 | no | no | 224 | 0 | 1 | KEEP-UNKNOWN |
| fix/oa-modelsdev-verify-20261221 | 7f75ac8 | no | no | 1 | 0 | 1 | KEEP-UNKNOWN |
| fix/one-agent-assets-stale-cleanup-20261219 | 885c372 | no | no | 2 | 76 | 2 | KEEP-UNKNOWN |
| fix/one-agent-bundle-backfill-20261215 | 798d616 | no | no | 2 | 38 | 2 | KEEP-UNKNOWN |
| fix/one-agent-bundle-stale-audit-20261218 | 2bc22a5 | no | no | 2 | 76 | 2 | KEEP-UNKNOWN |
| fix/one-agent-eval-nowrite-20261215 | 26d1039 | no | no | 8 | 38 | 8 | KEEP-UNKNOWN |
| fix/one-agent-integration-20261215 | 08b57ac | no | no | 4 | 38 | 4 | KEEP-UNKNOWN |
| fix/one-agent-integration2-20261215 | 06e08ae | no | no | 7 | 38 | 7 | KEEP-UNKNOWN |
| fix/one-agent-integration3-20261215 | f08231f | no | no | 9 | 38 | 9 | KEEP-UNKNOWN |
| fix/one-agent-narrow-20261215 | cda0c4e | no | no | 1 | 38 | 1 | KEEP-UNKNOWN |
| fix/one-agent-pi-ai-browser-20261215 | 892878b | no | no | 1 | 38 | 1 | KEEP-UNKNOWN |
| fix/one-agent-stale-bundle-cleanup-20261215 | c56592c | no | no | 5 | 38 | 5 | KEEP-UNKNOWN |
| fix/one-agent-wave3-entry-20261215 | f568472 | no | no | 1 | 38 | 1 | KEEP-UNKNOWN |
| investigate/one-agent-beta-ready-20261215 | 2c4f938 | no | YES | 1 | 43 | 0 | MERGED-DELETE-403 |
| investigate/one-agent-beta-ready-22a7974-20261215 | 2e71e54 | no | YES | 1 | 38 | 0 | MERGED-DELETE-403 |
| main | 3a8c244 | YES | YES | 0 | 0 | 0 | PROTECT-base |
| report/oa-beta-ready-20261214 | fa51175 | no | YES | 1 | 76 | 0 | MERGED-DELETE-403 |
```

- main 祖先（除 main 自身）：0 支。
- beta 祖先（除 beta 自身）：4 支。
  - 3 支为明确已合候选：`investigate/one-agent-beta-ready-20261215`、`investigate/one-agent-beta-ready-22a7974-20261215`、`report/oa-beta-ready-20261214`。
  - `fix/merge-oa-batch-cf-20261221` tip 与 beta 相同（`9805abe`），无独有 commit；按在飞 merge-batch 分支保留，未删除。
- 非 main/beta 祖先：21 支，全部 KEEP-UNKNOWN（见下）。
- 保护 ref（清理后原文）：
  - `9805abe29ee16422041de06068a23cda15596217	refs/heads/beta`
  - `3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main`
- 无 `live` / `backup*` 命名分支。

### 供 PR 检查

- `git ls-remote origin 'refs/pull/*/head' 'refs/pull/*/merge'` -> `PR_RC=0`：18 条 `/head`，0 条 `/merge`（快照 `session/pr-refs.txt`）。
- 逐条比对：无任何远端分支 tip 命中 PR head。未发现供 PR 分支。

## 删除动作

删除前实时 `ls-remote` 与祖先复核均通过（3 支均为 beta 祖先）。逐个执行：

```
=== DELETE investigate/one-agent-beta-ready-20261215 tip=2c4f93869f1de0a08b63202a2c8cdea9b6444026 ===
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_RC=1
=== DELETE investigate/one-agent-beta-ready-22a7974-20261215 tip=2e71e54bf07db9c0c929e24f3c4f6c200316cd75 ===
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_RC=1
=== DELETE report/oa-beta-ready-20261214 tip=fa511754e76ddbf9996704cda98ad6036c37c96f ===
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DELETE_RC=1
```

3/3 删除被 broker 以 HTTP 403 拒绝；与 OA18 记录的 403 一致，非本 lane 新引入。未重试认证绕行。

## 复核（清理后原文）

`git ls-remote --heads origin` -> `POST_RC=0`，27 个 head（快照 `session/post-ls-remote2.txt`）：

```
9805abe29ee16422041de06068a23cda15596217	refs/heads/beta
5c891de9b4268f30a3d1e68982a09617234ec662	refs/heads/fix/merge-oa-batch-cd-20261221
3de981ec3f4128922a264d30e99d402aefa0914f	refs/heads/fix/merge-oa-batch-ce-20261221
9805abe29ee16422041de06068a23cda15596217	refs/heads/fix/merge-oa-batch-cf-20261221
d313f952fdf0e0cb3ee9039526fb7ceb4ff1c3f6	refs/heads/fix/oa-beta-verify14-20261221
cf617e6cc337c29667fbe9765fdd3d1c49da5e9c	refs/heads/fix/oa-beta-verify15-20261221
672c102503bc545ff8571ef6e45be34a438459d1	refs/heads/fix/oa-beta-verify22-20261221
a475c08a5a1f47e4629fd1f95ea4f2b49198c2a0	refs/heads/fix/oa-beta-verify23-20261221
892d14160408d7d94b8cf1eca8fc12f2d2c0aa76	refs/heads/fix/oa-beta-verify24-20261221
448c8e9c5067c1cba0c4e20fdb747e92ba70bc38	refs/heads/fix/oa-beta-verify25-20261221
2a37313f8134b4e08c40f1be71ea29f01dc3ae32	refs/heads/fix/oa-beta-verify26-20261221
7f75ac8a35acc9c79455ac59b262b9fba3bf0416	refs/heads/fix/oa-modelsdev-verify-20261221
885c3725015092be50b4311266fecea55c87e947	refs/heads/fix/one-agent-assets-stale-cleanup-20261219
798d61653b1e7425e3d00383aab818b3fdae36a1	refs/heads/fix/one-agent-bundle-backfill-20261215
2bc22a5c4556e879b4cd10869033c293d7186cff	refs/heads/fix/one-agent-bundle-stale-audit-20261218
26d103981c6205909c98196b231271a2656e9979	refs/heads/fix/one-agent-eval-nowrite-20261215
08b57acc83ead8d253e7a88e99f206cad9318ce4	refs/heads/fix/one-agent-integration-20261215
06e08ae80188ecf5fa4b7aaae93940ed9c9979d1	refs/heads/fix/one-agent-integration2-20261215
f08231ff7fc70b3e1da3c4cea426e9665d1b657f	refs/heads/fix/one-agent-integration3-20261215
cda0c4e8f510d4dd3352b48690fcf1003d1aad34	refs/heads/fix/one-agent-narrow-20261215
892878b700e3cc96864a000ae3e2880d20ea9664	refs/heads/fix/one-agent-pi-ai-browser-20261215
c56592c3f5201390f62651828de537b2608e5559	refs/heads/fix/one-agent-stale-bundle-cleanup-20261215
f5684726bbeb124e4d54acf8c91f720ab8b7d68e	refs/heads/fix/one-agent-wave3-entry-20261215
2c4f93869f1de0a08b63202a2c8cdea9b6444026	refs/heads/investigate/one-agent-beta-ready-20261215
2e71e54bf07db9c0c929e24f3c4f6c200316cd75	refs/heads/investigate/one-agent-beta-ready-22a7974-20261215
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
fa511754e76ddbf9996704cda98ad6036c37c96f	refs/heads/report/oa-beta-ready-20261214
```

- 与清理前 diff：`DIFF_RC=0`（`NO_DIFF`）。
- 删除后仍有 27 支；3 个已合候选原文仍在（见上）。
- 复核时 broker 曾瞬时 HTTP 502，退避重试后 `rc=0` 恢复，非持久问题。

## 结果汇总

- 删除成功：0 支（3 支尝试均 HTTP 403）。
- 剩余：27 支（与清理前一致）。
- main/beta 保护：2 支仍在。
- 已合但未删（403）：3 支。
- 在飞/已合保留：1 支（`fix/merge-oa-batch-cf-20261221`，tip == beta）。
- UNKNOWN（非 main/beta 祖先，21 支，均不删）：

```
fix/merge-oa-batch-cd-20261221
fix/merge-oa-batch-ce-20261221
fix/oa-beta-verify14-20261221
fix/oa-beta-verify15-20261221
fix/oa-beta-verify22-20261221
fix/oa-beta-verify23-20261221
fix/oa-beta-verify24-20261221
fix/oa-beta-verify25-20261221
fix/oa-beta-verify26-20261221
fix/oa-modelsdev-verify-20261221
fix/one-agent-assets-stale-cleanup-20261219
fix/one-agent-bundle-backfill-20261215
fix/one-agent-bundle-stale-audit-20261218
fix/one-agent-eval-nowrite-20261215
fix/one-agent-integration-20261215
fix/one-agent-integration2-20261215
fix/one-agent-integration3-20261215
fix/one-agent-narrow-20261215
fix/one-agent-pi-ai-browser-20261215
fix/one-agent-stale-bundle-cleanup-20261215
fix/one-agent-wave3-entry-20261215
```

## 冒烟

纯报告任务：本 lane 未修改代码模块，无可启动服务/关键路径/接口调用，无冒烟。

## 新问题

无新问题。遗留：broker 对远端分支删除持续 HTTP 403（OA18 已记录）；复核时瞬时 502 已恢复。

[CLEANUP-OA19-DONE]
