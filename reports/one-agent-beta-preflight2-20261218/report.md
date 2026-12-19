# one-agent beta 提升 preflight2（2026-12-18，纯报告）

- marker：`ONE-AGENT-BETA-PREFLIGHT2-DONE`
- 分支：`fix/one-agent-beta-preflight2-20261218`（从 `origin/beta` 切出，只新增本报告）
- 会话目录：`/tmp/oa-preflight2-keeper2333-34019/`
- 隔离 clone：`/tmp/oa-preflight2-keeper2333-34019/repo`（唯一后缀 = 分支名 + `keeper2333`；未改共享 checkout）
- 性质：**纯报告**，不改产品代码；不合并 `beta`/`main`，不部署。

## 0. Gate0

**PASS**。hostname=`d753b7a0ac2f`（非 `hcss-ecs-47d5`），但 `/work` 真实存在，满足 Gate0 的“或”条件。12 位 hex 本身不作为沙箱证据，以下为正面核验：

```console
$ hostname
d753b7a0ac2f
$ ls -ld /work
drwxr-xr-x 13 root root 4096 Dec 18 15:56 /work
$ df -h /work | tail -1
overlay  108G  3.8G  104G  4% /
$ cd /work/one-agent && git rev-parse --show-toplevel
/work/one-agent
$ git remote -v
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (fetch)
origin  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git (push)
$ git config -l | grep -E 'insteadof|credential'
credential.helper=!cred-git-helper
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof=https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof=git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof=https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof=git@cnb.cool:
$ command -v cred-git-helper
/usr/local/bin/cred-git-helper
```

- capability：`BRIDGE_CRED_URL` host = `https://code.stickland.top`；`BRIDGE_TASK_ID`/`BRIDGE_CRED_LANE`/`BRIDGE_TRACE_ID` = `393bf5dc`（token 值不入报告）。
- `insteadOf` 已存在，无需手动补 rewrite；隔离 clone 走 broker 成功，未匿名直连 GitHub 私仓。
- 磁盘可用 104G（≥20G），允许构建/测试。

## 1. 双头与祖先/分叉（ls-remote 实测）

`git ls-remote origin refs/heads/beta refs/heads/main`（2026-12-18T16:16:06Z，原文）：

```text
e158376f8538e55df7c85e4b5a76ccac1ad6c445	refs/heads/beta
666b198c2d2197ab50b5240587656652a3708f05	refs/heads/main
```

在隔离 clone（`origin/beta` 检出）中核验：

```console
$ git rev-parse origin/beta origin/main
e158376f8538e55df7c85e4b5a76ccac1ad6c445
666b198c2d2197ab50b5240587656652a3708f05
$ git merge-base origin/beta origin/main
666b198c2d2197ab50b5240587656652a3708f05
$ git merge-base --is-ancestor origin/main origin/beta; echo $?
0
$ git merge-base --is-ancestor origin/beta origin/main; echo $?
1
$ git rev-list --left-right --count origin/main...origin/beta
0	75
```

结论：**main 是 beta 的祖先，beta 不是 main 的祖先；main-only=0，`main -> beta` 可 fast-forward。** beta 比上次 preflight 复核（`1b192d4`）前进 3 个提交，已包含该复核报告本身的合并 `e158376`。

## 2. beta 独有清单（main..beta，75 个）

