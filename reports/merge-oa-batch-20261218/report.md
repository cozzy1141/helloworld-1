# one-agent merge 批续跑：stale-bundle-cleanup 已合 no-op 报告（MERGE-OA-BATCH-20261218）

fix/merge-oa-batch-20261218 MERGE-OA-BATCH-20261218-DONE

## Gate0（先行通过）
- hostname=`c9c71212af18`（12 位 hex **不单独作证**）。
- `/work` 存在且含 one-agent checkout；`df -h /work` 可用 106G（≥20G）。
- `git config --global --get-regexp 'url\..*\.insteadof'` 已注入
  `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（及 git@github.com:、cnb 等价项）。
- 隔离克隆经 broker rewrite 成功（见下），落点核实。

## 隔离
- 隔离目录：`/work/oabatch2-iso-1797568661`（唯一后缀，未用共享 checkout）。
- 会话临时：`/tmp/lane-oabatch2/`（TMPDIR/日志均在其下）。
- 克隆命令：`git clone https://github.com/stickland1101/one-agent.git /work/oabatch2-iso-1797568661`
  （insteadOf 生效；克隆后 origin=`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`），`clone_rc=0`。

## 核验：目标内容已合入 beta → no-op
- 远端现状：`git ls-remote origin refs/heads/beta` → `1fe8dd7e3bb62759962778ad44d0b5739cc18c5d	refs/heads/beta`。
- 源分支远端：`fix/one-agent-stale-bundle-cleanup-20261218` →
  `8c4d33ae05eb00ec92955001926a3faaa1fe3df5`。
- 拉取后核验：
  - `git merge-base --is-ancestor 8c4d33ae05eb00ec92955001926a3faaa1fe3df5 origin/beta` → `is_ancestor_rc=0`（**是祖先**）。
  - `git branch -r --contains 8c4d33a` → `origin/beta`、`origin/fix/one-agent-stale-bundle-cleanup-20261218`。
  - `git log --oneline --merges --grep='stale-bundle' origin/beta` →
    `8d50807 Merge branch 'fix/one-agent-stale-bundle-cleanup-20261218' (8c4d33a) into beta [batch-b]`。
  - `git diff --stat origin/beta...8c4d33a` → 空输出（无差异）。
  - `git log --oneline -1 origin/beta` → `1fe8dd7 docs(merge): beta preflight GO merge report [MERGE-OA-PREFLIGHT-20261218]`。
- 结论：该内容已经 merge 8d50807 进入 beta@1fe8dd7，**不重复合入、不 push beta**；beta 头保持 `1fe8dd7`。

## 冒烟
- 模块：`public/` 静态 http 入口（本任务无运行时改动，仍做真接口调用）。
- 确切命令：`cd public && python3 -m http.server 8793 --bind 127.0.0.1`，
  `curl -s -o entry.html -w 'HTTP_STATUS=%{http_code}\n' http://127.0.0.1:8793/`
- 结果原文：`HTTP_STATUS=200`，`curl_rc=0`；响应体 `<title>one-agent</title>`；
  server 日志 `127.0.0.1 - - [...] "GET / HTTP/1.1" 200 -`。

## 推送与回读
- 仅推送本 lane 的 `fix/merge-oa-batch-20261218`（含本报告与 marker），**单次**推送；未推 main、未改 beta、未删他人分支。
- 推送后以 `git ls-remote` 回读该分支头记录于 lane 结算。

## 新问题
- 无。观察：远端不存在 `fix/merge-oa-batch-20261218` 旧分支（前 lane 未推/已丢），但本批目标内容 8c4d33a 已在 beta，无影响。
