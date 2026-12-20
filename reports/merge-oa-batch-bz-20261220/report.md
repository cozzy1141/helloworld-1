# OA merge batch BZ — 7173 merge-by 报告附带合入 beta

- lane: `fix/merge-oa-batch-bz-20261220`
- marker: `MERGE-OA-BZ-DONE`
- repo: `one-agent`（目标 `beta`，未直推 `main`）
- 隔离目录: `/work/one-agent-merge-bz-2348`（唯一后缀）
- 会话临时目录: `/tmp/lane-merge-oa-bz-2348/`
- 日期: 2026-12-20

## Gate0

| 检查 | 观察 | 判定 |
| --- | --- | --- |
| hostname | `3e3c55e93290`（12 位 hex 本身**不作为**沙箱证明；正面核 `/work`、broker remote、clone 通路） | N/A |
| 控制面主机 | 非 `hcss-ecs-47d5` | PASS |
| `/work` | 存在且可写 | PASS |
| `/work/one-agent` | 是 git 仓 | PASS |
| `df` | `overlay 108G 2.4G 106G 3% /`（≥20G） | PASS |
| url rewrite | 已含 GitHub/CNB → `https://code.stickland.top/...` broker `insteadOf` | PASS |
| clone | 经 broker rewrite 隔离克隆成功，未匿名直连私仓，未回显凭据 | PASS |

Gate0 通过，未触发零写 BLOCKED。

## 合前远端复核（`git ls-remote` 为准）

beta 合前头: `da81f4828b57a355aa165effae97a0c9ba5a4fe7`（合并前复读同值，无漂移）。

| # | 支 | ls-remote 实际 | 祖先核 | 处理 |
| --- | --- | --- | --- | --- |
| 7173 | `fix/merge-oa-batch-by-20261220` | `266a753b08999a69facde0d3bc3d99a646a62ee4` | beta 是其祖先（`merge-base --is-ancestor` rc=0），ahead 3（BX merge + BX/BY 报告） | 合入（报告附带合） |
| 7184 | `fix/oa-beta-verify13-20261220`（oa-verify13，在飞） | 未查询/未触碰 | — | 跳過（在飞勿碰） |
| 2348 | `fix/merge-oa-batch-bz-20261220` | **不存在**（下发时远端无此支） | — | 本 lane 在隔离目录从 `beta@da81f48` 本地创建批支；只推 beta，不推批支 |

- 具名有效合入源支 1 支（≤5 支）。
- 冲突: 无（`ort` 无冲突，未跳过任何一支）。

## 合并

- 基线: `origin/beta` = `da81f48`（未移动）。
- 批支: `fix/merge-oa-batch-bz-20261220`（本地，基于 `da81f48`）。
- 合并源: `git merge --no-ff --no-edit origin/fix/merge-oa-batch-by-20261220`。
- 批支合并 commit: `0471e147d85af9cbacf5fb9bce5c081858e65a2f`。
- 相对 beta 的 diff（唯一改动，纯报告）:

```text
 reports/merge-oa-batch-bx-20261220/report.md | 95 ++++++++++++++++++++++++++++
 reports/merge-oa-batch-by-20261220/report.md | 98 ++++++++++++++++++++++++++++
 2 files changed, 193 insertions(+)
```

- 7173 的 BY 报告（及随带的 BX 报告）已附带在批支中。
- beta 合入: `git merge --no-ff --no-edit fix/merge-oa-batch-bz-20261220`，merge commit 以推送回读为准（见 lane 结算 `lane_notify done`）。
- `git merge-base --is-ancestor 266a753 beta` → yes（合后核）。

## 冒烟（三态判定）

**判定: PASS（真调用关键路径）**。本批相对 beta 仅新增两个 `.md`（代码/运行时零变更），仍做真实冒烟，不把 unit/build 冒充冒烟：

| 模块 | 确切命令 | 结果原文（脱敏） |
| --- | --- | --- |
| eval runner 真跑 | `TMPDIR=/tmp/lane-merge-oa-bz-2348/tmp node eval/runner.mjs --mode reference` | `mode=reference  total=50  pass=50  fail=0`；`Tier A: 10/10   Tier B: 40/40`；`regression gate (Tier A 10/10 + Tier B 40/40): PASS`；`eval_runner_rc=0` |
| 入口页真打开 | `cd public && python3 -m http.server 8797 --bind 127.0.0.1`；`curl -s -o /tmp/.../index.html -w 'HTTP_STATUS=%{http_code} SIZE=%{size_download}\n' http://127.0.0.1:8797/` | `HTTP_STATUS=200 SIZE=3249`；响应含 `<title>one-agent</title>`；server 日志 `"GET / HTTP/1.1" 200 -` |

未跑 `npm run typecheck:app` / `npm run build:wave3`：隔离目录无 `node_modules`；改动为纯报告，运行时行为不变。

## 源支删除尝试

- `fix/merge-oa-batch-by-20261220`（7173 源支）: 于 **beta 推送成功后** 尝试 `git push origin --delete`，避免先删后推丢内容；结果（含 403）如实记录在 lane 结算 `lane_notify done` 与最终回复。
- `fix/merge-oa-batch-bx-20261220`: 继承 BY 报告记录为 **HTTP 403 删除失败**（仍留远端 `d9e75b9`），本批不重复尝试。
- 保护名单 `main` / `beta` 未尝试删除。

## 推送

- **只推 `beta` 一次**: `git push origin beta:beta`；未推 `main`、未推批支、未 force。
- 推送后 `git ls-remote origin refs/heads/beta` 自核新头，记录于 lane 结算（done）。

## 新问题

1. **BZ 源支下发时不存在**: `fix/merge-oa-batch-bz-20261220` 远端无此支；按 BY 先例由本 lane 在隔离目录创建批支并只推 beta，不阻塞。
2. **BX 源支删除 403**（继承 BY）: `fix/merge-oa-batch-bx-20261220` 无法删除，内容已保存在 beta。
3. 7184 oa-verify13 在飞: 未触碰，无影响。

## 结算

| 项 | 结果 |
| --- | --- |
| marker | `MERGE-OA-BZ-DONE` |
| 源支 | 7173 BY 合入；7184 verify13 跳过（在飞） |
| 批支合并头 | `0471e147d85af9cbacf5fb9bce5c081858e65a2f` |
| 推送 | beta 1 次；main/批支未推 |
| 冒烟 | PASS（eval runner 50/50 + 入口页 200） |
| 源支删除 | BY 推送后尝试；BX 403 继承记录 |
| beta 头 | 推送后 `ls-remote` 回读为准 |