```text
e158376 merge: OA beta preflight recheck report - fix/one-agent-beta-preflight-recheck-20261218 @ bb2aadd into beta
bb2aadd docs(report): beta preflight recheck final - GO, bundle fresh, 693 tests, HTTP smoke
861ba8d docs(report): beta preflight recheck checkpoint - heads/ancestry/closure/vault
1b192d4 merge: OA assets wave3 cleanup - fix/one-agent-assets-wave3-cleanup-20261218 @ f340a7f into beta
f340a7f docs(report): assets wave3 cleanup evidence, tests and real HTTP smoke
7c16858 chore(assets): drop 16 superseded wave3 bundles outside all live/rollback closures (checkpoint)
884f895 merge: OA batch H - fix/ds-ctx-accounting-v2-20261218 @ e1cb99a into beta
e1cb99a fix(accounting): include cache buckets in loop budget token total
c8d8070 merge: OA batch F - fix/one-agent-bundle-fresh-20261218 @ 31cdcf0 into beta (bundle freshness gate in CI, wave3 44->63)
31cdcf0 docs(report): ONE-AGENT-BUNDLE-FRESH-DONE evidence and smoke
2de2916 build(release): rebuild wave3 bundle from beta source and point index at DqWKKpuX
a8e0bd0 fix(release): fail on stale committed wave3 bundle before deploy (checkpoint)
bcccab4 merge: OA batch E - fix/one-agent-wave3-assets-cleanup-20261218 @ 645ab4a (report-only, 0 deletions)
645ab4a docs(report): add full-suite result (688/687/0/1) [ONE-AGENT-WAVE3-ASSETS-CLEANUP]
4261bd2 docs(report): wave3 assets cleanup on beta 120a2f3; 0 deletions, 44 = live 25 + rollback 25 - shared 6 [ONE-AGENT-WAVE3-ASSETS-CLEANUP]
120a2f3 Merge branch 'fix/ds-ctx-accounting-one-agent-20261218' of https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent into beta
c0e6c73 fix(compaction): count context tokens as max(totalTokens, component sum)
1fe8dd7 docs(merge): beta preflight GO merge report [MERGE-OA-PREFLIGHT-20261218]
b7e0324 Merge commit '89f1615' into beta
89f1615 docs(audit): beta preflight evidence (ancestry/vault/bundle/narrow-540) [ONE-AGENT-BETA-PREFLIGHT-20261218]
46df8ae Merge branch 'fix/one-agent-eval-nowrite-20261218' (9c2badd) into beta [MERGE-ONE-AGENT-EVAL-20261218]
9c2badd Merge prior lane branch history; keep current default no-write implementation (OA-EVAL-NOWRITE-20261218)
b10a967 fix(eval): keep the repo clean by default in the eval runner (OA-EVAL-NOWRITE-20261218)
8d50807 Merge branch 'fix/one-agent-stale-bundle-cleanup-20261218' (8c4d33a) into beta [batch-b]
8c4d33a docs(report): complete stale bundle audit; keep current + one rollback closure (OA-STALE-BUNDLE-20261218)
c79c3fe docs(report): checkpoint stale bundle audit (OA-STALE-BUNDLE-20261218)
08e862d Merge commit 'fbb914a710e992e23c2c5669fb668c546c79e269' into merge/one-agent-batch-20261218-c6f8f7fc
fbb914a docs(release): record FAIL_TO_PASS/smoke report and sync delete-confirm DOM regression (OA-RELEASE-ENTRY-20261218)
4e2c01f fix(eval): add --no-write so runner runs keep the git tree clean (OA-EVAL-NOWRITE-20261218)
9ac1ef3 build(release): rebuild wave3 bundle and point index at CHuEiZOY (OA-RELEASE-ENTRY-20261218)
d45ac7c fix(one-agent): select current wave3 bundle in release build (OA-WAVE3-ENTRY-20261215)
6ebc7f3 Merge remote-tracking branch 'origin/fix/one-agent-delete-confirm-20261218' into fix/one-agent-release-entry-20261218
8ae7f9e Merge remote-tracking branch 'origin/fix/one-agent-beta-promote-audit-20261218' into fix/one-agent-release-entry-20261218
84427c5 docs(audit): record final suite count and marker (OA-BETA-PROMOTE-AUDIT-20261218)
fa06f09 test(ui): walk the delete confirmation in the residual session test (OA-DELETE-CONFIRM-20261218)
fc5c66b docs(audit): beta promotion audit + vault removal regression guard (OA-BETA-PROMOTE-AUDIT-20261218)
f104b82 fix(ui): confirm before deleting a session (OA-DELETE-CONFIRM-20261218)
22a7974 Merge branch 'fix/one-agent-new-entry-20261215' into beta
f478127 fix(one-agent): keep only sidebar new-task entry (OA-NEW-ENTRY-20261215)
c3cf5e7 Merge commit 'e4046c5af2c8ee82d25aed0115bf279cedb9cd8f' into beta
e4046c5 docs(report): OA-LEGACY-ASSETS-1106 B1 fix verification
6de4dc1 fix(oa): restore legacy index bundles for CI backtests
45528ec Merge branch 'fix/one-agent-header-brand-20261215' into beta
19f7ecd fix(one-agent): dedupe header brand and use icon-only theme toggle
c013075 Merge branch 'fix/one-agent-picker-fold-20261215' into beta
831c2c2 Merge branch 'fix/one-agent-sidebar-labels-20261215' into beta
65280a3 docs(report): OA-PICKER-FOLD-20261215 evidence and browser backtest
6b293af docs: add OA-SIDEBAR-LABELS-20261215 report and browser evidence
af49a18 fix(picker): default-collapse model groups and dedupe recent shortcuts
944e03f fix(sidebar): drop internal labels and sync collapse a11y name
388c94a Merge remote-tracking branch 'origin/fix/one-agent-auto-pin-20261214' into beta
664ab02 Merge remote-tracking branch 'origin/fix/one-agent-workspace-label-20261214' into beta
451960a Merge remote-tracking branch 'origin/fix/one-agent-search-esc-20261214' into beta
ed84642 docs(report): OA-AUTO-PIN-20261214 evidence and browser backtest
18a5222 fix(picker): pin Auto and Auto Router at the top of the model picker
c0bd921 fix(ui): close global search on Escape regardless of focus (OA-SEARCH-ESC-20261214)
9c3213f docs(report): 记录 OA-WORKSPACE-LABEL-20261214 分支 head
93d580f fix(ui): 删除“打开工作区”误导入口，设置只留标题栏入口（OA-WORKSPACE-LABEL-20261214）
04e4c9c Merge remote-tracking branch 'origin/fix/one-agent-remove-vault-20261214' into beta
1a28702 Merge remote-tracking branch 'origin/fix/one-agent-delete-confirm-20261214' into beta
9075de9 Merge remote-tracking branch 'origin/fix/one-agent-strip-explainers-20261214' into beta
0a121dc docs(report): head 记录改为可复核口径
1eefc31 docs(report): 记录 beta 前进后的金库分支冲突解析口径
25b58a9 docs(report): 记录 OA-REMOVE-VAULT-20261214 分支 head
3998627 docs(report): OA-DELETE-CONFIRM-20261214 证据与结论
20ac907 docs(report): OA-REMOVE-VAULT-20261214 报告与浏览器证据
46e4246 fix(vault): 移除本地金库，网关与 API key 直接存浏览器并即时可用
ee135f3 fix(ui): 删会话给 6s 撤销 toast，带会话标题（OA-DELETE-CONFIRM-20261214）
5a3a2b7 docs(strip-explainers): record beta drift during lane
8c8054f ui: strip explainer copy, keep labels and placeholders (OA-STRIP-EXPLAINERS-20261214)
47496a8 Merge remote-tracking branch 'origin/fix/one-agent-error-plain-20261214' into beta
f47d08f Merge remote-tracking branch 'origin/fix/one-agent-vault-actions-20261214' into beta
e7d21f5 fix(ui): historical generation errors render as one Chinese line, closable and collapsed detail
b1ab382 docs(report): 记录 OA-VAULT-ACTIONS-20261214 head 实测
7f9734c fix(ui): 金库区去调试前缀 + 按状态只显一个适用动作（OA-VAULT-ACTIONS-20261214）
```

