# OA merge batch CD

- Date: 2026-12-20
- Repo: `one-agent` (`stickland1101/one-agent`)
- Target: `beta`
- Task branch: `fix/merge-oa-batch-cd-20261221`
- Marker: `MERGE-OA-CD-DONE`
- Beta before: `a33a38c47af332f01327d6342aa203517a469617`
- Beta after (pushed once): `2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432`

## 1. Gate0 / 环境

| 项 | 值 | 判定 |
|---|---|---|
| Host | `df1222a97c47`（12 位 hex 不能单独证明沙箱） | 需正面核验 |
| `/work` | 存在；隔离目录 `/work/oa-merge-cd-31800/repo` | PASS |
| Checkout | `git rev-parse --show-toplevel` = `/work/oa-merge-cd-31800/repo` | PASS |
| 控制面主机 | `hcss-ecs-47d5`（未落在该机） | PASS |
| 磁盘 | `df -h /work` -> overlay 108G，可用 106G（>= 20G） | PASS |
| Clone | 环境已注入 `insteadOf`（github.com -> code.stickland.top broker）+ `credential.helper=!cred-git-helper`；未匿名克隆、未直连 github.com | PASS |
| 会话临时目录 | `/tmp/oa-merge-cd-31800` | PASS |

## 2. 候选支核验（ls-remote + 祖先）

| 候选支 | ls-remote head | 祖先核验 | 处理 |
|---|---|---|---|
| `fix/oa-beta-verify17-20261221`（7241） | `e15f92e9edd81aa2c7458b72caa57f8fb6efb7dd` | 存在，非 beta 祖先 | 冒烟节已核，合入 beta -> `b75691f`；源支删除成功 |
| `fix/cleanup-oa17-20261221`（7246） | `05a37302ed0b57c75481fd56cd29eec92941265b` | 存在，非 beta 祖先 | 冒烟节已核，合入 beta -> `2fe872b`；源支删除成功 |
| `fix/merge-oa-batch-cc-20261221`（7237 报告附带） | 远端不存在 | 无法核祖先 | 其报告与合入已在 beta：`a33a38c Merge branch 'fix/merge-oa-batch-cc-20261221' into beta`（报告 `6cc5067`）；本次 no-op |

清理清单：无“已祖先”候选（两条均为未合后合入；CC 无源支可清）。
冲突：无（两次 merge 均 `ort` 策略干净合入，仅新增 `.md` 报告）。

## 3. 推送 / 删源支

- 推送目标 `beta` 仅一次：`a33a38c..2fe872b  beta -> beta`（`PUSH_BETA_RC=0`）。
- 源支删除尝试（合后）：`fix/oa-beta-verify17-20261221` -> `[deleted]`；`fix/cleanup-oa17-20261221` -> `[deleted]`。
- 未推送 `main` 或其它非目标任务分支。

## 4. 冒烟（模块 + 确切命令 + 结果原文脱敏）

合后 beta 头 `2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432`（即推送的头）上真跑：

| 模块 | 确切命令 | 结果原文（脱敏） | rc |
|---|---|---|---|
| eval runner 真跑 | `TMPDIR=/tmp/oa-merge-cd-31800 node eval/runner.mjs --mode reference` | `mode=reference  total=50  pass=50  fail=0`；`Tier A: 10/10   Tier B: 40/40`；`regression gate (Tier A 10/10 + Tier B 40/40): PASS` | 0 |
| 入口页真打开 | `cd public && python3 -m http.server 22188 --bind 127.0.0.1`；`curl -sS -o index.html -w 'HTTP_STATUS=%{http_code} SIZE=%{size_download}\n' http://127.0.0.1:22188/` | `HTTP_STATUS=200 SIZE=3249`；响应含 `<title>one-agent</title>`；server 日志 `"GET / HTTP/1.1" 200 -` | 0 |
| 停止复核 | 停止 server 后 `curl --max-time 2 http://127.0.0.1:22188/` | 连接失败（`after_stop_rc=7`） | 7 |

判定：**PASS**（真实调用 eval 关键路径 + 入口页真打开；非仅 unit/build）。本批合入内容为纯 `.md` 报告，无运行时/前端产品代码变更。

## 5. 新问题

1. **组合推送 403**：`git push origin beta :fix/oa-beta-verify17-20261221 :fix/cleanup-oa17-20261221` 返回 `error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403`（`PUSH_RC=1`）。拆分为 `git push origin beta`（成功）与逐支 `git push origin --delete`（均成功）后完成。影响：推送+删支需分开执行。
2. **候选支 `fix/merge-oa-batch-cc-20261221` 远端不存在**：按“7241/7246/7237 报告附带”提示，其内容已在 beta（`a33a38c` 合入、报告 `6cc5067`），无可合源支。

## 6. 判定

- 合入：PASS（2 支合入，1 支 no-op，0 冲突）
- beta 推送：PASS（仅一次）
- 冒烟：PASS
- 源支清理：PASS（2/2 删除）

MERGE-OA-CD-DONE
