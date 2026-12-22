# OA merge batch CC 结算报告

- lane：`fix/merge-oa-batch-cc-20261221`；本报告 marker：`MERGE-OA-CC-DONE`
- 仓库：`one-agent`（broker：`code.stickland.top`）
- 隔离目录：`/work/oa-merge-cc-0218/repo`（唯一后缀 `0218`，独立 clone）
- 会话临时目录：`/tmp/oa-merge-cc-0218-sess/`
- 日期：2026-12-20
- 本批范围：`ls-remote` 核 `7234` / `7227` / `7220`（`7218` 同支双派只合一份）源支；祖先核、冲突跳过、合入 `beta` 仅推一次、合后冒烟、源支删除尝试。

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 落点 hostname | `8788ec2f0987`（12 位 hex **不单独**作沙箱证明；正面核 `/work`、broker remote、insteadOf、clone 通路） | 仅记录 |
| `/work` 存在 | `/work` 存在；隔离目录 `/work/oa-merge-cc-0218` 创建成功 | PASS |
| 目标仓 | `/work/one-agent` 为 git 仓（`rev-parse --show-toplevel` → `/work/one-agent`） | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`（fetch/push 同） | PASS |
| insteadOf 注入 | `/tmp/.gitconfig`：GitHub 两条 + CNB 两条均 rewrite 到 `code.stickland.top` broker；未匿名直连 `github.com` 私仓 | PASS |
| 磁盘 | `df -h /work` → `overlay 108G 2.5G 106G 3% /`（可用 106G ≥ 20G） | PASS |
| 隔离 clone | `git clone --no-checkout <broker-url> /work/oa-merge-cc-0218/repo` → rc=0 | PASS |
| 凭据 | 能力经 broker（`credential.helper=!cred-git-helper`）；凭据值未读取、未记录、未回显 | PASS |

Gate0 通过，未触发零写 BLOCKED。

## 1. 合前核头 / 祖先 / 冲突预判

`ls-remote` 合前头：

```console
$ git ls-remote --heads origin
b682f7d3919a5979adf5dd4c8952eb6def186cef	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
c9a901bf34b44e8d7b8b484dc5ab303964392c07	refs/heads/fix/oa-beta-verify16-20261221
927fd275a40d40eb47e9a281a646f58aa4f8f3c2	refs/heads/fix/oa-narrow-verify-20261221
```

| PR | 源支 | 实测头 | 祖先核 / 相对 beta | merge-tree | 处理 |
|---|---|---|---|---|---|
| 7234 | `fix/oa-wave3-cleanup-20261221` | **远端不存在**（ls-remote 无输出） | 无法作祖先核；beta 历史 `--grep=wave3-cleanup` 无本支合并记录 | 无对象 | **BLOCKED（源支缺失，未合）**，已 lane_notify blocked |
| 7227 | `fix/oa-beta-verify16-20261221` | `c9a901bf34b44e8d7b8b484dc5ab303964392c07` | 非 beta 祖先；`beta...支` = 0/1（基于 beta 头，仅 1 提交） | rc=0 | **合入** |
| 7220 | `fix/oa-narrow-verify-20261221` | `927fd275a40d40eb47e9a281a646f58aa4f8f3c2` | 非 beta 祖先；`beta...支` = 200/3 | rc=0 | **合入** |
| 7218 | 同 7220 支（双派） | 同上 | 与 7220 同一 head | 同上 | **只合一份**，不重复合 |

## 2. 合并结果

- 批支：`fix/merge-oa-batch-cc-20261221`（本地，基于 `beta@b682f7d`）。
- `git merge --no-ff --no-edit origin/fix/oa-beta-verify16-20261221` → rc=0，merge `9dd14b9`。
- `git merge --no-ff --no-edit origin/fix/oa-narrow-verify-20261221` → rc=0，merge `9f695c1`。
- 冲突：**0**；因源支缺失跳过：1（7234）。
- `main`：未推送、未 force、未部署。

## 3. 冒烟（模块 + 确切命令 + 结果原文脱敏）

环境：隔离目录 `/work/oa-merge-cc-0218/repo`（批支 `9f695c1`）；`TMPDIR=/tmp/oa-merge-cc-0218-sess/tmp/`；端口 `22188`。

| 模块 | 确切命令 | 结果（原文脱敏） | rc |
|---|---|---|---:|
| eval runner 真跑 | `TMPDIR=<tmp> node eval/runner.mjs --mode reference` | `mode=reference  total=50  pass=50  fail=0`；`Tier A: 10/10   Tier B: 40/40`；`regression gate (Tier A 10/10 + Tier B 40/40): PASS` | 0 |
| 入口页真打开 | `cd public && python3 -m http.server 22188 --bind 127.0.0.1`；`curl -sS -o index.html -w 'HTTP_STATUS=%{http_code} SIZE=%{size_download}\n' http://127.0.0.1:22188/` | `HTTP_STATUS=200 SIZE=3249`；响应含 `<title>one-agent</title>`；server 日志 `"GET / HTTP/1.1" 200 -` | 0 |
| 停止复核 | 停止 server 后 `curl --max-time 2 http://127.0.0.1:22188/` | `curl: (7) Failed to connect ...`（`after_stop_rc=7`） | 7 |
| 合入脚本语法 | `node --check reports/oa-narrow-verify-20261221/verify-narrow.mjs` | 无输出（语法 OK） | 0 |

判定：**PASS**（真实调用 eval 关键路径 + 入口页真打开，非仅 unit/build）。本批合入内容为 `.md` 报告与报告脚本，无运行时/前端产品代码变更；隔离 clone 无 `node_modules`，未把 build 冒充冒烟。

## 4. 推送

- 合后 `git ls-remote origin refs/heads/beta` 复核仍为 `b682f7d` 后，`git push origin beta:beta` → **仅 1 次**（无 force）。
- 未推 `main`、未部署。

## 5. 源支删除尝试清单（beta 推送成功后执行）

| 源支 | 计划 | 结果 |
|---|---|---|
| `fix/oa-beta-verify16-20261221` | `git push origin --delete ...` | 见 lane done / 最终回复（403 如实记） |
| `fix/oa-narrow-verify-20261221` | `git push origin --delete ...` | 见 lane done / 最终回复（403 如实记） |
| `fix/oa-wave3-cleanup-20261221` | 远端本就不存在 | 无尝试对象 |
| `main` / `beta` | 保护名单 | 未尝试删除 |

## 6. 新问题

1. **7234 源支远端不存在**：`fix/oa-wave3-cleanup-20261221` 无 ls-remote 条目，beta 历史亦无对应合并记录（不能按祖先 no-op 处理）。已 `lane_notify` kind=blocked；本批其余两支照常合入。建议重新推送该支或确认 PR 状态后再派。
2. **broker 镜像不暴露 `refs/pull/*`**：`git ls-remote origin 'refs/pull/7234/*' ...` 无输出，无法用 PR ref 兜底缺失分支。

## 7. 结算

| 项 | 结果 |
|---|---|
| marker | `MERGE-OA-CC-DONE` |
| 合入 | verify16 `c9a901b` + narrow `927fd27`（7218 同支只合一份）→ beta |
| 未合 | 7234（源支缺失，BLOCKED） |
| 冲突 | 0 |
| 冒烟 | eval runner 50/50 + 入口页 HTTP 200 + 脚本语法 **PASS** |
| beta 推送 | 1 次（无 force） |
| 源支删除 | 推送后尝试；403 清单见 done |
| 保护支 | `main` 未推；`beta` 未 force |
