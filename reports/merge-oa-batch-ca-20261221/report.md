# OA merge batch CA 结算报告

- lane：`fix/merge-oa-batch-ca-20261221`；本报告 marker：`MERGE-OA-CA-DONE`
- 仓库：`one-agent`（broker：`code.stickland.top`）
- 隔离目录：`/work/one-agent-merge-ca-0018`（唯一后缀，独立 clone，未共用共享 checkout）
- 会话临时目录：`/tmp/merge-ca-0018/`
- 日期：2026-12-20
- 本批范围：核 `7184 verify13` / `7188 merge-BZ` 报告支并核祖先；另核未合支中真正待合且可干净合入者；合入 `beta` 仅推一次；合后冒烟；源支删除尝试清单。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 落点 hostname | `e20560505640`（12 位 hex **不单独**作沙箱证明；正面核 `/work`、broker remote、insteadOf、clone 通路） | 仅记录 |
| `/work` 存在 | `/work` 存在；隔离目录 `/work/one-agent-merge-ca-0018` 创建成功 | PASS |
| 目标仓 | `/work/one-agent` 为 git 仓（`rev-parse --is-inside-work-tree` → `true`） | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`（fetch/push 同） | PASS |
| insteadOf 注入 | GitHub 两条 + CNB 两条均 rewrite 到 `code.stickland.top` broker；未匿名直连 `github.com` 私仓 | PASS |
| 磁盘 | `df -h /work` → `overlay 108G 1.6G 107G 2% /`（可用 107G ≥ 20G） | PASS |
| 隔离 clone | `git clone --filter=blob:none --no-checkout <broker-url> /work/one-agent-merge-ca-0018` → rc=0；blob 按需经 broker 拉取 | PASS |
| 凭据 | 能力经 broker；凭据值未读取、未记录、未回显 | PASS |

Gate0 通过，未触发零写 BLOCKED。

## 1. 合前核头 / 祖先 / 冒烟节 / 冲突预判

`ls-remote` 合前头：

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
f88fc86dd4a80d94477a0e1aa75b95564d2babc3	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

| 项 | ls-remote / 实测头 | 祖先核 | 相对 beta 独有 | 冒烟节 | 处理 |
|---|---|---|---|---|---|
| 7184 `fix/oa-beta-verify13-20261220` | `b1742cf8022f7c37b5552e6e458cc1c2e29db080` | 非 beta 祖先；反向 `beta → verify13` rc=0（基于 beta 头） | 1（仅新增 `reports/oa-beta-verify13-20261220.md`，+194） | 有：源报告 §2 真浏览器冒烟 PASS | merge-tree rc=0 → **合入** |
| 7188 `fix/merge-oa-batch-bz-20261220` | **远端不存在**（ls-remote 无输出） | 其报告提交 `12b838d71bc5dfd62ace19e2b25b143363148acb` 是 beta 祖先（`merge-base --is-ancestor` rc=0） | 0 | 有（BZ 报告） | 已合，**no-op**，不重复合 |
| 另核待合 `fix/merge-oa-batch-bu-20261220` | `afa96b09e5c38768b52c874a4e2fc56bf0f31086` | 非 beta 祖先 | 1（仅新增 `reports/merge-oa-batch-bu-20261220/report.md`，+110） | 有：源报告 §3 build + wrangler 真启动 HTTP PASS | merge-tree rc=0 → **合入**（BX 曾因“近端至多 5 支”上限未合，本轮清掉） |

未合代码/测试支按 `git merge-tree --write-tree --name-only beta <branch>` 逐支预判：

| 支 | merge-tree | 判定 |
|---|---|---|
| `fix/one-agent-assets-stale-cleanup-20261219` | rc=1（31 冲突路径） | 在飞、非被取代，但**冲突跳过** |
| `fix/one-agent-pi-ai-browser-20261215` | rc=0 | branch-audit 判已被 `integration2` 取代（祖先 rc=0），非“真待合”，**不合** |
| `bundle-backfill` / `bundle-stale-audit` / `eval-nowrite` / `integration` / `integration2` / `integration3` / `narrow` / `stale-bundle-cleanup` / `wave3-entry` | 均 rc=1 | **冲突跳过** |

冲突支均不删除（内容未合入 beta）。

## 2. 合并结果

- 批支：`fix/merge-oa-batch-ca-20261221`（本地，基于 `beta@f88fc86`；只推 beta，不推批支）。
- `git merge --no-ff --no-edit origin/fix/merge-oa-batch-bu-20261220` → rc=0，merge `0f432d8125df4cb987ae3f4a1c0e24db11da8896`。
- `git merge --no-ff --no-edit origin/fix/oa-beta-verify13-20261220` → rc=0，merge `ff50c7a2c1b489222d8c5656b7c6f175d726f7c4`。
- 冲突：**0**；因冲突跳过：1 个在飞代码支 + 9 个历史代码/测试支。
- `main`：未推送、未 force、未部署。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏含 rc）

环境：隔离目录 `/work/one-agent-merge-ca-0018`（批支 `ff50c7a`）；`TMPDIR=/tmp/merge-ca-0018/tmp/`；端口 `22184`。

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| eval runner 真跑 | `TMPDIR=<tmp> node eval/runner.mjs --mode reference` | `mode=reference  total=50  pass=50  fail=0`；`Tier A: 10/10   Tier B: 40/40`；`regression gate (Tier A 10/10 + Tier B 40/40): PASS` | 0 |
| 入口页真打开 | `cd public && python3 -m http.server 22184 --bind 127.0.0.1`；`curl -sS -o index.html -w 'HTTP_STATUS=%{http_code} SIZE=%{size_download}\n' http://127.0.0.1:22184/` | `HTTP_STATUS=200 SIZE=3249`；响应含 `<title>one-agent</title>`；server 日志 `"GET / HTTP/1.1" 200 -` | 0 |
| 停止复核 | 停止 server 后 `curl --max-time 2 http://127.0.0.1:22184/` | `after_stop=000`（curl rc=7，连接失败） | 7 |