## 3. 隔离 clone 构建与全量测试

clone 用仓内既有 broker URL（`https://code.stickland.top/v1/cred/.../one-agent.git`），未改共享 checkout：

```console
$ git clone --filter=blob:none --no-checkout https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git repo
Cloning into 'repo'...
$ git checkout -b beta-work origin/beta
$ npm ci --no-audit --no-fund
added 271 packages in 55s
$ npm run build:wave3
...
public/assets/wave3-app-DqWKKpuX.js   6,719.67 kB │ gzip: 2,815.97 kB
✓ built in 22.00s
$ bash scripts/build-wave3-release.sh --check
...
✓ built in 53.46s
wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js
wave3 bundle sha256: 4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
rc=0
$ npm run typecheck:app
> tsc -p tsconfig.app.json
rc=0
$ OUT=<session>/full-build bash tests/run_oa_wave3_full_suite.sh
1..693
# tests 693
# pass 692
# fail 0
# cancelled 0
# skipped 1
# todo 0
rc=0
```

- 源码重建入口与 `public/index.html` 指向的 live 入口同为 `wave3-app-DqWKKpuX.js`，`--check` 的 `cmp` 通过，bundle 不落后。

## 4. 冒烟（真打开关键页：HTTP 探活 + 关键操作）

模块：**App shell 关键页**（`public/index.html` + live `wave3-app-DqWKKpuX.js`），由 `wrangler dev` 真启动 Worker + 本地 D1/KV 提供 HTTP 服务；用 headless Chromium（Playwright）真打开页面并操作 DOM。

