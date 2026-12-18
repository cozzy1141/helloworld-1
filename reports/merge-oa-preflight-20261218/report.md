# one-agent beta 合入：beta 提升前置审计 GO 报告（MERGE-OA-PREFLIGHT-20261218）

fix/merge-oa-preflight-20261218 MERGE-OA-PREFLIGHT-20261218-DONE

## Gate0（先行通过）
- hostname=`d72b125de3bb`，非控制面 `hcss-ecs-47d5`。
- `/work` 存在；`df -h /work` 可用 106G（≥20G）。
- `git config --get-regexp 'url\..*\.insteadof'` 已注入 GitHub→broker rewrite
  （`url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/` 等）。
- 凭据通路存在：`credential.helper=!cred-git-helper`，环境含 `BRIDGE_CRED_*` 变量名；
  **凭据值未读取、未记录、未回显**。
- 12 位 hex 主机名不单独作证：已正面核落点（经 broker 隔离克隆成功、rewrite 已注入、凭据通路存在）。

## 隔离
- 隔离目录：`/work/oa-merge-preflight-20261218-033607-26976/repo`
- 会话临时：`/tmp/lane-oa-merge-preflight/`（TMPDIR 及日志均在其下，不直写 /tmp 根）

## 合入
- 目标：`beta@46df8ae981b464af436d56386ce0ed6280d8fe21`（合入前 `ls-remote` 无漂移）
- 源：`fix/one-agent-beta-preflight-20261218@89f16155f85be7679adc4f5ddfdd148dd1530585`
- `git merge --no-ff --no-edit 89f1615`：**无冲突**，1 file changed, 238 insertions(+)
  （仅 `reports/one-agent-beta-preflight-20261218/report.md`）
- Merge commit：`b7e03248f0113ddb41f9a7738cad9e9d17d7fb66`（parents `46df8ae` + `89f1615`）
- `git merge-base --is-ancestor 89f1615 HEAD` → yes

## 冒烟
- 修改模块：仅报告文档（无运行时代码），按规约注明**纯报告无冒烟**；仍做只读真调用取证：
- 入口页真打开：
  - 确切命令：`cd public && python3 -m http.server 8791 --bind 127.0.0.1`，
    `curl -s -o /dev/null -w 'HTTP_STATUS=%{http_code}\n' http://127.0.0.1:8791/`
  - 结果原文：`HTTP_STATUS=200`；响应体含 `<title>one-agent</title>`；
    server 日志 `"GET / HTTP/1.1" 200 -`
- eval runner 真跑：
  - 确切命令：`TMPDIR=/tmp/lane-oa-merge-preflight/tmp node eval/runner.mjs --mode reference`
  - 结果原文：`eval_runner_rc=0`；`mode=reference  total=50  pass=50  fail=0`；
    `Tier A: 10/10   Tier B: 40/40`；`regression gate (Tier A 10/10 + Tier B 40/40): PASS`
- 未跑 npm build：仓内无 `node_modules`；已用 http.server 真实打开入口页替代。

## 推送与回读
- 本报告与 merge 一并**单次**推 beta（merge 类只 push beta 一次）；推送后由
  `git ls-remote` 回读 beta 新头，并在 lane 结算（lane_notify done）记录实际头；
  本报告提交后的 beta 头以回读为准。
- 源分支保留：**delete=false**（未删除）。

## 新问题
- 无。