判定：**PASS**（真实调用 eval 关键路径 + 入口页真打开，非仅 unit/build）。本批合入内容均为 `.md` 报告，无运行时/前端代码变更；隔离 clone 无 `node_modules`，故未跑 `npm run build:wave3` / `wrangler dev`，不把 build 冒充冒烟。

## 4. 推送

- `git push origin beta:beta` → **仅 1 次**（结果与回读见 lane 结算 `lane_notify done`；无 force）。
- 未推 `main`、未推批支、未部署。
- 推送后以 `git ls-remote origin refs/heads/beta` 自核新头（记录于 done）。

## 5. 源支删除尝试清单（beta 推送成功后执行）

| 源支 | 计划 | 结果 |
|---|---|---|
| `fix/oa-beta-verify13-20261220` | `git push origin --delete ...` | 见 done / 最终回复（403 如实记） |
| `fix/merge-oa-batch-bu-20261220` | `git push origin --delete ...` | 见 done / 最终回复（403 如实记） |
| `fix/merge-oa-batch-bz-20261220` | 远端本就不存在 | 无尝试对象 |
| 冲突/被取代支 | 未合入，不删 | — |
| `main` / `beta` | 保护名单 | 未尝试删除 |

## 6. 新问题

1. **7188 报告支远端不存在**：`fix/merge-oa-batch-bz-20261220` 无 ls-remote 条目；其报告提交 `12b838d` 已在 beta，按祖先 no-op 处理，无影响。
2. **在飞代码支 `assets-stale-cleanup` 与 beta 冲突**（31 路径）：按“冲突跳过”，未合未删；建议后续先 rebase/重建再合。
3. **多个历史代码/测试支与 beta 冲突或被取代**：均跳过；无新仓库缺陷。
4. **`refs/pull/7184`、`refs/pull/7188` 在 broker 镜像不可见**（镜像仅保留旧 PR refs）：以分支名/报告提交核祖先，不影响结论。

## 7. 结算

| 项 | 结果 |
|---|---|
| marker | `MERGE-OA-CA-DONE` |
| 合入 | verify13 `b1742cf` + BU `afa96b0` → beta 批支；7188 no-op（`12b838d` 祖先） |
| 冲突 | 0 合入冲突；冲突跳过 10 支；被取代不合 1 支 |
| 冒烟 | eval runner 50/50 + 入口页 HTTP 200 **PASS** |
| beta 推送 | 1 次（回读见 done） |
| 源支删除 | 推送后尝试；403 清单见 done |
| 保护支 | `main` 未推；`beta` 未 force |