```console
$ npx wrangler dev --local --ip 127.0.0.1 --port 18787
Ready on http://127.0.0.1:18787
$ node smoke-preflight2c.mjs
PASS HTTP GET / status 200 :: 200
PASS app mounted (.oa-sidebar visible)
PASS boot shell removed
PASS title is one-agent :: one-agent
PASS new task created (recent-task-0 present) :: session=ff0d0e7f-f45e-4684-975b-a2b4f6050628
PASS delete asks confirmation
PASS cancel keeps session
PASS confirm delete removes session :: remaining=0; toast=已删除会话「未命名会话」 撤销
PASS settings panel opens
PASS gateway input present
PASS gateway input accepts typing
PASS no vault entry in UI :: none
PASS no page errors
PASS no console errors
SMOKE SUMMARY: 14/14 passed, 0 failed
```

HTTP 探活原文（`curl -w '%{http_code} %{content_type} %{size_download}'`）：

| 路径 | 结果 |
|---|---|
| `/` | `200 text/html; charset=utf-8 3249` |
| `/assets/wave3-app-DqWKKpuX.js`（live 入口） | `200 text/javascript; charset=utf-8 6726971` |
| `/favicon.1e6bda1f.ico` | `200 image/vnd.microsoft.icon 139538` |
| `/vault` | `404  0` |
| `POST /api/proxy`（无 body） | `400` |
| `/api/nope` | `404 {"error":{"message":"not found"}}` |

过程说明（如实记录）：首次运行时本地 D1 尚未建表，`/api/logs/ingest` 返回 500（`no such table: logs`），且删除校验按行下标误判；执行 `wrangler d1 execute one-agent-logs --local --file=schema.sql` 并改为按 `data-session-id` 校验后，上表 14/14 全过。该 500 是本地 dev 库未初始化，不是 beta 代码缺陷。

## 5. 金库入口 / 删除确认 / 6223 merge 状态

**金库入口：已移除，无残留入口。**
- `46e4246 fix(vault): 移除本地金库，网关与 API key 直接存浏览器并即时可用` 在 beta 中。
- `rg -n -i 'vault|金库' src worker scripts` 仅剩 `src/app/error-plain.ts:5`、`:18` 的历史错误码/注释。
- 回归守护：`tests/oneagent_vault_removal_regression_20261218.test.ts`（全量测试内通过）。
- 真打开页面：设置面板无“金库/vault”文案；HTTP `/vault` = 404。

**删除确认：已在 beta，行为实测正确。**
- `f104b82 fix(ui): confirm before deleting a session` + `fa06f09 test(ui): walk the delete confirmation...` 均为 beta 祖先。
- 浏览器实测：第一次删除只出“确认删除/取消”，取消保留会话；再次确认后该 session id 消失并出 6s 撤销 toast。

**6223 merge：UNKNOWN（未做任何合并）。**
- 仓内 `git log --all --grep=6223` 无命中；三个未进 beta 的 merge 分支 head 为：`fix/merge-oa-delete-confirm-20261218`=`e7f4e6a`、`fix/merge-oa-batch-20261218`=`31f6446`、`fix/merge-oa-preflight-report-20261218`=`f910885`（均 `NOT_IN_BETA`）。
- 本次 capability 的 `BRIDGE_TASK_ID`=`393bf5dc`，不是 `6223`；无法从现有证据确定 `6223` 对应哪个 merge。
- 因 delete-confirm 内容（`fa06f09`）已在 beta，无需重复合并；按要求本 lane 未合并 `beta`/`main`，也未碰任何在飞 merge 分支。

## 6. 新问题

**无。** 未发现新的阻断项；仅记录第 4 节的本地 D1 初始化注意事项（非产品缺陷）。

## 7. 结论

**GO（可提升 beta；6223 身份为 UNKNOWN，不影响已核内容）。**

- 双头：main=`666b198` 是 beta=`e158376` 的祖先，main-only=0，可 fast-forward。
- 独有清单：beta-only=75，已全列于第 2 节。
- 隔离构建：`wave3-app-DqWKKpuX.js` 与 live 入口一致，`--check` 通过（sha256 `4adcfbcc…af8f56`）。
- 全量测试 693（692 pass / 0 fail / 1 skipped），typecheck rc=0。
- 关键页真冒烟 14/14：HTTP 200、启动、新建任务、删除确认/取消/确认、设置面板、网关输入；无 page/console error。
- 金库入口已移除且 `/vault` 404；删除确认已在 beta 且实测正确。

本 lane 只推报告分支，未合并/提升 `beta` 或 `main`。
